// #996 — getHourInTimezone must never return NaN or throw for invalid
// timezones (quiet-hours logic depends on a 0-23 hour).
// #995 — preference audit metadata is sanitized to a JSON-safe shape before
// persistence (no undefined/functions, no secret-looking keys).
import db from '../../../src/db'
import {
  getHourInTimezone,
  sanitizeAuditMetadata,
  shouldSendNotification,
} from '../../../src/notifications/service'

jest.mock('../../../src/db', () => ({ __esModule: true, default: {} }))
jest.mock('../../../src/utils/logger', () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}))

const mockDb = db as any

describe('getHourInTimezone (#996)', () => {
  it('returns the correct local hour for valid IANA timezones', () => {
    // Winter: New York is UTC-5; Summer (EDT): UTC-4 — covers DST offsets.
    expect(
      getHourInTimezone(
        new Date('2026-01-15T12:00:00.000Z'),
        'America/New_York'
      )
    ).toBe(7)
    expect(
      getHourInTimezone(
        new Date('2026-07-15T12:00:00.000Z'),
        'America/New_York'
      )
    ).toBe(8)
    expect(getHourInTimezone(new Date('2026-01-15T12:00:00.000Z'), 'UTC')).toBe(
      12
    )
  })

  it('falls back to UTC for invalid or missing timezones instead of throwing', () => {
    const date = new Date('2026-01-15T12:00:00.000Z')
    for (const bad of ['Not/AZone', '', 'Mars/Olympus_Mons', 'EST5EDT ']) {
      expect(getHourInTimezone(date, bad)).toBe(date.getUTCHours())
    }
    expect(getHourInTimezone(date, undefined as any)).toBe(date.getUTCHours())
  })

  it('always returns an integer in 0-23, including DST transition instants', () => {
    // US DST spring-forward 2026-03-08 07:00 UTC and fall-back 2026-11-01
    // 06:00 UTC — ambiguous local hours must still resolve safely.
    for (const iso of [
      '2026-03-08T06:30:00.000Z',
      '2026-03-08T07:30:00.000Z',
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T06:30:00.000Z',
    ]) {
      const hour = getHourInTimezone(new Date(iso), 'America/New_York')
      expect(Number.isInteger(hour)).toBe(true)
      expect(hour).toBeGreaterThanOrEqual(0)
      expect(hour).toBeLessThanOrEqual(23)
    }
  })

  it('quiet-hours check does not throw on an invalid stored timezone', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-15T12:00:00.000Z'))
    mockDb.notificationPreference = {
      findUnique: jest.fn().mockResolvedValue({
        enabled: true,
        quietHours: {
          enabled: true,
          startHour: 0,
          endHour: 23,
          timezone: 'Not/AZone',
        },
      }),
    }
    // UTC noon falls inside the 00:00-23:00 quiet window -> suppressed,
    // and the invalid timezone must not throw.
    await expect(
      shouldSendNotification('user-1', 'email', 'marketing')
    ).resolves.toBe(false)
    jest.useRealTimers()
  })
})

describe('sanitizeAuditMetadata (#995)', () => {
  it('returns undefined for undefined input', () => {
    expect(sanitizeAuditMetadata(undefined)).toBeUndefined()
  })

  it('strips undefined, functions, and symbols recursively', () => {
    const result = sanitizeAuditMetadata({
      isNew: true,
      quietHours: { enabled: true, startHour: 22, note: undefined },
      frequency: undefined,
      cb: () => 1,
      sym: Symbol('x'),
      nested: { keep: 'yes', drop: undefined },
    }) as any
    expect(result).toEqual({
      isNew: true,
      quietHours: { enabled: true, startHour: 22 },
      nested: { keep: 'yes' },
    })
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  })

  it('redacts secret-looking keys at any depth', () => {
    const result = sanitizeAuditMetadata({
      reason: 'user request',
      apiKey: 'sk-live',
      nested: { authToken: 'abc', password: 'pw', ok: 1 },
      credentials: { secret: 's' },
    }) as any
    expect(result).toEqual({
      reason: 'user request',
      nested: { ok: 1 },
    })
  })

  it('serializes Dates and drops circular structures safely', () => {
    const withDate = sanitizeAuditMetadata({ at: new Date(0) }) as any
    expect(withDate).toEqual({ at: '1970-01-01T00:00:00.000Z' })

    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    // The circular edge is dropped; the serializable remainder is kept.
    expect(sanitizeAuditMetadata(circular)).toEqual({ a: 1 })
  })
})
