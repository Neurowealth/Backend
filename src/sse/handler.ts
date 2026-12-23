import { Request, Response } from 'express'
import { config } from '../config/env'
import db from '../db'
import { logger } from '../utils/logger'
import { authenticateStreamRequest } from '../middleware/streamAuth'
import { subscribeToUserStream } from '../events/hub'
import { REPLAY_PAGE_LIMIT, readAfterSeq } from '../events/store'
import { countSseConnectionsFor, registerSseConnection } from './registry'
import { type UserEventTopic, type UserEventEnvelope } from '../events/types'

// Narrow shapes for the expected query/header fields instead of casting
// `req.query`/`req.headers` to `any` (#980); values are further validated
// below via `firstString`/`parseSafeEventSeq` before use.
type SseQuery = {
  topics?: string | string[]
  afterSeq?: string | string[]
  ticket?: string | string[]
}

type SseHeaders = {
  'last-event-id'?: string | string[]
  authorization?: string | string[]
  'sec-websocket-protocol'?: string | string[]
}

function firstString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

function parseNonNegativeInt(value: string | undefined): number | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null
  return parsed
}

export const SSE_HEARTBEAT_MS = 15000
export const SSE_MAX_BUFFER_BYTES = 64 * 1024 // 64KB backpressure threshold
/**
 * Events one SSE replay page may deliver. Bounded by the shared replay limit,
 * and kept at the transport's historical 500-event page size so a backlog
 * larger than one page always reports an explicit truncation marker.
 */
export const SSE_REPLAY_PAGE_LIMIT = Math.min(500, REPLAY_PAGE_LIMIT)

/**
 * Parse an SSE sequence cursor (`Last-Event-ID` header or `afterSeq` query param).
 * Accepts only non-negative base-10 integer strings within JS safe integer range
 * (`0 <= n <= Number.MAX_SAFE_INTEGER`). Returns `null` when absent or invalid.
 */
export function parseSafeEventSeq(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null
  return parsed
}

/**
 * Parse a Last-Event-ID / afterSeq candidate (#991). Accepts only safe
 * non-negative integers written as plain digits — `parseInt` partial parses
 * ('10abc', '10.5', '1e3'), negatives, and unsafe magnitudes are rejected so a
 * malformed id can never produce an invalid replay cursor. Returns null when
 * the value is absent or malformed.
 */
export function parseSseAfterSeq(value: unknown): number | null {
  return parseSafeEventSeq(value)
}

export async function handleSseConnection(
  req: Request,
  res: Response
): Promise<void> {
  let closed = false
  let heartbeatInterval: NodeJS.Timeout | null = null
  let sessionTimer: NodeJS.Timeout | null = null
  let unsubscribe: (() => void) | null = null
  let unregister: (() => void) | null = null

  function cleanup() {
    closed = true
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval)
      heartbeatInterval = null
    }
    if (sessionTimer) {
      clearInterval(sessionTimer)
      sessionTimer = null
    }
    if (unregister) {
      unregister()
      unregister = null
    }
    if (unsubscribe) {
      try {
        unsubscribe()
      } catch (err) {
        logger.debug('SSE unsubscribe failed during cleanup', { err })
      }
      unsubscribe = null
    }
  }

  /** Terminal close from revocation or failed session recheck. */
  function closeStream(reason: string) {
    if (closed) return
    if (!res.destroyed && !res.writableEnded) {
      try {
        res.write(
          `event: session_revoked\ndata: ${JSON.stringify({ reason })}\n\n`
        )
      } catch (err) {
        logger.debug('SSE write of session_revoked failed; socket may already be gone', {
          err,
          reason,
        })
      }
    }
    cleanup()
    if (!res.destroyed && !res.writableEnded) res.end()
  }

  // Attach close listener immediately before any asynchronous operation
  req.on('close', () => {
    cleanup()
  })

  const headers: SseHeaders = {
    'last-event-id': req.headers['last-event-id'],
    authorization: req.headers.authorization,
    'sec-websocket-protocol': req.headers['sec-websocket-protocol'],
  }
  const query: SseQuery = {
    topics: req.query.topics as string | string[] | undefined,
    afterSeq: req.query.afterSeq as string | string[] | undefined,
    ticket: req.query.ticket as string | string[] | undefined,
  }

  const auth = await authenticateStreamRequest(
    headers as Record<string, string | string[] | undefined>,
    query as Record<string, string | string[] | undefined>
  )

  if (closed || res.destroyed) {
    cleanup()
    return
  }

  if (
    !auth.ok ||
    !auth.viewerUserId ||
    !auth.streamUserId ||
    !auth.allowedTopics
  ) {
    res
      .status(auth.ok ? 401 : (auth.status ?? 401))
      .json({ error: auth.error || 'Unauthorized' })
    return
  }

  // Parse requested topics
  const requestedTopicsStr = firstString(query.topics) ?? ''
  const requestedTopics = requestedTopicsStr
    ? (requestedTopicsStr.split(',').map((t) => t.trim()) as UserEventTopic[])
    : auth.allowedTopics

  // Intersect with allowedTopics
  const activeTopics = requestedTopics.filter((t) =>
    auth.allowedTopics!.includes(t)
  )
  if (activeTopics.length === 0) {
    res.status(403).json({ error: 'No permitted topics selected' })
    return
  }

  const viewerUserId = auth.viewerUserId
  const streamUserId = auth.streamUserId

  // #904 — same per-user concurrency cap as the WebSocket transport. Checked
  // before headers so an over-cap caller gets a clean 429, never a stream.
  if (
    countSseConnectionsFor(viewerUserId) >=
    config.websocket.maxConnectionsPerUser
  ) {
    res.status(429).json({ error: 'Too many concurrent connections' })
    return
  }

  // Configure SSE HTTP headers
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders()

  // Register before any await (replay) so the cap and revocation hooks see
  // this stream immediately.
  unregister = registerSseConnection({
    viewerUserId,
    streamUserId,
    close: closeStream,
  })

  // Check Last-Event-ID or afterSeq (must be a non-negative integer). A
  // malformed value in either returns an explicit error rather than
  // silently falling back, so a buggy client finds out immediately.
  const lastEventIdHeader = firstString(req.headers['last-event-id'])
  const afterSeqParam = firstString(req.query.afterSeq as string | string[] | undefined)
  const parsedLastEventId = parseNonNegativeInt(lastEventIdHeader)
  const parsedAfterSeq = parseNonNegativeInt(afterSeqParam)

  if (lastEventIdHeader !== undefined && parsedLastEventId === null) {
    res.write(
      `event: error\ndata: ${JSON.stringify({ error: 'invalid_last_event_id' })}\n\n`
    )
    cleanup()
    res.end()
    return
  }
  if (afterSeqParam !== undefined && parsedAfterSeq === null) {
    res.write(
      `event: error\ndata: ${JSON.stringify({ error: 'invalid_after_seq' })}\n\n`
    )
    cleanup()
    res.end()
    return
  }

  const afterSeq = parsedLastEventId ?? parsedAfterSeq ?? 0

  let isReplaying = afterSeq > 0
  const liveBuffer: UserEventEnvelope[] = []
  const deliveredSeqs = new Set<string>()

  // Subscribe to live hub events FIRST to avoid missing envelopes during replay
  unsubscribe = subscribeToUserStream({
    streamUserId,
    viewerUserId,
    deliver: (envelope: UserEventEnvelope) => {
      if (closed || res.destroyed || res.writableEnded) return

      // Filter by active topics
      if (!activeTopics.includes(envelope.topic)) return

      if (isReplaying) {
        liveBuffer.push(envelope)
        return
      }

      const seqStr = String(envelope.seq)
      if (deliveredSeqs.has(seqStr)) return
      deliveredSeqs.add(seqStr)

      // Backpressure check
      if (res.writableLength > SSE_MAX_BUFFER_BYTES) {
        res.write(
          `event: overflow\ndata: ${JSON.stringify({ message: 'Connection dropped due to slow consumer buffer overflow' })}\n\n`
        )
        cleanup()
        res.end()
        return
      }

      res.write(
        `id: ${envelope.seq}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope.payload)}\n\n`
      )
    },
    close: () => {
      cleanup()
      if (!res.destroyed && !res.writableEnded) res.end()
    },
  })

  // Perform replay if requested
  if (afterSeq > 0) {
    const pageLimit = SSE_REPLAY_PAGE_LIMIT
    try {
      // Ask for one extra row so a full page with more retained history behind
      // it is detectable. The durable store bounds the page itself.
      const retained = await readAfterSeq({
        userId: streamUserId,
        afterSeq,
        topics: activeTopics,
        limit: pageLimit + 1,
      })

      if (closed || res.destroyed || res.writableEnded) {
        cleanup()
        return
      }

      let hasMore = retained.length > pageLimit
      const retainedEvents = hasMore ? retained.slice(0, pageLimit) : retained

      // When the shared store limit clamps the page to its own maximum, the
      // extra row never arrives; probe for a follow-up row instead.
      if (!hasMore && retainedEvents.length === pageLimit) {
        const lastSeq = retainedEvents[retainedEvents.length - 1].seq
        const more = await db.userEvent.findFirst({
          where: {
            userId: streamUserId,
            topic: { in: activeTopics },
            seq: { gt: BigInt(lastSeq) },
          },
          orderBy: { seq: 'asc' },
          select: { seq: true },
        })
        if (closed || res.destroyed || res.writableEnded) {
          cleanup()
          return
        }
        hasMore = more !== null && more !== undefined
      }

      if (retainedEvents.length === 0 && afterSeq > 0) {
        const earliest = await db.userEvent.findFirst({
          where: { userId: streamUserId },
          orderBy: { seq: 'asc' },
        })
        if (closed || res.destroyed || res.writableEnded) {
          cleanup()
          return
        }
        if (earliest && Number(earliest.seq) > afterSeq) {
          res.write(
            `event: replay_truncated\ndata: ${JSON.stringify({ earliestAvailableSeq: Number(earliest.seq) })}\n\n`
          )
        }
      }

      let lastDeliveredSeq = afterSeq
      for (const evt of retainedEvents) {
        if (closed || res.destroyed || res.writableEnded) {
          cleanup()
          return
        }
        const seqStr = String(evt.seq)
        deliveredSeqs.add(seqStr)
        lastDeliveredSeq = evt.seq
        res.write(
          `id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt.payload)}\n\n`
        )
      }

      if (hasMore) {
        // Never let live frames advance Last-Event-ID past the un-replayed
        // tail. Emit an explicit truncation marker and close; the client
        // reconnects with Last-Event-ID = lastDeliveredSeq for the next page.
        if (!closed && !res.destroyed && !res.writableEnded) {
          res.write(
            `event: replay_truncated\ndata: ${JSON.stringify({
              reason: 'page_limit',
              earliestAvailableSeq: lastDeliveredSeq + 1,
              lastDeliveredSeq,
              hasMore: true,
            })}\n\n`
          )
        }
        cleanup()
        if (!res.destroyed && !res.writableEnded) res.end()
        return
      }
    } catch (err: any) {
      logger.warn('[SSE] Failed to replay retained events', {
        error: err?.message ?? String(err),
      })
    }
  }

  // End of replay: flush the buffered live envelopes deduped by seq
  isReplaying = false
  for (const envelope of liveBuffer) {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup()
      return
    }

    const seqStr = String(envelope.seq)
    if (deliveredSeqs.has(seqStr)) continue
    deliveredSeqs.add(seqStr)

    if (res.writableLength > SSE_MAX_BUFFER_BYTES) {
      res.write(
        `event: overflow\ndata: ${JSON.stringify({ message: 'Connection dropped due to slow consumer buffer overflow' })}\n\n`
      )
      cleanup()
      res.end()
      return
    }

    res.write(
      `id: ${envelope.seq}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope.payload)}\n\n`
    )
  }
  liveBuffer.length = 0

  if (closed || res.destroyed || res.writableEnded) {
    cleanup()
    return
  }

  // Periodic heartbeat
  heartbeatInterval = setInterval(() => {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup()
      return
    }
    res.write(': keep-alive\n\n')
  }, SSE_HEARTBEAT_MS)

  // Periodic session recheck (#904) — the SSE counterpart of the WS
  // connection's recheck. A transient DB error keeps the stream alive; a
  // definitive revocation (logout, expiry, deactivated account) ends it.
  const recheck = auth.recheck
  if (recheck) {
    sessionTimer = setInterval(() => {
      void (async () => {
        if (closed) return
        try {
          const result = await recheck()
          if (!result.ok) {
            logger.info('[SSE] Session no longer valid — closing stream', {
              streamUserId,
              reason: result.message,
            })
            closeStream(result.message ?? 'Session revoked')
          }
        } catch (error) {
          logger.warn('[SSE] Session recheck failed — keeping stream', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })()
    }, config.websocket.sessionRecheckMs)
  }
}
