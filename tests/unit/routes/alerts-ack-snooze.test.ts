process.env.NODE_ENV = 'test'

import express, { Request, Response, NextFunction } from 'express'
import request from 'supertest'
import { Network } from '@prisma/client'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const RULE_ID = '22222222-2222-4222-8222-222222222222'
const FIRE_ID = '33333333-3333-4333-8333-333333333333'

const mockAlertRuleFindFirst = jest.fn()
const mockAlertRuleUpdate = jest.fn()
const mockAlertAckCreate = jest.fn()
const mockAlertFireUpdateMany = jest.fn()
const mockAlertFireFindMany = jest.fn()
const mockAlertFireCount = jest.fn()

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    alertRule: {
      findFirst: (...args: unknown[]) => mockAlertRuleFindFirst(...args),
      update: (...args: unknown[]) => mockAlertRuleUpdate(...args),
    },
    alertAck: {
      create: (...args: unknown[]) => mockAlertAckCreate(...args),
    },
    alertFire: {
      updateMany: (...args: unknown[]) => mockAlertFireUpdateMany(...args),
      findMany: (...args: unknown[]) => mockAlertFireFindMany(...args),
      count: (...args: unknown[]) => mockAlertFireCount(...args),
    },
  },
}))

jest.mock('../../../src/events/publisher', () => ({
  publishUserEvent: jest.fn(async () => undefined),
}))

jest.mock('../../../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}))

jest.mock('../../../src/middleware/authenticate', () => ({
  requireAuth: (req: Request, res: Response, next: NextFunction) => {
    const authMode = req.header('x-auth-mode')
    if (!authMode) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    req.userId = USER_ID
    req.auth = {
      userId: USER_ID,
      sessionId: authMode === 'session' ? 'sess-1' : '',
      walletAddress: 'GDZST3XVCDTUJ76ZAV2HA72KYXM4Y5KLTMPQWLBQ3VBLGR4A5YNWHA63',
      network: Network.MAINNET,
    }
    if (authMode === 'session') {
      req.authKind = 'session'
      req.authScopes = ['*']
    } else {
      req.authKind = 'api_key'
      const rawScopes = req.header('x-scopes') ?? ''
      req.authScopes = rawScopes ? rawScopes.split(',') : []
      req.apiKeyId = 'key-1'
    }
    next()
  },
  enforceUserAccess: (_req: Request, _res: Response, next: NextFunction) =>
    next(),
}))

import alertsRouter from '../../../src/routes/alerts'

const app = express()
app.use(express.json())
app.use('/api/alerts', alertsRouter)

const sessionHeaders = { 'x-auth-mode': 'session' }
const managedKeyHeaders = {
  'x-auth-mode': 'api_key',
  'x-scopes': 'alerts:manage',
}
const readOnlyKeyHeaders = {
  'x-auth-mode': 'api_key',
  'x-scopes': 'portfolio:read',
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAlertRuleFindFirst.mockResolvedValue({ id: RULE_ID, userId: USER_ID })
  mockAlertRuleUpdate.mockImplementation(async ({ data }: any) => ({
    id: RULE_ID,
    snoozedUntil: data.snoozedUntil,
    snoozeReason: data.snoozeReason,
  }))
  mockAlertAckCreate.mockResolvedValue({
    id: '44444444-4444-4444-8444-444444444444',
    ruleId: RULE_ID,
    userId: USER_ID,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  })
  mockAlertFireUpdateMany.mockResolvedValue({ count: 1 })
  mockAlertFireFindMany.mockResolvedValue([])
  mockAlertFireCount.mockResolvedValue(0)
})

describe('Alert snooze/ack/fires scope enforcement (#872)', () => {
  it('rejects API key without alerts:manage on POST /:id/snooze', async () => {
    const res = await request(app)
      .post(`/api/alerts/${RULE_ID}/snooze`)
      .set(readOnlyKeyHeaders)
      .send({ durationMinutes: 30 })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('insufficient_scope')
    expect(res.body.required).toBe('alerts:manage')
    expect(mockAlertRuleFindFirst).not.toHaveBeenCalled()
  })

  it('rejects API key without alerts:manage on POST /:id/ack', async () => {
    const res = await request(app)
      .post(`/api/alerts/${RULE_ID}/ack`)
      .set(readOnlyKeyHeaders)
      .send({ note: 'seen' })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('insufficient_scope')
    expect(res.body.required).toBe('alerts:manage')
    expect(mockAlertAckCreate).not.toHaveBeenCalled()
  })

  it('rejects API key without alerts:manage on GET /:id/fires', async () => {
    const res = await request(app)
      .get(`/api/alerts/${RULE_ID}/fires`)
      .set(readOnlyKeyHeaders)

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('insufficient_scope')
    expect(res.body.required).toBe('alerts:manage')
    expect(mockAlertFireFindMany).not.toHaveBeenCalled()
  })

  it('allows API key with alerts:manage scope and sessions on snooze, ack, and fires', async () => {
    for (const headers of [managedKeyHeaders, sessionHeaders]) {
      const snoozeRes = await request(app)
        .post(`/api/alerts/${RULE_ID}/snooze`)
        .set(headers)
        .send({ durationMinutes: 30, reason: 'Maintenance' })
      expect(snoozeRes.status).toBe(200)
      expect(snoozeRes.body.success).toBe(true)

      const ackRes = await request(app)
        .post(`/api/alerts/${RULE_ID}/ack`)
        .set(headers)
        .send({ fireId: FIRE_ID, source: 'API', note: 'Investigating' })
      expect(ackRes.status).toBe(200)
      expect(ackRes.body.success).toBe(true)

      const firesRes = await request(app)
        .get(`/api/alerts/${RULE_ID}/fires?page=1&limit=10`)
        .set(headers)
      expect(firesRes.status).toBe(200)
      expect(firesRes.body.pagination).toEqual({
        page: 1,
        limit: 10,
        totalCount: 0,
        totalPages: 0,
      })
    }
  })
})

describe('Alert snooze/ack/fires input validation (#872)', () => {
  it('returns 400 for malformed UUID :id on all three routes', async () => {
    const snooze = await request(app)
      .post('/api/alerts/not-a-uuid/snooze')
      .set(sessionHeaders)
      .send({ durationMinutes: 30 })
    expect(snooze.status).toBe(400)

    const ack = await request(app)
      .post('/api/alerts/not-a-uuid/ack')
      .set(sessionHeaders)
      .send({})
    expect(ack.status).toBe(400)

    const fires = await request(app)
      .get('/api/alerts/not-a-uuid/fires')
      .set(sessionHeaders)
    expect(fires.status).toBe(400)

    expect(mockAlertRuleFindFirst).not.toHaveBeenCalled()
  })

  it('returns 400 for negative, zero, non-integer, excessive, or missing snooze durations and past until dates', async () => {
    const invalidBodies = [
      {},
      { durationMinutes: -10 },
      { durationMinutes: 0 },
      { durationMinutes: 12.5 },
      { durationMinutes: 60 * 24 * 31 },
      { until: 'not-a-date' },
      { until: new Date(Date.now() - 60_000).toISOString() },
    ]

    for (const body of invalidBodies) {
      const res = await request(app)
        .post(`/api/alerts/${RULE_ID}/snooze`)
        .set(sessionHeaders)
        .send(body)
      expect(res.status).toBe(400)
    }

    expect(mockAlertRuleUpdate).not.toHaveBeenCalled()
  })

  it('returns 400 for invalid ack payloads', async () => {
    const invalidBodies = [
      { fireId: 'not-a-uuid' },
      { source: 'INVALID_SOURCE' },
      { note: 'x'.repeat(1001) },
    ]

    for (const body of invalidBodies) {
      const res = await request(app)
        .post(`/api/alerts/${RULE_ID}/ack`)
        .set(sessionHeaders)
        .send(body)
      expect(res.status).toBe(400)
    }

    expect(mockAlertAckCreate).not.toHaveBeenCalled()
  })

  it('returns 400 for invalid pagination query params on GET /:id/fires', async () => {
    const invalidQueries = [
      'limit=abc',
      'limit=-5',
      'limit=0',
      'limit=51',
      'limit=10.5',
      'page=0',
      'page=-2',
      'page=xyz',
    ]

    for (const qs of invalidQueries) {
      const res = await request(app)
        .get(`/api/alerts/${RULE_ID}/fires?${qs}`)
        .set(sessionHeaders)
      expect(res.status).toBe(400)
    }

    expect(mockAlertFireFindMany).not.toHaveBeenCalled()
  })

  it('passes validated skip and take to Prisma on GET /:id/fires', async () => {
    mockAlertFireCount.mockResolvedValue(35)
    const res = await request(app)
      .get(`/api/alerts/${RULE_ID}/fires?page=2&limit=15`)
      .set(sessionHeaders)

    expect(res.status).toBe(200)
    expect(mockAlertFireFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ruleId: RULE_ID },
        skip: 15,
        take: 15,
      })
    )
    expect(res.body.pagination).toEqual({
      page: 2,
      limit: 15,
      totalCount: 35,
      totalPages: 3,
    })
  })
})
