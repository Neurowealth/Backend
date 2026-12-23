import { type Request, type Response, type NextFunction } from 'express'
import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit'
import { resolveRateLimitStore } from './rateLimitStore'
import { config } from '../config/env'
import {
  recordRateLimitHit,
  recordRateLimitRequest,
  updateRateLimitViolations,
} from '../utils/metrics'
import { logger } from '../utils/logger'
import db from '../db'
import crypto from 'node:crypto'
import type { RateLimitTierId } from './rateLimitTiers'
import { safeEqual } from '../utils/safeCompare'

// ── Trusted-IP / service-token bypass ─────────────────────────────────────

/**
 * Mark requests originating from trusted IPs or carrying the internal service
 * token as exempt.  Must be mounted **before** any rate-limiter middleware on
 * the routes that should honour the bypass.
 *
 * Trusted sources are configured via:
 *   TRUSTED_IPS            — comma-separated IPv4/IPv6 addresses
 *   INTERNAL_SERVICE_TOKEN — opaque token sent in the X-Internal-Token header
 */
export function trustedIpBypass(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const ip = req.ip ?? ''
  const headerToken = req.headers['x-internal-token']
  const token = Array.isArray(headerToken) ? headerToken[0] : headerToken

  const ipTrusted =
    config.security.trustedIps.length > 0 &&
    config.security.trustedIps.includes(ip)
  const tokenTrusted =
    config.security.internalServiceToken.length > 0 &&
    safeEqual(token, config.security.internalServiceToken)

  if (ipTrusted || tokenTrusted) {
    res.locals['trusted'] = true
  }

  next()
}

/** Returns true when the request has already been marked as trusted. */
function isTrusted(req: Request): boolean {
  return req.res?.locals['trusted'] === true
}

/** K8s / load-balancer probes must not consume the global rate-limit budget. */
function isHealthProbe(req: Request): boolean {
  return (
    req.path === '/health/live' ||
    req.path === '/health/ready' ||
    req.path === '/health' ||
    req.path.startsWith('/health/')
  )
}

function skipUnlessLimited(req: Request): boolean {
  return isTrusted(req) || isHealthProbe(req)
}

// ── Principal identification (#473) ───────────────────────────────────────

/**
 * What the request is being rate limited *as*. This is the label that makes the
 * blocked-request metric actionable: a spike in `anonymous` means scraping or
 * credential stuffing, while a spike in `authenticated` means a malfunctioning
 * client or a compromised key — very different incidents, same 429.
 */
export type PrincipalType =
  'anonymous' | 'user' | 'api_key' | 'admin' | 'internal'

interface Principal {
  type: PrincipalType
  /** Stable bucket id. Scoped by `type` so two namespaces can never collide. */
  key: string
}

/**
 * Derive the identity a limit should be counted against, in order of
 * trustworthiness:
 *
 *   internal service token → the pod/service account
 *   admin API key          → the admin credential
 *   API key (nwk_…)        → the key id, so two keys behind one NAT are
 *                            separate buckets and one key cannot exhaust a
 *                            building's budget
 *   authenticated session  → the user id
 *   otherwise              → the client IP
 *
 * The most specific *proven* identity wins. Guessing "authenticated" from the
 * mere presence of an Authorization header would let an attacker mint unlimited
 * buckets by sending garbage bearer tokens, so only identities the auth
 * middleware has already verified are trusted.
 */
export function resolvePrincipal(req: Request): Principal {
  if (isTrusted(req)) {
    return { type: 'internal', key: `internal:${req.ip ?? 'unknown'}` }
  }

  const adminToken = req.header('X-Admin-Token')
  if (adminToken && process.env.ADMIN_API_TOKEN) {
    if (safeEqual(adminToken, process.env.ADMIN_API_TOKEN)) {
      return { type: 'admin', key: 'admin:token' }
    }
  }

  const auth = req.header('Authorization')
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim()

    // API keys are self-describing (nwk_<keyId>_<secret>), but the key id in
    // the header is NOT proof of anything: an anonymous client can invent an
    // unlimited number of ids. Only use a key bucket after the limiter or auth
    // middleware has verified the presented token (issue #911).
    if (token.startsWith('nwk_')) {
      const verifiedKeyId = req.rateLimitApiKeyId ?? req.apiKeyId
      if (verifiedKeyId) {
        return { type: 'api_key', key: `api_key:${verifiedKeyId}` }
      }
    }

    // Only a session the auth middleware has already resolved counts as a user.
    if (req.userId) {
      return { type: 'user', key: `user:${req.userId}` }
    }
  }

  return { type: 'anonymous', key: `ip:${req.ip ?? 'unknown'}` }
}

/**
 * Extract the route group from the request path for metrics labeling.
 * Maps paths to meaningful groups (e.g., /api/auth/* -> auth, /api/admin/* -> admin).
 */
function getRouteGroup(path: string): string {
  const match = path.match(/^\/api\/(?:v\d+\/)?(\w+)/)
  return match ? match[1] : 'general'
}

// ── Response headers ──────────────────────────────────────────────────────

/**
 * Emit the *effective* policy for this request.
 *
 * The previous implementation wrote a static `RateLimit-Policy` built from the
 * limiter's configured `max`. That is a lie whenever the limit is resolved per
 * request: an API key with `rateLimitPerMin: 5` was told it had 100, and a
 * client that reads the header to schedule its retries would keep hammering a
 * 5/min endpoint. `req.rateLimit` reflects the limit actually applied, so the
 * quota comes from it; the window is fixed per limiter and passed in.
 */
function applyPolicyHeader(
  req: Request,
  res: Response,
  fallback: { max: number; windowMs: number }
): void {
  const applied = (
    req as Request & {
      rateLimit?: { limit?: number }
    }
  ).rateLimit

  const limit = applied?.limit ?? fallback.max
  const seconds = Math.ceil(fallback.windowMs / 1000)

  // draft-7 syntax is "<quota>;w=<window>"; the legacy form used a bare
  // "<quota>" which browsers could not interpret as a policy at all.
  res.setHeader('RateLimit-Policy', `${limit};w=${seconds}`)
}

/**
 * Handler called when rate limit is exceeded. Sets Retry-After before responding.
 */
function handleRateLimitExceeded(
  req: Request & { rateLimit?: { resetTime?: Date; limit?: number } },
  res: Response,
  options: { limiterType: string; windowMs: number; max: number }
): void {
  const routeGroup = getRouteGroup(req.path)
  const principal = resolvePrincipal(req)

  recordRateLimitHit(routeGroup, options.limiterType, principal.type)
  recordRateLimitRequest(
    routeGroup,
    options.limiterType,
    principal.type,
    'blocked'
  )

  // Keep a gauge of the last known blocked-pending count per group so an alert
  // can fire on "requests are being blocked right now" rather than only on
  // cumulative totals, which stay flat once traffic stops.
  updateRateLimitViolations(routeGroup, 1)

  logger.warn('[RateLimit] Rate limit exceeded', {
    ip: req.ip,
    path: req.path,
    method: req.method,
    limiterType: options.limiterType,
    principalType: principal.type,
  })

  const resetTime = req.rateLimit?.resetTime
  const retryAfter = resetTime
    ? Math.max(0, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
    : Math.ceil(options.windowMs / 1000)

  res.setHeader('Retry-After', String(retryAfter))
  // The policy header must agree with the 429 it accompanies, otherwise a
  // client retrying on RateLimit-Policy sees a different budget than the one
  // that just rejected it.
  res.setHeader(
    'RateLimit-Policy',
    `${req.rateLimit?.limit ?? options.max};w=${Math.ceil(options.windowMs / 1000)}`
  )
  res.status(429).json({
    error: 'Too many requests. Please try again later.',
  })
}

// ── Rate limiter factory ───────────────────────────────────────────────────

/**
 * The symbol under which a limiter records the tier it belongs to.
 *
 * A limiter is just a function to Express, so nothing in the routing layer
 * says "this route is rate-limited at the sensitive tier". Tagging the
 * function makes that fact machine-readable: the tier-matrix CI check
 * (tests/unit/middleware/rateLimitTierMatrix.test.ts) walks the real route
 * table, reads the tag off each route's middleware chain, and fails if the
 * code and the matrix in src/middleware/rateLimitTiers.ts disagree.
 */
export const RATE_LIMIT_TIER_TAG = Symbol.for('neuro.rateLimitTier')

/** A rate-limiting middleware, tagged with the tier it enforces. */
export type TaggedRateLimiter = ((
  req: Request,
  res: Response,
  next: NextFunction
) => void) & {
  [RATE_LIMIT_TIER_TAG]?: RateLimitTierId
}

/** Record the tier a limiter enforces. */
export function tagLimiter(
  limiter: (req: Request, res: Response, next: NextFunction) => void,
  tier: RateLimitTierId
): TaggedRateLimiter {
  ;(limiter as TaggedRateLimiter)[RATE_LIMIT_TIER_TAG] = tier
  return limiter as TaggedRateLimiter
}

/**
 * The tier a limiter enforces, or undefined when the handler is not one of
 * ours. Used by the tier-matrix CI check to read the effective tier straight
 * off a route's middleware chain.
 */
export function limiterTier(handler: unknown): RateLimitTierId | undefined {
  if (typeof handler !== 'function') return undefined
  const tier = (handler as TaggedRateLimiter)[RATE_LIMIT_TIER_TAG]
  return tier
}

export interface BuildRateLimiterOptions {
  windowMs: number
  max: number
  skip?: (req: Request) => boolean
  limiterType: string
  message?: string
  /**
   * Count against the request's principal instead of its IP. On by default:
   * IP-only keying means a single user behind a NAT, or a server making many
   * calls with different API keys, is throttled by strangers, and one abusive
   * client can rotate IPs freely to escape the budget.
   */
  keyByPrincipal?: boolean
  /**
   * The catalogue tier this limiter enforces. Required for every limiter so
   * the tier matrix stays complete — an untagged limiter is a limiter the
   * matrix cannot describe.
   */
  tier: RateLimitTierId
}

/**
 * Creates a rate-limiting middleware with IETF-standard response headers:
 *   RateLimit-Limit / RateLimit-Remaining / RateLimit-Reset  (draft-6, every response)
 *   RateLimit-Policy                                          (IETF draft, every response)
 *   Retry-After                                               (seconds until reset, 429 only)
 */
// In-memory allowlist/cache for API key rate limits to eliminate query amplification (#691)
interface VerifiedRateLimitKey {
  keyId: string
  rateLimitPerMin: number | null
}

interface KeyRateLimitCacheEntry {
  valid: boolean
  limit: number | null
  expiresAt: number
}

const keyRateLimitCache = new Map<string, KeyRateLimitCacheEntry>()
const failedKeyLookupCounter = new Map<
  string,
  { count: number; resetAt: number }
>()

const CACHE_TTL_MS = 60_000 // 1 minute
const MAX_FAILED_LOOKUPS = 5

interface ParsedNwkToken {
  keyId: string
  tokenPrefix: string
}

function parseRateLimitNwkToken(token: string): ParsedNwkToken | null {
  if (!token.startsWith('nwk_')) return null
  const parts = token.split('_')
  if (parts.length < 3) return null
  const keyId = parts[1]
  const secret = parts.slice(2).join('_')
  if (!keyId || !secret || !/^[a-zA-Z0-9_-]{1,128}$/.test(keyId)) {
    return null
  }
  const tokenPrefix =
    'sha256:' + crypto.createHash('sha256').update(token).digest('hex')
  return { keyId, tokenPrefix }
}

/**
 * Verify a user API key for rate-limit attribution using the deterministic
 * tokenPrefix lookup. A row only exists for the exact full token (SHA-256
 * prefix), so an attacker who knows/guesses a key id but not its secret
 * cannot be attributed that key's bucket or quota. Expired/revoked/inactive
 * keys are treated as anonymous instead of receiving a private bucket.
 *
 * Cache entries are keyed by `<keyId>:<tokenPrefix>`, never by key id alone,
 * so a bad-secret probe cannot poison the cache entry for the real token.
 */
async function verifyUserApiKeyForRateLimit(
  token: string
): Promise<VerifiedRateLimitKey | null> {
  const parsed = parseRateLimitNwkToken(token)
  if (!parsed) return null

  const cacheKey = `${parsed.keyId}:${parsed.tokenPrefix}`
  const now = Date.now()
  const cached = keyRateLimitCache.get(cacheKey)
  if (cached && cached.expiresAt > now) {
    if (!cached.valid) return null
    return { keyId: parsed.keyId, rateLimitPerMin: cached.limit }
  }

  // Rate limit repeated invalid lookups for the same token (prevent
  // amplification). Keyed per-token-prefix so probes cannot throttle the real
  // key's verification path.
  const lookupTracker = failedKeyLookupCounter.get(cacheKey)
  if (
    lookupTracker &&
    lookupTracker.resetAt > now &&
    lookupTracker.count >= MAX_FAILED_LOOKUPS
  ) {
    return null
  }

  try {
    const key = await (
      db as unknown as {
        userApiKey: {
          findFirst: (args: unknown) => Promise<{
            rateLimitPerMin: number | null
          } | null>
        }
      }
    ).userApiKey.findFirst({
      where: {
        id: parsed.keyId,
        tokenPrefix: parsed.tokenPrefix,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date(now) } }],
      },
      select: { rateLimitPerMin: true },
    })

    const valid = Boolean(key)
    const limit = valid ? (key!.rateLimitPerMin ?? null) : null

    keyRateLimitCache.set(cacheKey, {
      valid,
      limit,
      expiresAt: now + CACHE_TTL_MS,
    })
    if (keyRateLimitCache.size > 2000) {
      const oldestKeys = Array.from(keyRateLimitCache.keys()).slice(0, 500)
      for (const k of oldestKeys) keyRateLimitCache.delete(k)
    }

    if (!valid) {
      const currentFail = failedKeyLookupCounter.get(cacheKey)
      if (currentFail && currentFail.resetAt > now) {
        currentFail.count += 1
      } else {
        failedKeyLookupCounter.set(cacheKey, {
          count: 1,
          resetAt: now + CACHE_TTL_MS,
        })
      }
      return null
    }

    return { keyId: parsed.keyId, rateLimitPerMin: limit }
  } catch (error) {
    logger.warn('[RateLimit] API key verification failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Mark a request with the verified key id before choose/quota callbacks run.
 * Unverified or malformed nwk_ tokens deliberately leave this unset so
 * resolvePrincipal falls back to the strict per-IP anonymous bucket.
 */
async function verifyRequestRateLimitKey(req: Request): Promise<void> {
  if (req.rateLimitApiKeyLookupDone) return
  req.rateLimitApiKeyLookupDone = true

  const auth = req.header('Authorization')
  if (!auth?.startsWith('Bearer ')) return
  const token = auth.slice('Bearer '.length).trim()
  if (!token.startsWith('nwk_')) return

  const verified = await verifyUserApiKeyForRateLimit(token)
  if (verified) {
    req.rateLimitApiKeyId = verified.keyId
  }
}

export async function getCachedApiKeyRateLimit(
  token: string
): Promise<number | null> {
  const verified = await verifyUserApiKeyForRateLimit(token)
  return verified?.rateLimitPerMin ?? null
}

export function buildRateLimiter(
  opts: BuildRateLimiterOptions
): TaggedRateLimiter {
  const usePrincipal = opts.keyByPrincipal !== false
  const skippedRequests = new WeakSet<Request>()

  /**
   * Per-API-key override. Kept as the `max` callback (not the key) so the
   * override is expressed as a quota on the key's own bucket.
   */
  const resolveMax = async (req: Request): Promise<number> => {
    const token = req.header('Authorization')?.replace(/^Bearer\s+/, '')
    if (!token?.startsWith('nwk_')) return opts.max
    const customLimit = await getCachedApiKeyRateLimit(token)
    return customLimit ?? opts.max
  }

  const limiter: RateLimitRequestHandler = rateLimit({
    windowMs: opts.windowMs,
    max: resolveMax,
    // #635 — shared Redis counter in multi-replica deployments; in-process
    // MemoryStore only under NODE_ENV=test (and when Redis is unconfigured).
    store: resolveRateLimitStore(opts.limiterType),
    ...(usePrincipal && {
      keyGenerator: async (req: Request) => {
        await verifyRequestRateLimitKey(req)
        return resolvePrincipal(req).key
      },
    }),
    standardHeaders: true,
    legacyHeaders: false,
    skip: opts.skip
      ? (req: Request) => {
          const skipped = opts.skip!(req)
          if (skipped) skippedRequests.add(req)
          return skipped
        }
      : undefined,
    message: {
      error: opts.message ?? 'Too many requests. Please try again later.',
    },
    handler: (req: any, res: any) =>
      handleRateLimitExceeded(req, res, {
        limiterType: opts.limiterType,
        windowMs: opts.windowMs,
        max: opts.max,
      }),
  })

  return tagLimiter((req: Request, res: Response, next: NextFunction): void => {
    limiter(req, res, () => {
      if (!skippedRequests.has(req)) {
        recordRateLimitRequest(
          getRouteGroup(req.path),
          opts.limiterType,
          resolvePrincipal(req).type,
          'allowed'
        )
      }
      applyPolicyHeader(req, res, { max: opts.max, windowMs: opts.windowMs })
      next()
    })
  }, opts.tier)
}

// ── Rate limiters ──────────────────────────────────────────────────────────

/**
 * Global rate limiter — applied to every route.
 * Defaults: 100 req / 15 min (env: RATE_LIMIT_MAX / RATE_LIMIT_WINDOW_MS).
 */
export const rateLimiter = buildRateLimiter({
  windowMs: config.security.rateLimit.windowMs,
  max: config.security.rateLimit.max,
  skip: skipUnlessLimited,
  limiterType: 'global',
  tier: 'global',
})

/**
 * Identity-tiered limiter (#473) — the one that separates anonymous traffic
 * from authenticated traffic.
 *
 * Expressed as a single limiter with a per-request quota rather than two
 * chained limiters. Chaining them would be a double-count: whichever guard
 * "skips" first, both would have to inspect the same identity, and getting the
 * order wrong silently halves every budget. One limiter, one bucket per
 * principal, one quota chosen by who the caller proved itself to be.
 *
 * Quotas (env: ANONYMOUS_RATE_LIMIT_*, AUTHENTICATED_RATE_LIMIT_*):
 *   anonymous   — per IP, strict. No proven identity, so the budget is there to
 *                 slow enumeration and scraping.
 *   authenticated — per user or per API key, generous. Charging a signed-in
 *                 user the anonymous budget would push normal traffic onto the
 *                 login endpoint.
 */
export const tieredRateLimiter = (() => {
  const { windowMs, max: anonymousMax } = config.security.anonymousRateLimit
  const { max: authenticatedMax } = config.security.authenticatedRateLimit
  const skippedRequests = new WeakSet<Request>()

  const limiter: RateLimitRequestHandler = rateLimit({
    windowMs,
    store: resolveRateLimitStore('tiered'),
    max: async (req: Request) => {
      // An API key's own allowance always wins over both defaults (#691: cached lookup).
      const token = req.header('Authorization')?.replace(/^Bearer\s+/, '')
      if (token?.startsWith('nwk_')) {
        const customLimit = await getCachedApiKeyRateLimit(token)
        if (customLimit) return customLimit
      }

      const principal = resolvePrincipal(req)
      return principal.type === 'anonymous' ? anonymousMax : authenticatedMax
    },
    keyGenerator: async (req: Request) => {
      await verifyRequestRateLimitKey(req)
      return resolvePrincipal(req).key
    },
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req: Request) => {
      const skipped = isTrusted(req)
      if (skipped) skippedRequests.add(req)
      return skipped
    },
    message: { error: 'Too many requests. Please try again later.' },
    handler: (req: any, res: any) =>
      handleRateLimitExceeded(req, res, {
        limiterType: 'tiered',
        windowMs,
        max: anonymousMax,
      }),
  })

  return tagLimiter((req: Request, res: Response, next: NextFunction): void => {
    limiter(req, res, () => {
      if (!skippedRequests.has(req)) {
        recordRateLimitRequest(
          getRouteGroup(req.path),
          'tiered',
          resolvePrincipal(req).type,
          'allowed'
        )
      }
      applyPolicyHeader(req, res, {
        max: anonymousMax,
        windowMs: config.security.anonymousRateLimit.windowMs,
      })
      next()
    })
  }, 'tiered')
})()

/**
 * Auth rate limiter — stricter, to resist credential stuffing & brute force.
 * Defaults: 20 req / 15 min (env: AUTH_RATE_LIMIT_MAX / AUTH_RATE_LIMIT_WINDOW_MS).
 *
 * IP-keyed on purpose (#473): credential stuffing is by definition made before
 * any identity is proven, so a per-user key would be meaningless here.
 */
export const authRateLimiter = buildRateLimiter({
  windowMs: config.security.authRateLimit.windowMs,
  max: config.security.authRateLimit.max,
  skip: isTrusted,
  limiterType: 'auth',
  keyByPrincipal: false,
  tier: 'auth',
  message: 'Too many authentication attempts. Please try again in 15 minutes.',
})

/**
 * Admin rate limiter — tightest limits for management/sensitive operations.
 * Defaults: 10 req / 15 min (env: ADMIN_RATE_LIMIT_MAX / ADMIN_RATE_LIMIT_WINDOW_MS).
 */
export const adminRateLimiter = buildRateLimiter({
  windowMs: config.security.adminRateLimit.windowMs,
  max: config.security.adminRateLimit.max,
  skip: isHealthProbe,
  limiterType: 'admin',
  tier: 'admin',
  message: 'Too many requests to the admin API. Please try again later.',
})

/**
 * Privacy-erasure limiter — irreversible operations, kept far below the
 * general admin budget. 5 req / 15 min per admin principal.
 */
export const erasureRateLimiter = buildRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  skip: isHealthProbe,
  limiterType: 'erasure',
  tier: 'erasure',
  message: 'Too many erasure operations. Please try again later.',
})

/**
 * Webhook rate limiter — applied to unauthenticated inbound webhooks.
 * Defaults: 30 req / 1 min (env: WEBHOOK_RATE_LIMIT_MAX / WEBHOOK_RATE_LIMIT_WINDOW_MS).
 */
export const webhookRateLimiter = buildRateLimiter({
  windowMs: config.security.webhookRateLimit.windowMs,
  max: config.security.webhookRateLimit.max,
  skip: isTrusted,
  limiterType: 'webhook',
  keyByPrincipal: false,
  tier: 'webhook',
  message: 'Too many webhook requests. Please try again later.',
})

/**
 * Sensitive-operation limiter (#473) — money movement and credential changes.
 * Defaults: 10 req / 15 min (env: SENSITIVE_RATE_LIMIT_MAX / SENSITIVE_RATE_LIMIT_WINDOW_MS).
 *
 * Applied per-endpoint *in addition to* the route's normal limiter, so a burst
 * of withdrawals is stopped without also throttling the balance reads the user
 * needs to make the decision.
 */
export const sensitiveRateLimiter = buildRateLimiter({
  windowMs: config.security.sensitiveRateLimit.windowMs,
  max: config.security.sensitiveRateLimit.max,
  skip: isTrusted,
  limiterType: 'sensitive',
  tier: 'sensitive',
  message:
    'Too many sensitive operations. Please wait before retrying this action.',
})

/**
 * Optimizer rate limiter (#322) — for the CPU-bound allocation-suggestion
 * endpoint. Defaults: 5 req / 1 min (env: OPTIMIZER_RATE_LIMIT_MAX /
 * OPTIMIZER_RATE_LIMIT_WINDOW_MS).
 *
 * Applied PER ENDPOINT rather than through the `apiRoutes` handlers array. The
 * table convention is right for a resource whose routes are uniformly costly,
 * but /portfolio is mostly cheap reads that must not inherit a 5/min budget
 * because one POST on the same router is expensive. This is not the
 * double-application the warning in src/routes/admin.ts guards against — no
 * table-level limiter is applied to this route.
 */
export const optimizerRateLimiter = buildRateLimiter({
  windowMs: config.security.optimizerRateLimit.windowMs,
  max: config.security.optimizerRateLimit.max,
  skip: isTrusted,
  limiterType: 'optimizer',
  tier: 'optimizer',
  message:
    'Too many optimization requests. Portfolio optimization is compute-intensive; please try again shortly.',
})

/**
 * Strategy simulate rate limiter (#344) — for the CPU-bound what-if historical
 * replay. Defaults: 6 req / 1 min (env: SIMULATE_RATE_LIMIT_MAX /
 * SIMULATE_RATE_LIMIT_WINDOW_MS). Applied per-endpoint on the simulate route
 * only, mirroring the optimizer limiter's reasoning — the marketplace reads on
 * the same router must not inherit a tight budget.
 */
export const simulateRateLimiter = buildRateLimiter({
  windowMs: config.security.simulateRateLimit.windowMs,
  max: config.security.simulateRateLimit.max,
  skip: isTrusted,
  limiterType: 'simulate',
  tier: 'simulate',
  message:
    'Too many simulation requests. Historical replay is compute-intensive; please try again shortly.',
})

/**
 * Internal / agent rate limiter — higher throughput for service-to-service calls.
 */
export const internalRateLimiter = buildRateLimiter({
  windowMs: config.security.internalRateLimit.windowMs,
  max: config.security.internalRateLimit.max,
  skip: isTrusted,
  limiterType: 'internal',
  keyByPrincipal: false,
  tier: 'internal',
  message: 'Too many requests from this service. Please slow down.',
})
