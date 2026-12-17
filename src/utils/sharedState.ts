import type { Redis } from 'ioredis'
import { logger } from './logger'
import { randomUUID } from './rng'

const GETDEL_SCRIPT = `
local value = redis.call('GET', KEYS[1])
if value then
  redis.call('DEL', KEYS[1])
end
return value
`

const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

export async function getSharedJson<T>(
  redis: Redis,
  key: string
): Promise<T | null> {
  const raw = await redis.get(key)
  if (!raw) return null
  return JSON.parse(raw) as T
}

export async function setSharedJson(
  redis: Redis,
  key: string,
  value: unknown,
  ttlMs?: number
): Promise<void> {
  const serialized = JSON.stringify(value)
  if (ttlMs && ttlMs > 0) {
    await redis.set(key, serialized, 'PX', Math.floor(ttlMs))
  } else {
    await redis.set(key, serialized)
  }
}

export async function deleteSharedKey(
  redis: Redis,
  key: string
): Promise<void> {
  await redis.del(key)
}

/**
 * Atomically fetch and delete a JSON value. Used for single-use codes so two
 * concurrent consumers on different pods can never both succeed.
 */
export async function consumeSharedJson<T>(
  redis: Redis,
  key: string
): Promise<T | null> {
  const raw = (await redis.eval(GETDEL_SCRIPT, 1, key)) as string | null
  if (!raw) return null
  return JSON.parse(String(raw)) as T
}

export async function evalSharedScript<T>(
  redis: Redis,
  script: string,
  keys: string[],
  args: Array<string | number>
): Promise<T> {
  const result = await redis.eval(
    script,
    keys.length,
    ...keys,
    ...args.map((arg) => String(arg))
  )
  return result as T
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class RedisLockAcquisitionError extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
    readonly cause?: unknown
  ) {
    super(message)
    this.name = 'RedisLockAcquisitionError'
  }
}

/**
 * Acquire a short-lived distributed lock in Redis and run `fn` while holding
 * it. Lock acquisition failures are wrapped in `RedisLockAcquisitionError` so
 * callers can distinguish them from errors thrown by `fn` itself.
 */
export async function withRedisLock<T>(
  redis: Redis,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  waitTimeoutMs = 30_000
): Promise<T> {
  const token = randomUUID()
  const deadline = Date.now() + waitTimeoutMs

  for (;;) {
    let result: string | null
    try {
      result = await redis.set(key, token, 'PX', ttlMs, 'NX')
    } catch (error) {
      throw new RedisLockAcquisitionError(
        `Failed to acquire Redis lock ${key}`,
        false,
        error
      )
    }
    if (result === 'OK') break
    if (Date.now() >= deadline) {
      throw new RedisLockAcquisitionError(
        `Timed out acquiring Redis lock ${key}`,
        true
      )
    }
    await sleep(25)
  }

  try {
    return await fn()
  } finally {
    try {
      await redis.eval(RELEASE_LOCK_SCRIPT, 1, key, token)
    } catch (error) {
      logger.warn('[SharedState] Failed to release Redis lock', {
        key,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
