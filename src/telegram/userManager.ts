import { createCustodialWallet } from '../stellar/wallet'
import { getRedisClient } from '../config/redis'
import { logger } from '../utils/logger'
import { randomCode, randomUUID } from '../utils/rng'
import { emitSecurityAuditEvent } from '../utils/security-audit'
import {
  RedisLockAcquisitionError,
  consumeSharedJson,
  getSharedJson,
  setSharedJson,
  withRedisLock,
} from '../utils/sharedState'

export type TelegramUser = {
  id: string
  chatId: string
  linked: boolean
  walletAddress: string
  balance: number
}

/** Local mirror used by synchronous read accessors and no-Redis environments. */
const userStore = new Map<string, TelegramUser>()

/** Fallback store for link codes when Redis is not configured/unavailable. */
export const TELEGRAM_LINK_CODE_TTL_MS = 10 * 60 * 1000 // 10 minutes
export const TELEGRAM_LINK_CODE_LENGTH = 8
export const TELEGRAM_LINK_MAX_ATTEMPTS = 5
export const TELEGRAM_LINK_ATTEMPT_WINDOW_MS = 10 * 60 * 1000
const LINK_CODE_SWEEP_INTERVAL_MS = 60 * 1000
const linkCodes = new Map<
  string,
  { code: string; chatId: string; expiresAt: number }
>()
const linkAttempts = new Map<string, { count: number; resetAt: number }>()

const pendingCreations = new Map<string, Promise<TelegramUser>>()

const USER_REDIS_PREFIX = 'telegram:user:'
const LINK_REDIS_PREFIX = 'telegram:link:'
const USER_LOCK_PREFIX = 'telegram:user-lock:'

function memoryUserKey(chatId: string): string {
  return `chat:${chatId}`
}

function redisUserKey(chatId: string): string {
  return `${USER_REDIS_PREFIX}${chatId}`
}

function redisLinkKey(code: string): string {
  return `${LINK_REDIS_PREFIX}${code}`
}

function cacheUser(user: TelegramUser): void {
  userStore.set(memoryUserKey(user.chatId), user)
}

async function loadTelegramUser(chatId: string): Promise<TelegramUser | null> {
  const cacheKey = memoryUserKey(chatId)
  const local = userStore.get(cacheKey) ?? null
  const redis = getRedisClient()
  if (!redis) return local

  try {
    const remote = await getSharedJson<TelegramUser>(
      redis,
      redisUserKey(chatId)
    )
    if (remote) {
      userStore.set(cacheKey, remote)
      return remote
    }
    return local
  } catch (error) {
    logger.warn('[Telegram] Failed to load user from shared state', {
      chatId,
      error: error instanceof Error ? error.message : String(error),
    })
    return local
  }
}

async function persistTelegramUser(user: TelegramUser): Promise<void> {
  cacheUser(user)
  const redis = getRedisClient()
  if (!redis) return

  try {
    await setSharedJson(redis, redisUserKey(user.chatId), user)
  } catch (error) {
    logger.warn('[Telegram] Failed to persist user to shared state', {
      chatId: user.chatId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Sweep expired in-memory link codes; Redis keys expire automatically. */
export function cleanupExpiredTelegramLinkCodes(
  now: number = Date.now()
): number {
  let removed = 0
  for (const [code, record] of linkCodes) {
    if (record.expiresAt <= now) {
      linkCodes.delete(code)
      removed++
    }
  }
  return removed
}

const linkCodeCleanupTimer = setInterval(
  () => cleanupExpiredTelegramLinkCodes(),
  LINK_CODE_SWEEP_INTERVAL_MS
)
linkCodeCleanupTimer.unref?.()

export function clearTelegramUsersForTests(): void {
  userStore.clear()
  linkCodes.clear()
  linkAttempts.clear()
  pendingCreations.clear()
}

export function getTelegramUser(chatId: string): TelegramUser | null {
  return userStore.get(memoryUserKey(chatId)) ?? null
}

async function createTelegramUserWithLock(
  chatId: string
): Promise<TelegramUser> {
  const create = async (): Promise<TelegramUser> => {
    // Double-check after acquiring the lock: another pod/request may have
    // completed creation while we were waiting.
    const existing = await loadTelegramUser(chatId)
    if (existing) return existing

    const userId = randomUUID()
    const wallet = await createCustodialWallet(userId)
    const user: TelegramUser = {
      id: userId,
      chatId,
      linked: false,
      walletAddress: wallet.publicKey,
      balance: 0,
    }

    await persistTelegramUser(user)
    return user
  }

  const redis = getRedisClient()
  if (!redis) return create()

  try {
    return await withRedisLock(
      redis,
      `${USER_LOCK_PREFIX}${chatId}`,
      30_000,
      create
    )
  } catch (error) {
    if (error instanceof RedisLockAcquisitionError && !error.timedOut) {
      logger.warn('[Telegram] Redis lock unavailable, creating user locally', {
        chatId,
        error: error.message,
      })
      return create()
    }
    throw error
  }
}

export async function createOrGetTelegramUser(
  chatId: string
): Promise<TelegramUser> {
  const existing = await loadTelegramUser(chatId)
  if (existing) return existing

  const inFlight = pendingCreations.get(chatId)
  if (inFlight) return inFlight

  const promise = createTelegramUserWithLock(chatId)
  pendingCreations.set(chatId, promise)
  try {
    return await promise
  } finally {
    if (pendingCreations.get(chatId) === promise) {
      pendingCreations.delete(chatId)
    }
  }
}

export async function createLinkCode(chatId: string): Promise<string> {
  const code = `TLG-${randomCode(TELEGRAM_LINK_CODE_LENGTH)}`
  const expiresAt = Date.now() + TELEGRAM_LINK_CODE_TTL_MS

  const redis = getRedisClient()
  if (redis) {
    try {
      await setSharedJson(
        redis,
        redisLinkKey(code),
        { chatId, expiresAt },
        TELEGRAM_LINK_CODE_TTL_MS
      )
      emitSecurityAuditEvent('telegram', 'link_code_generate', 'success', {
        chatId,
      })
      return code
    } catch (error) {
      logger.warn('[Telegram] Failed to store link code in shared state', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  linkCodes.set(code, { code, chatId, expiresAt })
  emitSecurityAuditEvent('telegram', 'link_code_generate', 'success', {
    chatId,
  })
  return code
}

export async function consumeLinkCode(code: string): Promise<string | null> {
  const redis = getRedisClient()
  if (redis) {
    try {
      // Atomic GET+DEL ensures a code works exactly once across all pods.
      const record = await consumeSharedJson<{
        chatId: string
        expiresAt?: number
      }>(redis, redisLinkKey(code))
      if (!record) {
        emitSecurityAuditEvent('telegram', 'link_verify', 'failure', {
          reason: 'invalid_or_expired',
        })
        return null
      }
      if (
        typeof record.expiresAt === 'number' &&
        record.expiresAt <= Date.now()
      ) {
        emitSecurityAuditEvent('telegram', 'link_verify', 'failure', {
          reason: 'expired',
        })
        return null
      }
      emitSecurityAuditEvent('telegram', 'link_verify', 'success', {
        chatId: record.chatId,
      })
      return record.chatId
    } catch (error) {
      logger.warn('[Telegram] Failed to consume link code from Redis', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const record = linkCodes.get(code)
  if (!record) {
    emitSecurityAuditEvent('telegram', 'link_verify', 'failure', {
      reason: 'invalid_or_expired',
    })
    return null
  }
  linkCodes.delete(code)
  if (Date.now() > record.expiresAt) {
    emitSecurityAuditEvent('telegram', 'link_verify', 'failure', {
      reason: 'expired',
    })
    return null
  }
  emitSecurityAuditEvent('telegram', 'link_verify', 'success', {
    chatId: record.chatId,
  })
  return record.chatId
}

export async function linkTelegramChat(
  chatId: string,
  code: string
): Promise<TelegramUser> {
  const now = Date.now()
  const attemptRecord = linkAttempts.get(chatId)
  if (
    attemptRecord &&
    attemptRecord.resetAt > now &&
    attemptRecord.count >= TELEGRAM_LINK_MAX_ATTEMPTS
  ) {
    emitSecurityAuditEvent('telegram', 'link_verify', 'lockout', {
      chatId,
      reason: 'attempt_limit',
    })
    throw new Error('Too many invalid link attempts. Please try again later.')
  }

  const linkedChatId = await consumeLinkCode(code)
  if (!linkedChatId) {
    const nextCount =
      attemptRecord && attemptRecord.resetAt > now ? attemptRecord.count + 1 : 1
    linkAttempts.set(chatId, {
      count: nextCount,
      resetAt:
        attemptRecord && attemptRecord.resetAt > now
          ? attemptRecord.resetAt
          : now + TELEGRAM_LINK_ATTEMPT_WINDOW_MS,
    })
    emitSecurityAuditEvent('telegram', 'link_verify', 'failure', {
      chatId,
      reason: 'invalid_or_expired',
    })
    throw new Error('Invalid or expired link code')
  }

  linkAttempts.delete(chatId)
  const user = await createOrGetTelegramUser(chatId)
  user.linked = true
  await persistTelegramUser(user)
  emitSecurityAuditEvent('telegram', 'link_verify', 'success', {
    chatId,
  })
  return user
}

export function getUserWalletAddress(chatId: string): string | null {
  return getTelegramUser(chatId)?.walletAddress ?? null
}

export function getBalance(chatId: string): number | null {
  return getTelegramUser(chatId)?.balance ?? null
}

export function decrementBalance(chatId: string, amount: number): number {
  const user = getTelegramUser(chatId)
  if (!user) throw new Error('User not found')
  user.balance = Math.max(0, user.balance - amount)
  cacheUser(user)

  const redis = getRedisClient()
  if (redis) {
    void setSharedJson(redis, redisUserKey(user.chatId), user).catch(
      (error) => {
        logger.warn('[Telegram] Failed to persist balance update', {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    )
  }
  return user.balance
}

export function getUserForTests(chatId: string): TelegramUser | null {
  return getTelegramUser(chatId)
}
