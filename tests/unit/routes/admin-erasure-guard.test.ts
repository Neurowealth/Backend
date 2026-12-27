process.env.NODE_ENV = 'test'

import express from 'express'
import request from 'supertest'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const REQUEST_ID = '22222222-2222-4222-8222-222222222222'

const mockExecuteErasure = jest.fn()
const mockPreviewErasure = jest.fn()
const mockErasureJob = jest.fn()

jest.mock('../../../src/jobs/erasureJob', () => ({
  erasureJob: (...args: unknown[]) => mockErasureJob(...args),
}))

jest.mock('../../../src/compliance/privacyErasure', () => {
  const actual = jest.requireActual('../../../src/compliance/privacyErasure')
  return {
    ...actual,
    executeErasure: (...args: unknown[]) => mockExecuteErasure(...args),
    previewErasure: (...args: unknown[]) => mockPreviewErasure(...args),
  }
})

jest.mock('../../../src/middleware/rateLimiter', () => ({
  erasureRateLimiter: (_req: any, _res: any, next: any) => next(),
}))

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    adminAuditLog: {
      create: jest.fn(async () => ({ id: 'audit-1' })),
    },
  },
}))

jest.mock('../../../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}))

// Keep the REAL requireAdminScope so scope denial is genuinely exercised.
jest.mock('../../../src/middleware/adminAuth', () => {
  const actual = jest.requireActual('../../../src/middleware/adminAuth')
  return {
    ...actual,
    requireAdminAuth: (req: any, res: any, next: any) => {
      const scopesHeader = req.header('x-admin-scopes') ?? ''
      res.locals.adminAuth = {
        id: req.header('x-admin-id') ?? 'admin-1',
        name: req.header('x-admin-name') ?? 'charlie',
        role: scopesHeader.includes('super') ? 'SUPER' : 'OPERATOR',
        scopes: scopesHeader ? scopesHeader.split(',') : [],
      }
      next()
    },
  }
})

import adminRouter from '../../../src/routes/admin'
import { ErasureGuardError } from '../../../src/compliance/privacyErasure'

const app = express()
app.use(express.json())
app.use('/api/admin', adminRouter)

beforeEach(() => {
  jest.clearAllMocks()
})

describe('POST /api/admin/erasure dual-control and scope guards (#873)', () => {
  it('denies an admin with only erasure:write scope (403)', async () => {
    const res = await request(app)
      .post('/api/admin/erasure')
      .set('x-admin-scopes', 'erasure:write')
      .set('x-admin-name', 'operator-1')
      .send({ userId: USER_ID, dryRun: false })

    expect(res.status).toBe(403)
    expect(mockExecuteErasure).not.toHaveBeenCalled()
    expect(mockErasureJob).not.toHaveBeenCalled()
  })

  it('rejects direct erasure without an approved requestId even for super admins (400)', async () => {
    const res = await request(app)
      .post('/api/admin/erasure')
      .set('x-admin-scopes', 'super')
      .set('x-admin-name', 'charlie')
      .send({ userId: USER_ID })

    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/approved request/i)
    expect(mockExecuteErasure).not.toHaveBeenCalled()
    expect(mockErasureJob).not.toHaveBeenCalled()
  })

  it('rejects execution when typed confirmation is missing (422)', async () => {
    const res = await request(app)
      .post('/api/admin/erasure')
      .set('x-admin-scopes', 'super')
      .set('x-admin-name', 'charlie')
      .send({ requestId: REQUEST_ID })

    expect(res.status).toBe(422)
    expect(res.body.error).toMatch(/DELETE/i)
    expect(mockExecuteErasure).not.toHaveBeenCalled()
  })

  it('surfaces dual-control violation from executeErasure as 403', async () => {
    mockExecuteErasure.mockRejectedValue(
      new ErasureGuardError(
        'Dual control: the admin who approved this request cannot also execute it.',
        403
      )
    )

    const res = await request(app)
      .post('/api/admin/erasure')
      .set('x-admin-scopes', 'super')
      .set('x-admin-name', 'bob')
      .send({ requestId: REQUEST_ID, confirm: `DELETE ${USER_ID}` })

    expect(res.status).toBe(403)
    expect(mockExecuteErasure).toHaveBeenCalledWith(
      REQUEST_ID,
      'bob',
      `DELETE ${USER_ID}`
    )
    expect(mockErasureJob).not.toHaveBeenCalled()
  })

  it('delegates approved erasure execution to executeErasure and never calls direct erasureJob', async () => {
    const summary = {
      userId: USER_ID,
      requestId: REQUEST_ID,
      executedBy: 'charlie',
      deletedCounts: { sessions: 2 },
      anonymizedCounts: { positions: 1 },
      retainedCounts: { adminAuditLogs: 1 },
    }
    mockExecuteErasure.mockResolvedValue(summary)

    const res = await request(app)
      .post('/api/admin/erasure')
      .set('x-admin-scopes', 'super')
      .set('x-admin-name', 'charlie')
      .send({ requestId: REQUEST_ID, confirm: `DELETE ${USER_ID}` })

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.dryRun).toBe(false)
    expect(res.body.data).toEqual(summary)
    expect(mockExecuteErasure).toHaveBeenCalledWith(
      REQUEST_ID,
      'charlie',
      `DELETE ${USER_ID}`
    )
    expect(mockErasureJob).not.toHaveBeenCalled()
  })

  it('supports dryRun preview for super admin via previewErasure without executing erasureJob', async () => {
    const preview = { userId: USER_ID, counts: { sessions: 1 } }
    mockPreviewErasure.mockResolvedValue(preview)

    const res = await request(app)
      .post('/api/admin/erasure')
      .set('x-admin-scopes', 'super')
      .set('x-admin-name', 'charlie')
      .send({ userId: USER_ID, dryRun: true })

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.dryRun).toBe(true)
    expect(res.body.data).toEqual(preview)
    expect(mockPreviewErasure).toHaveBeenCalledWith(USER_ID)
    expect(mockErasureJob).not.toHaveBeenCalled()
  })
})
