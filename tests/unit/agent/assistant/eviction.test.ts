/**
 * Unit tests for TTL/window eviction of assistant in-memory maps (#905):
 *   - executedCallIds (src/agent/assistant/confirmations.ts)
 *   - perUserCounters (src/agent/assistant/budget.ts)
 */

import {
  CONFIRMATION_TTL_MS,
  clearAllPendingToolConfirmations,
  getExecutedCallIdsSize,
  markCallExecuted,
  sweepExpiredExecutedCallIds,
} from '../../../../src/agent/assistant/confirmations'
import {
  getPerUserCountersSize,
  recordSpend,
  resetBudgetsForTests,
  sweepExpiredPerUserCounters,
} from '../../../../src/agent/assistant/budget'
import { config } from '../../../../src/config/env'

describe('assistant in-memory map eviction (#905)', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    clearAllPendingToolConfirmations()
    resetBudgetsForTests()
  })

  afterEach(() => {
    clearAllPendingToolConfirmations()
    resetBudgetsForTests()
    jest.useRealTimers()
  })

  it('evicts expired executedCallIds entries when swept after TTL', () => {
    markCallExecuted('call-1')
    markCallExecuted('call-2')
    expect(getExecutedCallIdsSize()).toBe(2)

    jest.advanceTimersByTime(CONFIRMATION_TTL_MS + 1)

    const evicted = sweepExpiredExecutedCallIds()
    expect(evicted).toBe(2)
    expect(getExecutedCallIdsSize()).toBe(0)
  })

  it('evicts expired executedCallIds entries on write', () => {
    markCallExecuted('call-old')
    expect(getExecutedCallIdsSize()).toBe(1)

    jest.advanceTimersByTime(CONFIRMATION_TTL_MS + 1)

    markCallExecuted('call-new')
    expect(getExecutedCallIdsSize()).toBe(1)
  })

  it('evicts elapsed perUserCounters entries when swept after window', () => {
    recordSpend('user-1', 100)
    recordSpend('user-2', 200)
    expect(getPerUserCountersSize()).toBe(2)

    jest.advanceTimersByTime(config.assistant.perUserBudgetWindowMs + 1)

    const evicted = sweepExpiredPerUserCounters()
    expect(evicted).toBe(2)
    expect(getPerUserCountersSize()).toBe(0)
  })

  it('evicts elapsed perUserCounters entries on write', () => {
    recordSpend('user-old', 100)
    expect(getPerUserCountersSize()).toBe(1)

    jest.advanceTimersByTime(config.assistant.perUserBudgetWindowMs + 1)

    recordSpend('user-new', 50)
    expect(getPerUserCountersSize()).toBe(1)
  })
})
