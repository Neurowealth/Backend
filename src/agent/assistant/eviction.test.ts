import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  markCallExecuted,
  sweepExpiredExecutedCallIds,
  getExecutedCallIdsSizeForTests,
} from './confirmations';
import {
  recordSpend,
  sweepExpiredPerUserCounters,
  getPerUserCountersSizeForTests,
  resetBudgetsForTests,
} from './budget';
import { config } from '../../config';

describe('assistant map eviction (#905)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetBudgetsForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('evicts expired executedCallIds entries on sweep', () => {
    markCallExecuted('call-1');
    markCallExecuted('call-2');
    expect(getExecutedCallIdsSizeForTests()).toBe(2);

    vi.advanceTimersByTime(1000 * 60 * 60); // advance past TTL
    const removed = sweepExpiredExecutedCallIds();
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(getExecutedCallIdsSizeForTests()).toBe(0);
  });

  it('evicts expired perUserCounters entries on sweep', () => {
    recordSpend('user-1', 10);
    recordSpend('user-2', 20);
    expect(getPerUserCountersSizeForTests()).toBe(2);

    vi.advanceTimersByTime(config.assistant.perUserBudgetWindowMs + 1);
    const removed = sweepExpiredPerUserCounters();
    expect(removed).toBe(2);
    expect(getPerUserCountersSizeForTests()).toBe(0);
  });
});
