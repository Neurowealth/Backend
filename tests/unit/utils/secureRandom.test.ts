import {
  cryptoRandomSource,
  secureRandomInt,
  secureRandomJitter,
  secureRandomSuffix,
  secureRandomToken,
  secureRandomUUID,
  setRandomSource,
  type RandomSource,
} from '../../../src/utils/secureRandom'

afterEach(() => setRandomSource(null))

describe('secureRandom', () => {
  it('generates v4 UUIDs from the crypto source by default', () => {
    const a = secureRandomUUID()
    const b = secureRandomUUID()
    expect(a).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
    expect(a).not.toBe(b)
  })

  it('generates integers within the half-open range', () => {
    for (let i = 0; i < 50; i++) {
      const value = secureRandomInt(10, 15)
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(10)
      expect(value).toBeLessThan(15)
    }
  })

  it('generates jitter within [0, ceiling) and handles empty ceilings', () => {
    for (let i = 0; i < 50; i++) {
      const value = secureRandomJitter(1000)
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1000)
    }
    expect(secureRandomJitter(0)).toBe(0)
    expect(secureRandomJitter(1)).toBe(0)
    expect(secureRandomJitter(-5)).toBe(0)
    expect(secureRandomJitter(Number.NaN)).toBe(0)
    expect(secureRandomJitter(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('generates hex tokens and alphanumeric suffixes', () => {
    const token = secureRandomToken(8)
    expect(token).toMatch(/^[0-9a-f]{16}$/)
    expect(secureRandomToken()).toHaveLength(32)

    const suffix = secureRandomSuffix(10)
    expect(suffix).toMatch(/^[a-z0-9]{10}$/)
    expect(secureRandomSuffix(0)).toBe('')
  })

  it('rejects invalid bounds and sizes', () => {
    expect(() => secureRandomInt(5, 5)).toThrow(RangeError)
    expect(() => secureRandomInt(5, 4)).toThrow(RangeError)
    expect(() => secureRandomInt(1.5, 4)).toThrow(RangeError)
    expect(() => secureRandomToken(0)).toThrow(RangeError)
    expect(() => secureRandomSuffix(-1)).toThrow(RangeError)
  })

  it('supports an injectable deterministic source for tests', () => {
    const intCalls: Array<[number, number]> = []
    const fake: RandomSource = {
      uuid: () => '00000000-0000-4000-8000-000000000000',
      int: (min, max) => {
        intCalls.push([min, max])
        return min
      },
      bytes: (size) => Buffer.alloc(size, 0xab),
    }
    setRandomSource(fake)

    expect(secureRandomUUID()).toBe('00000000-0000-4000-8000-000000000000')
    expect(secureRandomInt(3, 9)).toBe(3)
    expect(secureRandomJitter(100)).toBe(0)
    expect(secureRandomToken(2)).toBe('abab')
    expect(secureRandomSuffix(3)).toBe('aaa')
    expect(intCalls).toEqual([
      [3, 9],
      [0, 100],
      [0, 36],
      [0, 36],
      [0, 36],
    ])

    setRandomSource(null)
    expect(cryptoRandomSource).toBeDefined()
    expect(secureRandomUUID()).not.toBe('00000000-0000-4000-8000-000000000000')
  })
})
