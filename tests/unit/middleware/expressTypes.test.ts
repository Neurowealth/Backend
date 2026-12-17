import fs from 'node:fs'
import path from 'node:path'
import type { Request, Response } from 'express'
import {
  allowBodySizeOverride,
  createContentTypeRestrictionMiddleware,
} from '../../../src/middleware/corsandbody'
import { correlationIdMiddleware } from '../../../src/middleware/correlationId'

describe('Express request/response type augmentations (#1017)', () => {
  it('types correlationId, body flags, and auth fields without any casts', () => {
    const req = {
      headers: {},
      path: '/api/test',
      url: '/api/test',
    } as unknown as Request

    const res = {
      locals: {},
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response

    const next = jest.fn()

    correlationIdMiddleware(req, res, next)
    expect(typeof req.correlationId).toBe('string')
    expect(res.locals.correlationId).toBe(req.correlationId)

    allowBodySizeOverride('1mb')(req, res, next)
    expect(req.bodySizeLimitOverride).toBe('1mb')

    req.allowUrlEncoded = true
    createContentTypeRestrictionMiddleware()(req, res, next)
    expect(req.allowUrlEncoded).toBe(true)

    req.authKind = 'api_key'
    req.apiKeyId = 'key-1'
    req.authScopes = ['positions:read']
    req.apiKeyAllowWithdrawals = false
    expect(req.authKind).toBe('api_key')
  })

  it('middleware files do not cast req or res.locals to any', () => {
    const middlewareFiles = [
      '../../../src/middleware/correlationId.ts',
      '../../../src/middleware/corsandbody.ts',
      '../../../src/middleware/apiKeyAuth.ts',
    ]

    for (const relPath of middlewareFiles) {
      const source = fs.readFileSync(path.resolve(__dirname, relPath), 'utf8')
      expect(source).not.toMatch(/\(\s*req\s+as\s+any\s*\)/)
      expect(source).not.toMatch(/\(\s*res\.locals\s+as\s+any\s*\)/)
    }
  })
})
