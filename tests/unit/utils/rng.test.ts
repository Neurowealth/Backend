import {
  fullJitterDelayMs,
  randomBytes,
  randomCode,
  randomFloat,
  randomHex,
  randomInt,
  randomUUID,
  setRandomSourceForTests,
} from '../../../src/utils/rng'

describe('centralized crypto RNG utility (#1019)', () => {
  afterEach(() => {
    setRandomSourceForTests(null)
  })

  it('produces UUIDs from crypto.randomUUID by default', () => {
    const id = randomUUID()
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
    expect(randomUUID()).not.toBe(id)
  })

  it('produces crypto-backed bytes, hex, codes, ints and jitter', () => {
    expect(randomBytes(8)).toHaveLength(8)
    expect(randomHex(8)).toMatch(/^[0-9a-f]{16}$/)
    expect(randomCode(6)).toMatch(/^[A-Z0-9]{6}$/)
    for (let i = 0; i < 20; i++) {
      const value = randomInt(100000, 1000000)
      expect(value).toBeGreaterThanOrEqual(100000)
      expect(value).toBeLessThan(1000000)
    }
    for (let i = 0; i < 20; i++) {
      const delay = fullJitterDelayMs(1000)
      expect(delay).toBeGreaterThanOrEqual(0)
      expect(delay).toBeLessThan(1000)
    }
    expect(fullJitterDelayMs(0)).toBe(0)
  })

  it('accepts an injectable source for deterministic tests', () => {
    setRandomSourceForTests({
      uuid: () => '11111111-1111-4111-8111-111111111111',
      float: () => 0.25,
      int: (min, max) => min + Math.min(7, max - min - 1),
      bytes: (size) => Buffer.alloc(size, 0xab),
    })

    expect(randomUUID()).toBe('11111111-1111-4111-8111-111111111111')
    expect(randomFloat()).toBe(0.25)
    expect(randomInt(0, 10)).toBe(7)
    expect(randomHex(2)).toBe('abab')
    expect(randomCode(4, 'X')).toBe('XXXX')
    expect(fullJitterDelayMs(1000)).toBe(250)
    expect(fullJitterDelayMs(1000, () => 0.5)).toBe(500)

    setRandomSourceForTests(null)
    expect(randomFloat()).not.toBe(0.25)
  })
})
