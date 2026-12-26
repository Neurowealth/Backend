/**
 * Comprehensive executor coverage (#528, #693).
 * Pins that every money-moving outbox method resolves a signer and dispatches,
 * rather than silently failing or falling through the switch.
 */

import {
  resolveSignerPublicKey,
  executeOutboxPayload,
} from '../../../src/outbox/executors'
import { OutboxPayload } from '../../../src/outbox/types'
import { InvalidOutboxPayloadError } from '../../../src/outbox/errors'
import { Keypair } from '@stellar/stellar-sdk'

const CLAIM_RECIPIENT = Keypair.random().publicKey()

jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {
    treasuryAccount: { findFirst: jest.fn() },
    reserveSponsorship: {
      create: jest.fn().mockResolvedValue(undefined),
      updateMany: jest.fn().mockResolvedValue(undefined),
    },
  },
}))

jest.mock('../../../src/stellar/wallet', () => ({
  getWalletByUserId: jest.fn(),
  getKeypairForUser: jest.fn(),
}))

jest.mock('../../../src/stellar/client', () => ({
  getAgentKeypair: () => ({ publicKey: () => 'GAGENT_KEY' }),
  submitTransaction: jest.fn().mockResolvedValue('sponsored-tx-hash'),
  waitForConfirmation: jest
    .fn()
    .mockResolvedValue({ status: 'success', hash: 'sponsored-tx-hash' }),
  prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
  simulateTransaction: jest.fn().mockResolvedValue({}),
  getAccount: jest.fn().mockResolvedValue({ sequenceNumber: () => '1' }),
  getNetworkPassphrase: jest
    .fn()
    .mockReturnValue('Test SDF Network ; September 2015'),
}))

jest.mock('../../../src/stellar/sponsorship', () => ({
  buildSponsoredCreateAccount: jest.fn().mockReturnValue({ sign: jest.fn() }),
  buildSponsoredTrustline: jest.fn().mockReturnValue({ sign: jest.fn() }),
  buildRevokeSponsorship: jest.fn().mockReturnValue({ sign: jest.fn() }),
  getSponsorKeypairs: () => [{ publicKey: () => 'GSPONSOR_ACCOUNT' }],
}))

jest.mock('../../../src/lending/liquidation', () => ({
  applyLoanLiquidationSale: jest.fn().mockResolvedValue({
    hash: 'platform:liquidation:loan-1:1',
    status: 'success',
  }),
}))

jest.mock('../../../src/stellar/contract', () => ({
  depositForUser: jest
    .fn()
    .mockResolvedValue({ hash: 'deposit-hash', status: 'success' }),
  withdrawForUser: jest
    .fn()
    .mockResolvedValue({ hash: 'withdraw-hash', status: 'success' }),
  triggerRebalance: jest
    .fn()
    .mockResolvedValue({ hash: 'rebalance-hash', status: 'success' }),
  payReferralReward: jest
    .fn()
    .mockResolvedValue({ hash: 'referral-hash', status: 'success' }),
}))

import db from '../../../src/db'
import { getWalletByUserId } from '../../../src/stellar/wallet'
import {
  depositForUser,
  withdrawForUser,
  triggerRebalance,
  payReferralReward,
} from '../../../src/stellar/contract'
import { applyLoanLiquidationSale } from '../../../src/lending/liquidation'

const onSubmitted = jest.fn().mockResolvedValue(undefined)

beforeEach(() => {
  jest.clearAllMocks()
  ;(getWalletByUserId as jest.Mock).mockResolvedValue({
    publicKey: 'GCUSTODIAL_WALLET',
  })
})

describe('resolveSignerPublicKey', () => {
  it('resolves custodial wallet for deposit, withdraw, loan_disburse, loan_repayment', async () => {
    const methods = [
      'deposit',
      'withdraw',
      'loan_disburse',
      'loan_repayment',
    ] as const
    for (const method of methods) {
      const key = await resolveSignerPublicKey({ method } as any, 'user-123')
      expect(key).toBe('GCUSTODIAL_WALLET')
    }
  })

  it('resolves agent key for rebalance, referral_reward, loan_liquidation, protection_fund_payout', async () => {
    const methods = [
      'rebalance',
      'referral_reward',
      'loan_liquidation',
      'protection_fund_payout',
    ] as const
    for (const method of methods) {
      const key = await resolveSignerPublicKey({ method } as any, 'user-123')
      expect(key).toBe('GAGENT_KEY')
    }
  })

  it('resolves sponsorAccount for sponsorship operations', async () => {
    const key = await resolveSignerPublicKey(
      {
        method: 'sponsor_create_account',
        sponsorAccount: 'GSPONSOR_ACCOUNT',
      } as any,
      'user-123'
    )
    expect(key).toBe('GSPONSOR_ACCOUNT')
  })

  it('resolves treasury account for treasury_sweep', async () => {
    ;(db.treasuryAccount.findFirst as jest.Mock).mockResolvedValue({
      publicKey: 'GHOT_TREASURY',
    })
    const key = await resolveSignerPublicKey(
      {
        method: 'treasury_sweep',
        fromTier: 'HOT',
      } as any,
      'SYSTEM'
    )
    expect(key).toBe('GHOT_TREASURY')
  })

  it('throws for unsupported outbox method', async () => {
    await expect(
      resolveSignerPublicKey({ method: 'invalid_method' } as any, 'user-1')
    ).rejects.toThrow('Unsupported outbox method')
  })
})

describe('executeOutboxPayload — table-driven dispatch (#693)', () => {
  const testCases: {
    name: string
    payload: OutboxPayload
    expectedCall: () => void
  }[] = [
    {
      name: 'deposit',
      payload: {
        method: 'deposit',
        userId: 'u1',
        userAddress: 'GUSER1',
        amount: 100,
        assetSymbol: 'USDC',
        transactionId: 'tx-dep',
      },
      expectedCall: () => {
        expect(depositForUser).toHaveBeenCalledWith(
          'u1',
          'GUSER1',
          100,
          'USDC',
          1,
          onSubmitted
        )
      },
    },
    {
      name: 'withdraw',
      payload: {
        method: 'withdraw',
        userId: 'u1',
        userAddress: 'GUSER1',
        amount: 50,
        assetSymbol: 'USDC',
        transactionId: 'tx-with',
      },
      expectedCall: () => {
        expect(withdrawForUser).toHaveBeenCalledWith(
          'u1',
          'GUSER1',
          50,
          'USDC',
          1,
          onSubmitted
        )
      },
    },
    {
      name: 'loan_disburse',
      payload: {
        method: 'loan_disburse',
        userId: 'u1',
        userAddress: 'GUSER1',
        amount: 250,
        assetSymbol: 'USDC',
        transactionId: 'tx-loan-disb',
        loanId: 'loan-1',
      },
      expectedCall: () => {
        expect(withdrawForUser).toHaveBeenCalledWith(
          'u1',
          'GUSER1',
          250,
          'USDC',
          1,
          onSubmitted
        )
      },
    },
    {
      name: 'loan_repayment',
      payload: {
        method: 'loan_repayment',
        userId: 'u1',
        userAddress: 'GUSER1',
        amount: 100,
        assetSymbol: 'USDC',
        transactionId: 'tx-loan-rep',
        loanId: 'loan-1',
      },
      expectedCall: () => {
        expect(depositForUser).toHaveBeenCalledWith(
          'u1',
          'GUSER1',
          100,
          'USDC',
          1,
          onSubmitted
        )
      },
    },
    {
      name: 'rebalance',
      payload: {
        method: 'rebalance',
        toProtocol: 'Blend',
        expectedApyBasisPoints: 450,
        transactionId: 'tx-reb',
      },
      expectedCall: () => {
        expect(triggerRebalance).toHaveBeenCalledWith(
          'Blend',
          450,
          1,
          onSubmitted
        )
      },
    },
    {
      name: 'referral_reward',
      payload: {
        method: 'referral_reward',
        recipientAddress: 'GRECIPIENT',
        amount: 25,
        assetSymbol: 'USDC',
        transactionId: 'tx-ref',
        conversionId: 'conv-1',
        leg: 'owner',
      },
      expectedCall: () => {
        expect(payReferralReward).toHaveBeenCalledWith(
          'GRECIPIENT',
          25,
          'USDC',
          1,
          onSubmitted
        )
      },
    },
    {
      name: 'protection_fund_payout',
      payload: {
        method: 'protection_fund_payout',
        userId: 'u1',
        userAddress: CLAIM_RECIPIENT,
        amount: 500,
        assetSymbol: 'USDC',
        claimId: 'claim-1',
        eventId: 'event-1',
      } as any,
      expectedCall: () => {
        // The claim's own address (#825), not the user's custodial wallet.
        expect(withdrawForUser).toHaveBeenCalledWith(
          'u1',
          CLAIM_RECIPIENT,
          500,
          'USDC',
          1,
          onSubmitted
        )
      },
    },
  ]

  for (const tc of testCases) {
    it(`correctly dispatches ${tc.name}`, async () => {
      const result = await executeOutboxPayload(tc.payload, 1, onSubmitted)
      expect(result.status).toBe('success')
      tc.expectedCall()
    })
  }

  it('executes loan_liquidation via applyLoanLiquidationSale', async () => {
    const payload = {
      method: 'loan_liquidation',
      userId: 'u1',
      loanId: 'loan-1',
      positionId: 'pos-1',
      collateralAmount: 10,
      collateralAssetSymbol: 'XLM',
      debtOutstanding: 50,
      borrowedAsset: 'USDC',
      trigger: 'scheduled',
      transactionId: 'tx-liq',
      outboxOpId: 'outbox-op-1',
      sequence: 1,
    } as const
    const result = await executeOutboxPayload(payload as any, 1, onSubmitted)

    expect(applyLoanLiquidationSale).toHaveBeenCalledWith(payload)
    expect(result.status).toBe('success')
    expect(result.hash).toBe('platform:liquidation:loan-1:1')
    expect(onSubmitted).toHaveBeenCalledWith(result.hash)
  })

  it('forwards the dispatcher fee multiplier to sponsorship builders', async () => {
    const payloads = [
      {
        method: 'sponsor_create_account',
        newAccountId: Keypair.random().publicKey(),
        sponsorAccount: 'GSPONSOR_ACCOUNT',
        sponsoredId: 'user-1',
        ledgerKey: 'ledger-account',
        xlmReserved: 1,
      },
      {
        method: 'sponsor_trustline',
        accountId: Keypair.random().publicKey(),
        sponsorAccount: 'GSPONSOR_ACCOUNT',
        sponsoredId: 'user-1',
        assetCode: 'USDC',
        assetIssuer: Keypair.random().publicKey(),
        ledgerKey: 'ledger-trustline',
        xlmReserved: 1,
      },
      {
        method: 'revoke_sponsorship',
        sponsoredId: Keypair.random().publicKey(),
        sponsorAccount: 'GSPONSOR_ACCOUNT',
        ledgerKey: 'ledger-account:ACCOUNT',
      },
    ]

    for (const payload of payloads) {
      await executeOutboxPayload(payload as any, 4, onSubmitted)
    }

    const sponsorship = await import('../../../src/stellar/sponsorship')
    expect(sponsorship.buildSponsoredCreateAccount).toHaveBeenCalledWith(
      expect.objectContaining({ feeMultiplier: 4 })
    )
    expect(sponsorship.buildSponsoredTrustline).toHaveBeenCalledWith(
      expect.objectContaining({ feeMultiplier: 4 })
    )
    expect(sponsorship.buildRevokeSponsorship).toHaveBeenCalledWith(
      expect.objectContaining({ feeMultiplier: 4 })
    )
  })

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['malformed', 'GNOTAKEY'],
  ])(
    'refuses a protection_fund_payout with a %s recipient address (#825)',
    async (_label, userAddress) => {
      ;(withdrawForUser as jest.Mock).mockClear()
      const payload = {
        method: 'protection_fund_payout',
        userId: 'u1',
        userAddress,
        amount: 500,
        assetSymbol: 'USDC',
        claimId: 'claim-1',
        eventId: 'event-1',
      } as any

      await expect(
        executeOutboxPayload(payload, 1, onSubmitted)
      ).rejects.toBeInstanceOf(InvalidOutboxPayloadError)
      expect(withdrawForUser).not.toHaveBeenCalled()
    }
  )

  it('throws explicitly for unhandled outbox payload method', async () => {
    await expect(
      executeOutboxPayload(
        { method: 'unsupported_test_method' } as any,
        1,
        onSubmitted
      )
    ).rejects.toThrow('Unsupported outbox method: unsupported_test_method')
  })
})
