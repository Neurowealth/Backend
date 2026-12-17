jest.mock('../../../src/config', () => ({
  config: {
    referral: {
      ownerReward: 10,
      referredReward: 5,
      tier2Enabled: true,
      tier2Reward: 3,
      vestingDays: 0,
    },
  },
}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/stellar/wallet', () => ({
  getWalletByUserId: jest.fn(),
  creditBalance: jest.fn(),
}))

const mockDb = {
  referralConversion: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  referralCode: { findFirst: jest.fn() },
  user: { findUnique: jest.fn() },
  transaction: { findMany: jest.fn() },
}

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: mockDb,
}))

import { payoutActivatedConversions } from '../../../src/referral/service'

describe('payoutActivatedConversions tier-2 confirmation (#884)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDb.user.findUnique.mockResolvedValue({ network: 'MAINNET' })
    mockDb.referralConversion.findMany.mockResolvedValue([
      {
        id: 'conv-1',
        referredUserId: 'ref-user-1',
        ownerRewardTxId: 'tx-owner',
        referredRewardTxId: 'tx-referred',
        tier2RewardTxId: 'tx-tier2',
        referralCode: { ownerUserId: 'owner-1' },
      },
    ])
  })

  it('keeps conversion ACTIVATED when owner & referred are CONFIRMED but tier-2 is PENDING', async () => {
    mockDb.transaction.findMany.mockResolvedValue([
      { id: 'tx-owner', status: 'CONFIRMED' },
      { id: 'tx-referred', status: 'CONFIRMED' },
      { id: 'tx-tier2', status: 'PENDING' },
    ])

    const res = await payoutActivatedConversions()
    expect(res.rewarded).toBe(0)
    expect(mockDb.referralConversion.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'REWARDED' }),
      })
    )
  })

  it('marks conversion REWARDED once owner, referred, and tier-2 transactions are all CONFIRMED', async () => {
    mockDb.transaction.findMany.mockResolvedValue([
      { id: 'tx-owner', status: 'CONFIRMED' },
      { id: 'tx-referred', status: 'CONFIRMED' },
      { id: 'tx-tier2', status: 'CONFIRMED' },
    ])

    const res = await payoutActivatedConversions()
    expect(res.rewarded).toBe(1)
    expect(mockDb.referralConversion.update).toHaveBeenCalledWith({
      where: { id: 'conv-1' },
      data: { status: 'REWARDED', payoutError: null },
    })
  })
})
