jest.mock('../../../src/config', () => ({
  config: {
    protectionFund: { defaultAssetSymbol: 'USDC' },
  },
}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/outbox/service', () => ({
  enqueueOutboxOp: jest.fn(),
}))

const mockDb = {
  coverageEvent: { findUnique: jest.fn() },
  position: { findMany: jest.fn() },
  $transaction: jest.fn(),
}

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: mockDb,
}))

import { computeClaimsForEvent } from '../../../src/protectionFund/service'

describe('Protection fund pre-window deposits (#887)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('includes deposits made before lossStart and accounts for in-window withdrawals', async () => {
    const lossStart = new Date('2026-06-01T00:00:00Z')
    const lossEnd = new Date('2026-06-02T00:00:00Z')

    mockDb.coverageEvent.findUnique.mockResolvedValue({
      id: 'evt-1',
      protocolName: 'blend',
      lossWindowStart: lossStart,
      lossWindowEnd: lossEnd,
    })

    mockDb.position.findMany.mockResolvedValue([
      {
        id: 'pos-long-holder',
        userId: 'user-1',
        protocolName: 'blend',
        status: 'ACTIVE',
        openedAt: new Date('2026-03-01T00:00:00Z'),
        currentValue: '200',
        transactions: [
          {
            type: 'DEPOSIT',
            amount: '1000',
            createdAt: new Date('2026-03-01T00:05:00Z'),
          },
        ],
      },
      {
        id: 'pos-with-withdrawal',
        userId: 'user-2',
        protocolName: 'blend',
        status: 'ACTIVE',
        openedAt: new Date('2026-03-01T00:00:00Z'),
        currentValue: '200',
        transactions: [
          {
            type: 'DEPOSIT',
            amount: '1000',
            createdAt: new Date('2026-03-01T00:05:00Z'),
          },
          {
            type: 'WITHDRAWAL',
            amount: '300',
            createdAt: new Date('2026-06-01T12:00:00Z'),
          },
        ],
      },
    ])

    const createdClaims: any[] = []
    mockDb.$transaction.mockImplementation(async (fn: any) => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        protectionFundBalance: {
          findUnique: jest.fn().mockResolvedValue({ amount: '50000' }),
        },
        coverageClaim: {
          aggregate: jest
            .fn()
            .mockResolvedValue({ _sum: { payoutAmount: '0' } }),
          create: jest.fn(async ({ data }: any) => {
            const claim = { id: `claim-${createdClaims.length + 1}`, ...data }
            createdClaims.push(claim)
            return claim
          }),
        },
      }
      return fn(tx)
    })

    const claims = await computeClaimsForEvent('evt-1')

    expect(claims).toHaveLength(2)
    expect(claims[0]).toMatchObject({
      positionId: 'pos-long-holder',
      actualLoss: 800,
      netLoss: 800,
    })
    expect(claims[1]).toMatchObject({
      positionId: 'pos-with-withdrawal',
      actualLoss: 500,
      netLoss: 500,
    })
  })
})
