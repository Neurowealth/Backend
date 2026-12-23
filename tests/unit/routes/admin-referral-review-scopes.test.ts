import type { Request, Response } from 'express'
import router from '../../../src/routes/admin'
import {
  listConversionsForReview,
  approveReferralConversion,
  rejectReferralConversion,
} from '../../../src/referral/service'

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
  },
}))
jest.mock('../../../src/referral/service', () => ({
  listConversionsForReview: jest.fn().mockResolvedValue([]),
  approveReferralConversion: jest.fn().mockResolvedValue(undefined),
  rejectReferralConversion: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../../../src/stellar/events', () => ({}))
jest.mock('../../../src/stellar/dlq', () => ({}))
jest.mock('../../../src/fiat/registry', () => ({}))
jest.mock('../../../src/services/refresh-token.service', () => ({}))
jest.mock('../../../src/services/alerting', () => ({}))
jest.mock('../../../src/audit/chain', () => ({}))
jest.mock('../../../src/agent/breakerService', () => ({}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const routes = router.stack
  .filter((layer: any) => layer.route)
  .map((layer: any) => layer.route)

function getRoute(path: string, method: 'get' | 'post') {
  const route = routes.find((r: any) => r.path === path && r.methods[method])
  if (!route) throw new Error(`route not found: ${method} ${path}`)
  return route
}

function makeReq(
  method: 'GET' | 'POST',
  path: string,
  overrides: Partial<Request> = {}
): Request {
  return {
    params: { id: 'conv-123' },
    body: {},
    headers: {},
    ip: '203.0.113.10',
    method,
    originalUrl: `/api/admin${path}`,
    path,
    get: jest.fn(),
    ...overrides,
  } as unknown as Request
}

function makeRes(scopes: string[]): Response {
  return {
    locals: {
      adminAuth: {
        id: 'admin-key-1',
        name: 'reviewer',
        role: 'admin',
        scopes,
      },
    },
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
  } as unknown as Response
}

async function runRouteStack(
  route: any,
  req: Request,
  res: Response
): Promise<void> {
  for (const layer of route.stack) {
    let nextCalled = false
    await new Promise<void>((resolve, reject) => {
      const next = (err?: unknown) => {
        if (err) {
          reject(err)
          return
        }
        nextCalled = true
        resolve()
      }
      const maybePromise = layer.handle(req, res, next)
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(() => resolve(), reject)
      } else if (!nextCalled) {
        resolve()
      }
    })
    if (!nextCalled) break
  }
}

describe('admin referral review route scopes (#903)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects generic read token with 403 on GET /referrals/review', async () => {
    const route = getRoute('/referrals/review', 'get')
    const req = makeReq('GET', '/referrals/review')
    const res = makeRes(['read'])

    await runRouteStack(route, req, res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(listConversionsForReview).not.toHaveBeenCalled()
  })

  it('allows referrals:read token on GET /referrals/review', async () => {
    const route = getRoute('/referrals/review', 'get')
    const req = makeReq('GET', '/referrals/review')
    const res = makeRes(['referrals:read'])

    await runRouteStack(route, req, res)

    expect(listConversionsForReview).toHaveBeenCalledTimes(1)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    )
  })

  it('rejects generic write token with 403 on POST /referrals/review/:id/approve', async () => {
    const route = getRoute('/referrals/review/:id/approve', 'post')
    const req = makeReq('POST', '/referrals/review/conv-123/approve')
    const res = makeRes(['write'])

    await runRouteStack(route, req, res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(approveReferralConversion).not.toHaveBeenCalled()
  })

  it('allows referrals:write token on POST /referrals/review/:id/approve', async () => {
    const route = getRoute('/referrals/review/:id/approve', 'post')
    const req = makeReq('POST', '/referrals/review/conv-123/approve')
    const res = makeRes(['referrals:write'])

    await runRouteStack(route, req, res)

    expect(approveReferralConversion).toHaveBeenCalledWith(
      'conv-123',
      'reviewer'
    )
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    )
  })

  it('rejects generic write token with 403 on POST /referrals/review/:id/reject', async () => {
    const route = getRoute('/referrals/review/:id/reject', 'post')
    const req = makeReq('POST', '/referrals/review/conv-123/reject', {
      body: { rejectionReason: 'duplicate device' },
    })
    const res = makeRes(['write'])

    await runRouteStack(route, req, res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(rejectReferralConversion).not.toHaveBeenCalled()
  })

  it('allows referrals:write token on POST /referrals/review/:id/reject', async () => {
    const route = getRoute('/referrals/review/:id/reject', 'post')
    const req = makeReq('POST', '/referrals/review/conv-123/reject', {
      body: { rejectionReason: 'duplicate device' },
    })
    const res = makeRes(['referrals:write'])

    await runRouteStack(route, req, res)

    expect(rejectReferralConversion).toHaveBeenCalledWith(
      'conv-123',
      'reviewer',
      'duplicate device'
    )
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    )
  })
})
