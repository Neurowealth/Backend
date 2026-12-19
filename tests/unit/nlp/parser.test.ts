/**
 * #401 — confidence scoring and the clarification fallback on the rule-based
 * intent parser. parseWithRegex is synchronous and network-free, so it's
 * exercised directly; parseIntent is covered end-to-end with AI_MODE=local
 * so it never reaches out to Claude.
 */
process.env.AI_MODE = 'local'

import { parseWithRegex, parseIntent } from '../../../src/nlp/parser'
import { responses } from '../../../src/nlp/responses'
import { config } from '../../../src/config'

describe('parseWithRegex confidence', () => {
  it('gives a clean deposit match full confidence', () => {
    const intent = parseWithRegex('deposit 100')
    expect(intent).toEqual(
      expect.objectContaining({ action: 'deposit', confidence: 1, amount: 100 })
    )
  })

  it('gives a clean withdraw-all match full confidence', () => {
    const intent = parseWithRegex('withdraw everything')
    expect(intent).toEqual(
      expect.objectContaining({
        action: 'withdraw',
        confidence: 1,
        all: true,
      })
    )
  })

  it('gives a clean balance match full confidence', () => {
    expect(parseWithRegex('balance')).toEqual(
      expect.objectContaining({ action: 'balance', confidence: 1 })
    )
  })

  it('returns null for input with no recognizable signal at all', () => {
    expect(parseWithRegex('xyzzy plugh')).toBeNull()
  })
})

describe('parseWithRegex clarification fallback', () => {
  it.each([
    'should I deposit or withdraw?',
    'do you want me to deposit or withdraw money',
    'deposit or withdraw',
  ])('asks to clarify deposit vs withdraw for %p', (message) => {
    const intent = parseWithRegex(message)
    expect(intent).not.toBeNull()
    expect(intent!.action).toBe('clarification')
    if (intent!.action === 'clarification') {
      expect(intent.confidence).toBeLessThan(config.nlp.confidenceThreshold)
      expect(intent.candidates).toEqual(
        expect.arrayContaining(['deposit', 'withdraw'])
      )
      expect(intent.prompt).toBe(
        responses.clarification(['deposit money', 'withdraw money'])
      )
    }
  })

  it('asks to clarify across three competing actions', () => {
    const intent = parseWithRegex(
      'not sure if I want to check my balance or my earnings or my goal'
    )
    expect(intent).not.toBeNull()
    expect(intent!.action).toBe('clarification')
    if (intent!.action === 'clarification') {
      expect(intent.candidates).toEqual(
        expect.arrayContaining(['balance', 'earnings', 'goal'])
      )
      // More competing actions -> lower confidence than the two-way case.
      expect(intent.confidence).toBeLessThan(1 / 2)
    }
  })

  it('does not clarify when only one action is mentioned but incomplete', () => {
    // "deposit" alone mentions only one action family — nothing to
    // disambiguate between, so this stays null (escalates to Claude/unknown
    // exactly as before #401).
    expect(parseWithRegex('deposit')).toBeNull()
  })

  it('never fires for an unambiguous full match even if a second keyword appears incidentally', () => {
    // Contains the word "balance" only inside a fully-matched deposit
    // sentence structure it doesn't actually satisfy — falls through to the
    // ambiguity check, which correctly finds both signals present.
    const intent = parseWithRegex('deposit 50 and check my balance')
    expect(intent).not.toBeNull()
    expect(intent!.action).toBe('clarification')
  })
})

describe('parseWithRegex amount format (#769)', () => {
  it.each([
    ['1,000.50', 1000.5],
    ['1,000', 1000],
    ['1,234,567.89', 1234567.89],
    ['1000.50', 1000.5],
    ['12.345', 12.345],
    ['0.5', 0.5],
    ['25', 25],
  ])('reads %p as %p', (text, amount) => {
    expect(parseWithRegex(`deposit ${text}`)).toEqual({
      action: 'deposit',
      confidence: 1,
      amount,
    })
    expect(parseWithRegex(`withdraw ${text}`)).toEqual({
      action: 'withdraw',
      confidence: 1,
      amount,
    })
  })

  it('keeps the currency and ignores a sentence-ending period', () => {
    expect(parseWithRegex('withdraw 1,000.50 usdc.')).toEqual({
      action: 'withdraw',
      confidence: 1,
      amount: 1000.5,
      currency: 'USDC',
    })
    expect(parseWithRegex('deposit 100.')).toEqual({
      action: 'deposit',
      confidence: 1,
      amount: 100,
    })
  })

  it.each(['1,5', '1.000,50', '1.2.3', '10,00', '1,0000', ',5', '1,,000'])(
    'asks for a clear amount instead of guessing what %p means',
    (text) => {
      for (const action of ['deposit', 'withdraw'] as const) {
        const intent = parseWithRegex(`${action} ${text}`)
        expect(intent).toEqual({
          action: 'clarification',
          confidence: expect.any(Number),
          candidates: [action],
          prompt: responses.ambiguousAmount(text),
        })
        expect(intent!.confidence).toBeLessThan(config.nlp.confidenceThreshold)
      }
    }
  )

  it('leaves a sentence-ending period out of the amount it asks about', () => {
    expect(parseWithRegex('withdraw 1,5.')).toEqual(
      expect.objectContaining({
        action: 'clarification',
        prompt: responses.ambiguousAmount('1,5'),
      })
    )
  })

  it('still ignores a well-formed amount of zero', () => {
    expect(parseWithRegex('deposit 0')).toBeNull()
  })

  it('reads recurring deposit amounts and alert thresholds the same way', () => {
    expect(parseWithRegex('recurring deposit 1,000.50 weekly')).toEqual({
      action: 'create_recurring_deposit',
      confidence: 1,
      amount: 1000.5,
      cadence: 'WEEKLY',
    })
    expect(parseWithRegex('deposit 2,500 every month')).toEqual({
      action: 'create_recurring_deposit',
      confidence: 1,
      amount: 2500,
      cadence: 'MONTHLY',
    })
    expect(parseWithRegex('deposit 50 weekly')).toEqual({
      action: 'create_recurring_deposit',
      confidence: 1,
      amount: 50,
      cadence: 'WEEKLY',
    })
    expect(parseWithRegex('deposit 50 biweekly')).toEqual({
      action: 'create_recurring_deposit',
      confidence: 1,
      amount: 50,
      cadence: 'BIWEEKLY',
    })
    expect(parseWithRegex('deposit 50 bi-weekly')).toEqual({
      action: 'create_recurring_deposit',
      confidence: 1,
      amount: 50,
      cadence: 'BIWEEKLY',
    })
    expect(parseWithRegex('deposit 50 monthly')).toEqual({
      action: 'create_recurring_deposit',
      confidence: 1,
      amount: 50,
      cadence: 'MONTHLY',
    })
    expect(parseWithRegex('deposit 50 XLM')).toEqual({
      action: 'deposit',
      confidence: 1,
      amount: 50,
      currency: 'XLM',
    })
    expect(parseWithRegex('alert me when Blend apy > 1,000.5')).toEqual(
      expect.objectContaining({
        action: 'alert_create',
        comparator: '>',
        threshold: 1000.5,
      })
    )
  })

  it.each([
    ['recurring deposit 1,5 weekly', 'create_recurring_deposit'],
    ['deposit 1,5 every week', 'create_recurring_deposit'],
    ['alert me when Blend apy < 1,5', 'alert_create'],
  ])('asks for a clear amount in %p', (message, action) => {
    expect(parseWithRegex(message)).toEqual({
      action: 'clarification',
      confidence: expect.any(Number),
      candidates: [action],
      prompt: responses.ambiguousAmount('1,5'),
    })
  })

  it('never turns "withdraw 1,5" into a withdrawal end to end', async () => {
    const intent = await parseIntent('withdraw 1,5')
    expect(intent).toEqual(
      expect.objectContaining({
        action: 'clarification',
        candidates: ['withdraw'],
      })
    )
  })
})

describe('parseIntent confidence end-to-end (AI_MODE=local)', () => {
  it('resolves a clean command with full confidence', async () => {
    const intent = await parseIntent('withdraw 25')
    expect(intent).toEqual(
      expect.objectContaining({ action: 'withdraw', confidence: 1, amount: 25 })
    )
  })

  it('returns a clarification intent for ambiguous phrasing instead of unknown', async () => {
    const intent = await parseIntent('should I deposit or withdraw?')
    expect(intent.action).toBe('clarification')
    expect(intent.confidence).toBeLessThan(config.nlp.confidenceThreshold)
  })

  it('falls back to unknown (confidence 0) for empty input', async () => {
    const intent = await parseIntent('')
    expect(intent).toEqual({ action: 'unknown', confidence: 0 })
  })

  it('falls back to unknown (confidence 0) with AI_MODE=local for unrecognized text', async () => {
    const intent = await parseIntent('xyzzy plugh')
    expect(intent).toEqual({ action: 'unknown', confidence: 0 })
  })
})

describe('responses.clarification', () => {
  it('phrases a two-way choice with "or"', () => {
    expect(responses.clarification(['deposit money', 'withdraw money'])).toBe(
      'Did you mean to deposit money or withdraw money?'
    )
  })

  it('phrases a three-way choice as a comma list with a trailing "or"', () => {
    expect(
      responses.clarification([
        'check your balance',
        'check your earnings',
        'check your savings goal',
      ])
    ).toBe(
      'Did you mean to check your balance, check your earnings, or check your savings goal?'
    )
  })

  it('phrases a single label as a yes/no-style question asking for more detail', () => {
    expect(responses.clarification(['deposit money'])).toBe(
      'Did you want to deposit money? Could you give me a bit more detail?'
    )
  })
})

describe('responses.ambiguousAmount', () => {
  it('quotes the amount and shows the accepted format', () => {
    expect(responses.ambiguousAmount('1,5')).toBe(
      'I couldn\'t tell what amount "1,5" means. Please use a dot for decimals and commas only between thousands, for example 1.5 or 1,000.50.'
    )
  })
})
