/**
 * Strategy simulation service — owner context loading (#984).
 */

process.env.NODE_ENV = 'test'

import { loadOwnerContext, SimulationNotFoundError } from '../../../src/strategy/simulation-service'

jest.mock('../../../src/db', () => {
  const findUnique = jest.fn()
  const findFirst = jest.fn()
  const client = {
    user: { findUnique },
    strategyFollow: { findFirst },
  }
  return {
    __esModule: true,
    default: client,
    db: client,
    __mockUserFindUnique: findUnique,
    __mockFollowFindFirst: findFirst,
  }
})

jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const dbMock = require('../../../src/db')
const mockUserFindUnique: jest.Mock = dbMock.__mockUserFindUnique
const mockFollowFindFirst: jest.Mock = dbMock.__mockFollowFindFirst

describe('loadOwnerContext', () => {
  beforeEach(() => {
    mockUserFindUnique.mockReset()
    mockFollowFindFirst.mockReset()
  })

  it('throws SimulationNotFoundError when the user does not exist', async () => {
    mockUserFindUnique.mockResolvedValue(null)
    mockFollowFindFirst.mockResolvedValue(null)

    await expect(loadOwnerContext('missing-user')).rejects.toThrow(
      SimulationNotFoundError
    )
  })

  it('returns null currentFollowApplied when there is no active follow', async () => {
    mockUserFindUnique.mockResolvedValue({
      rebalanceStrategy: 'MAX_YIELD',
      strategyConfig: {},
    })
    mockFollowFindFirst.mockResolvedValue(null)

    const context = await loadOwnerContext('user-1')

    expect(context.own.strategyName).toBe('MAX_YIELD')
    expect(context.currentFollowApplied).toBeNull()
  })

  it('parses the followed strategy config when an active follow exists', async () => {
    mockUserFindUnique.mockResolvedValue({
      rebalanceStrategy: null,
      strategyConfig: {},
    })
    mockFollowFindFirst.mockResolvedValue({
      publishedStrategy: {
        strategyConfig: {
          strategyName: 'TARGET_ALLOCATION',
          targetAllocations: { XLM: 50, USDC: 50 },
        },
      },
    })

    const context = await loadOwnerContext('user-1')

    expect(context.currentFollowApplied?.strategyName).toBe(
      'TARGET_ALLOCATION'
    )
    expect(context.currentFollowApplied?.targetAllocations).toEqual({
      XLM: 50,
      USDC: 50,
    })
  })

  it('safely returns an empty parsed config when the follow has no publishedStrategy', async () => {
    mockUserFindUnique.mockResolvedValue({
      rebalanceStrategy: null,
      strategyConfig: {},
    })
    mockFollowFindFirst.mockResolvedValue({ publishedStrategy: null })

    const context = await loadOwnerContext('user-1')

    expect(context.currentFollowApplied).toEqual({})
  })

  it('safely returns an empty parsed config when strategyConfig is malformed', async () => {
    mockUserFindUnique.mockResolvedValue({
      rebalanceStrategy: null,
      strategyConfig: {},
    })
    mockFollowFindFirst.mockResolvedValue({
      publishedStrategy: { strategyConfig: 'not-an-object' },
    })

    const context = await loadOwnerContext('user-1')

    expect(context.currentFollowApplied).toEqual({})
  })
})
