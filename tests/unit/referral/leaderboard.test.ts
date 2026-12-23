// Referral leaderboard privacy (#908): the endpoint is public, so it must
// never expose internal owner ids and must only show a display name for users
// who explicitly opted in — regardless of any query parameter.
import db from '../../../src/db'
import { referralLeaderboard } from '../../../src/referral/service'

jest.mock('../../../src/db', () => ({ __esModule: true, default: {} }))
jest.mock('../../../src/utils/logger', () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}))
jest.mock('../../../src/config', () => ({
  config: {
    referral: {
      minActivationDeposit: 10,
      ownerReward: 5,
      referredReward: 5,
      rewardAsset: 'USDC',
      rewardContractMethod: 'transfer_reward',
      payoutIntervalMs: 120000,
    },
  },
}))
jest.mock('../../../src/services/alerting', () => ({
  alertingService: { emit: jest.fn().mockResolvedValue({ sent: true }) },
}))
jest.mock('../../../src/stellar/wallet', () => ({
  getWalletByUserId: jest.fn(),
}))
jest.mock('../../../src/outbox/service', () => ({
  enqueueOutboxOp: jest.fn(),
}))
jest.mock('../../../src/outbox/dispatcher', () => ({
  dispatchOne: jest.fn(),
}))

const mockDb = db as any

function leaderboardRow(overrides: {
  ownerUserId: string
  code: string
  conversions: number
  displayName?: string | null
  optedIn: boolean
}) {
  return {
    ownerUserId: overrides.ownerUserId,
    code: overrides.code,
    owner: {
      displayName: overrides.displayName ?? null,
      showOnReferralLeaderboard: overrides.optedIn,
    },
    _count: { conversions: overrides.conversions },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockDb.referralCode = { findMany: jest.fn().mockResolvedValue([]) }
})

describe('referralLeaderboard privacy (#908)', () => {
  it('omits ownerId and displayName for non-opted-in users', async () => {
    mockDb.referralCode.findMany.mockResolvedValue([
      leaderboardRow({
        ownerUserId: 'internal-uuid-1',
        code: 'CODE1',
        conversions: 5,
        displayName: 'Alice Private',
        optedIn: false,
      }),
    ])

    const leaderboard = await referralLeaderboard()

    expect(leaderboard).toEqual([{ rank: 1, code: 'CODE1', conversions: 5 }])
    expect(leaderboard[0]).not.toHaveProperty('ownerId')
    expect(leaderboard[0]).not.toHaveProperty('displayName')
    expect(JSON.stringify(leaderboard)).not.toContain('internal-uuid-1')
    expect(JSON.stringify(leaderboard)).not.toContain('Alice Private')
  })

  it('shows displayName only for users who opted in', async () => {
    mockDb.referralCode.findMany.mockResolvedValue([
      leaderboardRow({
        ownerUserId: 'internal-uuid-1',
        code: 'CODE1',
        conversions: 5,
        displayName: 'Alice Private',
        optedIn: false,
      }),
      leaderboardRow({
        ownerUserId: 'internal-uuid-2',
        code: 'CODE2',
        conversions: 3,
        displayName: 'Bob Public',
        optedIn: true,
      }),
    ])

    const leaderboard = await referralLeaderboard()

    expect(leaderboard).toEqual([
      { rank: 1, code: 'CODE1', conversions: 5 },
      { rank: 2, code: 'CODE2', conversions: 3, displayName: 'Bob Public' },
    ])
    expect(leaderboard[1]).not.toHaveProperty('ownerId')
  })

  it('queries the opt-in column rather than accepting a caller-supplied flag', async () => {
    await referralLeaderboard(2, 10)

    const args = mockDb.referralCode.findMany.mock.calls[0][0]
    expect(args.include.owner).toEqual({
      select: { displayName: true, showOnReferralLeaderboard: true },
    })
    expect(args.skip).toBe(10)
    expect(args.take).toBe(10)
  })

  it('counts confirmed conversions in both ACTIVATED and REWARDED states (#883)', async () => {
    await referralLeaderboard(1, 10)

    const args = mockDb.referralCode.findMany.mock.calls[0][0]
    const statusFilter = args.include._count.select.conversions.where.status
    expect(statusFilter).toEqual({
      in: expect.arrayContaining(['ACTIVATED', 'REWARDED']),
    })
    expect(statusFilter.in).toHaveLength(2)
  })

  it('keeps ranks continuous across pages', async () => {
    mockDb.referralCode.findMany.mockResolvedValue([
      leaderboardRow({
        ownerUserId: 'internal-uuid-3',
        code: 'CODE3',
        conversions: 1,
        optedIn: false,
      }),
    ])

    const leaderboard = await referralLeaderboard(3, 10)

    expect(leaderboard[0].rank).toBe(21)
  })
})
