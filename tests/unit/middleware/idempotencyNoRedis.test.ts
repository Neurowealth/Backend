/**
 * #913 — without Redis the idempotency lock is taken in the DB. The fake store
 * below enforces the unique (userId, idempotencyKey) index the way Postgres
 * does, so these tests exercise the real middleware end to end through the
 * deposit and approvals routers.
 */
process.env.NODE_ENV = 'test'

import express, { Request, Response, NextFunction } from 'express'
import request from 'supertest'
import { Network } from '@prisma/client'
import depositRouter from '../../../src/routes/deposit'
import approvalsRouter from '../../../src/routes/approvals'
import { processOnChainTransaction } from '../../../src/controllers/transaction-controller'
import { decide } from '../../../src/approvals/service'

type Row = {
  userId: string
  idempotencyKey: string
  fingerprint: string
  status: string
  statusCode: number | null
  responseBody: unknown
  completedAt: Date | null
  expiresAt: Date
}

const store = new Map<string, Row>()
const rowKey = (userId: string, key: string) => `${userId}:${key}`

jest.mock('../../../src/config/redis', () => ({
  getRedisClient: jest.fn(() => null),
}))

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    idempotencyRecord: {
      findUnique: jest.fn(async ({ where }: any) => {
        const { userId, idempotencyKey } = where.userId_idempotencyKey
        return store.get(rowKey(userId, idempotencyKey)) ?? null
      }),
      create: jest.fn(async ({ data }: any) => {
        const k = rowKey(data.userId, data.idempotencyKey)
        if (store.has(k)) {
          throw Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
          })
        }
        const row: Row = {
          statusCode: null,
          responseBody: null,
          completedAt: null,
          ...data,
        }
        store.set(k, row)
        return row
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const k = rowKey(where.userId, where.idempotencyKey)
        const row = store.get(k)
        if (!row || row.expiresAt > where.expiresAt.lte) return { count: 0 }
        store.set(k, { ...row, ...data })
        return { count: 1 }
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const { userId, idempotencyKey } = where.userId_idempotencyKey
        const k = rowKey(userId, idempotencyKey)
        const row = store.get(k)
        store.set(k, row ? { ...row, ...update } : create)
        return store.get(k)
      }),
    },
  },
}))

jest.mock('../../../src/middleware/authenticate', () => ({
  requireAuth: (req: Request, _res: Response, next: NextFunction) => {
    req.auth = {
      userId: 'user-1',
      sessionId: 'session-1',
      walletAddress: 'GDZST3XVCDTUJ76ZAV2HA72KYXM4Y5KLTMPQWLBQ3VBLGR4A5YNWHA63',
      network: Network.MAINNET,
    }
    next()
  },
}))

jest.mock('../../../src/middleware/apiKeyAuth', () => ({
  requireScope:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
}))

jest.mock('../../../src/middleware/rateLimiter', () => ({
  sensitiveRateLimiter: (_req: Request, _res: Response, next: NextFunction) =>
    next(),
}))

jest.mock('../../../src/controllers/transaction-controller', () => ({
  processOnChainTransaction: jest.fn(),
}))

jest.mock('../../../src/approvals/service', () => ({
  decide: jest.fn(),
  cancel: jest.fn(),
  listApprovalRequestsForUser: jest.fn(),
  getVisibleRequestDetail: jest.fn(),
}))

const app = express()
app.use(express.json())
app.use('/deposit', depositRouter)
app.use('/approvals', approvalsRouter)

const mockProcess = processOnChainTransaction as jest.Mock
const mockDecide = decide as jest.Mock

beforeEach(() => {
  store.clear()
})

describe('idempotency without Redis (#913)', () => {
  it('a single keyed deposit succeeds instead of returning 503', async () => {
    mockProcess.mockImplementation(async (_req: Request, res: Response) => {
      res.status(201).json({ txHash: 'tx-1' })
    })

    const res = await request(app)
      .post('/deposit')
      .set('Idempotency-Key', 'dep-1')
      .send({
        userId: '6f1f2b5e-8f0a-4c37-9f43-1d1f3f6e2a10',
        amount: 10,
        assetSymbol: 'USDC',
      })

    expect(res.status).toBe(201)
    expect(res.body).toEqual({ txHash: 'tx-1' })
    expect(mockProcess).toHaveBeenCalledTimes(1)
    expect(store.get(rowKey('user-1', 'dep-1'))).toMatchObject({
      status: 'completed',
      statusCode: 201,
    })
  })

  it('two concurrent keyed approvals run the handler exactly once', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    mockDecide.mockImplementation(async () => {
      await gate
      return { status: 'PENDING', approvalCount: 1 }
    })

    const send = () =>
      request(app)
        .post('/approvals/req-1/approve')
        .set('Idempotency-Key', 'appr-1')
        .send({ note: 'ok' })
        .then((r) => r)

    const first = send()
    const second = send()
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    const statuses = (await Promise.all([first, second]))
      .map((r) => r.status)
      .sort()

    expect(mockDecide).toHaveBeenCalledTimes(1)
    expect(statuses).toEqual([200, 409])
  })
})
