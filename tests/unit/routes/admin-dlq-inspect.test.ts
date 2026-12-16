import express from 'express'
import request from 'supertest'

process.env.NODE_ENV = 'test'

const mockGetAll = jest.fn()

jest.mock('../../../src/stellar/dlq', () => ({
  DeadLetterQueue: { getAll: (...args: unknown[]) => mockGetAll(...args) },
}))
jest.mock('../../../src/stellar/events', () => ({ getEventMetrics: jest.fn() }))
jest.mock('../../../src/fiat/registry', () => ({}))
jest.mock('../../../src/services/refresh-token.service', () => ({}))
jest.mock('../../../src/services/alerting', () => ({}))
jest.mock('../../../src/audit/chain', () => ({}))
jest.mock('../../../src/agent/breakerService', () => ({}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
    adminApiKey: { create: jest.fn() },
  },
}))
jest.mock('../../../src/middleware/adminAuth', () => ({
  ...jest.requireActual('../../../src/middleware/adminAuth'),
  requireAdminAuth: (_req: any, res: any, next: any) => {
    res.locals.adminAuth = {
      id: 'admin-1',
      name: 'Admin',
      role: 'ADMIN',
      scopes: ['dlq:read'],
    }
    next()
  },
  requireAdminScope: () => (_req: any, _res: any, next: any) => next(),
}))

import adminRouter from '../../../src/routes/admin'
import { dlqInspectQuerySchema } from '../../../src/validators/admin-dlq'

const EVENTS = [
  {
    id: 'e1',
    retryCount: 0,
    status: 'PENDING',
    eventType: 'deposit',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'e2',
    retryCount: 3,
    status: 'PENDING',
    eventType: 'deposit',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'e3',
    retryCount: 5,
    status: 'PENDING',
    eventType: 'deposit',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
]

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/admin', adminRouter)
  return app
}

beforeEach(() => {
  mockGetAll.mockReset().mockResolvedValue(EVENTS)
})

describe('GET /api/admin/dlq/inspect retry count validation (#1015)', () => {
  it.each([
    ['retryCountMin=abc'],
    ['retryCountMin=-1'],
    ['retryCountMin=1.5'],
    ['retryCountMin=12abc'],
    ['retryCountMax=abc'],
    ['retryCountMax=-2'],
    ['retryCountMax=2.5'],
    ['retryCountMax=1e3'],
    ['retryCountMin='],
  ])('rejects malformed filter %s with 400', async (query) => {
    const res = await request(makeApp()).get(`/api/admin/dlq/inspect?${query}`)

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR', status: 400 })
    expect(mockGetAll).not.toHaveBeenCalled()
  })

  it('rejects min greater than max with 400', async () => {
    const res = await request(makeApp()).get(
      '/api/admin/dlq/inspect?retryCountMin=5&retryCountMax=2'
    )

    expect(res.status).toBe(400)
    expect(mockGetAll).not.toHaveBeenCalled()
  })

  it('accepts valid retry bounds and filters inclusively', async () => {
    const res = await request(makeApp()).get(
      '/api/admin/dlq/inspect?retryCountMin=3&retryCountMax=3'
    )

    expect(res.status).toBe(200)
    expect(res.body.data.items.map((item: any) => item.id)).toEqual(['e2'])
  })

  it('accepts equal min and max and missing bounds', async () => {
    const equal = await request(makeApp()).get(
      '/api/admin/dlq/inspect?retryCountMin=0&retryCountMax=0'
    )
    expect(equal.status).toBe(200)
    expect(equal.body.data.items.map((item: any) => item.id)).toEqual(['e1'])

    const none = await request(makeApp()).get('/api/admin/dlq/inspect')
    expect(none.status).toBe(200)
    expect(none.body.data.items).toHaveLength(3)
  })
})

describe('dlqInspectQuerySchema', () => {
  it('parses numeric strings and defaults absent bounds', () => {
    expect(dlqInspectQuerySchema.parse({})).toMatchObject({})
    expect(
      dlqInspectQuerySchema.parse({
        retryCountMin: '1',
        retryCountMax: '2',
      })
    ).toMatchObject({ retryCountMin: 1, retryCountMax: 2 })
  })
})
