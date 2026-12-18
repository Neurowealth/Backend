import db from '../db'
import { createCustodialWallet, getWalletByUserId } from '../stellar/wallet'
import {
  getGoalForUser,
  computeGoalProgress,
  GoalProgress,
} from '../goals/service'
import { getRedisClient } from '../config/redis'
import { logger } from '../utils/logger'
import { randomInt, randomUUID } from '../utils/rng'
import { emitSecurityAuditEvent } from '../utils/security-audit'
import {
  RedisLockAcquisitionError,
  evalSharedScript,
  getSharedJson,
  setSharedJson,
  withRedisLock,
} from '../utils/sharedState'

/**
 * A WhatsApp user, identified by phone number, with a custodial wallet
 * and an optional pending one-time password (OTP) for verification.
 */
export type WhatsAppUser = {
  id: string
  phone: string // Normalized phone number (no "whatsapp:" prefix)
  verified: boolean // True once the user has completed OTP verification
  walletAddress: string // Public key of the user's custodial Stellar wallet
  balance: number // In-memory balance tracked for this user
  // Pending OTP, present only between generateOtp() and a successful/expired/invalidated verifyOtp()
  otp?: {
    code: string
    expiresAt: number // Unix timestamp in milliseconds
    attempts: number // Number of failed verification attempts for this OTP
  }
}

/**
 * Aggregated yield stats across all of a user's active positions.
 */
export type PortfolioYieldSummary = {
  totalBalance: number // Sum of current value across active positions
  totalEarnings: number // Lifetime yield earned across active positions
  periodEarnings: number // Yield earned over the last 30 days
  averageApy: number // Average APY (from snapshots, or latest protocol rates as fallback)
}

/** Local mirror used by synchronous read accessors and no-Redis environments. */
const userStore = new Map<string, WhatsAppUser>()

// How long an OTP stays valid after it is generated
export const WHATSAPP_OTP_TTL_MS = 1000 * 60 * 5 // 5 minutes
export const WHATSAPP_OTP_MAX_ATTEMPTS = 5
export const WHATSAPP_OTP_LOCKOUT_BASE_MS = 1000 * 30 // 30 seconds initial backoff
export const WHATSAPP_OTP_LOCKOUT_MAX_MS = 1000 * 60 * 15 // 15 minutes max backoff
const OTP_SWEEP_INTERVAL_MS = 60 * 1000

const USER_REDIS_PREFIX = 'whatsapp:user:'
const OTP_REDIS_PREFIX = 'whatsapp:otp:'
const OTP_BACKOFF_REDIS_PREFIX = 'whatsapp:otp-backoff:'
const USER_LOCK_PREFIX = 'whatsapp:user-lock:'

type OtpBackoffState = {
  consecutiveLockouts: number
  lockedUntil: number
}

const otpBackoffStore = new Map<string, OtpBackoffState>()

const pendingCreations = new Map<string, Promise<WhatsAppUser>>()

const VERIFY_OTP_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, record = pcall(cjson.decode, raw)
if not ok or type(record) ~= 'table' then
  redis.call('DEL', KEYS[1])
  return 0
end
local expiresAt = tonumber(record.expiresAt) or 0
if expiresAt < tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1])
  return -1
end
if record.code ~= ARGV[2] then
  local maxAttempts = tonumber(ARGV[3]) or 5
  local attempts = (tonumber(record.attempts) or 0) + 1
  if attempts >= maxAttempts then
    redis.call('DEL', KEYS[1])
    return -2
  end
  record.attempts = attempts
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl and ttl > 0 then
    redis.call('SET', KEYS[1], cjson.encode(record), 'PX', ttl)
  else
    redis.call('SET', KEYS[1], cjson.encode(record))
  end
  return 0
end
redis.call('DEL', KEYS[1])
return 1
`

function redisUserKey(phone: string): string {
  return `${USER_REDIS_PREFIX}${phone}`
}

function redisOtpKey(phone: string): string {
  return `${OTP_REDIS_PREFIX}${phone}`
}

function redisOtpBackoffKey(phone: string): string {
  return `${OTP_BACKOFF_REDIS_PREFIX}${phone}`
}

async function loadOtpBackoff(
  normalizedPhone: string
): Promise<OtpBackoffState | null> {
  const local = otpBackoffStore.get(normalizedPhone) ?? null
  const redis = getRedisClient()
  if (!redis) return local

  try {
    const remote = await getSharedJson<OtpBackoffState>(
      redis,
      redisOtpBackoffKey(normalizedPhone)
    )
    if (remote) {
      otpBackoffStore.set(normalizedPhone, remote)
      return remote
    }
    return local
  } catch (error) {
    logger.warn('[WhatsApp] Failed to load OTP backoff from shared state', {
      phone: normalizedPhone,
      error: error instanceof Error ? error.message : String(error),
    })
    return local
  }
}

async function recordOtpLockout(
  normalizedPhone: string,
  now: number
): Promise<void> {
  const prev = await loadOtpBackoff(normalizedPhone)
  const consecutiveLockouts = (prev?.consecutiveLockouts ?? 0) + 1
  const delayMs = Math.min(
    WHATSAPP_OTP_LOCKOUT_BASE_MS * Math.pow(2, consecutiveLockouts - 1),
    WHATSAPP_OTP_LOCKOUT_MAX_MS
  )
  const nextState: OtpBackoffState = {
    consecutiveLockouts,
    lockedUntil: now + delayMs,
  }
  otpBackoffStore.set(normalizedPhone, nextState)

  const redis = getRedisClient()
  if (!redis) return

  try {
    await setSharedJson(
      redis,
      redisOtpBackoffKey(normalizedPhone),
      nextState,
      WHATSAPP_OTP_LOCKOUT_MAX_MS
    )
  } catch (error) {
    logger.warn('[WhatsApp] Failed to persist OTP backoff to shared state', {
      phone: normalizedPhone,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function clearOtpBackoff(normalizedPhone: string): Promise<void> {
  otpBackoffStore.delete(normalizedPhone)
  const redis = getRedisClient()
  if (!redis) return

  try {
    await redis.del(redisOtpBackoffKey(normalizedPhone))
  } catch (error) {
    logger.warn('[WhatsApp] Failed to clear OTP backoff from shared state', {
      phone: normalizedPhone,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function serializeUser(user: WhatsAppUser): Omit<WhatsAppUser, 'otp'> {
  const { otp: _otp, ...rest } = user
  return rest
}

async function loadWhatsAppUser(
  normalizedPhone: string
): Promise<WhatsAppUser | null> {
  const local = userStore.get(normalizedPhone) ?? null
  const redis = getRedisClient()
  if (!redis) return local

  try {
    const remote = await getSharedJson<Omit<WhatsAppUser, 'otp'>>(
      redis,
      redisUserKey(normalizedPhone)
    )
    if (remote) {
      const user: WhatsAppUser = { ...remote }
      userStore.set(normalizedPhone, user)
      return user
    }
    return local
  } catch (error) {
    logger.warn('[WhatsApp] Failed to load user from shared state', {
      phone: normalizedPhone,
      error: error instanceof Error ? error.message : String(error),
    })
    return local
  }
}

async function persistWhatsAppUser(user: WhatsAppUser): Promise<void> {
  userStore.set(user.phone, user)
  const redis = getRedisClient()
  if (!redis) return

  try {
    await setSharedJson(redis, redisUserKey(user.phone), serializeUser(user))
  } catch (error) {
    logger.warn('[WhatsApp] Failed to persist user to shared state', {
      phone: user.phone,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Sweep expired in-memory OTPs; Redis keys expire automatically. */
export function cleanupExpiredWhatsAppOtps(now: number = Date.now()): number {
  let removed = 0
  for (const [phone, user] of userStore) {
    if (user.otp && user.otp.expiresAt <= now) {
      delete user.otp
      userStore.set(phone, user)
      removed++
    }
  }
  for (const [phone, backoff] of otpBackoffStore) {
    if (backoff.lockedUntil + WHATSAPP_OTP_LOCKOUT_MAX_MS <= now) {
      otpBackoffStore.delete(phone)
    }
  }
  return removed
}

const otpCleanupTimer = setInterval(
  () => cleanupExpiredWhatsAppOtps(),
  OTP_SWEEP_INTERVAL_MS
)
otpCleanupTimer.unref?.()

/**
 * Normalize WhatsApp phone identifiers (e.g. whatsapp:+1234567890) into a stable key.
 * Strips the "whatsapp:" prefix (case-insensitive) and surrounding whitespace.
 */
export function normalizePhone(phone: string): string {
  return phone.replace(/^whatsapp:/i, '').trim()
}

/**
 * Look up a user by phone number. Returns null if no such user exists.
 */
export function getUserByPhone(phone: string): WhatsAppUser | null {
  const normalized = normalizePhone(phone)
  return userStore.get(normalized) ?? null
}

async function createWhatsAppUserWithLock(
  normalizedPhone: string
): Promise<WhatsAppUser> {
  const create = async (): Promise<WhatsAppUser> => {
    // Double-check after acquiring the lock: another pod/request may have
    // completed creation while we were waiting.
    const existing = await loadWhatsAppUser(normalizedPhone)
    if (existing) return existing

    // New user: generate an ID and provision a custodial wallet tied to it
    const userId = randomUUID()
    const wallet = await createCustodialWallet(userId)

    // New users start unverified with a zero balance
    const newUser: WhatsAppUser = {
      id: userId,
      phone: normalizedPhone,
      verified: false,
      walletAddress: wallet.publicKey,
      balance: 0,
    }

    await persistWhatsAppUser(newUser)
    return newUser
  }

  const redis = getRedisClient()
  if (!redis) return create()

  try {
    return await withRedisLock(
      redis,
      `${USER_LOCK_PREFIX}${normalizedPhone}`,
      30_000,
      create
    )
  } catch (error) {
    if (error instanceof RedisLockAcquisitionError && !error.timedOut) {
      logger.warn('[WhatsApp] Redis lock unavailable, creating user locally', {
        phone: normalizedPhone,
        error: error.message,
      })
      return create()
    }
    throw error
  }
}

/**
 * Return the existing user for this phone number, or create a new one
 * (with a fresh custodial wallet) if none exists yet.
 */
export async function createOrGetUser(phone: string): Promise<WhatsAppUser> {
  const normalized = normalizePhone(phone)

  // Return the existing user so we never create a second wallet for the same phone
  const existing = await loadWhatsAppUser(normalized)
  if (existing) {
    return existing
  }

  const inFlight = pendingCreations.get(normalized)
  if (inFlight) return inFlight

  const promise = createWhatsAppUserWithLock(normalized)
  pendingCreations.set(normalized, promise)
  try {
    return await promise
  } finally {
    if (pendingCreations.get(normalized) === promise) {
      pendingCreations.delete(normalized)
    }
  }
}

/**
 * Generate a 6-digit OTP for the user and store it with an expiry time.
 * Throws if the user does not exist. Overwrites any previous pending OTP.
 */
export async function generateOtp(phone: string): Promise<string> {
  const normalized = normalizePhone(phone)
  const user = await loadWhatsAppUser(normalized)
  if (!user) {
    emitSecurityAuditEvent('whatsapp', 'otp_generate', 'failure', {
      phone: normalized,
      reason: 'user_not_found',
    })
    throw new Error('User not found')
  }

  // Random integer in the range 100000-999999, so it is always exactly 6 digits
  const code = randomInt(100000, 1000000).toString()
  const expiresAt = Date.now() + WHATSAPP_OTP_TTL_MS
  user.otp = { code, expiresAt, attempts: 0 }
  userStore.set(user.phone, user)

  const redis = getRedisClient()
  if (redis) {
    try {
      await setSharedJson(
        redis,
        redisOtpKey(normalized),
        { code, expiresAt, attempts: 0 },
        WHATSAPP_OTP_TTL_MS
      )
    } catch (error) {
      logger.warn('[WhatsApp] Failed to store OTP in shared state', {
        phone: normalized,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  emitSecurityAuditEvent('whatsapp', 'otp_generate', 'success', {
    phone: normalized,
  })
  return code
}

/**
 * Check a submitted OTP against the stored one.
 * Returns true (and marks the user verified) only if the code matches, has not expired,
 * and the phone is not in a lockout/backoff window.
 * Failed attempts increment a counter and invalidate the OTP once WHATSAPP_OTP_MAX_ATTEMPTS
 * is reached, applying per-phone exponential backoff. All failure paths return generic false.
 */
export async function verifyOtp(phone: string, code: string): Promise<boolean> {
  const normalized = normalizePhone(phone)
  const now = Date.now()

  // Enforce per-phone lockout/backoff window before checking any code
  const backoff = await loadOtpBackoff(normalized)
  if (backoff && now < backoff.lockedUntil) {
    emitSecurityAuditEvent('whatsapp', 'otp_verify', 'lockout', {
      phone: normalized,
      reason: 'backoff_active',
    })
    return false
  }

  const redis = getRedisClient()

  if (redis) {
    try {
      // Lua script compares, tracks attempts, and consumes the OTP atomically so
      // concurrent verification attempts across pods cannot bypass attempt limits.
      const result = await evalSharedScript<number>(
        redis,
        VERIFY_OTP_SCRIPT,
        [redisOtpKey(normalized)],
        [now, code, WHATSAPP_OTP_MAX_ATTEMPTS]
      )

      if (result === 1) {
        const user =
          (await loadWhatsAppUser(normalized)) ??
          userStore.get(normalized) ??
          null
        if (!user) return false
        user.verified = true
        delete user.otp
        await clearOtpBackoff(normalized)
        await persistWhatsAppUser(user)
        emitSecurityAuditEvent('whatsapp', 'otp_verify', 'success', {
          phone: normalized,
        })
        return true
      }

      if (result === -2) {
        const local = userStore.get(normalized)
        if (local?.otp) {
          delete local.otp
          userStore.set(normalized, local)
        }
        await recordOtpLockout(normalized, now)
        emitSecurityAuditEvent('whatsapp', 'otp_verify', 'lockout', {
          phone: normalized,
          reason: 'attempt_limit',
        })
        return false
      }

      if (result === -1) {
        const local = userStore.get(normalized)
        if (local?.otp) {
          delete local.otp
          userStore.set(normalized, local)
        }
      }
      emitSecurityAuditEvent('whatsapp', 'otp_verify', 'failure', {
        phone: normalized,
        reason: result === -1 ? 'expired' : 'invalid',
      })
      return false
    } catch (error) {
      logger.warn('[WhatsApp] Failed to verify OTP in shared state', {
        phone: normalized,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const user = userStore.get(normalized)
  // Fail if the user is unknown or never requested an OTP
  if (!user || !user.otp) {
    emitSecurityAuditEvent('whatsapp', 'otp_verify', 'failure', {
      phone: normalized,
      reason: 'otp_not_found',
    })
    return false
  }

  // Expired: discard the OTP so it cannot be reused, and reject
  if (now > user.otp.expiresAt) {
    delete user.otp
    userStore.set(user.phone, user)
    emitSecurityAuditEvent('whatsapp', 'otp_verify', 'failure', {
      phone: normalized,
      reason: 'expired',
    })
    return false
  }

  // Wrong code: increment attempts; invalidate and apply per-phone backoff once threshold is hit
  if (user.otp.code !== code) {
    user.otp.attempts = (user.otp.attempts ?? 0) + 1
    if (user.otp.attempts >= WHATSAPP_OTP_MAX_ATTEMPTS) {
      delete user.otp
      userStore.set(user.phone, user)
      await recordOtpLockout(normalized, now)
      emitSecurityAuditEvent('whatsapp', 'otp_verify', 'lockout', {
        phone: normalized,
        reason: 'attempt_limit',
      })
    } else {
      userStore.set(user.phone, user)
      emitSecurityAuditEvent('whatsapp', 'otp_verify', 'failure', {
        phone: normalized,
        reason: 'invalid',
      })
    }
    return false
  }

  // Correct and in time: mark verified, consume the OTP (single use), and clear backoff
  user.verified = true
  delete user.otp
  userStore.set(user.phone, user)
  await clearOtpBackoff(normalized)
  if (redis) {
    void persistWhatsAppUser(user)
  }
  emitSecurityAuditEvent('whatsapp', 'otp_verify', 'success', {
    phone: normalized,
  })
  return true
}

/**
 * Get the user's public wallet address, or null if the user does not exist.
 */
export function getUserWalletAddress(phone: string): string | null {
  const user = getUserByPhone(phone)
  if (!user) return null
  return user.walletAddress
}

/**
 * Get the user's in-memory balance, or null if the user does not exist.
 */
export function getBalance(phone: string): number | null {
  const user = getUserByPhone(phone)
  return user ? user.balance : null
}

/**
 * Build a yield summary for the user's active positions.
 *
 * - Returns null if the user is unknown.
 * - Returns zeroed earnings (with the in-memory balance) if the user has no DB
 *   record or no active positions.
 * - Period earnings cover the last 30 days. Average APY comes from yield
 *   snapshots in that window, falling back to the latest protocol supply rates
 *   when no snapshots exist.
 */
export async function getPortfolioYieldSummary(
  phone: string
): Promise<PortfolioYieldSummary | null> {
  const user = getUserByPhone(phone)
  if (!user) {
    return null
  }

  // Map the wallet address to the database user record
  const dbUser = await db.user.findUnique({
    where: { walletAddress: user.walletAddress },
    select: { id: true },
  })

  // No DB record yet: nothing has been earned, so report only the in-memory balance
  if (!dbUser) {
    return {
      totalBalance: user.balance,
      totalEarnings: 0,
      periodEarnings: 0,
      averageApy: 0,
    }
  }

  // Fetch only active positions, with the fields needed for totals and rate lookups
  const positions = await db.position.findMany({
    where: { userId: dbUser.id, status: 'ACTIVE' },
    select: {
      id: true,
      currentValue: true,
      yieldEarned: true,
      protocolName: true,
      assetSymbol: true,
    },
  })

  // No active positions: same zeroed summary as above
  if (positions.length === 0) {
    return {
      totalBalance: user.balance,
      totalEarnings: 0,
      periodEarnings: 0,
      averageApy: 0,
    }
  }

  // Reporting window: the last 30 days
  const fromDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  const positionIds = positions.map((position) => position.id)

  // Run both queries in parallel since they are independent:
  //  - yield snapshots for these positions within the window
  //  - protocol rates for each (protocol, asset) pair, newest first
  const [snapshots, protocolRates] = await Promise.all([
    db.yieldSnapshot.findMany({
      where: {
        positionId: { in: positionIds },
        snapshotAt: { gte: fromDate },
      },
      select: {
        yieldAmount: true,
        apy: true,
      },
    }),
    db.protocolRate.findMany({
      where: {
        OR: positions.map((position) => ({
          protocolName: position.protocolName,
          assetSymbol: position.assetSymbol,
        })),
      },
      orderBy: { fetchedAt: 'desc' },
      select: {
        protocolName: true,
        assetSymbol: true,
        supplyApy: true,
      },
    }),
  ])

  // Totals across active positions (Number() converts DB decimal types)
  const totalBalance = positions.reduce(
    (sum, position) => sum + Number(position.currentValue),
    0
  )
  const totalEarnings = positions.reduce(
    (sum, position) => sum + Number(position.yieldEarned),
    0
  )
  // Yield earned within the 30-day window
  const periodEarnings = snapshots.reduce(
    (sum, snapshot) => sum + Number(snapshot.yieldAmount),
    0
  )

  let averageApy = 0
  if (snapshots.length > 0) {
    // Preferred source: simple mean of APY across recent snapshots
    averageApy =
      snapshots.reduce((sum, snapshot) => sum + Number(snapshot.apy), 0) /
      snapshots.length
  } else {
    // Fallback: use the most recent supply APY for each (protocol, asset) pair.
    // Rates are sorted newest first, so the first one seen per pair is the latest.
    const latestRatesByPair = new Map<string, number>()
    for (const rate of protocolRates) {
      const key = `${rate.protocolName}:${rate.assetSymbol}`
      if (!latestRatesByPair.has(key)) {
        latestRatesByPair.set(key, Number(rate.supplyApy))
      }
    }

    // Simple mean across pairs (not weighted by position size)
    if (latestRatesByPair.size > 0) {
      const apyValues = Array.from(latestRatesByPair.values())
      averageApy =
        apyValues.reduce((sum, apy) => sum + apy, 0) / apyValues.length
    }
  }

  return {
    totalBalance,
    totalEarnings,
    periodEarnings,
    averageApy,
  }
}

/**
 * Savings goal progress (#281) for a WhatsApp user, resolved from their
 * custodial wallet address the same way getPortfolioYieldSummary is.
 * Returns null when the user has no DB record yet or no goal at all.
 */
export async function getGoalStatus(
  phone: string
): Promise<GoalProgress | null> {
  const user = getUserByPhone(phone)
  if (!user) {
    return null
  }

  const dbUser = await db.user.findUnique({
    where: { walletAddress: user.walletAddress },
    select: { id: true },
  })
  if (!dbUser) {
    return null
  }

  const goal = await getGoalForUser(dbUser.id)
  if (!goal) {
    return null
  }

  return computeGoalProgress(goal.id)
}

export function incrementBalance(phone: string, amount: number): number {
  const user = getUserByPhone(phone)
  if (!user) {
    throw new Error('User not found')
  }
  user.balance = Math.max(0, user.balance + amount)
  userStore.set(user.phone, user)
  if (getRedisClient()) {
    void persistWhatsAppUser(user)
  }
  return user.balance
}

/**
 * Subtract from the user's balance and return the new value.
 * Throws if the user does not exist. The balance is floored at 0, so
 * overdrawing silently clamps instead of failing.
 */
export function decrementBalance(phone: string, amount: number): number {
  const user = getUserByPhone(phone)
  if (!user) {
    throw new Error('User not found')
  }
  user.balance = Math.max(0, user.balance - amount)
  userStore.set(user.phone, user)
  if (getRedisClient()) {
    void persistWhatsAppUser(user)
  }
  return user.balance
}

// --- Test helpers ---

/**
 * Test-only accessor for a user record (e.g. to read the pending OTP).
 */
export function getUserForTests(phone: string): WhatsAppUser | null {
  return getUserByPhone(phone)
}

/**
 * Test-only reset: wipes the in-memory user store between tests.
 */
export function clearUsersForTests(): void {
  userStore.clear()
  otpBackoffStore.clear()
  pendingCreations.clear()
}

/**
 * Confirm the user's wallet can be loaded and decrypted from the wallet store.
 * Throws if the user does not exist.
 */
export async function ensureWalletDecrypted(phone: string) {
  const user = getUserByPhone(phone)
  if (!user) throw new Error('User not found')

  // Read from wallet store to ensure decryption works.
  // This is used in tests to ensure secret keys are not stored in plaintext.
  await getWalletByUserId(user.id)
}
