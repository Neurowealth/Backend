import { getThresholds } from '../../../src/agent/router'

const PRIMARY_KEY = 'MINIMUM_APY_IMPROVEMENT_PERCENT'
const LEGACY_KEY = 'REBALANCE_THRESHOLD_PERCENT'
const GAS_KEY = 'MAX_GAS_PERCENT'

afterEach(() => {
  delete process.env[PRIMARY_KEY]
  delete process.env[LEGACY_KEY]
  delete process.env[GAS_KEY]
})

describe('agent safety threshold configuration', () => {
  it('uses defaults and supports the legacy minimum improvement variable', () => {
    expect(getThresholds()).toEqual({
      minimumImprovement: 0.5,
      maxGasPercent: 0.1,
    })

    process.env[LEGACY_KEY] = '1.25'
    expect(getThresholds().minimumImprovement).toBe(1.25)
  })

  it('prefers the current minimum improvement variable', () => {
    process.env[PRIMARY_KEY] = '2'
    process.env[LEGACY_KEY] = '1'

    expect(getThresholds().minimumImprovement).toBe(2)
  })

  it.each([
    ['NaN', 'NaN'],
    ['negative', '-0.1'],
    ['huge', '101'],
    ['partial numeric', '10abc'],
  ])('rejects invalid minimum improvement values: %s', (_label, value) => {
    process.env[PRIMARY_KEY] = value
    expect(() => getThresholds()).toThrow(PRIMARY_KEY)
  })

  it.each(['NaN', '-0.1', '101', 'Infinity'])(
    'rejects invalid max gas values: %s',
    (value) => {
      process.env[GAS_KEY] = value
      expect(() => getThresholds()).toThrow(GAS_KEY)
    }
  )
})
