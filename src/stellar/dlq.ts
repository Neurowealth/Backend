/**
 * Dead-letter queue for Stellar events that failed to process.
 *
 * Storage layer: `dead_letter_events` table via Prisma. Prior to this change the
 * queue lived in `logs/dead_letter_queue.json`, which did not survive container
 * rebuilds and is not safe under concurrent writes. `migrateFromLegacyFile`
 * provides a one-shot import path from that file when present — call it once
 * from your startup sequence and delete the file when migration succeeds.
 */
import * as fs from 'fs'
import * as path from 'path'
import { xdr } from '@stellar/stellar-sdk'
import { logger } from '../utils/logger'
import { randomFloat } from '../utils/rng'
import db from '../db'
import { updateDlqSize } from '../utils/metrics'
import { config } from '../config'
import { alertingService, type DLQAlertPayload } from '../services/alerting'
import { getCorrelationId } from '../utils/correlation'

export type DeadLetterEventStatus =
  | 'PENDING'
  | 'RETRIED'
  | 'RESOLVED'
  /**
   * Terminal state (#610): the entry has exceeded MAX_RETRY_ATTEMPTS and is
   * never retried automatically. An admin can requeue it after fixing the
   * underlying cause, or discard it.
   */
  | 'POISON'

export interface DeadLetterEvent {
  id: string
  contractId: string
  txHash: string
  eventType: string
  ledger: number
  error: string
  payload: any
  status: DeadLetterEventStatus
  retryCount: number
  createdAt: string
  updatedAt: string
}

/**
 * Retry policy (#610).
 *
 * Backoff is exponential with jitter so a thundering herd never retries at the
 * same instant: on attempt N, the entry becomes eligible for its next retry
 * `backoffBaseMs * 2^N * uniform(0.5, 1.5)` milliseconds after its last
 * attempt, capped at `backoffMaxMs`. After `maxAttempts` failed attempts the
 * entry transitions to POISON and never auto-retries. Admins can requeue a
 * poisoned entry after fixing the underlying cause (see
 * `docs/RUNBOOK.md#dlq-backoff-schedule`).
 */
export const MAX_RETRY_ATTEMPTS = 10
export const BACKOFF_BASE_MS = 30_000 // 30 s
export const BACKOFF_MAX_MS = 3_600_000 // 1 h

/**
 * Milliseconds to wait before the next retry of an entry on its
 * `retryCount`-th attempt (0-indexed). Deterministic for a fixed `rng`, so
 * tests can pin the schedule.
 */
export function computeBackoffMs(
  retryCount: number,
  rng: () => number = randomFloat
): number {
  const exp = Math.min(BACKOFF_BASE_MS * 2 ** retryCount, BACKOFF_MAX_MS)
  const jitter = 0.5 + rng() // uniform(0.5, 1.5)
  return Math.round(exp * jitter)
}

const LEGACY_DLQ_FILE = path.join(
  __dirname,
  '../../logs/dead_letter_queue.json'
)

function serializeScVal(value: unknown): string | unknown {
  if (value instanceof xdr.ScVal) {
    return value.toXDR('base64')
  }
  return value
}

function deserializeScVal(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return xdr.ScVal.fromXDR(value, 'base64')
  } catch {
    return value
  }
}

function serializePayload(event: any): any {
  return {
    ...event,
    topics: Array.isArray(event?.topics)
      ? event.topics.map((topic: unknown) => serializeScVal(topic))
      : event?.topics,
    value: serializeScVal(event?.value),
  }
}

function buildPayload(event: any): any {
  const correlationId = getCorrelationId() ?? event?.correlationId
  const serialized = serializePayload(event)
  if (correlationId) {
    return {
      ...serialized,
      _metadata: { correlationId },
    }
  }
  return serialized
}

function deserializePayload(event: any): any {
  return {
    ...event,
    topics: Array.isArray(event?.topics)
      ? event.topics.map((topic: unknown) => deserializeScVal(topic))
      : event?.topics,
    value: deserializeScVal(event?.value),
  }
}

interface PrismaDeadLetterRow {
  id: string
  contractId: string
  txHash: string
  eventType: string
  ledger: number
  error: string
  payload: unknown
  status: DeadLetterEventStatus
  retryCount: number
  createdAt: Date
  updatedAt: Date
}

function toDomain(row: PrismaDeadLetterRow): DeadLetterEvent {
  return {
    id: row.id,
    contractId: row.contractId,
    txHash: row.txHash,
    eventType: row.eventType,
    ledger: row.ledger,
    error: row.error,
    payload: row.payload,
    status: row.status,
    retryCount: row.retryCount,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : String(row.createdAt),
    updatedAt:
      row.updatedAt instanceof Date
        ? row.updatedAt.toISOString()
        : String(row.updatedAt),
  }
}

export class DeadLetterQueue {
  static async add(event: any, errorMsg: string): Promise<DeadLetterEvent> {
    const identity = {
      contractId: event?.contractId ?? 'unknown',
      txHash: event?.txHash ?? 'unknown',
      eventType: event?.type ?? 'unknown',
      ledger: typeof event?.ledger === 'number' ? event.ledger : 0,
    }

    // A failed batch is retried event-by-event after the batch transaction
    // rolls back, so the same event can reach add() twice. No DB unique
    // constraint exists on these four columns yet; skip an existing entry
    // rather than creating a duplicate DLQ row on the second write.
    const existing = await (db as any).deadLetterEvent.findFirst({
      where: identity,
    })
    if (existing) {
      return toDomain(existing)
    }

    const row = await (db as any).deadLetterEvent.create({
      data: {
        ...identity,
        error: errorMsg,
        payload: buildPayload(event),
        status: 'PENDING' as const,
        retryCount: 0,
      },
    })

    const size = await this.getSize()
    logger.warn(`[DLQ] Event added to DLQ. Size: ${size}. Tx: ${row.txHash}`)
    // Update Prometheus metrics
    updateDlqSize(size)
    this.checkSizeAlert(size)
    return toDomain(row)
  }

  static async getAll(): Promise<DeadLetterEvent[]> {
    const rows: PrismaDeadLetterRow[] = await (
      db as any
    ).deadLetterEvent.findMany({
      orderBy: { createdAt: 'asc' },
    })
    return rows.map(toDomain)
  }

  static async getSize(): Promise<number> {
    return (db as any).deadLetterEvent.count()
  }

  /**
   * Walk the retriable entries (PENDING + RETRIED), skipping any whose
   * exponential-backoff window has not elapsed yet. On a failed retry, bump
   * `retryCount` and either go back to RETRIED or — if the next attempt would
   * exceed `MAX_RETRY_ATTEMPTS` — transition to POISON so the entry never
   * auto-retries again. `now` and `rng` are overrideable so tests can pin the
   * schedule.
   */
  static async retryAll(
    retryFn: (event: any) => Promise<void>,
    opts: { now?: () => Date; rng?: () => number } = {}
  ): Promise<{
    resolved: number
    failed: number
    skipped: number
    poisoned: number
  }> {
    const now = opts.now ?? (() => new Date())
    const rng = opts.rng ?? randomFloat

    const rows: PrismaDeadLetterRow[] = await (
      db as any
    ).deadLetterEvent.findMany({
      where: { status: { in: ['PENDING', 'RETRIED'] } },
      orderBy: { createdAt: 'asc' },
    })

    let resolved = 0
    let failed = 0
    let skipped = 0
    let poisoned = 0

    for (const row of rows) {
      // Backoff gate: skip entries whose window has not elapsed yet. The
      // first attempt (retryCount === 0) is always eligible — the window
      // starts after the first failure.
      if (row.retryCount > 0) {
        const dueAfter =
          row.updatedAt.getTime() + computeBackoffMs(row.retryCount, rng)
        if (now().getTime() < dueAfter) {
          skipped++
          continue
        }
      }

      try {
        await retryFn(deserializePayload(row.payload))
        await (db as any).deadLetterEvent.update({
          where: { id: row.id },
          data: { status: 'RESOLVED', retryCount: row.retryCount + 1 },
        })
        resolved++
        logger.info(`[DLQ Retry] Successfully retried event ${row.id}`)
      } catch (error) {
        const nextCount = row.retryCount + 1
        const terminal = nextCount >= MAX_RETRY_ATTEMPTS
        await (db as any).deadLetterEvent.update({
          where: { id: row.id },
          data: {
            status: terminal ? 'POISON' : 'RETRIED',
            retryCount: nextCount,
          },
        })
        if (terminal) {
          poisoned++
          logger.error(
            `[DLQ Retry] Event ${row.id} exceeded ${MAX_RETRY_ATTEMPTS} attempts, moved to POISON`,
            error instanceof Error ? error.message : 'Unknown error'
          )
        } else {
          failed++
          logger.error(
            `[DLQ Retry] Failed to retry event ${row.id}:`,
            error instanceof Error ? error.message : 'Unknown error'
          )
        }
      }
    }

    logger.info(
      `[DLQ Retry] Finished. Resolved: ${resolved}, Failed: ${failed}, Skipped (backoff): ${skipped}, Poisoned: ${poisoned}`
    )
    // Update Prometheus metrics after retry
    const newSize = await this.getSize()
    updateDlqSize(newSize)
    const poisonCount = await this.getPoisonCount()
    try {
      const metrics = require('../utils/metrics')
      metrics.dlqPoisonSize?.set(poisonCount)
    } catch {
      // metric not loaded in this environment; non-fatal
    }
    return { resolved, failed, skipped, poisoned }
  }

  /**
   * Admin action: discard an entry permanently (#610). Removes from the DB
   * entirely — intended for garbage that will never process successfully. The
   * caller is responsible for recording the admin audit log entry; this
   * method only touches the row.
   */
  static async discard(id: string): Promise<boolean> {
    try {
      await (db as any).deadLetterEvent.delete({ where: { id } })
      return true
    } catch {
      return false
    }
  }

  /**
   * Admin action: requeue an entry (#610). Resets `retryCount` to 0 and
   * `status` to PENDING so the backoff schedule restarts. Intended for
   * entries whose underlying cause has been fixed outside the queue (an RPC
   * endpoint restored, a bad migration rolled back).
   */
  static async requeue(id: string): Promise<boolean> {
    try {
      await (db as any).deadLetterEvent.update({
        where: { id },
        data: { status: 'PENDING', retryCount: 0 },
      })
      return true
    } catch {
      return false
    }
  }

  /** Count of entries in POISON terminal state. */
  static async getPoisonCount(): Promise<number> {
    return (db as any).deadLetterEvent.count({ where: { status: 'POISON' } })
  }

  static async resolve(id: string): Promise<boolean> {
    try {
      await (db as any).deadLetterEvent.update({
        where: { id },
        data: { status: 'RESOLVED' },
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * One-shot import of any events sitting in the legacy file-backed queue.
   * Safe to call on every startup — it imports each row idempotently by
   * `(contractId, txHash, eventType, ledger, createdAt)` and then renames the
   * file to `*.migrated` so subsequent boots skip the work.
   */
  static async migrateFromLegacyFile(
    filePath: string = LEGACY_DLQ_FILE
  ): Promise<{ imported: number; skipped: number }> {
    if (!fs.existsSync(filePath)) {
      return { imported: 0, skipped: 0 }
    }

    let rows: DeadLetterEvent[] = []
    try {
      const raw = fs.readFileSync(filePath, 'utf-8')
      rows = JSON.parse(raw || '[]')
    } catch (error) {
      logger.error(
        '[DLQ] Failed to read legacy DLQ file during migration:',
        error instanceof Error ? error.message : 'Unknown error'
      )
      return { imported: 0, skipped: 0 }
    }

    let imported = 0
    let skipped = 0

    for (const event of rows) {
      const existing = await (db as any).deadLetterEvent.findFirst({
        where: {
          contractId: event.contractId,
          txHash: event.txHash,
          eventType: event.eventType,
          ledger: event.ledger,
        },
      })

      if (existing) {
        skipped++
        continue
      }

      await (db as any).deadLetterEvent.create({
        data: {
          contractId: event.contractId,
          txHash: event.txHash,
          eventType: event.eventType,
          ledger: event.ledger,
          error: event.error,
          payload: event.payload,
          status: event.status,
          retryCount: event.retryCount,
        },
      })
      imported++
    }

    try {
      fs.renameSync(filePath, `${filePath}.migrated`)
    } catch (error) {
      logger.warn(
        '[DLQ] Imported legacy DLQ rows but could not rename source file:',
        error instanceof Error ? error.message : 'Unknown error'
      )
    }

    logger.info(
      `[DLQ] Legacy file migration complete. Imported: ${imported}, Skipped (duplicate): ${skipped}`
    )
    return { imported, skipped }
  }

  private static checkSizeAlert(size: number): void {
    const threshold = config.dlq.alertThreshold

    if (size >= threshold) {
      this.emitDLQAlert(size, 'critical')
    } else if (size > 0 && size < threshold) {
      // Alert has normalized, clear the state
      alertingService.clearDLQAlertState()
    }
  }

  /**
   * Emit DLQ alert with rich metadata to external channels
   */
  private static async emitDLQAlert(
    size: number,
    severity: 'critical' | 'warning' | 'info'
  ): Promise<void> {
    try {
      // Get status breakdown
      const statusBreakdown = await this.getStatusBreakdown()
      const oldestPending = await this.getOldestPendingEvent()

      // Calculate age in human-readable format
      let ageHumanReadable = 'N/A'
      if (oldestPending) {
        const ageMs = Date.now() - new Date(oldestPending.createdAt).getTime()
        ageHumanReadable = this.formatAge(ageMs)
      }

      const payload: DLQAlertPayload = {
        title: `[CRITICAL] DLQ Size Alert: ${size} events queued`,
        description: `The Dead-Letter Queue has reached ${size} events. This indicates that recent event processing failures are not being automatically recovered. Immediate investigation required to identify and fix the root cause.`,
        severity,
        component: 'dlq',
        dlqSize: size,
        statusBreakdown,
        oldestPendingAge: oldestPending
          ? {
              eventId: oldestPending.id,
              ageMs: Date.now() - new Date(oldestPending.createdAt).getTime(),
              ageHumanReadable,
            }
          : undefined,
        adminLink: `${process.env.ADMIN_DASHBOARD_URL || 'https://admin.neurowealth.io'}/dlq`,
        metadata: {
          threshold: config.dlq.alertThreshold,
          timestamp: new Date().toISOString(),
        },
      }

      await alertingService.emitDLQAlert(payload)
    } catch (error) {
      logger.error('[DLQ] Error emitting alert:', error)
    }
  }

  /**
   * Get DLQ status breakdown (pending, retried, resolved counts)
   */
  static async getStatusBreakdown(): Promise<{
    pending: number
    retried: number
    resolved: number
    poison: number
  }> {
    const pending = await (db as any).deadLetterEvent.count({
      where: { status: 'PENDING' },
    })
    const retried = await (db as any).deadLetterEvent.count({
      where: { status: 'RETRIED' },
    })
    const resolved = await (db as any).deadLetterEvent.count({
      where: { status: 'RESOLVED' },
    })
    const poison = await (db as any).deadLetterEvent.count({
      where: { status: 'POISON' },
    })

    return { pending, retried, resolved, poison }
  }

  /**
   * Get the oldest pending event (for age tracking)
   */
  private static async getOldestPendingEvent(): Promise<PrismaDeadLetterRow | null> {
    return (db as any).deadLetterEvent.findFirst({
      where: { status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
    })
  }

  /**
   * Format milliseconds to human-readable age (e.g., "2 hours 15 minutes")
   */
  private static formatAge(ms: number): string {
    const seconds = Math.floor(ms / 1000)
    const minutes = Math.floor(seconds / 60)
    const hours = Math.floor(minutes / 60)
    const days = Math.floor(hours / 24)

    if (days > 0) {
      return `${days} day${days > 1 ? 's' : ''} ${hours % 24} hour${hours % 24 !== 1 ? 's' : ''}`
    }
    if (hours > 0) {
      return `${hours} hour${hours > 1 ? 's' : ''} ${minutes % 60} minute${minutes % 60 !== 1 ? 's' : ''}`
    }
    if (minutes > 0) {
      return `${minutes} minute${minutes > 1 ? 's' : ''}`
    }
    return `${seconds} second${seconds !== 1 ? 's' : ''}`
  }
}
