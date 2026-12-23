import express from 'express'
import request from 'supertest'
import adminRouter from '../../../src/routes/admin'
import { DeadLetterQueue } from '../../../src/stellar/dlq'

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    adminAuditLog: {
      create: jest.fn().mockResolvedValue({ id: 'audit-log-1' }),
    },
  },
}))

jest.mock('../../../src/middleware/adminAuth', () => {
  const actual = jest.requireActual('../../../src/middleware/adminAuth')
  return {
    ...actual,
    requireAdminAuth: (_req: any, res: any, next: any) => {
      res.locals.adminAuth = {
        id: 'admin-1',
        name: 'Test Admin',
        role: 'admin',
        scopes: ['super', 'dlq:read', 'dlq:write'],
      }
      next()
    },
    requireAdminScope: (_scope: string) => (_req: any, _res: any, next: any) =>
      next(),
  }
})

jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const events = [
  {
    id: 'dle-1',
    contractId: 'C1',
    txHash: 'tx-1',
    eventType: 'deposit',
    ledger: 1,
    error: 'failed',
    payload: {},
    status: 'PENDING',
    retryCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'dle-2',
    contractId: 'C1',
    txHash: 'tx-2',
    eventType: 'withdraw',
    ledger: 2,
    error: 'failed',
    payload: {},
    status: 'RETRIED',
    retryCount: 2,
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'dle-3',
    contractId: 'C1',
    txHash: 'tx-3',
    eventType: 'deposit',
    ledger: 3,
    error: 'failed',
    payload: {},
    status: 'PENDING',
    retryCount: 5,
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
  },
] as any[]

describe('Admin DLQ inspect filters (#1015)', () => {
  let app: express.Application
  let getAllSpy: jest.SpyInstance

  beforeEach(() => {
    app = express()
    app.use(express.json())
    app.use('/api/admin', adminRouter)
    getAllSpy = jest.spyOn(DeadLetterQueue, 'getAll').mockResolvedValue(events)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('filters by valid integer retryCountMin and retryCountMax', async () => {
    const res = await request(app)
      .get('/api/admin/dlq/inspect')
      .query({ retryCountMin: '1', retryCountMax: '3' })

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.data.items.map((item: any) => item.id)).toEqual(['dle-2'])
  })

  it.each([
    ['non-numeric min', { retryCountMin: 'abc' }],
    ['negative min', { retryCountMin: '-1' }],
    ['decimal min', { retryCountMin: '1.5' }],
    ['non-numeric max', { retryCountMax: 'NaN' }],
    ['negative max', { retryCountMax: '-2' }],
    ['decimal max', { retryCountMax: '2.2' }],
    ['min greater than max', { retryCountMin: '5', retryCountMax: '2' }],
    ['invalid limit', { limit: '0' }],
    ['invalid status', { status: 'DONE' }],
  ])('returns 400 for %s', async (_label, query) => {
    const res = await request(app).get('/api/admin/dlq/inspect').query(query)

    expect(res.status).toBe(400)
    expect(res.body.success).toBe(false)
    expect(res.body.error).toContain('Invalid DLQ inspect query')
    expect(getAllSpy).not.toHaveBeenCalled()
  })
})
