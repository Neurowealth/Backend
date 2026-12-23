// #993 — the scanner must validate external protocol payloads: NaN,
// Infinity, negative, and implausible APY/TVL/shares/fee values are rejected
// or quarantined instead of flowing into ranking math.
import { scanAllProtocols } from '../../../src/agent/scanner'
import { fetchWithRetry } from '../../../src/utils/fetchWithRetry'

jest.mock('../../../src/utils/fetchWithRetry', () => ({
  fetchWithRetry: jest.fn(),
}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    protocolRate: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  },
}))
jest.mock('../../../src/analytics/liquiditySnapshot', () => ({
  buildExplicitProtocolLiquiditySnapshot: jest.fn().mockReturnValue(null),
  buildStellarDexLiquiditySnapshot: jest.fn().mockReturnValue(null),
  recordLiquiditySnapshotSafely: jest.fn().mockResolvedValue(undefined),
}))

const mockFetch = fetchWithRetry as jest.Mock

const EMPTY_HORIZON = { _embedded: { records: [] } }
const EMPTY_LUMA = { rates: [] }

function blendPayload(supplyApy: unknown, totalSupply: unknown = '1000000') {
  return {
    reserves: [
      {
        asset: { code: 'USDC' },
        supplyApy,
        totalSupply,
      },
    ],
  }
}

function lumaPayload(apy: unknown, tvl: unknown = '500000') {
  return { rates: [{ asset: 'USDC', apy, tvl }] }
}

function horizonPayload(pools: unknown[]) {
  return { _embedded: { records: pools } }
}

function mockUpstreams(overrides: {
  blend?: unknown
  horizon?: unknown
  luma?: unknown
}) {
  mockFetch.mockImplementation(async (url: string) => {
    if (url.includes('blend')) return overrides.blend
    if (url.includes('liquidity_pools'))
      return overrides.horizon ?? EMPTY_HORIZON
    if (url.includes('luma')) return overrides.luma ?? EMPTY_LUMA
    throw new Error(`unexpected url ${url}`)
  })
}

describe('scanner protocol payload validation (#993)', () => {
  const savedEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.STELLAR_NETWORK = 'testnet'
    delete process.env.BLEND_POOL_ID
    delete process.env.LUMA_API_URL
    delete process.env.HORIZON_URL
    delete process.env.USDC_ISSUER
  })

  afterAll(() => {
    process.env = savedEnv
  })

  it('returns an empty list when every upstream payload is malformed', async () => {
    mockUpstreams({
      blend: blendPayload('not-a-number'),
      horizon: horizonPayload([]),
      luma: lumaPayload('NaN'),
    })
    // horizon with zero pools throws inside fetchStellarDexApy -> null
    await expect(scanAllProtocols()).resolves.toEqual([])
  })

  it('rejects Blend records with malformed, negative, or implausible APY', async () => {
    for (const bad of ['abc', '-0.5', 'NaN', 'Infinity', '50']) {
      mockUpstreams({
        blend: blendPayload(bad),
        horizon: EMPTY_HORIZON,
        luma: EMPTY_LUMA,
      })
      const protocols = await scanAllProtocols()
      expect(protocols.find((p) => p.name === 'Blend')).toBeUndefined()
    }
  })

  it('accepts a valid Blend record and ignores a malformed TVL', async () => {
    mockUpstreams({
      blend: blendPayload('0.05', 'not-a-number'),
      horizon: EMPTY_HORIZON,
      luma: EMPTY_LUMA,
    })
    const protocols = await scanAllProtocols()
    const blend = protocols.find((p) => p.name === 'Blend')
    expect(blend).toBeDefined()
    expect(blend!.apy).toBeCloseTo(5)
    expect(blend!.tvl).toBeUndefined()
  })

  it('rejects Luma records with malformed APY but tolerates malformed TVL', async () => {
    mockUpstreams({
      blend: blendPayload('abc'),
      horizon: EMPTY_HORIZON,
      luma: lumaPayload('garbage', 'also-garbage'),
    })
    await expect(scanAllProtocols()).resolves.toEqual([])

    mockUpstreams({
      blend: blendPayload('abc'),
      horizon: EMPTY_HORIZON,
      luma: lumaPayload('0.08', '-100'),
    })
    const protocols = await scanAllProtocols()
    const luma = protocols.find((p) => p.name === 'Luma')
    expect(luma).toBeDefined()
    expect(luma!.apy).toBeCloseTo(8)
    expect(luma!.tvl).toBeUndefined()
  })

  it('quarantines malformed Stellar DEX pools and aggregates valid ones', async () => {
    mockUpstreams({
      blend: blendPayload('abc'),
      luma: lumaPayload('abc'),
      horizon: horizonPayload([
        {
          id: 'bad-1',
          total_shares: 'not-a-number',
          fee_bp: '30',
        },
        {
          id: 'bad-2',
          total_shares: '1000',
          fee_bp: '-5',
        },
        {
          id: 'good',
          total_shares: '20000',
          fee_bp: '30',
        },
      ]),
    })
    const protocols = await scanAllProtocols()
    const dex = protocols.find((p) => p.name === 'Stellar DEX')
    expect(dex).toBeDefined()
    // Only the valid pool contributes: feeApy = (30/10000)*365 = 1.095
    expect(dex!.apy).toBeCloseTo(1.095)
    expect(dex!.tvl).toBe(20000)
  })

  it('does not let Infinity or huge finite values through', async () => {
    mockUpstreams({
      blend: blendPayload('1e400'), // Infinity after parse
      horizon: EMPTY_HORIZON,
      luma: lumaPayload(1e400),
    })
    await expect(scanAllProtocols()).resolves.toEqual([])
  })
})
