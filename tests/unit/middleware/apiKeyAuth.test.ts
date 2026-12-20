import {
  validateUserScopes,
  USER_SCOPES,
  type UserScope,
} from '../../../src/auth/scopes'
import {
  parseUserApiKeyToken,
  isUserApiKeyToken,
  requireScope,
  authenticateApiKey,
} from '../../../src/middleware/apiKeyAuth'
import { Request, Response, NextFunction } from 'express'
import bcrypt from 'bcryptjs'
import db from '../../../src/db'

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    userApiKey: {
      findFirst: jest.fn(),
      update: jest.fn().mockReturnValue({ catch: jest.fn() }),
    },
  },
}))

jest.mock('bcryptjs', () => ({
  __esModule: true,
  default: {
    compare: jest.fn(),
  },
}))

describe('User API Key auth (#374)', () => {
  describe('parseUserApiKeyToken', () => {
    it('parses valid nwk tokens', () => {
      const result = parseUserApiKeyToken('nwk_abc-123_deadbeef')
      expect(result).toEqual({ keyId: 'abc-123', secret: 'deadbeef' })
    })

    it('returns null for non-nwk tokens', () => {
      expect(parseUserApiKeyToken('Bearer jwt')).toBeNull()
      expect(isUserApiKeyToken('jwt')).toBe(false)
    })
  })

  describe('validateUserScopes', () => {
    it('accepts valid scope arrays', () => {
      expect(validateUserScopes(['portfolio:read'])).toBe(true)
    })

    it('rejects unknown scopes', () => {
      expect(validateUserScopes(['admin:super'])).toBe(false)
      expect(validateUserScopes([])).toBe(false)
    })

    it('exports a non-empty scope catalog', () => {
      expect(USER_SCOPES.length).toBeGreaterThan(0)
    })
  })

  describe('requireScope', () => {
    let req: Partial<Request>
    let res: Partial<Response>
    let next: NextFunction

    beforeEach(() => {
      req = {}
      res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      }
      next = jest.fn()
    })

    it('allows session users with wildcard scopes', () => {
      req.authScopes = ['*']
      requireScope('deposit:write')(req as Request, res as Response, next)
      expect(next).toHaveBeenCalled()
    })

    it('denies requests with no resolved auth scopes', () => {
      requireScope('deposit:write')(req as Request, res as Response, next)
      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith({
        error: 'insufficient_scope',
        required: 'deposit:write',
      })
    })

    it('denies requests with an empty scope list', () => {
      req.authScopes = []
      requireScope('portfolio:read')(req as Request, res as Response, next)
      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(403)
    })

    it('allows API keys with matching scope', () => {
      req.authScopes = ['deposit:write', 'portfolio:read']
      requireScope('deposit:write')(req as Request, res as Response, next)
      expect(next).toHaveBeenCalled()
    })

    it('denies API keys without required scope', () => {
      req.authScopes = ['portfolio:read']
      req.apiKeyId = 'key-1'
      requireScope('deposit:write')(req as Request, res as Response, next)
      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'insufficient_scope' })
      )
    })

    describe('deposit:write', () => {
      it('allows API keys with deposit:write scope', () => {
        req.authScopes = ['deposit:write'] as UserScope[]
        requireScope('deposit:write')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without deposit:write scope', () => {
        req.authScopes = ['portfolio:read', 'transactions:read'] as UserScope[]
        requireScope('deposit:write')(req as Request, res as Response, next)
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    describe('goals:write', () => {
      it('allows API keys with goals:write scope', () => {
        req.authScopes = ['goals:write'] as UserScope[]
        requireScope('goals:write')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without goals:write scope', () => {
        req.authScopes = ['portfolio:read'] as UserScope[]
        requireScope('goals:write')(req as Request, res as Response, next)
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    describe('recurring_deposits:write', () => {
      it('allows API keys with recurring_deposits:write scope', () => {
        req.authScopes = ['recurring_deposits:write'] as UserScope[]
        requireScope('recurring_deposits:write')(
          req as Request,
          res as Response,
          next
        )
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without recurring_deposits:write scope', () => {
        req.authScopes = ['portfolio:read'] as UserScope[]
        requireScope('recurring_deposits:write')(
          req as Request,
          res as Response,
          next
        )
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    describe('strategies:write', () => {
      it('allows API keys with strategies:write scope', () => {
        req.authScopes = ['strategies:write'] as UserScope[]
        requireScope('strategies:write')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without strategies:write scope', () => {
        req.authScopes = ['portfolio:read'] as UserScope[]
        requireScope('strategies:write')(req as Request, res as Response, next)
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    describe('webhooks:manage', () => {
      it('allows API keys with webhooks:manage scope', () => {
        req.authScopes = ['webhooks:manage'] as UserScope[]
        requireScope('webhooks:manage')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without webhooks:manage scope', () => {
        req.authScopes = ['portfolio:read'] as UserScope[]
        requireScope('webhooks:manage')(req as Request, res as Response, next)
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    describe('vault:write', () => {
      it('allows API keys with vault:write scope', () => {
        req.authScopes = ['vault:write'] as UserScope[]
        requireScope('vault:write')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without vault:write scope', () => {
        req.authScopes = ['portfolio:read', 'vault:read'] as UserScope[]
        requireScope('vault:write')(req as Request, res as Response, next)
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    describe('alerts:manage', () => {
      it('allows API keys with alerts:manage scope', () => {
        req.authScopes = ['alerts:manage'] as UserScope[]
        requireScope('alerts:manage')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without alerts:manage scope', () => {
        req.authScopes = ['portfolio:read'] as UserScope[]
        requireScope('alerts:manage')(req as Request, res as Response, next)
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    describe('fiat:write', () => {
      it('allows API keys with fiat:write scope', () => {
        req.authScopes = ['fiat:write'] as UserScope[]
        requireScope('fiat:write')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it('denies API keys without fiat:write scope', () => {
        req.authScopes = ['portfolio:read'] as UserScope[]
        requireScope('fiat:write')(req as Request, res as Response, next)
        expect(res.status).toHaveBeenCalledWith(403)
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'insufficient_scope' })
        )
      })
    })

    // #615 — the read scopes were declared but never enforced, so a key
    // scoped only to (say) alerts:manage could read the user's whole
    // portfolio, transaction history and vault balance. These are the
    // guards that close that hole.
    describe('read scopes', () => {
      const readScopes: UserScope[] = [
        'portfolio:read',
        'transactions:read',
        'vault:read',
      ]

      it.each(readScopes)('allows a key holding %s', (scope) => {
        req.authScopes = [scope]
        requireScope(scope)(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })

      it.each(readScopes)(
        'denies a key scoped only to alerts:manage for %s',
        (scope) => {
          req.authScopes = ['alerts:manage']
          req.apiKeyId = 'key-1'
          requireScope(scope)(req as Request, res as Response, next)
          expect(res.status).toHaveBeenCalledWith(403)
          expect(res.json).toHaveBeenCalledWith(
            expect.objectContaining({
              error: 'insufficient_scope',
              required: scope,
            })
          )
        }
      )

      it('lets a session through regardless', () => {
        req.authScopes = ['*']
        requireScope('portfolio:read')(req as Request, res as Response, next)
        expect(next).toHaveBeenCalled()
      })
    })
  })

  describe('authenticateApiKey (#979)', () => {
    const findFirst = (
      db as unknown as {
        userApiKey: { findFirst: jest.Mock }
      }
    ).userApiKey.findFirst
    const compare = bcrypt.compare as jest.Mock

    let req: Partial<Request>
    let res: Partial<Response>
    let next: NextFunction

    const activeUser = {
      id: 'user-1',
      isActive: true,
      walletAddress: 'GABC',
      network: 'testnet',
    }

    beforeEach(() => {
      jest.clearAllMocks()
      req = {
        header: jest.fn().mockReturnValue('Bearer nwk_key1_secret'),
        ip: '127.0.0.1',
      }
      res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      }
      next = jest.fn()
    })

    it('rejects a revoked or unknown key: findFirst excludes revokedAt and returns null', async () => {
      findFirst.mockResolvedValueOnce(null)
      await authenticateApiKey(req as Request, res as Response, next)

      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ revokedAt: null }),
        })
      )
      expect(res.status).toHaveBeenCalledWith(401)
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid or revoked API key',
      })
      expect(next).not.toHaveBeenCalled()
    })

    it('rejects a key whose expiresAt is already in the past (defense in depth beyond the query filter)', async () => {
      findFirst.mockResolvedValueOnce({
        id: 'key-1',
        hash: 'hashed',
        scopes: ['portfolio:read'],
        allowWithdrawals: false,
        ipAllowlist: [],
        expiresAt: new Date(Date.now() - 1000),
        user: activeUser,
      })
      await authenticateApiKey(req as Request, res as Response, next)

      expect(res.status).toHaveBeenCalledWith(401)
      expect(res.json).toHaveBeenCalledWith({ error: 'key_expired' })
      expect(next).not.toHaveBeenCalled()
      expect(compare).not.toHaveBeenCalled()
    })

    it('rejects a key whose secret does not match the stored hash', async () => {
      findFirst.mockResolvedValueOnce({
        id: 'key-1',
        hash: 'hashed',
        scopes: ['portfolio:read'],
        allowWithdrawals: false,
        ipAllowlist: [],
        expiresAt: null,
        user: activeUser,
      })
      compare.mockResolvedValueOnce(false)
      await authenticateApiKey(req as Request, res as Response, next)

      expect(res.status).toHaveBeenCalledWith(401)
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid or revoked API key',
      })
      expect(next).not.toHaveBeenCalled()
    })

    it('rejects a key belonging to a deactivated user', async () => {
      findFirst.mockResolvedValueOnce({
        id: 'key-1',
        hash: 'hashed',
        scopes: ['portfolio:read'],
        allowWithdrawals: false,
        ipAllowlist: [],
        expiresAt: null,
        user: { ...activeUser, isActive: false },
      })
      compare.mockResolvedValueOnce(true)
      await authenticateApiKey(req as Request, res as Response, next)

      expect(res.status).toHaveBeenCalledWith(401)
      expect(res.json).toHaveBeenCalledWith({
        error: 'User account is inactive',
      })
      expect(next).not.toHaveBeenCalled()
    })

    it('rejects a request from an IP outside the key allowlist', async () => {
      findFirst.mockResolvedValueOnce({
        id: 'key-1',
        hash: 'hashed',
        scopes: ['portfolio:read'],
        allowWithdrawals: false,
        ipAllowlist: ['10.0.0.1'],
        expiresAt: null,
        user: activeUser,
      })
      compare.mockResolvedValueOnce(true)
      await authenticateApiKey(req as Request, res as Response, next)

      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith({
        error: 'IP address not allowed for this key',
      })
      expect(next).not.toHaveBeenCalled()
    })

    it('authenticates a valid, active, non-expired key and sets request auth fields', async () => {
      findFirst.mockResolvedValueOnce({
        id: 'key-1',
        hash: 'hashed',
        scopes: ['portfolio:read'],
        allowWithdrawals: true,
        ipAllowlist: [],
        expiresAt: null,
        user: activeUser,
      })
      compare.mockResolvedValueOnce(true)
      await authenticateApiKey(req as Request, res as Response, next)

      expect(next).toHaveBeenCalled()
      expect(res.status).not.toHaveBeenCalled()
      expect(req.userId).toBe('user-1')
      expect(req.authKind).toBe('api_key')
      expect(req.authScopes).toEqual(['portfolio:read'])
      expect(req.apiKeyId).toBe('key-1')
      expect(req.apiKeyAllowWithdrawals).toBe(true)
    })

    it('rejects a missing or malformed bearer token before ever querying the database', async () => {
      req.header = jest.fn().mockReturnValue('Bearer not-an-nwk-token')
      await authenticateApiKey(req as Request, res as Response, next)

      expect(findFirst).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(401)
      expect(next).not.toHaveBeenCalled()
    })
  })
})
