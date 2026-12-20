/**
 * #1056 — rate-limit metrics. A blocked request must increment
 * `rate_limit_hits_total` with its route group, limiter tier and principal
 * type. The real metrics registry is used so the labels a dashboard would
 * query are what gets asserted.
 */
import express from 'express'
import request from 'supertest'
import { buildRateLimiter } from '../../../src/middleware/rateLimiter'
import {
  rateLimitHitsTotal,
  rateLimitRequestsTotal,
} from '../../../src/utils/metrics'

jest.mock('../../../src/utils/logger', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

describe('rate limit metrics', () => {
  beforeEach(() => {
    rateLimitHitsTotal.reset()
    rateLimitRequestsTotal.reset()
  })

  it('counts allowed and blocked requests by route group and outcome', async () => {
    const app = express()
    app.use(
      buildRateLimiter({
        windowMs: 60_000,
        max: 1,
        limiterType: 'metrics-test',
        tier: 'global',
      })
    )
    app.get('/api/v1/deposit', (_req, res) =>
      res.status(200).json({ ok: true })
    )

    const allowed = await request(app).get('/api/v1/deposit')

    expect(allowed.status).toBe(200)
    expect((await rateLimitHitsTotal.get()).values).toEqual([])
    expect((await rateLimitRequestsTotal.get()).values).toEqual([
      expect.objectContaining({
        value: 1,
        labels: {
          route_group: 'deposit',
          limiter_type: 'metrics-test',
          principal_type: 'anonymous',
          outcome: 'allowed',
        },
      }),
    ])

    const blocked = await request(app).get('/api/v1/deposit')

    expect(blocked.status).toBe(429)
    expect((await rateLimitRequestsTotal.get()).values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: 1,
          labels: {
            route_group: 'deposit',
            limiter_type: 'metrics-test',
            principal_type: 'anonymous',
            outcome: 'allowed',
          },
        }),
        expect.objectContaining({
          value: 1,
          labels: {
            route_group: 'deposit',
            limiter_type: 'metrics-test',
            principal_type: 'anonymous',
            outcome: 'blocked',
          },
        }),
      ])
    )
    expect((await rateLimitHitsTotal.get()).values).toEqual([
      expect.objectContaining({
        value: 1,
        labels: {
          route_group: 'deposit',
          limiter_type: 'metrics-test',
          principal_type: 'anonymous',
        },
      }),
    ])
  })

  it('does not count requests explicitly skipped by the limiter', async () => {
    const app = express()
    app.use(
      buildRateLimiter({
        windowMs: 60_000,
        max: 1,
        limiterType: 'metrics-test',
        tier: 'global',
        skip: () => true,
      })
    )
    app.get('/test', (_req, res) => res.status(200).json({ ok: true }))

    const response = await request(app).get('/test')

    expect(response.status).toBe(200)
    expect((await rateLimitRequestsTotal.get()).values).toEqual([])
  })
})
