// #885 — clawback offsets must be reserved on the tranche before dispatch:
// a failed payout restores them, a retry never applies them twice, and a
// successful offset settlement stays exactly-once.
import { Decimal } from '@prisma/client/runtime/library'
import db from '../../../src/db'
import { getWalletByUserId } from '../../../src/stellar/wallet'
import {
  restoreClawbackOffsets,
  sweepVestingTranchesAndClawbacks,
} from '../../../src/referral/vesting'

jest.mock('../../../src/db', () => ({ __esModule: true, default: {} }))
jest.mock('../../../src/utils/logger', () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}))
jest.mock('../../../src/services/alerting', () => ({
  alertingService: { emit: jest.fn().mockResolvedValue({ sent: true }) },
}))
jest.mock('../../../src/stellar/wallet', () => ({
  getWalletByUserId: jest.fn(),
}))
jest.mock('../../../src/events/publisher', () => ({
  publishUserEvent: jest.fn().mockResolvedValue(undefined),
}))
const mockEnqueueOutboxOp = jest.fn()
const mockDispatchOne = jest.fn()
jest.mock('../../../src/outbox/service', () => ({
  enqueueOutboxOp: (...args: unknown[]) => mockEnqueueOutboxOp(...args),
}))
jest.mock('../../../src/outbox/dispatcher', () => ({
  dispatchOne: (...args: unknown[]) => mockDispatchOne(...args),
}))

const mockDb = db as any
const mockGetWallet = getWalletByUserId as jest.Mock

const baseDate = new Date('2026-12-16T00:00:00.000Z')

function makeTranche(overrides: Record<string, unknown> = {}) {
  return {
    id: 't-ref-1',
    conversionId: 'conv-1',
    leg: 'referrer',
    seq: 1,
    amount: new Decimal('8'),
    vestsAt: new Date(baseDate.getTime() - 1000),
    status: 'PENDING',
    requiresBalanceAtLeast: new Decimal('10'),
    clawbackOffsetApplied: null,
    clawbackOffsets: null,
    ...overrides,
  }
}

function makeConversion(tranches: any[]) {
  return {
    id: 'conv-1',
    referredUserId: 'referred-1',
    status: 'ACTIVATED',
    manualReviewRequired: false,
    manualReviewRejected: false,
    referralCode: { ownerUserId: 'owner-1' },
    tranches,
  }
}

function openClawback(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cb-1',
    referrerUserId: 'owner-1',
    conversionId: 'conv-old',
    originalAmount: new Decimal('5'),
    remainingAmount: new Decimal('5'),
    offsetApplied: new Decimal('0'),
    writtenOffAmount: new Decimal('0'),
    status: 'OPEN',
    reason: 'EARLY_WITHDRAWAL',
    expiresAt: new Date(baseDate.getTime() + 90 * 86_400_000),
    resolvedAt: null,
    ...overrides,
  }
}

describe('Referral clawback offset reservation (#885)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDb.referralConversion = {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    }
    mockDb.referralRewardTranche = {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    }
    mockDb.referralClawback = {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    }
    mockDb.yieldSnapshot = { findMany: jest.fn().mockResolvedValue([]) }
    mockDb.position = {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { depositedAmount: new Decimal(50), yieldEarned: new Decimal(0) },
        ]),
    }
    mockDb.user = {
      findUnique: jest.fn().mockResolvedValue({ network: 'MAINNET' }),
    }
    mockDb.transaction = {
      create: jest.fn().mockImplementation(({ data }: any) => ({
        id: `tx-${data.userId}`,
      })),
      update: jest.fn().mockResolvedValue({}),
    }
    mockDb.auditPayloadHash = {
      create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
    }
    mockDb.$transaction = jest.fn((fn: (tx: any) => unknown) => fn(mockDb))
    mockGetWallet.mockResolvedValue({ publicKey: 'GADDRESS123' })
    mockEnqueueOutboxOp.mockResolvedValue({ id: 'op-1' })
    mockDispatchOne.mockResolvedValue({ hash: 'tx-hash-1', status: 'success' })
  })

  it('restores clawback offsets when the on-chain payout fails', async () => {
    const tranche = makeTranche()
    mockDb.referralConversion.findMany.mockResolvedValueOnce([
      makeConversion([tranche]),
    ])
    mockDb.referralRewardTranche.findMany.mockResolvedValueOnce([tranche])

    // expireStaleClawbacks queries (expiresAt.lte) return nothing; the
    // open-clawback query (expiresAt.gt) returns the OPEN clawback.
    mockDb.referralClawback.findMany.mockImplementation(({ where }: any) =>
      Promise.resolve(where?.expiresAt?.lte ? [] : [openClawback()])
    )
    // After the offset is applied the clawback is fully consumed.
    mockDb.referralClawback.findUnique.mockResolvedValue(
      openClawback({
        remainingAmount: new Decimal('0'),
        offsetApplied: new Decimal('5'),
        status: 'OFFSET_COMPLETE',
        resolvedAt: baseDate,
      })
    )
    mockDispatchOne.mockRejectedValueOnce(new Error('horizon timeout'))

    const res = await sweepVestingTranchesAndClawbacks(baseDate, mockDb)

    expect(res.tranchesPaid).toBe(0)

    // Offset was applied (cb-1 fully consumed by the $5 deduction on $8 gross)
    expect(mockDb.referralClawback.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cb-1' },
        data: expect.objectContaining({
          remainingAmount: new Decimal('0'),
          status: 'OFFSET_COMPLETE',
        }),
      })
    )

    // Reservation was written on the tranche before dispatch
    expect(mockDb.referralRewardTranche.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 't-ref-1' },
        data: expect.objectContaining({
          clawbackOffsetApplied: new Decimal('5'),
          clawbackOffsets: [{ clawbackId: 'cb-1', amount: '5' }],
        }),
      })
    )

    // Failure restored the clawback and cleared the reservation
    expect(mockDb.referralClawback.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cb-1' },
        data: expect.objectContaining({
          remainingAmount: new Decimal('5'),
          offsetApplied: new Decimal('0'),
          status: 'OPEN',
          resolvedAt: null,
        }),
      })
    )
    expect(mockDb.referralRewardTranche.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 't-ref-1' },
        data: expect.objectContaining({
          clawbackOffsetApplied: new Decimal('0'),
          clawbackOffsets: [],
        }),
      })
    )
  })

  it('reuses a stored offset reservation on retry instead of re-applying', async () => {
    const tranche = makeTranche({
      clawbackOffsetApplied: new Decimal('5'),
      clawbackOffsets: [{ clawbackId: 'cb-1', amount: '5' }],
    })
    mockDb.referralConversion.findMany.mockResolvedValueOnce([
      makeConversion([tranche]),
    ])
    mockDb.referralRewardTranche.findMany.mockResolvedValueOnce([
      { ...tranche, status: 'VESTED_PAID' },
    ])
    mockDb.referralClawback.findMany.mockResolvedValue([])

    const res = await sweepVestingTranchesAndClawbacks(baseDate, mockDb)

    expect(res.tranchesPaid).toBe(1)

    // No clawback rows touched — the offset was applied exactly once earlier
    expect(mockDb.referralClawback.update).not.toHaveBeenCalled()

    // On-chain payout is gross (8) minus reserved offset (5) = 3
    const txCreate = mockDb.transaction.create.mock.calls[0][0]
    expect(txCreate.data.amount.toString()).toBe('3')

    expect(mockDb.referralRewardTranche.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 't-ref-1' },
        data: expect.objectContaining({ status: 'VESTED_PAID' }),
      })
    )
  })

  it('keeps the reservation while dispatch is still pending', async () => {
    const tranche = makeTranche()
    mockDb.referralConversion.findMany.mockResolvedValueOnce([
      makeConversion([tranche]),
    ])
    mockDb.referralRewardTranche.findMany.mockResolvedValueOnce([tranche])
    mockDb.referralClawback.findMany.mockImplementation(({ where }: any) =>
      Promise.resolve(where?.expiresAt?.lte ? [] : [openClawback()])
    )
    mockDispatchOne.mockResolvedValueOnce({ status: 'pending' })

    const res = await sweepVestingTranchesAndClawbacks(baseDate, mockDb)

    expect(res.tranchesPaid).toBe(0)
    // Reservation stays on the tranche; clawback stays consumed
    expect(mockDb.referralClawback.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cb-1' },
        data: expect.objectContaining({ status: 'OFFSET_COMPLETE' }),
      })
    )
    expect(mockDb.referralClawback.findUnique).not.toHaveBeenCalled()
  })
})

describe('restoreClawbackOffsets (#885)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDb.referralClawback = {
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    }
    mockDb.auditPayloadHash = {
      create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
    }
  })

  it('reopens OFFSET_COMPLETE clawbacks and credits remainingAmount back', async () => {
    mockDb.referralClawback.findUnique.mockResolvedValue(
      openClawback({
        remainingAmount: new Decimal('2'),
        offsetApplied: new Decimal('3'),
        status: 'OFFSET_COMPLETE',
        resolvedAt: baseDate,
      })
    )

    const ok = await restoreClawbackOffsets({
      offsets: [{ clawbackId: 'cb-1', amount: '3' }],
      database: mockDb,
      now: baseDate,
    })

    expect(ok).toBe(true)
    expect(mockDb.referralClawback.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cb-1' },
        data: expect.objectContaining({
          remainingAmount: new Decimal('5'),
          offsetApplied: new Decimal('0'),
          status: 'OPEN',
          resolvedAt: null,
        }),
      })
    )
  })

  it('returns false and skips WRITTEN_OFF clawbacks', async () => {
    mockDb.referralClawback.findUnique.mockResolvedValue(
      openClawback({ status: 'WRITTEN_OFF', remainingAmount: new Decimal('0') })
    )

    const ok = await restoreClawbackOffsets({
      offsets: [{ clawbackId: 'cb-1', amount: '5' }],
      database: mockDb,
      now: baseDate,
    })

    expect(ok).toBe(false)
    expect(mockDb.referralClawback.update).not.toHaveBeenCalled()
  })
})
