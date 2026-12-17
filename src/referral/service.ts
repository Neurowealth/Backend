/**
 * Referral rewards program (single-level).
 *
 * Lifecycle: a ReferralConversion is created in PENDING at signup time
 * (attribution at the source). It advances to ACTIVATED only when a real,
 * on-chain-confirmed deposit Transaction crosses the activation threshold —
 * checked inside the same DB transaction that persists the deposit, never on a
 * client-reported claim. A separate payout job then pays both parties and moves
 * the row to REWARDED.
 *
 * Money movement is intentionally split from activation: activation is a pure
 * DB state change and runs transactionally with the deposit; the payout is an
 * irreversible on-chain call and runs in a separate sweep (see
 * jobs/referralPayout.ts). This mirrors the fiat on-ramp settlement/reconcile
 * split and keeps Stellar RPC calls out of the event-listener DB transaction.
 */
import { randomBytes } from 'crypto'
import {
  Prisma,
  ReferralStatus,
  TransactionType,
  TransactionStatus,
  Network,
} from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import db from '../db'
import { config } from '../config'
import { logger } from '../utils/logger'
import { alertingService } from '../services/alerting'
import { getWalletByUserId } from '../stellar/wallet'
import { enqueueOutboxOp } from '../outbox/service'
import { dispatchOne } from '../outbox/dispatcher'
import { deriveIdempotencyKey } from '../outbox/idempotency'
import { priceForAsset } from '../tax/pricing'
import {
  buildVestingTrancheSchedule,
  sweepVestingTranchesAndClawbacks,
  REFERRAL_VESTING_DISCLOSURE_COPY,
} from './vesting'

type Db = typeof db | Prisma.TransactionClient

/**
 * Fraud detection flags for referral conversions (#490).
 */
export enum ReferralFraudFlag {
  SELF_REFERRAL_BLOCKED = 'SELF_REFERRAL_BLOCKED',
  DUPLICATE_WALLET = 'DUPLICATE_WALLET',
  DUPLICATE_EMAIL = 'DUPLICATE_EMAIL',
  DUPLICATE_PHONE = 'DUPLICATE_PHONE',
  SUSPICIOUS_VELOCITY = 'SUSPICIOUS_VELOCITY',
  SAME_IP_ADDRESS = 'SAME_IP_ADDRESS',
  RAPID_ACTIVATION = 'RAPID_ACTIVATION',
  SUSPICIOUS_WITHDRAWAL_PATTERN = 'SUSPICIOUS_WITHDRAWAL_PATTERN',
}

export interface ReferralFraudCheckResult {
  passed: boolean
  flags: ReferralFraudFlag[]
  riskScore: number
  requiresManualReview: boolean
  details: Record<string, any>
}

/**
 * Check for referral fraud patterns before attribution.
 * Returns fraud check result with flags and risk score.
 */
export async function checkReferralFraud(
  referredUserId: string,
  referralCodeId: string,
  database: Db = db
): Promise<ReferralFraudCheckResult> {
  const fraudCfg = config.referral?.fraud ?? {
    blockScore: 100,
    reviewScore: 80,
    weights: {
      duplicateWallet: 100,
      duplicateEmail: 50,
      duplicatePhone: 50,
      sameIp: 40,
      velocity: 30,
      rapidActivation: 40,
    },
    velocityCount: 5,
    rapidActivationCount: 3,
    targetPrecision: 0.7,
  }
  const flags: ReferralFraudFlag[] = []
  let riskScore = 0
  const details: Record<string, any> = {}

  if (typeof (database as any).user?.count !== 'function') {
    return {
      passed: true,
      flags: [],
      riskScore: 0,
      requiresManualReview: false,
      details: {},
    }
  }

  const [referredUser, referralCode] = await Promise.all([
    (database as any).user.findUnique({
      where: { id: referredUserId },
      select: {
        walletAddress: true,
        email: true,
        phone: true,
        createdAt: true,
        sessions: {
          select: { ipAddress: true },
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
    }),
    (database as any).referralCode.findUnique({
      where: { id: referralCodeId },
      include: {
        owner: {
          select: {
            walletAddress: true,
            email: true,
            phone: true,
            sessions: {
              select: { ipAddress: true },
              orderBy: { createdAt: 'desc' },
              take: 5,
            },
          },
        },
      },
    }),
  ])

  if (!referredUser || !referralCode) {
    throw new Error('User or referral code not found')
  }

  // Check 1: Duplicate wallet (already caught by unique constraint, but check anyway)
  const duplicateWallet = await (database as any).user.count({
    where: {
      walletAddress: referredUser.walletAddress,
      id: { not: referredUserId },
    },
  })
  if (duplicateWallet > 0) {
    flags.push(ReferralFraudFlag.DUPLICATE_WALLET)
    riskScore += fraudCfg.weights.duplicateWallet
    details.duplicateWallet = true
  }

  // Check 2: Duplicate email
  if (referredUser.email) {
    const duplicateEmail = await (database as any).user.count({
      where: {
        email: referredUser.email,
        id: { not: referredUserId },
      },
    })
    if (duplicateEmail > 0) {
      flags.push(ReferralFraudFlag.DUPLICATE_EMAIL)
      riskScore += fraudCfg.weights.duplicateEmail
      details.duplicateEmail = true
    }
  }

  // Check 3: Duplicate phone
  if (referredUser.phone) {
    const duplicatePhone = await (database as any).user.count({
      where: {
        phone: referredUser.phone,
        id: { not: referredUserId },
      },
    })
    if (duplicatePhone > 0) {
      flags.push(ReferralFraudFlag.DUPLICATE_PHONE)
      riskScore += fraudCfg.weights.duplicatePhone
      details.duplicatePhone = true
    }
  }

  // Check 4: Shared IP address with referrer
  const referredIps = new Set(
    referredUser.sessions.map((s: any) => s.ipAddress).filter(Boolean)
  )
  const referrerIps = new Set(
    referralCode.owner.sessions.map((s: any) => s.ipAddress).filter(Boolean)
  )
  const sharedIps = [...referredIps].filter((ip) => referrerIps.has(ip))
  if (sharedIps.length > 0) {
    flags.push(ReferralFraudFlag.SAME_IP_ADDRESS)
    riskScore += fraudCfg.weights.sameIp
    details.sharedIps = sharedIps
  }

  // Check 5: Suspicious velocity - recent conversions from same referrer
  const recentConversions = await (database as any).referralConversion.count({
    where: {
      referralCodeId,
      createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) }, // 24h
    },
  })
  if (recentConversions >= fraudCfg.velocityCount) {
    flags.push(ReferralFraudFlag.SUSPICIOUS_VELOCITY)
    riskScore += fraudCfg.weights.velocity
    details.recentConversions = recentConversions
  }

  // Check 6: Rapid activation pattern - many conversions activated quickly
  const rapidActivations = await (database as any).referralConversion.count({
    where: {
      referralCodeId,
      status: ReferralStatus.ACTIVATED,
      activatedAt: { gt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }, // 7d
    },
  })
  if (rapidActivations >= fraudCfg.rapidActivationCount) {
    flags.push(ReferralFraudFlag.RAPID_ACTIVATION)
    riskScore += fraudCfg.weights.rapidActivation
    details.rapidActivations = rapidActivations
  }

  const requiresManualReview = riskScore >= fraudCfg.reviewScore
  const passed = riskScore < fraudCfg.blockScore

  return {
    passed,
    flags,
    riskScore,
    requiresManualReview,
    details,
  }
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no ambiguous 0/O/1/I
const CODE_LENGTH = 8
const CODE_MAX_ATTEMPTS = 5

// ---------------------------------------------------------------------------
// Fraud/abuse heuristics (#397)
// ---------------------------------------------------------------------------

export interface ReferralFraudSignal {
  reason: string
  detail: string
}

export interface ReferralFraudAssessment {
  suspicious: boolean
  signals: ReferralFraudSignal[]
}

/** Lowercased, trimmed; empty/placeholder values never count as a match. */
function normalizeSignalValue(value: string | null | undefined): string | null {
  if (!value) return null
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

interface SignalSession {
  ipAddress: string | null
  lastSeenIp: string | null
  userAgent: string | null
}

function collectSessionValues(
  sessions: SignalSession[],
  pick: (s: SignalSession) => (string | null)[]
): Set<string> {
  const values = new Set<string>()
  for (const session of sessions) {
    for (const raw of pick(session)) {
      const normalized = normalizeSignalValue(raw)
      if (normalized) values.add(normalized)
    }
  }
  return values
}

/**
 * Evaluates a referrer/referred pair for signs of referral-ring abuse (one
 * operator farming the reward across multiple accounts) using IP and
 * device-fingerprint overlap between their sessions.
 *
 * Deliberately heuristic, not a hard block: shared IPs/devices happen
 * legitimately (family, office, shared campus wifi), so this only produces
 * signals for the caller to route to manual review — see
 * checkAndActivateOnDeposit, which flags rather than silently blocks.
 */
export async function evaluateReferralFraudRisk(
  ownerUserId: string,
  referredUserId: string,
  database: Db = db
): Promise<ReferralFraudAssessment> {
  const [ownerSessions, referredSessions] = await Promise.all([
    (database as any).session.findMany({
      where: { userId: ownerUserId },
      select: { ipAddress: true, lastSeenIp: true, userAgent: true },
    }),
    (database as any).session.findMany({
      where: { userId: referredUserId },
      select: { ipAddress: true, lastSeenIp: true, userAgent: true },
    }),
  ])

  const signals: ReferralFraudSignal[] = []

  const ownerIps = collectSessionValues(ownerSessions, (s) => [
    s.ipAddress,
    s.lastSeenIp,
  ])
  const referredIps = collectSessionValues(referredSessions, (s) => [
    s.ipAddress,
    s.lastSeenIp,
  ])
  const sharedIps = [...ownerIps].filter((ip) => referredIps.has(ip))

  if (sharedIps.length > 0) {
    signals.push({
      reason: 'shared_ip',
      detail: `${sharedIps.length} shared IP address(es) between referrer and referred account`,
    })
  }

  // User-agent string is a coarse device-fingerprint proxy — the platform
  // does not currently collect a dedicated fingerprint hash.
  const ownerAgents = collectSessionValues(ownerSessions, (s) => [s.userAgent])
  const referredAgents = collectSessionValues(referredSessions, (s) => [
    s.userAgent,
  ])
  const sharedAgents = [...ownerAgents].filter((ua) => referredAgents.has(ua))

  if (sharedAgents.length > 0) {
    signals.push({
      reason: 'shared_device_fingerprint',
      detail: `${sharedAgents.length} shared device/user-agent fingerprint(s) between referrer and referred account`,
    })
  }

  return { suspicious: signals.length > 0, signals }
}

function generateCandidateCode(): string {
  const bytes = randomBytes(CODE_LENGTH)
  let out = ''
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  }
  return out
}

/**
 * Return the caller's referral code, creating one on first request. Idempotent:
 * repeated calls return the same code (ownerUserId is unique).
 */
export async function getOrCreateReferralCode(
  userId: string,
  database: Db = db
): Promise<{ code: string; createdAt: Date }> {
  const existing = await (database as any).referralCode.findUnique({
    where: { ownerUserId: userId },
  })
  if (existing) return { code: existing.code, createdAt: existing.createdAt }

  // Retry on the (astronomically unlikely) code collision.
  for (let attempt = 0; attempt < CODE_MAX_ATTEMPTS; attempt++) {
    const code = generateCandidateCode()
    try {
      const created = await (database as any).referralCode.create({
        data: { ownerUserId: userId, code },
      })
      logger.info('[Referral] Code created', { userId, code })
      return { code: created.code, createdAt: created.createdAt }
    } catch (err) {
      // Unique violation: another request created the owner's row, or the code
      // collided. Re-read the owner row; if present, return it.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const raced = await (database as any).referralCode.findUnique({
          where: { ownerUserId: userId },
        })
        if (raced) return { code: raced.code, createdAt: raced.createdAt }
        continue // code collision — try a fresh candidate
      }
      throw err
    }
  }
  throw new Error('[Referral] Failed to generate a unique referral code')
}

/**
 * Attribute a newly-created user to a referral code at signup time. Creates a
 * PENDING ReferralConversion so there is an audit trail of "referred but not yet
 * activated". Runs fraud checks and blocks/flags suspicious referrals.
 *
 * Silently no-ops (returns null) on any condition that should not hard-fail signup:
 *   - unknown / malformed code
 *   - self-referral (owner referring themselves)
 *   - referred user already attributed (referredUserId is unique)
 *
 * Fraud checks (#490):
 *   - Blocks if riskScore >= 100 (definite fraud)
 *   - Creates conversion with manualReviewRequired=true if riskScore >= 80
 *   - Logs fraud flags for monitoring
 *
 * @returns the conversion id, or null if no attribution was made.
 */
export async function attributeSignup(
  referredUserId: string,
  rawCode: string,
  database: Db = db
): Promise<string | null> {
  const code = rawCode.trim().toUpperCase()
  if (!code) return null

  const referralCode = await (database as any).referralCode.findUnique({
    where: { code },
  })
  if (!referralCode) {
    logger.warn('[Referral] Signup referral code not found — ignoring', {
      code,
      referredUserId,
    })
    return null
  }

  // Block self-referral: owner cannot refer their own account.
  if (referralCode.ownerUserId === referredUserId) {
    logger.warn('[Referral] Self-referral blocked', { referredUserId, code })
    return null
  }

  // Run fraud detection checks (#490)
  const fraudCheck = await checkReferralFraud(
    referredUserId,
    referralCode.id,
    database
  )

  if (!fraudCheck.passed) {
    logger.warn('[Referral] Fraud check failed — attribution blocked', {
      referredUserId,
      code,
      riskScore: fraudCheck.riskScore,
      flags: fraudCheck.flags,
    })
    await alertingService.emit({
      title: 'Referral fraud detected',
      description: `Referral attribution blocked for user ${referredUserId}. Risk score: ${fraudCheck.riskScore}. Flags: ${fraudCheck.flags.join(', ')}`,
      severity: 'warning',
      component: 'referral-fraud',
      dedupKey: `referral-fraud-${referredUserId}`,
    })
    return null
  }

  try {
    const conversion = await (database as any).referralConversion.create({
      data: {
        referralCodeId: referralCode.id,
        referredUserId,
        status: ReferralStatus.PENDING,
        fraudCheckScore: fraudCheck.riskScore,
        fraudCheckFlags: fraudCheck.flags,
        manualReviewRequired: fraudCheck.requiresManualReview,
        fraudCheckDetails: fraudCheck.details,
      },
    })
    logger.info('[Referral] Signup attributed', {
      referredUserId,
      code,
      conversionId: conversion.id,
      fraudCheckScore: fraudCheck.riskScore,
      manualReviewRequired: fraudCheck.requiresManualReview,
    })

    if (fraudCheck.requiresManualReview) {
      await alertingService.emit({
        title: 'Referral requires manual review',
        description: `Referral conversion ${conversion.id} flagged for manual review. Risk score: ${fraudCheck.riskScore}. Flags: ${fraudCheck.flags.join(', ')}`,
        severity: 'info',
        component: 'referral-fraud',
        dedupKey: `referral-review-${conversion.id}`,
      })
    }

    return conversion.id
  } catch (err) {
    // referredUserId unique violation — user already credited to a referral.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      logger.warn(
        '[Referral] User already attributed to a referral — ignoring',
        {
          referredUserId,
        }
      )
      return null
    }
    throw err
  }
}

/**
 * #364/#840 — create the vesting tranche schedule for an activated conversion.
 * Shared by normal activation and FLAGGED approval so an admin-approved
 * conversion is never left ACTIVATED with zero tranches (and therefore never
 * silently skipped by the vesting sweep). `createMany` with `skipDuplicates`
 * keeps retries and repeated approvals idempotent.
 */
async function createVestingTranchesForConversion(
  database: Db,
  conversion: {
    id: string
    calculatedOwnerReward?: unknown
    calculatedReferredReward?: unknown
  },
  activatedAt: Date
): Promise<void> {
  if (
    typeof (database as any).referralRewardTranche?.createMany !== 'function'
  ) {
    return
  }

  const plannedTranches = buildVestingTrancheSchedule({
    conversionId: conversion.id,
    activatedAt,
    ownerRewardTotal: Number(
      (conversion as any).calculatedOwnerReward ??
        config.referral.ownerReward ??
        0
    ),
    referredRewardTotal: Number(
      (conversion as any).calculatedReferredReward ??
        config.referral.referredReward ??
        0
    ),
    requiresBalanceAtLeast: config.referral.minActivationDeposit,
  })

  if (plannedTranches.length > 0) {
    await (database as any).referralRewardTranche.createMany({
      data: plannedTranches,
      skipDuplicates: true,
    })
  }
}

/**
 * Value a deposit in units of the referral reward asset (#923).
 *
 * Same-asset deposits are taken at face value. Otherwise both assets are
 * priced in USD via `priceForAsset`; when either side has no price the
 * deposit cannot be valued and `null` is returned, which callers must treat
 * as below the activation threshold (fail closed).
 */
export function depositValueInRewardAsset(
  depositAmount: Decimal | string | number,
  assetSymbol: string | null | undefined,
  rewardAsset: string = config.referral.rewardAsset
): Decimal | null {
  let amount: Decimal
  try {
    amount = new Decimal(depositAmount)
  } catch {
    return null
  }
  if (!amount.isFinite() || amount.isNegative()) return null

  const deposit = (assetSymbol ?? '').trim().toUpperCase()
  const reward = rewardAsset.trim().toUpperCase()
  if (!deposit) return null
  if (deposit === reward) return amount

  const depositPrice = priceForAsset(deposit).price
  const rewardPrice = priceForAsset(reward).price
  if (
    !depositPrice ||
    !rewardPrice ||
    !depositPrice.greaterThan(0) ||
    !rewardPrice.greaterThan(0)
  ) {
    return null
  }
  return amount.mul(depositPrice).div(rewardPrice)
}

/**
 * Called from the confirmed-deposit path (handleDepositEvent) INSIDE the deposit
 * DB transaction. If the depositing user has a PENDING conversion and this
 * confirmed deposit crosses the activation threshold on its own (single-deposit
 * policy), evaluates fraud/abuse heuristics (#397) and either:
 *   - marks the conversion ACTIVATED and pins activationTxId to this real,
 *     confirmed Transaction (clean case — unchanged from before #397), or
 *   - marks it FLAGGED with the triggering signals for manual review, WITHOUT
 *     activating — see resolveFlaggedConversion for how a flagged conversion
 *     is later approved or rejected by an admin.
 * Does not pay out — the payout job only ever sweeps ACTIVATED conversions.
 *
 * Must never throw for referral reasons: a referral bookkeeping problem must not
 * roll back the deposit itself. Any error is logged and swallowed.
 *
 * The activation threshold (REFERRAL_MIN_ACTIVATION_DEPOSIT) is denominated in
 * the reward asset (REFERRAL_REWARD_ASSET). A deposit in another asset is
 * converted into the reward asset via USD prices first, and a deposit in an
 * asset with no price is treated as below the threshold (#923) — otherwise a
 * 10 XLM deposit would unlock the same USDC rewards as a 10 USDC one.
 *
 * @param transactionId  the confirmed deposit Transaction.id
 * @param depositAmount  the deposit amount (units of `assetSymbol`)
 * @param assetSymbol    the deposited asset's symbol (e.g. "USDC", "XLM")
 */
export async function checkAndActivateOnDeposit(
  referredUserId: string,
  transactionId: string,
  depositAmount: Decimal | string | number,
  assetSymbol: string,
  database: Db = db
): Promise<void> {
  try {
    const conversion = await (database as any).referralConversion.findUnique({
      where: { referredUserId },
      include: { referralCode: true },
    })
    if (!conversion || conversion.status !== ReferralStatus.PENDING) return

    const threshold = new Decimal(config.referral.minActivationDeposit)
    const valueInRewardAsset = depositValueInRewardAsset(
      depositAmount,
      assetSymbol
    )

    // Single-deposit policy: one confirmed deposit must cross the threshold on
    // its own, measured in the reward asset. An unpriced asset never counts
    // (#923). Documented in docs/REFERRAL_PROGRAM.md.
    if (valueInRewardAsset === null || valueInRewardAsset.lessThan(threshold)) {
      if (valueInRewardAsset === null) {
        logger.info(
          '[Referral] Deposit asset has no price — not counted toward activation',
          { referredUserId, transactionId, assetSymbol }
        )
      }
      return
    }

    const risk = await evaluateReferralFraudRisk(
      conversion.referralCode.ownerUserId,
      referredUserId,
      database
    )

    if (risk.suspicious) {
      const reasons = risk.signals.map((s) => s.reason)

      await (database as any).referralConversion.update({
        where: { id: conversion.id },
        data: {
          status: ReferralStatus.FLAGGED,
          fraudReasons: reasons,
          flaggedAt: new Date(),
          // Kept so a reviewer can see which deposit would have activated
          // this — resolveFlaggedConversion sets activatedAt on approval.
          activationTxId: transactionId,
        },
      })

      logger.warn(
        '[Referral] Conversion flagged for manual review — not activated',
        {
          conversionId: conversion.id,
          referredUserId,
          transactionId,
          reasons,
        }
      )

      await alertingService
        .emit(
          {
            title: 'Referral conversion flagged for review',
            description: `Conversion ${conversion.id} was not auto-activated: ${risk.signals
              .map((s) => s.detail)
              .join('; ')}.`,
            severity: 'warning',
            component: 'referral-fraud',
            metadata: { conversionId: conversion.id, referredUserId, reasons },
          },
          `referral:fraud:${conversion.id}`
        )
        .catch(() => {})

      return
    }

    const activatedAt = new Date()
    await (database as any).referralConversion.update({
      where: { id: conversion.id },
      data: {
        status: ReferralStatus.ACTIVATED,
        activatedAt,
        activationTxId: transactionId,
      },
    })

    await createVestingTranchesForConversion(database, conversion, activatedAt)

    logger.info('[Referral] Conversion activated by confirmed deposit', {
      conversionId: conversion.id,
      referredUserId,
      transactionId,
      amount: new Decimal(depositAmount).toString(),
      assetSymbol,
      valueInRewardAsset: valueInRewardAsset.toString(),
    })
  } catch (err) {
    // Never let referral bookkeeping roll back the deposit.
    logger.error('[Referral] Activation check failed (deposit unaffected)', {
      referredUserId,
      transactionId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Resolve a FLAGGED conversion (#397) — the only way one leaves the FLAGGED
 * state. 'approve' activates it exactly as checkAndActivateOnDeposit would
 * have absent the fraud signal (activatedAt set now, activationTxId already
 * pinned from the flagging deposit); 'reject' moves it to EXPIRED so it can
 * never be paid out. Throws if the conversion doesn't exist or isn't
 * currently FLAGGED — callers (e.g. the admin route) should surface that as
 * a 404/409 rather than silently no-op, since this is an explicit human
 * decision.
 */
export async function resolveFlaggedConversion(
  conversionId: string,
  decision: 'approve' | 'reject',
  reviewerId?: string
): Promise<void> {
  const conversion = await db.referralConversion.findUnique({
    where: { id: conversionId },
  })
  if (!conversion) {
    throw new Error(`Referral conversion ${conversionId} not found`)
  }
  if (conversion.status !== ReferralStatus.FLAGGED) {
    throw new Error(
      `Referral conversion ${conversionId} is not flagged for review (status=${conversion.status})`
    )
  }

  if (decision === 'approve') {
    const activatedAt = new Date()
    // #840 — approval is activation: status and tranches commit together, so a
    // failure can never leave a conversion ACTIVATED with no payout schedule.
    await db.$transaction(async (tx) => {
      await tx.referralConversion.update({
        where: { id: conversionId },
        data: {
          status: ReferralStatus.ACTIVATED,
          activatedAt,
          reviewedAt: new Date(),
          reviewedBy: reviewerId ?? null,
          reviewDecision: 'approved',
        },
      })
      await createVestingTranchesForConversion(tx, conversion, activatedAt)
    })

    logger.info('[Referral] Flagged conversion approved by reviewer', {
      conversionId,
      reviewerId,
    })
    return
  }

  await db.referralConversion.update({
    where: { id: conversionId },
    data: {
      status: ReferralStatus.EXPIRED,
      reviewedAt: new Date(),
      reviewedBy: reviewerId ?? null,
      reviewDecision: 'rejected',
    },
  })
  logger.info('[Referral] Flagged conversion rejected by reviewer', {
    conversionId,
    reviewerId,
  })
}

/** Resolve the on-chain wallet address a reward should be paid to. */
async function resolveRewardAddress(userId: string): Promise<string | null> {
  // Prefer the custodial wallet (rewards are paid to the address the platform
  // controls the funding path for); fall back to the user's login wallet.
  const wallet = await getWalletByUserId(userId)
  if (wallet?.publicKey) return wallet.publicKey

  const user = await db.user.findUnique({ where: { id: userId } })
  return user?.walletAddress ?? null
}

/**
 * Pay one reward leg through the durable outbox (#325) and record it as a
 * distinctly-typed REFERRAL_REWARD Transaction. Returns the Transaction.id,
 * or throws so the caller leaves the conversion retriable.
 *
 * The Transaction row and its OutboxOp intent are written in the same DB
 * transaction — a crash between "persisted" and "submitted" leaves a durable,
 * retriable record instead of nothing (idempotency key:
 * REFERRAL_REWARD:<recipientUserId>:<conversionId>:<leg>, so re-running this
 * for the same conversion leg is safe).
 */
async function payOneReward(
  recipientUserId: string,
  amount: number,
  network: Network,
  conversionId: string,
  leg: 'owner' | 'referred' | 'tier2'
): Promise<string> {
  const address = await resolveRewardAddress(recipientUserId)
  if (!address) {
    throw new Error(`No wallet address for reward recipient ${recipientUserId}`)
  }

  const asset = config.referral.rewardAsset

  const pending = await db.$transaction(async (tx) => {
    const transaction = await tx.transaction.create({
      data: {
        userId: recipientUserId,
        type: TransactionType.REFERRAL_REWARD,
        status: TransactionStatus.PENDING,
        assetSymbol: asset,
        amount: new Decimal(amount),
        network,
        memo: 'Referral reward',
      },
    })

    const op = await enqueueOutboxOp(tx, {
      idempotencyKey: deriveIdempotencyKey(
        'REFERRAL_REWARD',
        recipientUserId,
        `${conversionId}:${leg}`
      ),
      userId: recipientUserId,
      kind: 'REFERRAL_REWARD',
      actor: 'SYSTEM',
      payload: {
        method: 'referral_reward',
        transactionId: transaction.id,
        recipientAddress: address,
        amount,
        assetSymbol: asset,
        conversionId,
        leg,
      },
    })

    return { transaction, opId: op.id }
  })

  try {
    const result = await dispatchOne(pending.opId)
    const succeeded = !result.status || result.status === 'success'
    const stillPending = result.status === 'pending'
    await db.transaction.update({
      where: { id: pending.transaction.id },
      data: {
        txHash: result.hash,
        status: stillPending
          ? TransactionStatus.PENDING
          : succeeded
            ? TransactionStatus.CONFIRMED
            : TransactionStatus.FAILED,
        confirmedAt: succeeded ? new Date() : null,
      },
    })
    if (!succeeded && !stillPending) {
      throw new Error('On-chain reward submission returned status=failed')
    }
    return pending.transaction.id
  } catch (err) {
    await db.transaction
      .update({
        where: { id: pending.transaction.id },
        data: { status: TransactionStatus.FAILED },
      })
      .catch(() => {})
    throw err
  }
}

/**
 * Sweep ACTIVATED conversions that have not been fully paid out and pay both
 * legs (referrer + referred, per config). Idempotent and retriable: each leg is
 * skipped if already recorded, so a partial failure resumes cleanly on the next
 * run. A conversion only advances to REWARDED once every owed leg has a payout
 * Transaction — otherwise it stays ACTIVATED with payoutError set (visible and
 * retriable), never silently lost.
 */
export async function payoutActivatedConversions(): Promise<{
  scanned: number
  rewarded: number
}> {
  let vestRes: Awaited<
    ReturnType<typeof sweepVestingTranchesAndClawbacks>
  > | null = null
  if (typeof (db as any).referralRewardTranche?.findMany === 'function') {
    vestRes = await sweepVestingTranchesAndClawbacks(new Date(), db)
  }

  // #840 — the vesting sweep handles conversions that have tranches. The
  // direct payout path must still scan ACTIVATED rows with NO tranches;
  // returning early after the sweep stranded those rows forever.
  const pending = await db.referralConversion.findMany({
    where: {
      status: ReferralStatus.ACTIVATED,
      // Skip conversions that require manual review or were rejected (#490)
      manualReviewRequired: false,
      manualReviewRejected: false,
      tranches: { none: {} },
    },
    orderBy: { activatedAt: 'asc' },
    take: 200,
    include: { referralCode: true },
  })

  let rewarded = 0
  for (const conversion of pending) {
    const ownerUserId = conversion.referralCode.ownerUserId
    const referredUserId = conversion.referredUserId

    // Network for the payout Transaction rows — take the referred user's.
    const referredUser = await db.user.findUnique({
      where: { id: referredUserId },
      select: { network: true },
    })
    const network = referredUser?.network ?? Network.MAINNET

    let { ownerRewardTxId, referredRewardTxId, tier2RewardTxId } = conversion
    let hadError = false

    // Owner leg.
    if (!ownerRewardTxId && config.referral.ownerReward > 0) {
      try {
        ownerRewardTxId = await payOneReward(
          ownerUserId,
          config.referral.ownerReward,
          network,
          conversion.id,
          'owner'
        )
        await db.referralConversion.update({
          where: { id: conversion.id },
          data: { ownerRewardTxId, payoutError: null },
        })
      } catch (err) {
        hadError = true
        await recordPayoutFailure(conversion.id, 'owner', err)
      }
    }

    // Referred leg (only if configured to reward the referred user).
    if (!referredRewardTxId && config.referral.referredReward > 0) {
      try {
        referredRewardTxId = await payOneReward(
          referredUserId,
          config.referral.referredReward,
          network,
          conversion.id,
          'referred'
        )
        await db.referralConversion.update({
          where: { id: conversion.id },
          data: { referredRewardTxId, payoutError: null },
        })
      } catch (err) {
        hadError = true
        await recordPayoutFailure(conversion.id, 'referred', err)
      }
    }

    if (
      !tier2RewardTxId &&
      config.referral.tier2Enabled &&
      config.referral.tier2Reward > 0
    ) {
      const parentCode = await db.referralCode.findFirst({
        where: { ownerUserId: ownerUserId },
        select: { ownerUserId: true },
      })
      // A tier-2 relationship is represented by the owner's own active code
      // being attributed to its parent; inactive/deleted codes earn nothing.
      const parentConversion =
        parentCode &&
        (await db.referralConversion.findFirst({
          where: {
            referralCode: { ownerUserId: { not: ownerUserId } },
            referredUserId: ownerUserId,
            status: { in: [ReferralStatus.ACTIVATED, ReferralStatus.REWARDED] },
          },
          include: { referralCode: true },
        }))
      const tier2Owner = parentConversion?.referralCode.ownerUserId
      if (tier2Owner) {
        try {
          tier2RewardTxId = await payOneReward(
            tier2Owner,
            config.referral.tier2Reward,
            network,
            conversion.id,
            'tier2'
          )
          await db.referralConversion.update({
            where: { id: conversion.id },
            data: { tier2RewardTxId, payoutError: null },
          })
        } catch (err) {
          hadError = true
          await recordPayoutFailure(conversion.id, 'tier2', err)
        }
      }
    }

    if (hadError) continue // stays ACTIVATED — retried next sweep

    const rewardTransactionIds = [
      config.referral.ownerReward > 0 ? ownerRewardTxId : null,
      config.referral.referredReward > 0 ? referredRewardTxId : null,
      config.referral.tier2Enabled && config.referral.tier2Reward > 0
        ? tier2RewardTxId
        : null,
    ].filter((id): id is string => id !== null)
    if (rewardTransactionIds.length > 0) {
      const rewardTransactions = await db.transaction.findMany({
        where: { id: { in: rewardTransactionIds } },
        select: { id: true, status: true },
      })
      if (
        rewardTransactions.length !== rewardTransactionIds.length ||
        rewardTransactions.some(
          (transaction) => transaction.status !== 'CONFIRMED'
        )
      ) {
        continue
      }
    }

    // Every owed leg is now paid. Advance to REWARDED (terminal).
    await db.referralConversion.update({
      where: { id: conversion.id },
      data: { status: ReferralStatus.REWARDED, payoutError: null },
    })
    rewarded++
    logger.info('[Referral] Conversion fully rewarded', {
      conversionId: conversion.id,
      ownerRewardTxId,
      referredRewardTxId,
    })
  }

  return {
    scanned: pending.length + (vestRes?.conversionsScanned ?? 0),
    rewarded: rewarded + (vestRes?.conversionsRewarded ?? 0),
  }
}

async function recordPayoutFailure(
  conversionId: string,
  leg: 'owner' | 'referred' | 'tier2',
  err: unknown
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err)
  logger.error('[Referral] Reward payout failed — conversion left retriable', {
    conversionId,
    leg,
    error: message,
  })
  await db.referralConversion
    .update({
      where: { id: conversionId },
      data: { payoutError: `${leg}: ${message}`.slice(0, 500) },
    })
    .catch(() => {})

  await alertingService
    .emit(
      {
        title: 'Referral reward payout failed',
        description: `Payout of the ${leg} leg for referral conversion ${conversionId} failed: ${message}. The conversion remains ACTIVATED and will be retried.`,
        severity: 'warning',
        component: 'referral-payout',
        metadata: { conversionId, leg },
      },
      `referral:payout:${conversionId}:${leg}`
    )
    .catch(() => {})
}

/**
 * List the caller's referrals (conversions attributed to their code), newest
 * first. Used by GET /referrals/:userId.
 */
export async function listReferrals(ownerUserId: string) {
  const referralCode = await db.referralCode.findUnique({
    where: { ownerUserId },
    include: {
      conversions: {
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          status: true,
          activatedAt: true,
          activationTxId: true,
          ownerRewardTxId: true,
          referredRewardTxId: true,
          createdAt: true,
        },
      },
    },
  })

  return {
    code: referralCode?.code ?? null,
    referrals: referralCode?.conversions ?? [],
  }
}

/**
 * Approve a referral conversion that was flagged for manual review (#490).
 * Clears the manual review flag so payout can proceed.
 */
export async function approveReferralConversion(
  conversionId: string,
  reviewedBy: string
): Promise<void> {
  const conversion = await db.referralConversion.findUnique({
    where: { id: conversionId },
  })

  if (!conversion) {
    throw new Error(`Referral conversion ${conversionId} not found`)
  }

  if (!conversion.manualReviewRequired) {
    throw new Error(`Conversion ${conversionId} does not require manual review`)
  }

  await db.referralConversion.update({
    where: { id: conversionId },
    data: {
      manualReviewRequired: false,
      reviewedBy,
      reviewedAt: new Date(),
    },
  })

  logger.info('[Referral] Conversion approved after manual review', {
    conversionId,
    reviewedBy,
  })
}

/**
 * Reject a referral conversion that was flagged for manual review (#490).
 * Blocks payout permanently.
 */
export async function rejectReferralConversion(
  conversionId: string,
  reviewedBy: string,
  rejectionReason: string
): Promise<void> {
  const conversion = await db.referralConversion.findUnique({
    where: { id: conversionId },
  })

  if (!conversion) {
    throw new Error(`Referral conversion ${conversionId} not found`)
  }

  await db.referralConversion.update({
    where: { id: conversionId },
    data: {
      manualReviewRequired: false,
      manualReviewRejected: true,
      reviewedBy,
      reviewedAt: new Date(),
      rejectionReason,
    },
  })

  logger.warn('[Referral] Conversion rejected after manual review', {
    conversionId,
    reviewedBy,
    reason: rejectionReason,
  })
}

/**
 * List referral conversions requiring manual review (#490).
 */
export async function listConversionsForReview(): Promise<any[]> {
  return db.referralConversion.findMany({
    where: {
      manualReviewRequired: true,
      manualReviewRejected: false,
    },
    include: {
      referralCode: {
        include: {
          owner: {
            select: {
              id: true,
              walletAddress: true,
              email: true,
              createdAt: true,
            },
          },
        },
      },
      referredUser: {
        select: {
          id: true,
          walletAddress: true,
          email: true,
          createdAt: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * Alias of listConversionsForReview — exported under the name expected by
 * the admin routes that were added alongside fraud-detection (#490).
 */
export const listFlaggedConversions = listConversionsForReview

export interface ReferralLeaderboardEntry {
  /** 1-based position across pages, so callers need no internal user id. */
  rank: number
  code: string
  conversions: number
  /** Only present when the owner explicitly opted in (#908). */
  displayName?: string | null
}

/**
 * Conversion states counted as "confirmed" on the leaderboard.
 *
 * ACTIVATED is a confirmed conversion awaiting payout; REWARDED is the same
 * conversion after the payout sweep has paid it out. Both must count — once a
 * conversion reaches REWARDED it stays in the referrer's total permanently.
 */
export const CONFIRMED_REFERRAL_STATUSES: ReferralStatus[] = [
  ReferralStatus.ACTIVATED,
  ReferralStatus.REWARDED,
]

/**
 * Referral leaderboard: top referrers by confirmed conversion count.
 * Returns users sorted by number of accepted referrals, paginated.
 *
 * #908 — this endpoint is public, so it never returns `ownerId` (an internal
 * user UUID) and only returns a display name for users who opted in through
 * `User.showOnReferralLeaderboard`. The query string cannot override consent.
 */
export async function referralLeaderboard(
  page: number = 1,
  limit: number = 20
): Promise<ReferralLeaderboardEntry[]> {
  const codes = await db.referralCode.findMany({
    include: {
      owner: {
        select: {
          displayName: true,
          showOnReferralLeaderboard: true,
        },
      },
      _count: {
        select: {
          conversions: {
            where: { status: { in: CONFIRMED_REFERRAL_STATUSES } },
          },
        },
      },
    },
    orderBy: { conversions: { _count: 'desc' } },
    skip: (page - 1) * limit,
    take: limit,
  })

  const offset = (page - 1) * limit

  return codes.map((c, index) => ({
    rank: offset + index + 1,
    code: c.code,
    conversions: c._count.conversions,
    ...(c.owner?.showOnReferralLeaderboard
      ? { displayName: c.owner.displayName ?? null }
      : {}),
  }))
}

/**
 * GET /api/v1/referrals/me (#364).
 *
 * Returns the caller's referral code, disclosure copy, vesting tranche schedule
 * and status per conversion, upcoming `vestsAt`, and clawback offsets — without
 * ever exposing the referred user's balance.
 */
export async function getReferralMeSummary(userId: string, database: Db = db) {
  const [referralCode, clawbacks] = await Promise.all([
    (database as any).referralCode.findUnique({
      where: { ownerUserId: userId },
      include: {
        conversions: {
          orderBy: { createdAt: 'desc' },
          include: {
            tranches: {
              orderBy: { seq: 'asc' },
            },
            clawbacks: {
              orderBy: { createdAt: 'desc' },
            },
          },
        },
      },
    }),
    (database as any).referralClawback?.findMany?.({
      where: { referrerUserId: userId },
      orderBy: { createdAt: 'desc' },
    }) ?? [],
  ])

  const conversions: any[] = referralCode?.conversions ?? []
  const clawbackRows: any[] = Array.isArray(clawbacks) ? clawbacks : []

  let openBalance = 0
  let totalOffsetApplied = 0
  let totalWrittenOff = 0
  for (const cb of clawbackRows) {
    if (cb.status === 'OPEN') {
      openBalance += Number(cb.remainingAmount ?? 0)
    }
    totalOffsetApplied += Number(cb.offsetApplied ?? 0)
    totalWrittenOff += Number(cb.writtenOffAmount ?? 0)
  }

  return {
    code: referralCode?.code ?? null,
    disclosure: REFERRAL_VESTING_DISCLOSURE_COPY,
    vestingConfig: {
      tranches: config.referral.vestingTranches ?? 3,
      scheduleDays: config.referral.vestingScheduleDays ?? [0, 30, 90],
      requiresBalanceAtLeast: config.referral.minActivationDeposit,
      rewardAsset: config.referral.rewardAsset,
    },
    clawbackSummary: {
      openBalance: Number(openBalance.toFixed(8)),
      totalOffsetApplied: Number(totalOffsetApplied.toFixed(8)),
      totalWrittenOff: Number(totalWrittenOff.toFixed(8)),
      items: clawbackRows.map((cb) => ({
        id: cb.id,
        conversionId: cb.conversionId,
        originalAmount: Number(cb.originalAmount),
        remainingAmount: Number(cb.remainingAmount),
        offsetApplied: Number(cb.offsetApplied),
        writtenOffAmount: Number(cb.writtenOffAmount),
        status: cb.status,
        reason: cb.reason,
        expiresAt:
          cb.expiresAt instanceof Date
            ? cb.expiresAt.toISOString()
            : String(cb.expiresAt),
        resolvedAt:
          cb.resolvedAt instanceof Date
            ? cb.resolvedAt.toISOString()
            : (cb.resolvedAt ?? null),
      })),
    },
    conversions: conversions.map((c) => {
      const tranches: any[] = Array.isArray(c.tranches) ? c.tranches : []
      const pendingReferrerTranches = tranches
        .filter((t) => t.leg === 'referrer' && t.status === 'PENDING')
        .sort(
          (a, b) =>
            new Date(a.vestsAt).getTime() - new Date(b.vestsAt).getTime()
        )
      const nextVestAt =
        pendingReferrerTranches.length > 0
          ? new Date(pendingReferrerTranches[0].vestsAt).toISOString()
          : null

      return {
        id: c.id,
        status: c.status,
        activatedAt:
          c.activatedAt instanceof Date
            ? c.activatedAt.toISOString()
            : (c.activatedAt ?? null),
        createdAt:
          c.createdAt instanceof Date
            ? c.createdAt.toISOString()
            : String(c.createdAt),
        nextVestAt,
        tranches: tranches.map((t) => ({
          id: t.id,
          leg: t.leg,
          seq: t.seq,
          amount: Number(t.amount),
          vestsAt:
            t.vestsAt instanceof Date
              ? t.vestsAt.toISOString()
              : String(t.vestsAt),
          status: t.status,
          paidTxHash: t.paidTxHash ?? null,
          forfeitReason: t.forfeitReason ?? null,
          evaluatedAt:
            t.evaluatedAt instanceof Date
              ? t.evaluatedAt.toISOString()
              : (t.evaluatedAt ?? null),
        })),
        clawbacks: (Array.isArray(c.clawbacks) ? c.clawbacks : []).map(
          (cb: any) => ({
            id: cb.id,
            originalAmount: Number(cb.originalAmount),
            remainingAmount: Number(cb.remainingAmount),
            offsetApplied: Number(cb.offsetApplied),
            writtenOffAmount: Number(cb.writtenOffAmount),
            status: cb.status,
            reason: cb.reason,
          })
        ),
      }
    }),
  }
}
