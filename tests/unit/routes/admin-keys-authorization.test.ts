import type { Request, Response } from 'express'
import router from '../../../src/routes/admin'
import db from '../../../src/db'

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    adminApiKey: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    adminAuditLog: { create: jest.fn() },
  },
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
jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('hash') }))

const prisma = db as any
const routes = router.stack
  .filter((layer: any) => layer.route)
  .map((layer: any) => layer.route)

function getRoute(path: string, method: 'post' | 'delete') {
  const route = routes.find((r: any) => r.path === path && r.methods[method])
  if (!route) throw new Error(`route not found: ${method} ${path}`)
  return route
}

function makeReq(id = 'super-key'): Request {
  return {
    params: { id },
    body: {},
    headers: {},
    ip: '203.0.113.5',
    method: 'POST',
    originalUrl: `/api/admin/keys/${id}/rotate`,
    path: `/api/admin/keys/${id}/rotate`,
    get: jest.fn(),
  } as unknown as Request
}

function makeRes(scopes: string[]): Response {
  return {
    locals: {
      adminAuth: {
        id: 'caller-key',
        name: 'operator',
        role: 'admin',
        scopes,
      },
    },
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
  } as unknown as Response
}

function superKey() {
  return {
    id: 'super-key',
    name: 'Super key',
    role: 'super',
    scopes: ['super'],
    revokedAt: null,
    expiresAt: null,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  prisma.adminApiKey.findUnique.mockReset()
  prisma.adminApiKey.create.mockReset()
  prisma.adminApiKey.update.mockReset()
  prisma.adminAuditLog.create.mockReset()
  prisma.adminApiKey.create.mockResolvedValue({
    id: 'new-key',
    name: 'rotated',
    role: 'admin',
    scopes: ['keys:write'],
    expiresAt: null,
    createdAt: new Date(),
  })
  prisma.adminApiKey.update.mockResolvedValue({})
  prisma.adminAuditLog.create.mockResolvedValue({})
})

describe('admin key management authorization (#909)', () => {
  it('denies rotating a higher-scoped key and records a denied audit row', async () => {
    prisma.adminApiKey.findUnique.mockResolvedValue(superKey())
    const route = getRoute('/keys/:id/rotate', 'post')
    const res = makeRes(['keys:write'])

    await route.stack[route.stack.length - 1].handle(makeReq(), res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(prisma.adminApiKey.create).not.toHaveBeenCalled()
    expect(prisma.adminApiKey.update).not.toHaveBeenCalled()
    expect(prisma.adminAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'ROTATE_ADMIN_KEY',
        result: 'denied',
      }),
    })
  })

  it('denies revoking a higher-scoped key and leaves it active', async () => {
    prisma.adminApiKey.findUnique.mockResolvedValue(superKey())
    const route = getRoute('/keys/:id', 'delete')
    const res = makeRes(['keys:write'])
    const req = makeReq()
    ;(req as any).method = 'DELETE'

    await route.stack[route.stack.length - 1].handle(req, res)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(prisma.adminApiKey.update).not.toHaveBeenCalled()
    expect(prisma.adminAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'REVOKE_ADMIN_KEY',
        result: 'denied',
      }),
    })
  })
})

describe('high-risk admin audit failures (#910)', () => {
  it('returns 5xx without rotating or producing an unhandled rejection', async () => {
    prisma.adminApiKey.findUnique.mockResolvedValue(superKey())
    prisma.adminAuditLog.create.mockRejectedValue(new Error('audit down'))

    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const route = getRoute('/keys/:id/rotate', 'post')
      const res = makeRes(['super'])

      await route.stack[route.stack.length - 1].handle(makeReq(), res)
      await new Promise((resolve) => setImmediate(resolve))

      expect(res.status).toHaveBeenCalledWith(500)
      expect(prisma.adminApiKey.create).not.toHaveBeenCalled()
      expect(prisma.adminApiKey.update).not.toHaveBeenCalled()
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
