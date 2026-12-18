import { getRedisClient } from '../config/redis'
import { logger } from '../utils/logger'
import { getSharedJson, setSharedJson } from '../utils/sharedState'

export interface TotpChallenge {
  challengeToken: string
  expiresAt: Date
  userId: string
  stellarPubKey: string
  referralCode?: string | null
}

export interface TotpAttemptRecord {
  failedAttempts: number
  lockedUntil?: Date
}

const MAX_FAILED_ATTEMPTS = 5
const LOCKOUT_MS = 15 * 60 * 1000
const USED_STEP_TTL_MS = 10 * 60 * 1000

const challenges = new Map<string, TotpChallenge>()
const attempts = new Map<string, TotpAttemptRecord>()
const usedSteps = new Map<string, number>()

const CHALLENGE_PREFIX = 'totp:challenge:'
const ATTEMPT_PREFIX = 'totp:attempt:'
const USED_STEP_PREFIX = 'totp:used-step:'

function challengeKey(token: string): string {
  return `${CHALLENGE_PREFIX}${token}`
}

function attemptKey(userId: string): string {
  return `${ATTEMPT_PREFIX}${userId}`
}

function usedStepKey(userId: string, step: number): string {
  return `${USED_STEP_PREFIX}${userId}:${step}`
}

type SerializedTotpChallenge = Omit<TotpChallenge, 'expiresAt'> & {
  expiresAt: Date | string
}

type SerializedTotpAttemptRecord = Omit<TotpAttemptRecord, 'lockedUntil'> & {
  lockedUntil?: Date | string
}

function normalizeChallenge(raw: SerializedTotpChallenge): TotpChallenge {
  return {
    ...raw,
    expiresAt:
      raw.expiresAt instanceof Date ? raw.expiresAt : new Date(raw.expiresAt),
  }
}

function normalizeAttempt(raw: SerializedTotpAttemptRecord): TotpAttemptRecord {
  return {
    ...raw,
    lockedUntil:
      raw.lockedUntil instanceof Date
        ? raw.lockedUntil
        : raw.lockedUntil
          ? new Date(raw.lockedUntil)
          : undefined,
  }
}

export async function storeChallenge(challenge: TotpChallenge): Promise<void> {
  challenges.set(challenge.challengeToken, challenge)
  const redis = getRedisClient()
  if (!redis) return

  try {
    await setSharedJson(
      redis,
      challengeKey(challenge.challengeToken),
      challenge,
      Math.max(1, challenge.expiresAt.getTime() - Date.now())
    )
  } catch (error) {
    logger.warn('[TOTP] Failed to persist challenge', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function getChallenge(
  challengeToken: string
): Promise<TotpChallenge | null> {
  const redis = getRedisClient()
  if (redis) {
    try {
      const remote = await getSharedJson<SerializedTotpChallenge>(
        redis,
        challengeKey(challengeToken)
      )
      if (remote) {
        const challenge = normalizeChallenge(remote)
        challenges.set(challengeToken, challenge)
        return challenge
      }
    } catch (error) {
      logger.warn('[TOTP] Failed to load challenge', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const local = challenges.get(challengeToken) ?? null
  if (local && local.expiresAt <= new Date()) {
    challenges.delete(challengeToken)
    return null
  }
  return local
}

export async function deleteChallenge(challengeToken: string): Promise<void> {
  challenges.delete(challengeToken)
  const redis = getRedisClient()
  if (!redis) return

  try {
    await redis.del(challengeKey(challengeToken))
  } catch (error) {
    logger.warn('[TOTP] Failed to delete challenge', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function getAttemptRecord(
  userId: string
): Promise<TotpAttemptRecord> {
  const redis = getRedisClient()
  if (redis) {
    try {
      const remote = await getSharedJson<SerializedTotpAttemptRecord>(
        redis,
        attemptKey(userId)
      )
      if (remote) {
        const record = normalizeAttempt(remote)
        attempts.set(userId, record)
        return record
      }
    } catch (error) {
      logger.warn('[TOTP] Failed to load attempt record', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return attempts.get(userId) ?? { failedAttempts: 0 }
}

export async function recordFailedAttempt(userId: string): Promise<void> {
  const current = await getAttemptRecord(userId)
  const failedAttempts = current.failedAttempts + 1
  const record: TotpAttemptRecord = {
    failedAttempts,
    lockedUntil:
      failedAttempts >= MAX_FAILED_ATTEMPTS
        ? new Date(Date.now() + LOCKOUT_MS)
        : current.lockedUntil,
  }
  attempts.set(userId, record)

  const redis = getRedisClient()
  if (!redis) return

  try {
    await setSharedJson(redis, attemptKey(userId), record, LOCKOUT_MS)
  } catch (error) {
    logger.warn('[TOTP] Failed to persist attempt record', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function clearAttemptRecord(
  userId: string,
  step: number
): Promise<void> {
  attempts.delete(userId)
  usedSteps.set(`${userId}:${step}`, step)

  const redis = getRedisClient()
  if (!redis) return

  try {
    await redis.del(attemptKey(userId))
    await setSharedJson(
      redis,
      usedStepKey(userId, step),
      { step },
      USED_STEP_TTL_MS
    )
  } catch (error) {
    logger.warn('[TOTP] Failed to clear attempt record', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function unlockTotpCredential(userId: string): Promise<void> {
  attempts.delete(userId)
  const redis = getRedisClient()
  if (!redis) return

  try {
    await redis.del(attemptKey(userId))
  } catch (error) {
    logger.warn('[TOTP] Failed to unlock credential', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function isStepAlreadyUsed(
  userId: string,
  step: number
): Promise<boolean> {
  const memoryKey = `${userId}:${step}`
  if (usedSteps.has(memoryKey)) return true

  const redis = getRedisClient()
  if (!redis) return false

  try {
    const existing = await getSharedJson<{ step: number }>(
      redis,
      usedStepKey(userId, step)
    )
    if (existing) {
      usedSteps.set(memoryKey, step)
      return true
    }
  } catch (error) {
    logger.warn('[TOTP] Failed to check used step', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return false
}

export function startMemoryCleanup(): void {
  const timer = setInterval(() => {
    const now = Date.now()
    for (const [token, challenge] of challenges) {
      if (challenge.expiresAt.getTime() <= now) challenges.delete(token)
    }
    for (const [userId, record] of attempts) {
      if (record.lockedUntil && record.lockedUntil.getTime() <= now) {
        attempts.delete(userId)
      }
    }
  }, 60_000)
  timer.unref?.()
}
