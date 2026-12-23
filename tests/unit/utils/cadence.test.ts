import { addCadence, formatUtcDate } from '../../../src/utils/cadence'

describe('monthly recurring-deposit cadence', () => {
  it('clamps a January 31 anchor to February 28 without skipping the month', () => {
    const firstRun = addCadence(
      'MONTHLY',
      new Date('2026-01-31T12:30:00.000Z'),
      31
    )

    expect(firstRun.toISOString()).toBe('2026-02-28T12:30:00.000Z')
    expect(formatUtcDate(firstRun)).toBe('2026-02-28')
  })

  it('formats dates as an ISO UTC calendar date', () => {
    expect(formatUtcDate(new Date('2026-02-28T23:59:59.000Z'))).toBe(
      '2026-02-28'
    )
  })
})
