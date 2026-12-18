import { EventEmitter } from 'node:events'
import {
  handleSseConnection,
  parseSafeEventSeq,
  parseSseAfterSeq,
} from '../../../src/sse/handler'
import {
  deliverToLocalSubscribers,
  countLocalSubscribers,
  resetHub,
} from '../../../src/events/hub'
import type { UserEventEnvelope } from '../../../src/events/types'
import { authenticateStreamRequest } from '../../../src/middleware/streamAuth'
import {
  getSseConnectionCount,
  resetSseConnectionsForTests,
} from '../../../src/sse/registry'
import { closeUserSockets } from '../../../src/ws/server'
import { config } from '../../../src/config/env'
import db from '../../../src/db'

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {},
}))

jest.mock('../../../src/utils/logger', () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}))

jest.mock('../../../src/middleware/streamAuth', () => ({
  authenticateStreamRequest: jest.fn().mockResolvedValue({
    ok: true,
    viewerUserId: 'user-1',
    streamUserId: 'user-1',
    allowedTopics: ['transfers', 'trades'],
  }),
}))

const mockDb = db as any

function envelope(partial: {
  seq: number
  type: string
  payload: Record<string, unknown>
}): UserEventEnvelope {
  return {
    streamUserId: 'user-1',
    authorizedViewers: ['user-1'],
    seq: partial.seq,
    topic: 'transfers' as UserEventEnvelope['topic'],
    type: partial.type as UserEventEnvelope['type'],
    payload: partial.payload,
    emittedAt: '2026-01-01T00:00:00.000Z',
    originId: 'test',
  }
}

describe('SSE Handler lifecycle and gap-free replay', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetHub()
    resetSseConnectionsForTests()
    ;(authenticateStreamRequest as jest.Mock).mockResolvedValue({
      ok: true,
      viewerUserId: 'user-1',
      streamUserId: 'user-1',
      allowedTopics: ['transfers', 'trades'],
    })
    mockDb.userEvent = {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    }
  })

  afterEach(() => {
    resetHub()
    resetSseConnectionsForTests()
  })

  function makeOpenStream() {
    const req: any = new EventEmitter()
    req.headers = {}
    req.query = { topics: 'transfers' }
    const writes: string[] = []
    const res: any = {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn((chunk: string) => {
        writes.push(chunk)
        return true
      }),
      end: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
    }
    return { req, res, writes }
  }

  it('cleans up timers and subscriptions on client disconnect during replay', async () => {
    jest.useFakeTimers()

    const req: any = new EventEmitter()
    req.headers = { 'last-event-id': '10' }
    req.query = { topics: 'transfers' }

    const res: any = {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
    }

    let resolveReplayQuery: (val: any) => void
    const replayPromise = new Promise((resolve) => {
      resolveReplayQuery = resolve
    })

    mockDb.userEvent.findMany.mockImplementation(async () => {
      // While replay is in flight, client disconnects
      req.emit('close')
      res.destroyed = true
      return replayPromise
    })

    const handlerPromise = handleSseConnection(req, res)

    // Verify subscriber was registered initially
    expect(countLocalSubscribers()).toBe(0) // Immediately cleaned up when req emitted close

    // Resolve the in-flight replay query
    resolveReplayQuery!([])
    await handlerPromise

    // Assert countLocalSubscribers back to 0
    expect(countLocalSubscribers()).toBe(0)

    // Assert no timers (e.g. heartbeat) left running
    expect(jest.getTimerCount()).toBe(0)

    jest.useRealTimers()
  })

  it('buffers events published mid-replay and delivers each event exactly once (deduped by seq)', async () => {
    const req: any = new EventEmitter()
    req.headers = { 'last-event-id': '10' }
    req.query = { topics: 'transfers' }

    const writes: string[] = []
    const res: any = {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn((chunk: string) => {
        writes.push(chunk)
        return true
      }),
      end: jest.fn(),
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
    }

    let resolveReplay: (events: any[]) => void
    const replayDeferred = new Promise<any[]>((resolve) => {
      resolveReplay = resolve
    })

    let replayEntered: () => void
    const replayEnteredPromise = new Promise<void>((resolve) => {
      replayEntered = resolve
    })

    mockDb.userEvent.findMany.mockImplementation(async () => {
      // Subscription is registered before replay starts.
      expect(countLocalSubscribers()).toBe(1)
      replayEntered!()

      // Mid-replay: hub receives an envelope that overlaps with replay (seq 11)
      // and a new live envelope (seq 12)
      deliverToLocalSubscribers(
        envelope({
          seq: 11,
          type: 'transfer.created',
          payload: { id: 't-1' },
        })
      )

      deliverToLocalSubscribers(
        envelope({
          seq: 12,
          type: 'transfer.settled',
          payload: { id: 't-2' },
        })
      )

      return replayDeferred
    })

    const handlerPromise = handleSseConnection(req, res)
    await replayEnteredPromise

    // Replay returns retained event seq 11
    resolveReplay!([
      {
        seq: BigInt(11),
        type: 'transfer.created',
        topic: 'transfers',
        payload: { id: 't-1' },
      },
    ])

    await handlerPromise

    // Inspect event delivery chunks
    const seq11Writes = writes.filter((w) => w.includes('id: 11'))
    const seq12Writes = writes.filter((w) => w.includes('id: 12'))

    // Assert seq 11 delivered exactly once (deduped between replay and live buffer)
    expect(seq11Writes.length).toBe(1)
    expect(seq11Writes[0]).toContain('event: transfer.created')

    // Assert seq 12 delivered from live buffer
    expect(seq12Writes.length).toBe(1)
    expect(seq12Writes[0]).toContain('event: transfer.settled')

    // Disconnect and assert cleanup
    req.emit('close')
    expect(countLocalSubscribers()).toBe(0)
  })

  it('returns 429 once the per-user SSE connection cap is reached', async () => {
    const cap = config.websocket.maxConnectionsPerUser
    const open: Array<{ req: any; res: any }> = []

    for (let i = 0; i < cap; i++) {
      const stream = makeOpenStream()
      open.push(stream)
      await handleSseConnection(stream.req, stream.res)
      expect(stream.res.flushHeaders).toHaveBeenCalled()
    }
    expect(getSseConnectionCount()).toBe(cap)

    const overCap = makeOpenStream()
    await handleSseConnection(overCap.req, overCap.res)

    expect(overCap.res.status).toHaveBeenCalledWith(429)
    expect(overCap.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(String) })
    )
    expect(overCap.res.flushHeaders).not.toHaveBeenCalled()
    expect(getSseConnectionCount()).toBe(cap)

    for (const stream of open) stream.req.emit('close')
    expect(getSseConnectionCount()).toBe(0)
  })

  it('closes an open SSE response when the session recheck fails', async () => {
    jest.useFakeTimers()
    const recheck = jest.fn().mockResolvedValue({
      ok: false,
      message: 'Session revoked',
    })
    ;(authenticateStreamRequest as jest.Mock).mockResolvedValueOnce({
      ok: true,
      viewerUserId: 'user-1',
      streamUserId: 'user-1',
      allowedTopics: ['transfers', 'trades'],
      recheck,
    })

    const { req, res, writes } = makeOpenStream()
    await handleSseConnection(req, res)
    expect(getSseConnectionCount()).toBe(1)

    await jest.advanceTimersByTimeAsync(config.websocket.sessionRecheckMs + 1)

    expect(recheck).toHaveBeenCalled()
    expect(writes.join('')).toContain('event: session_revoked')
    expect(res.end).toHaveBeenCalled()
    expect(getSseConnectionCount()).toBe(0)
    expect(countLocalSubscribers()).toBe(0)
    jest.useRealTimers()
  })

  it('closes a delegated SSE stream when its sub-account grant is revoked (#881)', async () => {
    jest.useFakeTimers()
    const recheck = jest.fn().mockResolvedValue({
      ok: false,
      message: 'Sub-account grant revoked',
    })
    ;(authenticateStreamRequest as jest.Mock).mockResolvedValueOnce({
      ok: true,
      viewerUserId: 'parent-1',
      streamUserId: 'child-1',
      allowedTopics: ['transfers', 'trades'],
      recheck,
    })

    const { req, res, writes } = makeOpenStream()
    await handleSseConnection(req, res)
    expect(getSseConnectionCount()).toBe(1)

    await jest.advanceTimersByTimeAsync(config.websocket.sessionRecheckMs + 1)

    expect(recheck).toHaveBeenCalled()
    expect(writes.join('')).toContain('event: session_revoked')
    expect(writes.join('')).toContain('Sub-account grant revoked')
    expect(res.end).toHaveBeenCalled()
    expect(getSseConnectionCount()).toBe(0)
    jest.useRealTimers()
  })

  it('rejects a revoked delegated SSE subscription with 403 (#881)', async () => {
    ;(authenticateStreamRequest as jest.Mock).mockResolvedValueOnce({
      ok: false,
      error: 'Sub-account grant revoked',
      status: 403,
    })
    const { req, res } = makeOpenStream()

    await handleSseConnection(req, res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.flushHeaders).not.toHaveBeenCalled()
  })

  it('closeUserSockets also ends matching SSE responses', async () => {
    const { req, res, writes } = makeOpenStream()
    await handleSseConnection(req, res)
    expect(getSseConnectionCount()).toBe(1)

    const closed = closeUserSockets('user-1', 'Session revoked')

    expect(closed).toBe(1)
    expect(writes.join('')).toContain('event: session_revoked')
    expect(res.end).toHaveBeenCalled()
    expect(getSseConnectionCount()).toBe(0)
  })

  describe('lastEventId / afterSeq safe integer validation (#1014)', () => {
    it('accepts non-negative safe integer strings and rejects unsafe or invalid values', () => {
      expect(parseSafeEventSeq('0')).toBe(0)
      expect(parseSafeEventSeq('42')).toBe(42)
      expect(parseSafeEventSeq(String(Number.MAX_SAFE_INTEGER))).toBe(
        Number.MAX_SAFE_INTEGER
      )

      // Beyond Number.MAX_SAFE_INTEGER
      expect(parseSafeEventSeq('9007199254740992')).toBeNull()
      expect(parseSafeEventSeq('999999999999999999999999')).toBeNull()

      // Negative, decimal, non-numeric, trailing garbage, empty
      expect(parseSafeEventSeq('-1')).toBeNull()
      expect(parseSafeEventSeq('1.5')).toBeNull()
      expect(parseSafeEventSeq('12abc')).toBeNull()
      expect(parseSafeEventSeq('1e5')).toBeNull()
      expect(parseSafeEventSeq('')).toBeNull()
      expect(parseSafeEventSeq(undefined)).toBeNull()
    })

    it('treats unsafe last-event-id values as absent and skips replay', async () => {
      const { req, res } = makeOpenStream()
      req.headers = { 'last-event-id': '9007199254740992' }

      await handleSseConnection(req, res)

      expect(res.flushHeaders).toHaveBeenCalled()
      expect(mockDb.userEvent.findMany).not.toHaveBeenCalled()
      req.emit('close')
    })

    it('treats negative afterSeq query values as absent and skips replay', async () => {
      const { req, res } = makeOpenStream()
      req.query = { topics: 'transfers', afterSeq: '-10' }

      await handleSseConnection(req, res)

      expect(res.flushHeaders).toHaveBeenCalled()
      expect(mockDb.userEvent.findMany).not.toHaveBeenCalled()
      req.emit('close')
    })
  })
})

describe('SSE replay page truncation (#880)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetHub()
    resetSseConnectionsForTests()
    ;(authenticateStreamRequest as jest.Mock).mockResolvedValue({
      ok: true,
      viewerUserId: 'user-1',
      streamUserId: 'user-1',
      allowedTopics: ['transfers'],
    })
    mockDb.userEvent = {
      findMany: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    }
  })

  afterEach(() => {
    resetHub()
    resetSseConnectionsForTests()
  })

  it('emits replay_truncated and does not advance Last-Event-ID past 500 delivered events', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({
      seq: BigInt(i + 2),
      topic: 'transfers',
      type: 'transfer.created',
      payload: { n: i + 2 },
      createdAt: new Date(),
    }))
    mockDb.userEvent.findMany.mockResolvedValue(rows)

    const req: any = new EventEmitter()
    req.headers = { 'last-event-id': '1' }
    req.query = { topics: 'transfers' }
    const writes: string[] = []
    const res: any = {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn((chunk: string) => {
        writes.push(chunk)
        return true
      }),
      end: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
    }

    await handleSseConnection(req, res)

    const eventFrames = writes.filter((w) => w.includes('id: '))
    expect(eventFrames).toHaveLength(500)
    expect(eventFrames[eventFrames.length - 1]).toContain('id: 501')
    expect(writes.join('')).not.toContain('id: 502')
    expect(writes.join('')).toContain('event: replay_truncated')
    expect(writes.join('')).toContain('"lastDeliveredSeq":501')
    expect(writes.join('')).toContain('"hasMore":true')
    expect(res.end).toHaveBeenCalled()
    expect(getSseConnectionCount()).toBe(0)
  })

  it('probes for more rows when the store clamps the page to its own limit', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      seq: BigInt(i + 2),
      topic: 'transfers',
      type: 'transfer.created',
      payload: { n: i + 2 },
      createdAt: new Date(),
    }))
    mockDb.userEvent.findMany.mockResolvedValue(rows)
    mockDb.userEvent.findFirst.mockResolvedValue({ seq: BigInt(502) })

    const req: any = new EventEmitter()
    req.headers = { 'last-event-id': '1' }
    req.query = { topics: 'transfers' }
    const writes: string[] = []
    const res: any = {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn((chunk: string) => {
        writes.push(chunk)
        return true
      }),
      end: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
    }

    await handleSseConnection(req, res)

    expect(writes.join('')).toContain('event: replay_truncated')
    expect(writes.join('')).toContain('"lastDeliveredSeq":501')
    expect(res.end).toHaveBeenCalled()
  })
})

describe('parseSseAfterSeq (#991)', () => {
  it('accepts plain non-negative integers', () => {
    expect(parseSseAfterSeq('0')).toBe(0)
    expect(parseSseAfterSeq('42')).toBe(42)
    expect(parseSseAfterSeq('  7  ')).toBe(7)
    expect(parseSseAfterSeq(String(Number.MAX_SAFE_INTEGER))).toBe(
      Number.MAX_SAFE_INTEGER
    )
  })

  it('rejects negative, fractional, partial, and unsafe values', () => {
    expect(parseSseAfterSeq('-1')).toBeNull()
    expect(parseSseAfterSeq('-0')).toBeNull()
    expect(parseSseAfterSeq('10.5')).toBeNull()
    expect(parseSseAfterSeq('10abc')).toBeNull()
    expect(parseSseAfterSeq('abc')).toBeNull()
    expect(parseSseAfterSeq('1e3')).toBeNull()
    expect(parseSseAfterSeq('')).toBeNull()
    expect(parseSseAfterSeq('   ')).toBeNull()
    expect(parseSseAfterSeq(String(Number.MAX_SAFE_INTEGER + 1))).toBeNull()
    expect(parseSseAfterSeq('99999999999999999999')).toBeNull()
    expect(parseSseAfterSeq(42)).toBeNull()
    expect(parseSseAfterSeq(undefined)).toBeNull()
    expect(parseSseAfterSeq(null)).toBeNull()
  })
})

describe('SSE replay cursor validation (#991)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetHub()
    resetSseConnectionsForTests()
    ;(authenticateStreamRequest as jest.Mock).mockResolvedValue({
      ok: true,
      viewerUserId: 'user-1',
      streamUserId: 'user-1',
      allowedTopics: ['transfers', 'trades'],
    })
    mockDb.userEvent = {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    }
  })

  afterEach(() => {
    resetHub()
    resetSseConnectionsForTests()
  })

  function makeReqRes(headers: Record<string, string>, query: any) {
    const req: any = new EventEmitter()
    req.headers = headers
    req.query = query
    const res: any = {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(() => true),
      end: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
    }
    return { req, res }
  }

  it('ignores a negative Last-Event-ID and does not replay', async () => {
    const { req, res } = makeReqRes(
      { 'last-event-id': '-5' },
      { topics: 'transfers' }
    )
    await handleSseConnection(req, res)
    expect(mockDb.userEvent.findMany).not.toHaveBeenCalled()
    req.emit('close')
  })

  it('ignores an unsafe Last-Event-ID and does not replay', async () => {
    const { req, res } = makeReqRes(
      { 'last-event-id': '99999999999999999999' },
      { topics: 'transfers' }
    )
    await handleSseConnection(req, res)
    expect(mockDb.userEvent.findMany).not.toHaveBeenCalled()
    req.emit('close')
  })

  it('falls back to a valid afterSeq when the header is malformed', async () => {
    const { req, res } = makeReqRes(
      { 'last-event-id': 'not-a-number' },
      { topics: 'transfers', afterSeq: '7' }
    )
    await handleSseConnection(req, res)
    expect(mockDb.userEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          seq: { gt: BigInt(7) },
        }),
      })
    )
    req.emit('close')
  })

  it('ignores a malformed afterSeq query param', async () => {
    const { req, res } = makeReqRes(
      {},
      { topics: 'transfers', afterSeq: '10.5' }
    )
    await handleSseConnection(req, res)
    expect(mockDb.userEvent.findMany).not.toHaveBeenCalled()
    req.emit('close')
  })
})
