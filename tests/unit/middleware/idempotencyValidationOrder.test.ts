import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import request from 'supertest'
import { z } from 'zod'
import { idempotent } from '../../../src/middleware/idempotency'
import { validate } from '../../../src/middleware/validate'
import { getRedisClient } from '../../../src/config/redis'
import db from '../../../src/db'

jest.mock('../../../src/config/redis', () => ({
  getRedisClient: jest.fn(),
}))

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    idempotencyRecord: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  },
}))

class FakeRedis {
  private store = new Map<string, string>()

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null
  }

  async set(key: string, value: string, ...args: any[]): Promise<'OK' | null> {
    const isNx = args.some((arg) => String(arg).toUpperCase() === 'NX')
    if (isNx && this.store.has(key)) return null
    this.store.set(key, value)
    return 'OK'
  }

  get size(): number {
    return this.store.size
  }
}

describe('Idempotency validation ordering (#876)', () => {
  let redis: FakeRedis

  beforeEach(() => {
    jest.clearAllMocks()
    redis = new FakeRedis()
    ;(getRedisClient as jest.Mock).mockReturnValue(redis)
    ;(db.idempotencyRecord.findUnique as jest.Mock).mockResolvedValue(null)
    ;(db.idempotencyRecord.upsert as jest.Mock).mockResolvedValue({})
  })

  it('does not poison the Idempotency-Key on invalid input and allows corrected retry with the same key', async () => {
    const schema = z.object({
      amount: z.number().positive(),
      assetSymbol: z.string().min(1),
    })

    const handler = jest.fn((req, res) => {
      res.status(201).json({
        created: true,
        amount: req.body.amount,
        assetSymbol: req.body.assetSymbol,
      })
    })

    const app = express()
    app.use(express.json())
    app.post(
      '/test-deposit',
      (req, _res, next) => {
        req.auth = {
          userId: 'user-876',
          sessionId: 'sess-1',
          walletAddress: 'G' + 'A'.repeat(55),
          network: 'MAINNET',
        } as any
        next()
      },
      validate({ body: schema, errorMessage: 'Validation error' }),
      idempotent({ required: true, failClosed: true, ttlSeconds: 86400 }),
      handler
    )

    const key = 'same-idem-key-876'

    // 1. Invalid request body fails validation with 400 and does NOT consume the key.
    const invalidRes = await request(app)
      .post('/test-deposit')
      .set('Idempotency-Key', key)
      .send({ amount: -10, assetSymbol: '' })

    expect(invalidRes.status).toBe(400)
    expect(handler).not.toHaveBeenCalled()
    expect(redis.size).toBe(0)
    expect(db.idempotencyRecord.upsert).not.toHaveBeenCalled()

    // 2. Corrected request with the SAME Idempotency-Key succeeds instead of 422 / cached 400.
    const validRes = await request(app)
      .post('/test-deposit')
      .set('Idempotency-Key', key)
      .send({ amount: 250, assetSymbol: 'USDC' })

    expect(validRes.status).toBe(201)
    expect(validRes.body).toEqual({
      created: true,
      amount: 250,
      assetSymbol: 'USDC',
    })
    expect(validRes.headers['idempotency-replayed']).toBeUndefined()
    expect(handler).toHaveBeenCalledTimes(1)

    // 3. Replaying the corrected request with the same key replays the cached 201 response.
    const replayRes = await request(app)
      .post('/test-deposit')
      .set('Idempotency-Key', key)
      .send({ amount: 250, assetSymbol: 'USDC' })

    expect(replayRes.status).toBe(201)
    expect(replayRes.headers['idempotency-replayed']).toBe('true')
    expect(replayRes.body).toEqual({
      created: true,
      amount: 250,
      assetSymbol: 'USDC',
    })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('places validate(...) before idempotent(...) on all idempotent routes', () => {
    const routesDir = path.resolve(__dirname, '../../../src/routes')
    const files = fs
      .readdirSync(routesDir)
      .filter((file) => file.endsWith('.ts'))

    const checkedRoutes: string[] = []

    for (const file of files) {
      const content = fs.readFileSync(path.join(routesDir, file), 'utf8')
      if (!content.includes('idempotent(')) continue

      // Split into individual router.<method>(...) blocks
      const routeBlocks = content.split(/router\.(?:post|put|patch|delete)\(/)
      for (let i = 1; i < routeBlocks.length; i++) {
        const block = routeBlocks[i]
        const idempIdx = block.indexOf('idempotent(')
        if (idempIdx === -1) continue

        // Extract the route handler registration up to the async handler or next router call
        const handlerIdx = block.search(/async\s*\(|Handler\b/)
        const middlewareSection =
          handlerIdx > 0 ? block.slice(0, handlerIdx) : block

        const lastValidateIdx = middlewareSection.lastIndexOf('validate(')
        if (lastValidateIdx === -1) continue

        const routePathMatch = middlewareSection.match(/^\s*['"]([^'"]+)['"]/)
        const routeLabel = `${file}:${routePathMatch?.[1] ?? `route#${i}`}`
        checkedRoutes.push(routeLabel)

        expect({
          route: routeLabel,
          validateBeforeIdempotent: lastValidateIdx < idempIdx,
        }).toEqual({
          route: routeLabel,
          validateBeforeIdempotent: true,
        })
      }
    }

    expect(checkedRoutes.length).toBeGreaterThanOrEqual(8)
  })
})
