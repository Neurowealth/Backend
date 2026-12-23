import { emitLoggerBootstrapFallback } from '../../../src/utils/logger'
import {
  loggerDegraded,
  loggerBootstrapFallbacksTotal,
} from '../../../src/utils/metrics'

describe('logger bootstrap fallback (#1018)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    loggerDegraded.set(0)
  })

  it('emits a structured, scrubbed fallback payload and health metric', async () => {
    const consoleSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined as any)

    const error = new Error(
      'EACCES writing for alice@example.com with token=super-secret-token'
    )
    emitLoggerBootstrapFallback(
      'file_transport_failed',
      error,
      'Failed for alice@example.com, using console-only logging'
    )

    expect(consoleSpy).toHaveBeenCalledTimes(1)
    const raw = consoleSpy.mock.calls[0][0] as string
    const payload = JSON.parse(raw)

    expect(payload).toMatchObject({
      level: 'error',
      component: 'logger',
      event: 'logger.bootstrap_fallback',
      reason: 'file_transport_failed',
      fallback: 'console-only',
    })
    expect(typeof payload.timestamp).toBe('string')
    expect(payload.message).toContain('***@example.com')
    expect(payload.message).not.toContain('alice@example.com')
    expect(payload.error.name).toBe('Error')
    expect(payload.error.message).toContain('***@example.com')
    expect(payload.error.message).not.toContain('super-secret-token')
    expect(raw).not.toContain('alice@example.com')
    expect(raw).not.toContain('super-secret-token')

    const gauge = await loggerDegraded.get()
    expect(gauge.values.some((entry) => entry.value === 1)).toBe(true)
    const counter = await loggerBootstrapFallbacksTotal.get()
    const labels = counter.values.find(
      (entry) => entry.labels.reason === 'file_transport_failed'
    )
    expect(labels?.value).toBeGreaterThanOrEqual(1)
  })
})
