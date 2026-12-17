import crypto from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { config, JwtAdapter } from '../config'
import db from '../db'
import { logger } from '../utils/logger'
import { USER_EVENT_TOPICS, type UserEventTopic } from '../events/types'
import {
  verifyDelegatedStreamAccess,
  verifySessionById,
  verifySessionToken,
} from '../ws/auth'
import { safeEqual } from '../utils/safeCompare'

const STREAM_TICKET_SECRET = config.jwt.seed
const usedTicketIds = new Set<string>()

export interface StreamTicketPayload {
  ticketId: string
  viewerUserId: string
  streamUserId: string
  allowedTopics: UserEventTopic[]
  exp: number
  /** Session the ticket was minted from, for the long-lived SSE recheck. */
  sessionId?: string
}

/**
 * Creates a signed, single-use, ~60s TTL stream ticket for browser EventSource SSE connections.
 */
export function createStreamTicket(
  viewerUserId: string,
  streamUserId: string = viewerUserId,
  allowedTopics: UserEventTopic[] = [...USER_EVENT_TOPICS],
  sessionId?: string
): string {
  const ticketId = crypto.randomUUID()
  const exp = Math.floor(Date.now() / 1000) + 60 // 60s TTL

  const payload: StreamTicketPayload = {
    ticketId,
    viewerUserId,
    streamUserId,
    allowedTopics,
    exp,
    ...(sessionId ? { sessionId } : {}),
  }

  const payloadStr = JSON.stringify(payload)
  const signature = crypto
    .createHmac('sha256', STREAM_TICKET_SECRET)
    .update(payloadStr)
    .digest('base64url')

  const token = `${Buffer.from(payloadStr).toString('base64url')}.${signature}`
  return token
}

/**
 * Validates a single-use stream ticket. Returns null if expired, tampered with, or already used.
 */
export function verifyStreamTicket(
  ticketToken: string
): StreamTicketPayload | null {
  try {
    const parts = ticketToken.split('.')
    if (parts.length !== 2) return null

    const [payloadB64, signature] = parts
    const payloadStr = Buffer.from(payloadB64, 'base64url').toString('utf8')

    const expectedSig = crypto
      .createHmac('sha256', STREAM_TICKET_SECRET)
      .update(payloadStr)
      .digest('base64url')

    if (!safeEqual(signature, expectedSig)) return null

    const payload: StreamTicketPayload = JSON.parse(payloadStr)

    if (payload.exp < Math.floor(Date.now() / 1000)) {
      return null
    }

    // Single-use check
    if (usedTicketIds.has(payload.ticketId)) {
      logger.warn('[StreamAuth] Stream ticket replay attempt detected', {
        ticketId: payload.ticketId,
      })
      return null
    }

    usedTicketIds.add(payload.ticketId)

    // Auto-clean ticket ID after TTL
    const cleanupTimer = setTimeout(() => {
      usedTicketIds.delete(payload.ticketId)
    }, 65000)

    cleanupTimer.unref()

    return payload
  } catch (error) {
    return null
  }
}

/**
 * Transport-neutral authentication for streaming requests (WS / SSE).
 * Supports Authorization Bearer header, Sec-WebSocket-Protocol header, or ?ticket= URL param.
 */
export async function authenticateStreamRequest(
  headers: Record<string, string | string[] | undefined>,
  query: Record<string, string | string[] | undefined>
): Promise<{
  ok: boolean
  viewerUserId?: string
  streamUserId?: string
  allowedTopics?: UserEventTopic[]
  error?: string
  /** HTTP status to use for a handshake rejection (defaults to 401). */
  status?: 401 | 403
  /**
   * Re-verifies the underlying session and, for delegated streams, the
   * sub-account grant for a long-lived connection (SSE). Reuses the WS
   * session checks; absent only for legacy sessionless self-streams.
   */
  recheck?: () => Promise<{ ok: boolean; message?: string }>
}> {
  const delegatedRecheck =
    (
      viewerUserId: string,
      streamUserId: string,
      allowedTopics: UserEventTopic[]
    ) =>
    async (): Promise<{ ok: boolean; message?: string }> => {
      const grant = await verifyDelegatedStreamAccess(
        viewerUserId,
        streamUserId
      )
      if (!grant.ok) return grant
      if (allowedTopics.some((t) => !grant.allowedTopics.includes(t))) {
        return { ok: false, message: 'Sub-account permissions changed' }
      }
      return { ok: true }
    }

  // 1. Check ticket param (for SSE EventSource)
  const ticket = typeof query.ticket === 'string' ? query.ticket.trim() : null
  if (ticket) {
    const ticketPayload = verifyStreamTicket(ticket)
    if (!ticketPayload) {
      return {
        ok: false,
        error: 'Invalid, expired, or already-used stream ticket',
      }
    }
    const viewerUserId = ticketPayload.viewerUserId
    const streamUserId = ticketPayload.streamUserId
    const delegated = viewerUserId !== streamUserId
    let allowedTopics = ticketPayload.allowedTopics

    if (delegated) {
      let grant
      try {
        grant = await verifyDelegatedStreamAccess(viewerUserId, streamUserId)
      } catch (error) {
        logger.error('[StreamAuth] Sub-account lookup failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        return { ok: false, error: 'Forbidden', status: 403 }
      }
      if (!grant.ok) {
        return { ok: false, error: grant.message, status: 403 }
      }
      allowedTopics = allowedTopics.filter((t) =>
        grant.allowedTopics.includes(t)
      )
      if (allowedTopics.length === 0) {
        return { ok: false, error: 'Forbidden', status: 403 }
      }
    }

    const sessionId = ticketPayload.sessionId
    const sessionRecheck = sessionId
      ? () => verifySessionById(sessionId)
      : undefined
    const grantRecheck = delegated
      ? delegatedRecheck(viewerUserId, streamUserId, allowedTopics)
      : undefined

    const recheck =
      sessionRecheck || grantRecheck
        ? async () => {
            if (sessionRecheck) {
              const session = await sessionRecheck()
              if (!session.ok) return session
            }
            if (grantRecheck) {
              return grantRecheck()
            }
            return { ok: true }
          }
        : undefined

    return {
      ok: true,
      viewerUserId,
      streamUserId,
      allowedTopics,
      recheck,
    }
  }

  // 2. Check Authorization header
  const authHeader =
    typeof headers.authorization === 'string' ? headers.authorization : null
  let bearerToken: string | null = null
  if (authHeader?.startsWith('Bearer ')) {
    bearerToken = authHeader.slice(7).trim()
  }

  if (bearerToken) {
    const verified = await verifySessionToken(bearerToken)
    if (!verified.ok) {
      return { ok: false, error: verified.message }
    }

    const actorRaw = query.actor
    const actor =
      typeof actorRaw === 'string' && actorRaw.trim().length > 0
        ? actorRaw.trim()
        : null

    if (actor && actor !== verified.userId) {
      let grant
      try {
        grant = await verifyDelegatedStreamAccess(verified.userId, actor)
      } catch (error) {
        logger.error('[StreamAuth] Sub-account lookup failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        return { ok: false, error: 'Forbidden', status: 403 }
      }
      if (!grant.ok) {
        return { ok: false, error: grant.message, status: 403 }
      }

      const allowedTopics = grant.allowedTopics
      const grantRecheck = delegatedRecheck(
        verified.userId,
        actor,
        allowedTopics
      )
      return {
        ok: true,
        viewerUserId: verified.userId,
        streamUserId: actor,
        allowedTopics,
        recheck: async () => {
          const session = await verifySessionToken(bearerToken)
          if (!session.ok) return session
          return grantRecheck()
        },
      }
    }

    return {
      ok: true,
      viewerUserId: verified.userId,
      streamUserId: verified.userId,
      allowedTopics: [...USER_EVENT_TOPICS],
      recheck: () => verifySessionToken(bearerToken),
    }
  }

  return { ok: false, error: 'Missing bearer token or stream ticket' }
}
