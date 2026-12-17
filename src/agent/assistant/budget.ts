/**
 * Per-user and global token budgets for the assistant planner (#318).
 *
 * Fixed-window counters, in-memory per process. A soft limit deliberately: the
 * cost this guards against is a single user (or a runaway loop) burning
 * through the shared Anthropic key budget, not perfectly precise accounting
 * across a multi-pod deployment — see docs/openapi.yaml and the acceptance
 * criteria in issue #318 for the "degrade to the rule-based parser, never a
 * dead bot" contract this backs.
 */

import { config } from '../../config/env'
import { recordAssistantTokenSpend } from '../../utils/metrics'

interface WindowCounter {
  tokens: number
  windowStartedAt: number
}

const perUserCounters = new Map<string, WindowCounter>()
let globalCounter: WindowCounter = { tokens: 0, windowStartedAt: Date.now() }

/**
 * Drop all perUserCounters entries whose budget window has elapsed (#905).
 * Returns the number of evicted entries.
 */
export function sweepExpiredPerUserCounters(now: number = Date.now()): number {
  const windowMs = config.assistant.perUserBudgetWindowMs
  let evicted = 0
  for (const [userId, counter] of perUserCounters) {
    if (now - counter.windowStartedAt >= windowMs) {
      perUserCounters.delete(userId)
      evicted++
    }
  }
  return evicted
}

/** Current size of the perUserCounters map (for diagnostics and tests). */
export function getPerUserCountersSize(): number {
  return perUserCounters.size
}

const perUserCountersSweepIntervalMs = Math.max(
  60_000,
  config.assistant.perUserBudgetWindowMs || 60_000
)
const perUserCountersSweepTimer = setInterval(
  () => sweepExpiredPerUserCounters(),
  perUserCountersSweepIntervalMs
)
perUserCountersSweepTimer.unref?.()

function rollWindow(
  counter: WindowCounter,
  windowMs: number,
  now: number
): WindowCounter {
  if (now - counter.windowStartedAt >= windowMs) {
    return { tokens: 0, windowStartedAt: now }
  }
  return counter
}

export interface BudgetReservation {
  userId: string
  reservedTokens: number
  globalWindowStartedAt: number
  userWindowStartedAt: number
  settled: boolean
}

export interface BudgetCheck {
  allowed: boolean
  reason?: 'per_user' | 'global'
  reservation?: BudgetReservation
}

/**
 * Check whether `estimatedTokens` more can be spent right now and, if allowed,
 * synchronously reserve them against both the global and per-user counters so
 * concurrent requests cannot bypass the budget before actual usage is known.
 * Call `settleBudget` in a `finally` block once actual token usage is known.
 */
export function checkBudget(
  userId: string,
  estimatedTokens: number
): BudgetCheck {
  const now = Date.now()

  globalCounter = rollWindow(
    globalCounter,
    config.assistant.globalBudgetWindowMs,
    now
  )
  if (
    globalCounter.tokens + estimatedTokens >
    config.assistant.globalTokenBudget
  ) {
    return { allowed: false, reason: 'global' }
  }

  const existing = perUserCounters.get(userId) ?? {
    tokens: 0,
    windowStartedAt: now,
  }
  const rolled = rollWindow(
    existing,
    config.assistant.perUserBudgetWindowMs,
    now
  )
  if (rolled.tokens + estimatedTokens > config.assistant.perUserTokenBudget) {
    sweepExpiredPerUserCounters(now)
    perUserCounters.set(userId, rolled)
    return { allowed: false, reason: 'per_user' }
  }

  globalCounter.tokens += estimatedTokens
  rolled.tokens += estimatedTokens
  perUserCounters.set(userId, rolled)

  return {
    allowed: true,
    reservation: {
      userId,
      reservedTokens: estimatedTokens,
      globalWindowStartedAt: globalCounter.windowStartedAt,
      userWindowStartedAt: rolled.windowStartedAt,
      settled: false,
    },
  }
}

/**
 * Settle a prior `checkBudget` reservation against actual token spend.
 * Safe to call in a `finally` block on both success and partial-round failures.
 */
export function settleBudget(
  reservation: BudgetReservation,
  actualTokens: number
): void {
  if (reservation.settled) return
  reservation.settled = true

  const spend = Math.max(0, actualTokens)
  const now = Date.now()

  globalCounter = rollWindow(
    globalCounter,
    config.assistant.globalBudgetWindowMs,
    now
  )
  if (globalCounter.windowStartedAt === reservation.globalWindowStartedAt) {
    globalCounter.tokens = Math.max(
      0,
      globalCounter.tokens - reservation.reservedTokens + spend
    )
  } else {
    globalCounter.tokens += spend
  }

  const existing = perUserCounters.get(reservation.userId) ?? {
    tokens: 0,
    windowStartedAt: now,
  }
  const rolled = rollWindow(
    existing,
    config.assistant.perUserBudgetWindowMs,
    now
  )
  if (rolled.windowStartedAt === reservation.userWindowStartedAt) {
    rolled.tokens = Math.max(
      0,
      rolled.tokens - reservation.reservedTokens + spend
    )
  } else {
    rolled.tokens += spend
  }
  perUserCounters.set(reservation.userId, rolled)

  if (spend > 0) {
    recordAssistantTokenSpend(spend)
  }
}

/** Record actual token spend after a model call completes. */
export function recordSpend(userId: string, tokens: number): void {
  const now = Date.now()

  globalCounter = rollWindow(
    globalCounter,
    config.assistant.globalBudgetWindowMs,
    now
  )
  globalCounter.tokens += tokens

  sweepExpiredPerUserCounters(now)
  const existing = perUserCounters.get(userId) ?? {
    tokens: 0,
    windowStartedAt: now,
  }
  const rolled = rollWindow(
    existing,
    config.assistant.perUserBudgetWindowMs,
    now
  )
  rolled.tokens += tokens
  perUserCounters.set(userId, rolled)

  recordAssistantTokenSpend(tokens)
}

/** Test seam: read current per-user token spend in the active window. */
export function getPerUserTokenSpendForTests(userId: string): number {
  return perUserCounters.get(userId)?.tokens ?? 0
}

/** Test seam. */
export function resetBudgetsForTests(): void {
  perUserCounters.clear()
  globalCounter = { tokens: 0, windowStartedAt: Date.now() }
}
