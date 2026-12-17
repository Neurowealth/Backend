/**
 * WebSocket handshake authentication and topic scoping (#316).
 *
 * Runs the SAME checks as src/middleware/authenticate.ts — signature, live
 * session row, expiry, active user — rather than a socket-flavoured variant of
 * them, because "the WebSocket auth path" is exactly the sort of place a second
 * set of rules rots. There is no anonymous fallback: a handshake that does not
 * authenticate is closed before a single byte of user data is written.
 *
 * ── Where the token comes from ────────────────────────────────────────────────
 * `Authorization: Bearer <jwt>` for server-side clients, or the
 * `Sec-WebSocket-Protocol: bearer, <jwt>` subprotocol pair for browsers, which
 * cannot set headers on a WebSocket. A `?token=` query parameter is deliberately
 * NOT accepted: URLs land in access logs, proxy logs, and referrers, and this
 * token is a live session.
 */

import type { IncomingMessage } from 'node:http'
import { SubAccountPermission } from '@prisma/client'
import { JwtAdapter } from '../config'
import db from '../db'
import { logger } from '../utils/logger'
import { USER_EVENT_TOPICS, type UserEventTopic } from '../events/types'

export interface AuthenticatedHandshake {
  /** Identity that authenticated — always the token holder. */
  viewerUserId: string
  /** Stream to bind to: the viewer's own, or a permitted child's. */
  streamUserId: string
  sessionId: string
  token: string
  /** Topics this connection is allowed to subscribe to. */
  allowedTopics: UserEventTopic[]
  delegated: boolean
}

export type HandshakeFailure =
  | { ok: false; code: 4401; reason: 'unauthorized'; message: string }
  | { ok: false; code: 4403; reason: 'forbidden'; message: string }

export type HandshakeResult =
  { ok: true; auth: AuthenticatedHandshake } | HandshakeFailure

/**
 * Topics a parent may see on a child's stream, per sub-account permission.
 *
 * VIEW is read-only visibility, so it opens the read-only topics. Strategy
 * changes are a management concern and ride on MANAGE_STRATEGY — the same split
 * the REST routes enforce. DEPOSIT/WITHDRAW grant the ability to move money on
 * the child's behalf, and the resulting confirmations are already covered by
 * `transactions` under VIEW, so they add no topics of their own.
 */
const TOPICS_BY_PERMISSION: Partial<
  Record<SubAccountPermission, UserEventTopic[]>
> = {
  VIEW: ['portfolio', 'transactions', 'agent', 'alerts'],
  MANAGE_STRATEGY: ['strategies'],
}

function topicsForPermissions(
  permissions: SubAccountPermission[]
): UserEventTopic[] {
  return Array.from(
    new Set(permissions.flatMap((p) => TOPICS_BY_PERMISSION[p] ?? []))
  ) as UserEventTopic[]
}

export type DelegatedStreamAccessResult =
  { ok: true; allowedTopics: UserEventTopic[] } | { ok: false; message: string }

/**
 * Re-resolve a delegated stream's grant from the database. Used both at
 * handshake and by live WS/SSE rechecks so a revoked or narrowed sub-account
 * grant takes effect without waiting for a reconnect.
 *
 * Database errors are thrown, not turned into a denial: callers decide whether
 * a transient blip should fail closed (handshake) or keep an existing stream
 * alive until the next check (periodic recheck).
 */
export async function verifyDelegatedStreamAccess(
  viewerUserId: string,
  streamUserId: string
): Promise<DelegatedStreamAccessResult> {
  const grant = await db.subAccount.findUnique({
    where: {
      parentUserId_childUserId: {
        parentUserId: viewerUserId,
        childUserId: streamUserId,
      },
    },
    select: { permissions: true, status: true },
  })

  if (!grant || grant.status !== 'ACTIVE') {
    return { ok: false, message: 'Sub-account grant revoked' }
  }

  const allowedTopics = topicsForPermissions(grant.permissions)
  if (allowedTopics.length === 0) {
    return {
      ok: false,
      message: 'Sub-account grant carries no readable topics',
    }
  }

  return { ok: true, allowedTopics }
}

const unauthorized = (message: string): HandshakeFailure => ({
  ok: false,
  code: 4401,
  reason: 'unauthorized',
  message,
})

const forbidden = (message: string): HandshakeFailure => ({
  ok: false,
  code: 4403,
  reason: 'forbidden',
  message,
})

/**
 * Extract the bearer token from the Authorization header or the
 * `Sec-WebSocket-Protocol` pair. Returns null when neither carries one.
 */
export function extractHandshakeToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  if (header?.startsWith('Bearer ')) {
    const token = header.slice(7).trim()
    if (token.length > 0) return token
  }

  const protocols = req.headers['sec-websocket-protocol']
  if (typeof protocols === 'string') {
    const parts = protocols.split(',').map((p) => p.trim())
    const marker = parts.findIndex((p) => p === 'bearer')
    if (marker !== -1 && parts[marker + 1]) return parts[marker + 1]
  }

  return null
}

/** Read the optional `?actor=<userId>` scoping parameter off the upgrade URL. */
export function extractActorParam(req: IncomingMessage): string | null {
  try {
    const url = new URL(req.url ?? '/', 'http://placeholder')
    const actor = url.searchParams.get('actor')?.trim()
    return actor && actor.length > 0 ? actor : null
  } catch {
    return null
  }
}

type SessionCheckResult =
  | { ok: true; userId: string; sessionId: string }
  | { ok: false; message: string }

/**
 * Shared live-session checks for both verification entry points below.
 * `revokedAt` matters here: revocation sets the column rather than deleting
 * the row, so a recheck that ignored it would never close a revoked socket or
 * SSE stream.
 */
function validateSessionRecord(
  session: {
    id: string
    expiresAt: Date
    revokedAt: Date | null
    user: { id: string; isActive: boolean }
  } | null
): SessionCheckResult {
  if (!session) return { ok: false, message: 'Session not found' }
  if (session.revokedAt) return { ok: false, message: 'Session revoked' }
  if (session.expiresAt < new Date())
    return { ok: false, message: 'Session expired' }
  if (!session.user.isActive)
    return { ok: false, message: 'User account is inactive' }

  return { ok: true, userId: session.user.id, sessionId: session.id }
}

/**
 * Verify the session behind a token, exactly as requireAuth does.
 * Reused by the periodic recheck on live connections, which is why it is
 * separate from the handshake itself.
 */
export async function verifySessionToken(
  token: string
): Promise<SessionCheckResult> {
  const payload = await JwtAdapter.validateToken<{ id: string }>(token)
  if (!payload) return { ok: false, message: 'Invalid token' }

  const session = await db.session.findUnique({
    where: { token },
    include: { user: { select: { id: true, isActive: true } } },
  })

  return validateSessionRecord(session)
}

/**
 * Verify a live session by id. Used by the SSE recheck for ticket-based
 * streams: the single-use ticket carries the session id but never the bearer
 * token, so re-verification cannot replay the ticket itself.
 */
export async function verifySessionById(
  sessionId: string
): Promise<SessionCheckResult> {
  const session = await db.session.findUnique({
    where: { id: sessionId },
    include: { user: { select: { id: true, isActive: true } } },
  })

  return validateSessionRecord(session)
}

/**
 * Authenticate an upgrade request and resolve the stream it may read.
 *
 * For a delegated connection (`?actor=` naming someone other than the token
 * holder) the sub-account grant is looked up server-side and the topic set is
 * derived from its permissions — the client's opinion about what it may read is
 * never consulted, only its opinion about what it wants.
 */
export async function authenticateHandshake(
  req: IncomingMessage
): Promise<HandshakeResult> {
  const token = extractHandshakeToken(req)
  if (!token) {
    return unauthorized('Missing bearer token')
  }

  let session: Awaited<ReturnType<typeof verifySessionToken>>
  try {
    session = await verifySessionToken(token)
  } catch (error) {
    logger.error('[WS] Handshake verification error', {
      error: error instanceof Error ? error.message : String(error),
    })
    return unauthorized('Authentication failed')
  }

  if (!session.ok) return unauthorized(session.message)

  const viewerUserId = session.userId
  const actor = extractActorParam(req)

  if (!actor || actor === viewerUserId) {
    return {
      ok: true,
      auth: {
        viewerUserId,
        streamUserId: viewerUserId,
        sessionId: session.sessionId,
        token,
        allowedTopics: [...USER_EVENT_TOPICS],
        delegated: false,
      },
    }
  }

  // Delegated: the same ACTIVE-grant rule requireSubAccountPermission applies.
  let grant: DelegatedStreamAccessResult
  try {
    grant = await verifyDelegatedStreamAccess(viewerUserId, actor)
  } catch (error) {
    logger.error('[WS] Sub-account lookup failed during handshake', {
      error: error instanceof Error ? error.message : String(error),
    })
    return forbidden('Forbidden')
  }

  if (!grant.ok) {
    return forbidden('No active sub-account grant for the requested actor')
  }

  const allowedTopics = grant.allowedTopics

  logger.info('[WS] Delegated stream access granted', {
    parentUserId: viewerUserId,
    childUserId: actor,
    topics: allowedTopics,
  })

  return {
    ok: true,
    auth: {
      viewerUserId,
      streamUserId: actor,
      sessionId: session.sessionId,
      token,
      allowedTopics,
      delegated: true,
    },
  }
}
