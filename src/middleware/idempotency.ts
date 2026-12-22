import { createHash } from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import { Prisma } from '@prisma/client'
import db from '../db'
import { getRedisClient } from '../config/redis'
import { logger } from '../utils/logger'

const prisma = db

export interface IdempotencyOptions {
  /** TTL for completed records in seconds (default 24h). */
  ttlSeconds?: number
  /** Require Idempotency-Key header (money routes). */
  required?: boolean
  /**
   * Fail closed (503) when no lock can be taken: Redis is unreachable, or
   * Redis is absent and the DB lock insert errors (money routes).
   */
  failClosed?: boolean
}

interface IdempotencyRecord {
  fingerprint: string
  status: 'in_progress' | 'completed'
  statusCode?: number
  responseBody?: unknown
  completedAt?: string
}

const LOCK_TTL_MS = 30_000
const IDEM_MAX_BODY_BYTES = parseInt(
  process.env.IDEM_MAX_BODY_BYTES || '65536',
  10
)

/**
 * Normalizes a response body into a Prisma JSON-compatible value before
 * persistence, instead of an `as any` cast: round-trips through
 * `JSON.stringify`/`JSON.parse` so non-serializable payloads (circular
 * refs, BigInt, etc.) fall into the catch below rather than reaching
 * Prisma, and stores an explicit marker if the serialized body exceeds
 * `maxBytes` (#982).
 */
export function toPersistedJsonValue(
  value: unknown,
  maxBytes: number = IDEM_MAX_BODY_BYTES
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined {
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return undefined
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      return {
        message: 'already_processed',
        fetchCurrentState: true,
      } as Prisma.InputJsonValue
    }
    return JSON.parse(serialized) as Prisma.InputJsonValue
  } catch (err) {
    logger.warn(
      '[Idempotency] Non-serializable response body; storing marker',
      {
        err: err instanceof Error ? err.message : String(err),
      }
    )
    return {
      message: 'already_processed',
      fetchCurrentState: true,
      serializationError: true,
    } as Prisma.InputJsonValue
  }
}

function redisKey(userId: string, key: string): string {
  return `idem:${userId}:${key}`
}

export function canonicalizeBody(body: unknown): string {
  if (body === null || body === undefined) return ''
  if (typeof body !== 'object') return JSON.stringify(body)
  const sorted = sortKeys(body as Record<string, unknown>)
  return JSON.stringify(sorted)
}

function sortKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key]
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      result[key] = sortKeys(val as Record<string, unknown>)
    } else {
      result[key] = val
    }
  }
  return result
}

export function computeFingerprint(req: Request, userId: string): string {
  const body = canonicalizeBody(req.body)
  const raw = `${req.method}:${req.path}:${userId}:${body}`
  return createHash('sha256').update(raw).digest('hex')
}

async function getDbRecord(
  userId: string,
  key: string
): Promise<IdempotencyRecord | null> {
  try {
    const row = await prisma.idempotencyRecord.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey: key } },
    })
    if (!row) return null
    if (row.expiresAt <= new Date()) return null
    return {
      fingerprint: row.fingerprint,
      status: row.status as 'in_progress' | 'completed',
      statusCode: row.statusCode ?? undefined,
      responseBody: row.responseBody ?? undefined,
      completedAt: row.completedAt?.toISOString(),
    }
  } catch {
    return null
  }
}

async function persistDbRecord(
  userId: string,
  key: string,
  record: IdempotencyRecord,
  ttlSeconds: number
): Promise<void> {
  try {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000)
    const responseBody = toPersistedJsonValue(record.responseBody)
    await prisma.idempotencyRecord.upsert({
      where: { userId_idempotencyKey: { userId, idempotencyKey: key } },
      create: {
        userId,
        idempotencyKey: key,
        fingerprint: record.fingerprint,
        status: record.status,
        statusCode: record.statusCode ?? null,
        responseBody,
        completedAt: record.completedAt ? new Date(record.completedAt) : null,
        expiresAt,
      },
      update: {
        fingerprint: record.fingerprint,
        status: record.status,
        statusCode: record.statusCode ?? null,
        responseBody,
        completedAt: record.completedAt ? new Date(record.completedAt) : null,
        expiresAt,
      },
    })
  } catch (err) {
    logger.warn('[Idempotency] DB persist failed', { err })
  }
}

type DbLockResult = 'acquired' | 'in_flight' | 'error'

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2002'
}

/**
 * Take the per-key lock in the DB when Redis is absent (#913). The unique
 * (userId, idempotencyKey) index makes the insert atomic, so only one of two
 * concurrent requests can create the in_progress row; the other gets P2002.
 * The row expires after LOCK_TTL_MS so a crashed handler cannot wedge the key;
 * an expired row is reclaimed with a conditional update, which is also atomic.
 */
async function acquireDbLock(
  userId: string,
  key: string,
  fingerprint: string
): Promise<DbLockResult> {
  const expiresAt = new Date(Date.now() + LOCK_TTL_MS)
  try {
    await prisma.idempotencyRecord.create({
      data: {
        userId,
        idempotencyKey: key,
        fingerprint,
        status: 'in_progress',
        expiresAt,
      },
    })
    return 'acquired'
  } catch (err) {
    if (!isUniqueViolation(err)) {
      logger.warn('[Idempotency] DB lock insert failed', { err })
      return 'error'
    }
  }

  try {
    const { count } = await prisma.idempotencyRecord.updateMany({
      where: { userId, idempotencyKey: key, expiresAt: { lte: new Date() } },
      data: {
        fingerprint,
        status: 'in_progress',
        statusCode: null,
        responseBody: Prisma.DbNull,
        completedAt: null,
        expiresAt,
      },
    })
    return count === 1 ? 'acquired' : 'in_flight'
  } catch (err) {
    logger.warn('[Idempotency] DB lock reclaim failed', { err })
    return 'error'
  }
}

/**
 * Stripe-style idempotency middleware (#375).
 *
 * Dedupes retried mutating requests by client-supplied Idempotency-Key header.
 */
export function idempotent(options: IdempotencyOptions = {}) {
  const ttlSeconds = options.ttlSeconds ?? 86400
  const required = options.required ?? false
  const failClosed = options.failClosed ?? false

  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const idempotencyKey = req.header('Idempotency-Key')?.trim()

      if (!idempotencyKey) {
        if (required) {
          res.status(400).json({ error: 'idempotency_key_required' })
          return
        }
        next()
        return
      }

      if (idempotencyKey.length > 255) {
        res.status(400).json({ error: 'idempotency_key_too_long' })
        return
      }

      const userId =
        req.auth?.userId ??
        req.userId ??
        (res.locals?.adminAuth as { id?: string } | undefined)?.id
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      const fingerprint = computeFingerprint(req, userId)
      const rKey = redisKey(userId, idempotencyKey)
      const redis = getRedisClient()
      let redisUnavailable = false

      let existing: IdempotencyRecord | null = null

      if (redis) {
        try {
          const raw = await redis.get(rKey)
          if (raw) existing = JSON.parse(raw) as IdempotencyRecord
        } catch (err) {
          redisUnavailable = true
          logger.warn('[Idempotency] Redis get failed', { err })
        }
      }

      if (!existing) {
        existing = await getDbRecord(userId, idempotencyKey)
      }

      if (existing) {
        if (existing.status === 'in_progress') {
          res.status(409).json({ error: 'idempotency_request_in_flight' })
          return
        }
        if (existing.fingerprint !== fingerprint) {
          res.status(422).json({ error: 'idempotency_key_reuse' })
          return
        }
        if (existing.statusCode !== undefined) {
          res.setHeader('Idempotency-Replayed', 'true')
          res.status(existing.statusCode).json(existing.responseBody)
          return
        }
      }

      // Acquire lock
      let lockAcquired = false
      if (redis) {
        try {
          const result = await redis.set(
            rKey,
            JSON.stringify({ fingerprint, status: 'in_progress' }),
            'PX',
            LOCK_TTL_MS,
            'NX'
          )
          lockAcquired = result === 'OK'
        } catch (err) {
          redisUnavailable = true
          logger.warn('[Idempotency] Redis lock failed', { err })
        }
      } else {
        const dbLock = await acquireDbLock(userId, idempotencyKey, fingerprint)
        if (dbLock === 'in_flight') {
          res.status(409).json({ error: 'idempotency_request_in_flight' })
          return
        }
        if (dbLock === 'error') {
          if (failClosed) {
            res.status(503).json({ error: 'Idempotency store unavailable' })
            return
          }
          next()
          return
        }
        lockAcquired = true
      }

      if (!lockAcquired && redis) {
        let retry: string | null
        try {
          retry = await redis.get(rKey)
        } catch (err) {
          logger.warn('[Idempotency] Redis retry read failed', { err })
          if (failClosed) {
            res.status(503).json({ error: 'idempotency_store_unavailable' })
            return
          }
          // Non-money routes fail open when the lock store is unreachable,
          // matching the no-Redis path, rather than crashing the request.
          next()
          return
        }

        if (retry) {
          const parsed = JSON.parse(retry) as IdempotencyRecord
          if (
            parsed.status === 'completed' &&
            parsed.fingerprint === fingerprint
          ) {
            res.setHeader('Idempotency-Replayed', 'true')
            res.status(parsed.statusCode ?? 200).json(parsed.responseBody)
            return
          }
        }
        if (failClosed && redisUnavailable) {
          res.status(503).json({ error: 'idempotency_store_unavailable' })
          return
        }
        res.status(409).json({ error: 'idempotency_request_in_flight' })
        return
      }

      const originalJson = res.json.bind(res)
      res.json = (body: unknown) => {
        const statusCode = res.statusCode
        const bodyStr = JSON.stringify(body)
        const record: IdempotencyRecord = {
          fingerprint,
          status: 'completed',
          statusCode,
          responseBody:
            bodyStr.length <= IDEM_MAX_BODY_BYTES
              ? body
              : { message: 'already_processed', fetchCurrentState: true },
          completedAt: new Date().toISOString(),
        }

        if (redis) {
          redis
            .set(rKey, JSON.stringify(record), 'EX', ttlSeconds)
            .catch((err) =>
              logger.warn('[Idempotency] Redis store failed', { err })
            )
        }
        persistDbRecord(userId, idempotencyKey, record, ttlSeconds)

        return originalJson(body)
      }

      next()
    } catch (err) {
      logger.error('[Idempotency] Middleware error', {
        error: err instanceof Error ? err.message : String(err),
      })
      next(err)
    }
  }
}
