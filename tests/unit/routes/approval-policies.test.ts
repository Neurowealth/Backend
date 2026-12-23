process.env.NODE_ENV = 'test'

import express, { Request, Response, NextFunction } from 'express'
import request from 'supertest'
import { Network } from '@prisma/client'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const POLICY_ID = '22222222-2222-4222-8222-222222222222'
const MISSING_POLICY_ID = '33333333-3333-4333-8333-333333333333'

const mockFindUnique = jest.fn()
const mockUpdate = jest.fn()
const mockFindMany = jest.fn()

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    approvalPolicy: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
  },
}))

jest.mock('../../../src/middleware/authenticate', () => ({
  requireAuth: (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers?.authorization) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    req.auth = {
      userId: USER_ID,
      sessionId: 'session-1',
      walletAddress: 'GDZST3XVCDTUJ76ZAV2HA72KYXM4Y5KLTMPQWLBQ3VBLGR4A5YNWHA63',
      network: Network.MAINNET,
    }
    next()
  },
}))

import approvalPoliciesRouter from '../../../src/routes/approval-policies'

const app = express()
app.use(express.json())
app.use('/approval-policies', approvalPoliciesRouter)

const authHeader = { Authorization: 'Bearer test-token' }

beforeEach(() => {
  jest.clearAllMocks()
})

describe('Approval policy :id UUID validation (#875)', () => {
  it('returns 400 on GET /:id when id is not a valid UUID', async () => {
    const res = await request(app)
      .get('/approval-policies/not-a-uuid')
      .set(authHeader)

    expect(res.status).toBe(400)
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it('returns 404 on GET /:id when UUID is valid but policy does not exist', async () => {
    mockFindUnique.mockResolvedValue(null)
    const res = await request(app)
      .get(`/approval-policies/${MISSING_POLICY_ID}`)
      .set(authHeader)

    expect(res.status).toBe(404)
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { id: MISSING_POLICY_ID },
    })
  })

  it('returns 200 on GET /:id when policy exists and belongs to caller', async () => {
    mockFindUnique.mockResolvedValue({
      id: POLICY_ID,
      principalUserId: USER_ID,
      minApprovers: 2,
    })
    const res = await request(app)
      .get(`/approval-policies/${POLICY_ID}`)
      .set(authHeader)

    expect(res.status).toBe(200)
    expect(res.body.policy.id).toBe(POLICY_ID)
  })

  it('maps Prisma P2023 invalid-ID error to 400 on GET /:id', async () => {
    mockFindUnique.mockRejectedValue(
      Object.assign(new Error('Inconsistent column data'), { code: 'P2023' })
    )
    const res = await request(app)
      .get(`/approval-policies/${POLICY_ID}`)
      .set(authHeader)

    expect(res.status).toBe(400)
  })

  it('returns 400 on PUT /:id when id is not a valid UUID', async () => {
    const res = await request(app)
      .put('/approval-policies/not-a-uuid')
      .set(authHeader)
      .send({ minApprovers: 2 })

    expect(res.status).toBe(400)
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it('returns 404 on PUT /:id when UUID is valid but policy does not exist', async () => {
    mockFindUnique.mockResolvedValue(null)
    const res = await request(app)
      .put(`/approval-policies/${MISSING_POLICY_ID}`)
      .set(authHeader)
      .send({ minApprovers: 2 })

    expect(res.status).toBe(404)
  })

  it('updates policy on PUT /:id when UUID is valid and owned', async () => {
    mockFindUnique.mockResolvedValue({
      id: POLICY_ID,
      principalUserId: USER_ID,
      scopedToChildUserId: null,
      minApprovers: 1,
    })
    mockUpdate.mockResolvedValue({
      id: POLICY_ID,
      principalUserId: USER_ID,
      minApprovers: 2,
    })
    const res = await request(app)
      .put(`/approval-policies/${POLICY_ID}`)
      .set(authHeader)
      .send({ minApprovers: 2 })

    expect(res.status).toBe(200)
    expect(res.body.policy.minApprovers).toBe(2)
  })
})
