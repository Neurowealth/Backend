/**
 * Notification preference management service
 * Handles user notification settings, unsubscribes, and audit trails
 */

import db from '../db'
import type { Prisma } from '@prisma/client'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { logger } from '../utils/logger'
import {
  generateCorrelationId,
  runWithCorrelationIdAsync,
} from '../utils/correlation'
import {
  NotificationChannel,
  NotificationCategory,
  NotificationPreference,
  UnsubscribeRequest,
  UnsubscribeConfirmation,
  NotificationPreferenceAuditLog,
  NotificationDeliveryStatus,
} from './types'

/**
 * Get all notification preferences for a user
 */
export async function getUserPreferences(
  userId: string
): Promise<NotificationPreference[]> {
  const preferences = await db.notificationPreference.findMany({
    where: { userId },
    orderBy: { channel: 'asc' },
  })
  return preferences as unknown as NotificationPreference[]
}

/**
 * Get preference for a specific channel and category
 */
export async function getUserPreference(
  userId: string,
  channel: NotificationChannel,
  category: NotificationCategory
): Promise<NotificationPreference | null> {
  const model = (
    db as unknown as {
      notificationPreference?: {
        findUnique?: (args: unknown) => Promise<unknown>
      }
    }
  )?.notificationPreference
  if (!model?.findUnique) {
    return null
  }
  const preference = await model.findUnique({
    where: {
      userId_channel_category: {
        userId,
        channel,
        category,
      },
    },
  })
  return preference as NotificationPreference | null
}

/**
 * Update or create a notification preference
 */
export async function setPreference(
  userId: string,
  channel: NotificationChannel,
  category: NotificationCategory,
  enabled: boolean,
  options?: {
    quietHours?: NotificationPreference['quietHours']
    frequency?: NotificationPreference['frequency']
    updatedBy?: NotificationPreference['updatedBy']
  }
): Promise<NotificationPreference> {
  const correlationId = generateCorrelationId()
  return runWithCorrelationIdAsync(correlationId, async () => {
    const existing = await getUserPreference(userId, channel, category)
    const updatedBy = options?.updatedBy || 'user'

    // Log the change to audit trail
    if (existing) {
      await logPreferenceChange({
        userId,
        action: enabled ? 'enabled' : 'disabled',
        channel,
        category,
        previousValue: existing.enabled,
        newValue: enabled,
        changedBy: updatedBy,
        metadata: {
          quietHours: options?.quietHours,
          frequency: options?.frequency,
        },
      })
    } else {
      await logPreferenceChange({
        userId,
        action: enabled ? 'enabled' : 'disabled',
        channel,
        category,
        previousValue: false, // Default to disabled for new preferences
        newValue: enabled,
        changedBy: updatedBy,
        metadata: {
          isNew: true,
          quietHours: options?.quietHours,
          frequency: options?.frequency,
        },
      })
    }

    const preference = await db.notificationPreference.upsert({
      where: {
        userId_channel_category: {
          userId,
          channel,
          category,
        },
      },
      create: {
        userId,
        channel,
        category,
        enabled,
        quietHours: options?.quietHours,
        frequency: options?.frequency,
        updatedAt: new Date(),
        updatedBy,
      },
      update: {
        enabled,
        quietHours: options?.quietHours,
        frequency: options?.frequency,
        updatedAt: new Date(),
        updatedBy,
      },
    })

    logger.info(`[Notifications] Preference updated`, {
      correlationId,
      userId,
      channel,
      category,
      enabled,
      updatedBy,
    })

    return preference as unknown as NotificationPreference
  })
}

/**
 * Enable all notifications for a channel
 */
export async function enableChannel(
  userId: string,
  channel: NotificationChannel
): Promise<NotificationPreference[]> {
  const categories: NotificationCategory[] = [
    'portfolio_updates',
    'rebalance_alerts',
    'yield_claims',
    'risk_alerts',
    'system_updates',
    'marketing',
  ]

  const preferences = await Promise.all(
    categories.map((category) =>
      setPreference(userId, channel, category, true, { updatedBy: 'user' })
    )
  )

  return preferences
}

/**
 * Disable all notifications for a channel
 */
export async function disableChannel(
  userId: string,
  channel: NotificationChannel
): Promise<NotificationPreference[]> {
  const categories: NotificationCategory[] = [
    'portfolio_updates',
    'rebalance_alerts',
    'yield_claims',
    'risk_alerts',
    'system_updates',
    'marketing',
  ]

  const preferences = await Promise.all(
    categories.map((category) =>
      setPreference(userId, channel, category, false, { updatedBy: 'user' })
    )
  )

  return preferences
}

function isHourInQuietWindow(
  hour: number,
  startHour: number,
  endHour: number
): boolean {
  if (startHour === endHour) return false
  if (startHour > endHour) {
    return hour >= startHour || hour < endHour
  }
  return hour >= startHour && hour < endHour
}

/**
 * Check if a notification should be sent based on preferences
 */
export async function shouldSendNotification(
  userId: string,
  channel: NotificationChannel,
  category: NotificationCategory,
  now: Date = new Date()
): Promise<boolean> {
  const preference = await getUserPreference(userId, channel, category)

  // If no preference exists, default to enabled for critical categories
  if (!preference) {
    const criticalCategories: NotificationCategory[] = [
      'portfolio_updates',
      'rebalance_alerts',
      'risk_alerts',
      'system_updates',
    ]
    return criticalCategories.includes(category)
  }

  // Check if preference is enabled
  if (!preference.enabled) {
    return false
  }

  // Check quiet hours
  if (preference.quietHours?.enabled) {
    const userHour = getHourInTimezone(now, preference.quietHours.timezone)
    const { startHour, endHour } = preference.quietHours
    if (isHourInQuietWindow(userHour, startHour, endHour)) {
      return false
    }
  }

  return true
}

/**
 * Build the canonical payload covered by an unsubscribe token.
 *
 * New tokens always bind the channel and (optional) category so a token minted
 * for one notification type can never be replayed against another. The
 * legacy userId:timestamp form is retained only for callers that pass no
 * channel at all; `processUnsubscribe` always supplies a channel, so it can
 * never accept a legacy token.
 */
function unsubscribeTokenPayload(
  userId: string,
  timestamp: string | number,
  channel?: NotificationChannel,
  category?: NotificationCategory
): string {
  if (channel === undefined) {
    return `${userId}:${timestamp}`
  }
  return JSON.stringify([
    userId,
    channel,
    category === undefined ? null : category,
    String(timestamp),
  ])
}

export function generateUnsubscribeToken(
  userId: string,
  channel?: NotificationChannel,
  category?: NotificationCategory
): string {
  const secret = getUnsubscribeSecret()
  const timestamp = Date.now()
  const payload = unsubscribeTokenPayload(userId, timestamp, channel, category)
  const signature = createHmac('sha256', secret)
    .update(payload)
    .digest('base64url')
  return `${timestamp}.${signature}`
}

/**
 * Verify unsubscribe token, binding it to the exact user, channel, and
 * category it was minted for. Omitting `category` only matches a token that
 * was itself minted without a category (explicit channel-wide unsubscribe) —
 * it never widens a category-scoped token.
 */
export function verifyUnsubscribeToken(
  token: string,
  userId: string,
  channel?: NotificationChannel,
  category?: NotificationCategory
): boolean {
  try {
    const parts = token.split('.')
    if (parts.length !== 2) return false
    const [timestamp, signature] = parts
    if (!timestamp || !signature || !/^\d+$/.test(timestamp)) {
      return false
    }

    const payload = unsubscribeTokenPayload(
      userId,
      timestamp,
      channel,
      category
    )
    const expectedSignature = createHmac('sha256', getUnsubscribeSecret())
      .update(payload)
      .digest()
    const providedSignature = Buffer.from(signature, 'base64url')
    if (
      providedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(providedSignature, expectedSignature)
    ) {
      return false
    }

    const tokenAge = Date.now() - Number(timestamp)
    const maxAge = 7 * 24 * 60 * 60 * 1000 // 7 days in milliseconds

    return tokenAge >= 0 && tokenAge < maxAge
  } catch {
    return false
  }
}

function getUnsubscribeSecret(): string {
  const secret =
    process.env.UNSUBSCRIBE_TOKEN_SECRET ||
    process.env.JWT_SECRET ||
    process.env.JWT_SEED
  if (!secret) {
    throw new Error(
      'Unsubscribe token signing is not configured: set UNSUBSCRIBE_TOKEN_SECRET'
    )
  }
  return secret
}

/**
 * Process unsubscribe request
 */
export async function processUnsubscribe(
  request: UnsubscribeRequest,
  metadata?: {
    ipAddress?: string
    userAgent?: string
  }
): Promise<UnsubscribeConfirmation> {
  const correlationId = generateCorrelationId()
  return runWithCorrelationIdAsync(correlationId, async () => {
    // Verify token is bound to this exact user/channel/category. A
    // category-scoped token cannot be widened by omitting `category`.
    if (
      !verifyUnsubscribeToken(
        request.token,
        request.userId,
        request.channel,
        request.category
      )
    ) {
      throw new Error('Invalid or expired unsubscribe token')
    }

    const categories = request.category
      ? [request.category]
      : ([
          'portfolio_updates',
          'rebalance_alerts',
          'yield_claims',
          'risk_alerts',
          'system_updates',
          'marketing',
        ] as NotificationCategory[])

    // Disable preferences
    for (const category of categories) {
      const existing = await getUserPreference(
        request.userId,
        request.channel,
        category
      )

      await setPreference(request.userId, request.channel, category, false, {
        updatedBy: 'user',
      })

      // Log unsubscribe action with the preference's real prior state.
      await logPreferenceChange({
        userId: request.userId,
        action: 'unsubscribed',
        channel: request.channel,
        category,
        previousValue: existing?.enabled ?? false,
        newValue: false,
        changedBy: 'user',
        metadata: {
          reason: request.reason,
          ipAddress: metadata?.ipAddress,
          userAgent: metadata?.userAgent,
        },
      })
    }

    const confirmation: UnsubscribeConfirmation = {
      requestId: generateCorrelationId(),
      userId: request.userId,
      channel: request.channel,
      categories,
      confirmedAt: new Date(),
      ipAddress: metadata?.ipAddress,
      userAgent: metadata?.userAgent,
    }

    logger.info(`[Notifications] Unsubscribe processed`, {
      correlationId,
      userId: request.userId,
      channel: request.channel,
      categories,
      reason: request.reason,
    })

    return confirmation
  })
}

/**
 * Get delivery status for a user's notifications (#699).
 *
 * Aggregates per-channel delivery state from the two durable delivery
 * stores — `message_deliveries` (Telegram/WhatsApp, user-scoped) and
 * `outbound_notifications` (email/sms/whatsapp/telegram queue) — so callers
 * get a real per-channel report instead of a placeholder.
 */
export async function getDeliveryStatus(
  userId: string
): Promise<NotificationDeliveryStatus[]> {
  const [messages, outbound] = await Promise.all([
    db.messageDelivery.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    }),
    db.outboundNotification.findMany({
      orderBy: { updatedAt: 'desc' },
      take: 500,
    }),
  ])

  const byKey = new Map<string, NotificationDeliveryStatus>()

  const keyFor = (channel: string, category: string) =>
    `${channel}::${category}`

  const toChannel = (raw: string): NotificationChannel => {
    const lower = raw.toLowerCase()
    if (
      lower === 'telegram' ||
      lower === 'whatsapp' ||
      lower === 'email' ||
      lower === 'sms' ||
      lower === 'push'
    )
      return lower
    return 'email'
  }

  const toCategory = (raw: unknown): NotificationCategory => {
    const lower = String(raw ?? '').toLowerCase()
    const known: NotificationCategory[] = [
      'portfolio_updates',
      'rebalance_alerts',
      'yield_claims',
      'risk_alerts',
      'system_updates',
      'marketing',
    ]
    return (known as string[]).includes(lower)
      ? (lower as NotificationCategory)
      : 'system_updates'
  }

  for (const msg of messages as Array<{
    channel: string
    category: string
    status: string
    deliveredAt: Date | null
    updatedAt: Date
    lastError: string | null
    attempts: number
  }>) {
    const channel = toChannel(msg.channel)
    const category = toCategory(msg.category)
    const key = keyFor(channel, category)
    const existing = byKey.get(key)
    const delivered = msg.status === 'DELIVERED' && msg.deliveredAt
    const failed = msg.status === 'FAILED' || msg.status === 'DEAD_LETTER'
    if (!existing) {
      byKey.set(key, {
        userId,
        channel,
        category,
        lastDeliveredAt: delivered ? (msg.deliveredAt as Date) : undefined,
        lastFailedAt: failed ? msg.updatedAt : undefined,
        failureCount: failed ? 1 : 0,
        lastError: failed ? (msg.lastError ?? undefined) : undefined,
      })
    } else {
      if (
        delivered &&
        (!existing.lastDeliveredAt ||
          msg.deliveredAt! > existing.lastDeliveredAt)
      ) {
        existing.lastDeliveredAt = msg.deliveredAt as Date
      }
      if (failed) {
        existing.failureCount += 1
        if (!existing.lastFailedAt || msg.updatedAt > existing.lastFailedAt) {
          existing.lastFailedAt = msg.updatedAt
          existing.lastError = msg.lastError ?? undefined
        }
      }
    }
  }

  // Outbound queue rows carry the recipient in `payload`, not a userId
  // column, so they can only refine channel-level state (latest failure /
  // delivery timestamps) — per-user attribution stays with message_deliveries.
  for (const row of outbound as Array<{
    channel: string
    status: string
    updatedAt: Date
    lastError: string | null
    payload: unknown
  }>) {
    const channel = toChannel(row.channel)
    const payload = (row.payload ?? {}) as Record<string, unknown>
    const category = toCategory(
      payload['category'] ?? payload['notificationCategory'] ?? 'system_updates'
    )
    const key = keyFor(channel, category)
    const existing = byKey.get(key)
    const failed = row.status === 'DEAD'
    const delivered = row.status === 'DELIVERED'
    if (!existing) {
      byKey.set(key, {
        userId,
        channel,
        category,
        lastDeliveredAt: undefined,
        lastFailedAt: failed ? row.updatedAt : undefined,
        failureCount: failed ? 1 : 0,
        lastError: failed ? (row.lastError ?? undefined) : undefined,
      })
    } else if (failed && !delivered) {
      existing.failureCount += 1
      if (!existing.lastFailedAt || row.updatedAt > existing.lastFailedAt) {
        existing.lastFailedAt = row.updatedAt
        existing.lastError = row.lastError ?? undefined
      }
    }
  }

  return [...byKey.values()]
}

// Keys that must never reach the audit trail even if a caller stuffs them
// into preference metadata (#995).
const SENSITIVE_METADATA_KEY =
  /secret|token|password|authorization|api[_-]?key|credential/i

function sanitizeAuditValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    return undefined
  }
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined
    seen.add(value)
    return value
      .map((v) => sanitizeAuditValue(v, seen))
      .filter((v) => v !== undefined)
  }
  if (value !== null && typeof value === 'object') {
    if (seen.has(value)) return undefined
    seen.add(value)
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value)) {
      if (SENSITIVE_METADATA_KEY.test(key)) continue
      const sanitized = sanitizeAuditValue(v, seen)
      if (sanitized !== undefined) out[key] = sanitized
    }
    return out
  }
  return value
}

/**
 * #995 — audit metadata is persisted as JSON. Strip non-serializable values
 * (undefined, functions, symbols), redact secret-looking keys, and round-trip
 * through JSON so only a `Prisma.InputJsonValue`-safe shape is written.
 */
export function sanitizeAuditMetadata(
  metadata: Record<string, unknown> | undefined
): Prisma.InputJsonValue | undefined {
  if (metadata === undefined) return undefined
  try {
    const sanitized = sanitizeAuditValue(metadata)
    const json = JSON.stringify(sanitized)
    if (json === undefined) return undefined
    return JSON.parse(json) as Prisma.InputJsonValue
  } catch {
    logger.warn(
      '[Notifications] Dropping non-serializable preference audit metadata'
    )
    return undefined
  }
}

/**
 * Log preference change to audit trail
 */
async function logPreferenceChange(
  log: Omit<NotificationPreferenceAuditLog, 'id' | 'changedAt'>
): Promise<void> {
  await db.notificationPreferenceAuditLog.create({
    data: {
      userId: log.userId,
      action: log.action,
      channel: log.channel,
      category: log.category,
      previousValue: log.previousValue,
      newValue: log.newValue,
      changedBy: log.changedBy,
      changedAt: new Date(),
      metadata: sanitizeAuditMetadata(log.metadata),
    },
  })
}

/**
 * Get audit log for a user's preferences
 */
export async function getPreferenceAuditLog(
  userId: string,
  limit: number = 50
): Promise<NotificationPreferenceAuditLog[]> {
  const logs = await db.notificationPreferenceAuditLog.findMany({
    where: { userId },
    orderBy: { changedAt: 'desc' },
    take: limit,
  })
  return logs as NotificationPreferenceAuditLog[]
}

function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

/**
 * Get current hour (0-23) in a specific timezone (#996).
 *
 * Invalid IANA timezones fall back to UTC rather than throwing inside
 * `Intl.DateTimeFormat`, and any unexpected formatted output falls back to
 * the UTC hour so quiet-hours logic never sees NaN. `hourCycle: 'h23'`
 * guarantees a 0-23 range (hour12 formatting can emit "24" at midnight).
 */
export function getHourInTimezone(date: Date, timezone: string): number {
  const tz =
    typeof timezone === 'string' && isValidTimeZone(timezone) ? timezone : 'UTC'
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(date)
    const hour = parseInt(formatted, 10)
    if (!Number.isNaN(hour) && hour >= 0 && hour <= 23) return hour
  } catch {
    // fall through to UTC
  }
  return date.getUTCHours()
}
