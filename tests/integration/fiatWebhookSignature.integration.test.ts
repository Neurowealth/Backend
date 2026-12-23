import { createHmac } from 'crypto'
import express from 'express'
import request from 'supertest'
import fiatRouter from '../../src/routes/fiat'
import { MoonPayProvider } from '../../src/fiat/providers/moonpay'
import { registerProvider } from '../../src/fiat/registry'

const WEBHOOK_KEY = 'webhook-integration-test-key'
const mockProcessProviderWebhook = jest.fn()
const mockHasProviderWebhookReplay = jest.fn()
const mockRecordProviderWebhookDelivery = jest.fn()

jest.mock('../../src/db', () => ({
  __esModule: true,
  default: {},
}))

jest.mock('../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

jest.mock('../../src/fiat/service', () => ({
  getFiatQuote: jest.fn(),
  getBestExecutionQuote: jest.fn(),
  createFiatOrder: jest.fn(),
  getUserFiatLimits: jest.fn(),
  hasProviderWebhookReplay: (...args: unknown[]) =>
    mockHasProviderWebhookReplay(...args),
  processProviderWebhook: (...args: unknown[]) =>
    mockProcessProviderWebhook(...args),
  recordProviderWebhookDelivery: (...args: unknown[]) =>
    mockRecordProviderWebhookDelivery(...args),
}))

const app = express()
app.use('/api/fiat/webhook', express.raw({ type: '*/*', limit: '1mb' }))
app.use(express.json())
app.use('/api/fiat', fiatRouter)

function sign(rawBody: string, key: string = WEBHOOK_KEY): string {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', key)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex')
  return `t=${timestamp},s=${signature}`
}

describe('fiat webhook signature integration', () => {
  beforeAll(() => {
    registerProvider(new MoonPayProvider({ webhookKey: WEBHOOK_KEY }))
  })

  beforeEach(() => {
    mockHasProviderWebhookReplay.mockResolvedValue(false)
    mockProcessProviderWebhook.mockResolvedValue({
      handled: true,
      orderId: 'order-1',
      status: 'PROCESSING',
    })
    mockRecordProviderWebhookDelivery.mockResolvedValue(undefined)
  })

  it('accepts a valid signature over the raw body and processes the webhook', async () => {
    const rawBody = JSON.stringify({
      type: 'transaction_updated',
      data: { id: 'mp_1', status: 'pending' },
    })

    const response = await request(app)
      .post('/api/fiat/webhook/moonpay')
      .set('Content-Type', 'application/json')
      .set('moonpay-signature-v2', sign(rawBody))
      .send(rawBody)

    expect(response.status).toBe(200)
    expect(response.body.received).toBe(true)
    expect(mockProcessProviderWebhook).toHaveBeenCalledWith(
      'moonpay',
      expect.objectContaining({
        providerOrderId: 'mp_1',
        status: 'PROCESSING',
      })
    )
    expect(mockRecordProviderWebhookDelivery).toHaveBeenCalledTimes(1)
  })

  it('rejects an invalid signature without processing or recording the webhook', async () => {
    const rawBody = JSON.stringify({
      type: 'transaction_updated',
      data: { id: 'mp_2', status: 'completed' },
    })

    const response = await request(app)
      .post('/api/fiat/webhook/moonpay')
      .set('Content-Type', 'application/json')
      .set('moonpay-signature-v2', sign(rawBody, 'wrong-webhook-key'))
      .send(rawBody)

    expect(response.status).toBe(401)
    expect(mockProcessProviderWebhook).not.toHaveBeenCalled()
    expect(mockRecordProviderWebhookDelivery).not.toHaveBeenCalled()
  })
})
