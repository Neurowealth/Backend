import express from 'express'
import request from 'supertest'

/**
 * POST /api/admin/treasury/emergency-sweep (#915): strict body validation,
 * a required Idempotency-Key that the outbox key is derived from, and an
 * awaited high-risk audit write.
 */

const sweeps: any[] = []
const outboxOps: any[] = []
const auditLogs: any[] = []

jest.mock('../../../src/db', () => {
  const db: any = {
    treasuryAccount: {
      findFirst: jest.fn(async ({ where }: any) => ({
        id: `acct-${where.tier}`,
        tier: where.tier,
        publicKey: `G${where.tier}`,
      })),
    },
    treasurySweep: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `sweep-${sweeps.length + 1}`, ...data }
        sweeps.push(row)
        return row
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = sweeps.find((s) => s.id === where.id)
        Object.assign(row, data)
        return row
      }),
    },
    outboxOp: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          outboxOps.find((o) => o.idempotencyKey === where.idempotencyKey) ??
          null
      ),
      create: jest.fn(async ({ data }: any) => {
        if (outboxOps.some((o) => o.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
          })
        }
        const row = {
          id: `op-${outboxOps.length + 1}`,
          txHash: null,
          attempts: 0,
          nextAttemptAt: null,
          error: null,
          submittedAt: null,
          confirmedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          signerPublicKey: null,
          ...data,
        }
        outboxOps.push(row)
        return row
      }),
    },
    adminAuditLog: {
      create: jest.fn(async ({ data }: any) => {
        auditLogs.push(data)
        return { id: `audit-${auditLogs.length}`, ...data }
      }),
    },
  }
  db.$transaction = jest.fn((fn: any) => fn(db))
  return { __esModule: true, default: db }
})

jest.mock('../../../src/middleware/adminAuth', () => {
  const actual = jest.requireActual('../../../src/middleware/adminAuth')
  return {
    ...actual,
    requireAdminAuth: (_req: any, res: any, next: any) => {
      res.locals.adminAuth = {
        id: 'admin-1',
        name: 'Treasury Admin',
        role: 'admin',
        scopes: ['treasury:write'],
      }
      next()
    },
    requireAdminScope: () => (_req: any, _res: any, next: any) => next(),
  }
})

jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import adminRouter from '../../../src/routes/admin'

const validBody = {
  fromTier: 'HOT',
  toTier: 'COLD',
  asset: 'XLM',
  amount: '1500.5',
  reason: 'suspected hot wallet compromise',
}

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/admin', adminRouter)
  return app
}

describe('POST /api/admin/treasury/emergency-sweep (#915)', () => {
  const app = buildApp()

  beforeEach(() => {
    sweeps.length = 0
    outboxOps.length = 0
    auditLogs.length = 0
  })

  it.each([
    ['a NaN amount', { amount: 'abc' }],
    ['a negative amount', { amount: '-10' }],
    ['a zero amount', { amount: '0' }],
    ['a numeric (non-string) amount', { amount: 10 }],
    ['too many decimals', { amount: '1.12345678' }],
    ['fromTier === toTier', { toTier: 'HOT' }],
    ['an invalid tier', { fromTier: 'LUKEWARM' }],
    ['an invalid asset code', { asset: 'NOT A CODE' }],
    ['an invalid issuer', { assetIssuer: 'not-a-key' }],
    ['a missing reason', { reason: undefined }],
    ['an unknown field', { extra: true }],
  ])('returns 400 and creates no sweep for %s', async (_label, patch) => {
    const res = await request(app)
      .post('/api/admin/treasury/emergency-sweep')
      .set('Idempotency-Key', 'sweep-key-0001')
      .send({ ...validBody, ...patch })

    expect(res.status).toBe(400)
    expect(res.body.success).toBe(false)
    expect(sweeps).toHaveLength(0)
    expect(outboxOps).toHaveLength(0)
  })

  it('requires an Idempotency-Key header', async () => {
    const res = await request(app)
      .post('/api/admin/treasury/emergency-sweep')
      .send(validBody)

    expect(res.status).toBe(400)
    expect(res.body.error).toContain('Idempotency-Key')
    expect(sweeps).toHaveLength(0)
  })

  it('creates exactly one sweep and one outbox op for two identical requests with the same key', async () => {
    const send = () =>
      request(app)
        .post('/api/admin/treasury/emergency-sweep')
        .set('Idempotency-Key', 'sweep-key-0002')
        .send(validBody)

    const first = await send()
    const second = await send()

    expect(first.status).toBe(201)
    expect(first.body.data.duplicate).toBe(false)
    expect(second.status).toBe(200)
    expect(second.body.data.duplicate).toBe(true)
    expect(second.body.data.sweepId).toBe(first.body.data.sweepId)

    expect(sweeps).toHaveLength(1)
    expect(outboxOps).toHaveLength(1)
    expect(outboxOps[0].priority).toBe('CRITICAL')
    expect(outboxOps[0].payload.amount).toBe(1500.5)
    expect(outboxOps[0].idempotencyKey).toMatch(
      /^TREASURY_SWEEP:EMERGENCY:IDEM:[a-f0-9]{64}$/
    )
  })

  it('rejects reusing an Idempotency-Key for a different sweep with 409', async () => {
    await request(app)
      .post('/api/admin/treasury/emergency-sweep')
      .set('Idempotency-Key', 'sweep-key-0003')
      .send(validBody)
      .expect(201)

    const res = await request(app)
      .post('/api/admin/treasury/emergency-sweep')
      .set('Idempotency-Key', 'sweep-key-0003')
      .send({ ...validBody, amount: '9999' })

    expect(res.status).toBe(409)
    expect(sweeps).toHaveLength(1)
    expect(outboxOps).toHaveLength(1)
  })

  it('persists the high-risk audit entry before responding', async () => {
    await request(app)
      .post('/api/admin/treasury/emergency-sweep')
      .set('Idempotency-Key', 'sweep-key-0004')
      .send(validBody)
      .expect(201)

    expect(
      auditLogs.some(
        (a) => a.action === 'TREASURY_EMERGENCY_SWEEP' && a.result === 'success'
      )
    ).toBe(true)
  })
})
