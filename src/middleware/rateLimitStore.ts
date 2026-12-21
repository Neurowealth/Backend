/**
 * Shared (cross-replica) hit counter for express-rate-limit (#635).
 *
 * The default MemoryStore counts per process, so n replicas behind a load
 * balancer enforce n x the documented budget. This store keeps the counter in
 * the same Redis the cache/event-bridge already use, so every replica draws
 * on one number. NODE_ENV=test keeps the in-process store: unit tests assert
 * header behaviour and must not need Redis.
 *
 * # Deployment requirement
 * REDIS_URL **must** be set in every production / staging environment.
 * Without it, each pod enforces the rate limit independently; in a
 * multi-replica deployment this multiplies the effective budget by the replica
 * count. `rateLimitStoreDegraded` (Prometheus gauge) is set to 1 whenever the
 * store falls back to in-memory, so an alert can fire immediately.
 *
 * Routes classified as "critical" (money-movement and auth) can opt-in to
 * fail-closed behaviour by passing `failClosedIfDegraded: true` to
 * `resolveRateLimitStore`. When the store is degraded those routes receive a
 * 503 instead of a weakened per-pod limit.
 */
import type {
  ClientRateLimitInfo,
  IncrementResponse,
  Options,
  Store,
} from 'express-rate-limit'
import { getRedisClient } from '../config/redis'
import { logger } from '../utils/logger'
import client from 'prom-client'

// ── Observability ────────────────────────────────────────────────────────────

/**
 * Prometheus gauge: 1 when the rate-limit store is degraded (using per-pod
 * in-memory counters instead of the shared Redis store), 0 when healthy.
 * Alert on `rate_limit_store_degraded == 1` in production.
 */
export const rateLimitStoreDegraded = new client.Gauge({
  name: 'rate_limit_store_degraded',
  help: 'Set to 1 when the distributed rate-limit store is unavailable and counters are per-pod. Alert in multi-replica deployments.',
})

/** Runtime flag mirroring the gauge — readable by health endpoints. */
let _storeDegraded = false

export function isRateLimitStoreDegraded(): boolean {
  return _storeDegraded
}

function markDegraded(limiterType: string): void {
  _storeDegraded = true
  rateLimitStoreDegraded.set(1)
  logger.warn(
    '[rate-limit] REDIS_URL not set — counters are per-pod; multi-replica deployments will exceed documented limits. ' +
      'Set REDIS_URL to restore distributed enforcement.',
    { limiterType }
  )
}

function markHealthy(): void {
  _storeDegraded = false
  rateLimitStoreDegraded.set(0)
}

// ── Store implementation ─────────────────────────────────────────────────────

type RedisLike = {
  incr(key: string): Promise<number>
  pttl(key: string): Promise<number>
  pexpire(key: string, ms: number): Promise<number>
  del(key: string): Promise<number>
}

export class RedisRateLimitStore implements Store {
  prefix: string
  localKeys = false

  private windowMs = 60_000
  private readonly clientOverride?: RedisLike

  constructor(prefix = 'rl:', clientOverride?: RedisLike) {
    this.prefix = prefix
    this.clientOverride = clientOverride
  }

  init(options: Options): void {
    this.windowMs = options.windowMs
  }

  private client(): RedisLike | null {
    return (this.clientOverride ?? getRedisClient()) as RedisLike | null
  }

  async increment(key: string): Promise<IncrementResponse> {
    const client = this.client()
    if (!client) {
      throw new Error('Redis unavailable for rate-limit store')
    }
    const redisKey = this.prefix + key
    const totalHits = await client.incr(redisKey)
    if (totalHits === 1) {
      await client.pexpire(redisKey, this.windowMs)
    }
    const pttl = await client.pttl(redisKey)
    return {
      totalHits,
      resetTime: new Date(Date.now() + (pttl > 0 ? pttl : this.windowMs)),
    }
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const client = this.client()
    if (!client) return undefined
    const redisKey = this.prefix + key
    const pttl = await client.pttl(redisKey)
    if (pttl < 0) return undefined
    return {
      totalHits: 0,
      resetTime: new Date(Date.now() + pttl),
    }
  }

  async decrement(): Promise<void> {
    // express-rate-limit only calls this to correct double-counting; the
    // increment above is the source of truth and is not rolled back.
  }

  async resetKey(key: string): Promise<void> {
    const client = this.client()
    if (!client) return
    await client.del(this.prefix + key)
  }
}

// ── Store factory ────────────────────────────────────────────────────────────

/**
 * Store used by every limiter.
 *
 * @param limiterType - Logical name used as the Redis key prefix and in logs.
 * @param failClosedIfDegraded - When true and Redis is unavailable the factory
 *   returns a **FailClosedStore** that rejects every request with 503. Use for
 *   money-movement and auth routes where weakened per-pod enforcement is worse
 *   than a brief outage. Defaults to false (fall back to in-memory).
 */
export function resolveRateLimitStore(
  limiterType: string,
  { failClosedIfDegraded = false }: { failClosedIfDegraded?: boolean } = {}
): Store | undefined {
  if (process.env.NODE_ENV === 'test') return undefined

  if (!getRedisClient()) {
    markDegraded(limiterType)
    if (failClosedIfDegraded) {
      logger.error(
        '[rate-limit] Redis unavailable on a critical route — failing closed to prevent per-pod bypass',
        { limiterType }
      )
      return new FailClosedStore()
    }
    return undefined // fall back to express-rate-limit in-process MemoryStore
  }

  markHealthy()
  return new RedisRateLimitStore(`rl:${limiterType}:`)
}

/**
 * A Store that rejects every request by reporting an extremely high hit count.
 * Used on critical routes when Redis is unavailable and fail-closed is enabled.
 */
class FailClosedStore implements Store {
  localKeys = false

  init(_options: Options): void {}

  async increment(_key: string): Promise<IncrementResponse> {
    // Return a hit count so high that express-rate-limit always fires the
    // onLimitReached / handler (max is typically ≤ a few thousand).
    return {
      totalHits: Number.MAX_SAFE_INTEGER,
      resetTime: new Date(Date.now() + 60_000),
    }
  }

  async get(_key: string): Promise<ClientRateLimitInfo | undefined> {
    return {
      totalHits: Number.MAX_SAFE_INTEGER,
      resetTime: new Date(Date.now() + 60_000),
    }
  }

  async decrement(_key: string): Promise<void> {}
  async resetKey(_key: string): Promise<void> {}
  async resetAll(): Promise<void> {}
}
