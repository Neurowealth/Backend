// #994 — breaker measurement coercion must reject NaN/Infinity/malformed
// strings instead of silently producing 0.0 or propagating NaN into breaker
// decisions.
import { toNumber } from '../../../src/agent/breakerService'

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {},
}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/events/publisher', () => ({
  publishUserEvent: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../../../src/services/alerting', () => ({
  alertingService: { emit: jest.fn().mockResolvedValue(undefined) },
}))
jest.mock('../../../src/utils/metrics', () => ({
  setAgentBreakerState: jest.fn(),
  recordAgentBreakerTrip: jest.fn(),
}))

describe('breakerService toNumber (#994)', () => {
  it('returns finite numbers unchanged', () => {
    expect(toNumber(0)).toBe(0)
    expect(toNumber(12.5)).toBe(12.5)
    expect(toNumber(-3)).toBe(-3)
  })

  it('parses numeric strings and numeric-like objects', () => {
    expect(toNumber('42')).toBe(42)
    expect(toNumber('  3.14  ')).toBe(3.14)
    expect(toNumber('0')).toBe(0)
    // Prisma Decimal stringifies to its numeric value.
    expect(toNumber({ toString: () => '123.45' })).toBe(123.45)
  })

  it('returns null for NaN and Infinity', () => {
    expect(toNumber(NaN)).toBeNull()
    expect(toNumber(Infinity)).toBeNull()
    expect(toNumber(-Infinity)).toBeNull()
    expect(toNumber('NaN')).toBeNull()
    expect(toNumber('Infinity')).toBeNull()
  })

  it('returns null for empty, blank, and malformed strings', () => {
    expect(toNumber('')).toBeNull()
    expect(toNumber('   ')).toBeNull()
    expect(toNumber('abc')).toBeNull()
    expect(toNumber('12abc')).toBeNull()
    expect(toNumber('0x10')).toBe(16) // Number() semantics, still finite
  })

  it('returns null for missing values and non-numeric objects', () => {
    expect(toNumber(null)).toBeNull()
    expect(toNumber(undefined)).toBeNull()
    expect(toNumber({})).toBeNull()
    expect(toNumber(true)).toBeNull()
    expect(toNumber([1, 2])).toBeNull()
  })
})
