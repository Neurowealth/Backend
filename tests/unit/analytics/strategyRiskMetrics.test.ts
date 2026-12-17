const mockDb = {
  publishedStrategy: { findUnique: jest.fn() },
  yieldSnapshot: { findMany: jest.fn() },
}

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: mockDb,
}))

import { getStrategyRiskMetrics } from '../../../src/analytics/riskService'

describe('getStrategyRiskMetrics (#886)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('resolves yield snapshots through strategy publisher and active followers', async () => {
    const now = new Date('2026-06-15T00:00:00Z')
    mockDb.publishedStrategy.findUnique.mockResolvedValue({
      userId: 'publisher-1',
      followers: [{ followerUserId: 'follower-1' }],
    })

    const snapshots = Array.from({ length: 35 }, (_, i) => ({
      snapshotAt: new Date(now.getTime() - (35 - i) * 24 * 60 * 60 * 1000),
      principalAmount: '1000',
      yieldAmount: String(i * 2),
    }))
    mockDb.yieldSnapshot.findMany.mockResolvedValue(snapshots)

    const result = await getStrategyRiskMetrics('strat-uuid-1', '90d', now)

    expect(mockDb.publishedStrategy.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'strat-uuid-1' } })
    )
    expect(mockDb.yieldSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          position: { userId: { in: ['publisher-1', 'follower-1'] } },
        }),
      })
    )
    expect(result.insufficientHistory).toBe(false)
    expect(result.metrics).not.toBeNull()
  })
})
