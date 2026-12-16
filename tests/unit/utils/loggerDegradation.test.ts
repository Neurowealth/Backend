process.env.NODE_ENV = 'test'

import {
  reportLoggingDegradation,
  isFileLoggingDegraded,
} from '../../../src/utils/logger'
import { getMetrics, resetMetrics } from '../../../src/utils/metrics'

describe('logger bootstrap degradation reporting (#1018)', () => {
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    resetMetrics()
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
  })

  it('emits a single structured, redacted payload and raises the metric', async () => {
    const err = new Error(
      'EACCES writing token=super-secret-value at /var/log/app'
    )
    err.name = 'PermissionError'

    const payload = reportLoggingDegradation('file_transport_init', err)

    expect(errorSpy).toHaveBeenCalledTimes(1)
    const raw = errorSpy.mock.calls[0][0] as string
    const parsed = JSON.parse(raw)

    expect(parsed).toMatchObject({
      level: 'error',
      event: 'logging.file_transports_degraded',
      component: 'logger',
      fallback: 'console-only',
      phase: 'file_transport_init',
      error: { name: 'PermissionError' },
    })
    expect(parsed.timestamp).toEqual(expect.any(String))
    expect(raw).not.toContain('super-secret-value')
    expect(payload).toEqual(parsed)
    expect(isFileLoggingDegraded()).toBe(true)

    await expect(getMetrics()).resolves.toMatch(
      /logging_file_transports_degraded 1/
    )
  })

  it('serializes non-Error failure values safely', () => {
    const payload = reportLoggingDegradation('directory_init', {
      toString: () => 'disk unavailable password=hunter2',
    })

    expect(payload.phase).toBe('directory_init')
    expect(payload.error.name).toBe('object')
    expect(payload.error.message).not.toContain('hunter2')
  })
})
