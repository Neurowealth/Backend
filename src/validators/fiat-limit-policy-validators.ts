import { z } from 'zod'

const finiteNonNegative = z
  .number({ error: 'must be a finite number' })
  .min(0, 'must be non-negative')

/**
 * Strict schema for `offRampOverrides` on a fiat limit policy (#914).
 *
 * Every field is optional, but when present it must be a finite,
 * non-negative number. Unknown keys are rejected so a typo cannot silently
 * be stored and ignored. `null` clears the overrides.
 */
export const offRampOverridesSchema = z
  .object({
    perTxnMax: finiteNonNegative.optional(),
    dailyMax: finiteNonNegative.optional(),
    monthlyMax: finiteNonNegative.optional(),
    maxTxnsPerHour: finiteNonNegative.optional(),
    maxTxnsPerDay: finiteNonNegative.optional(),
  })
  .strict()

export type OffRampOverridesInput = z.infer<typeof offRampOverridesSchema>

interface AmountLimits {
  perTxnMax: number
  dailyMax: number
  monthlyMax: number
}

function orderingError(limits: AmountLimits, label: string): string | null {
  if (limits.perTxnMax > limits.dailyMax) {
    return `${label}perTxnMax must be less than or equal to dailyMax`
  }
  if (limits.dailyMax > limits.monthlyMax) {
    return `${label}dailyMax must be less than or equal to monthlyMax`
  }
  return null
}

/**
 * Validate a policy's `offRampOverrides` and check that both the base limits
 * and the effective OFF_RAMP limits keep perTxnMax <= dailyMax <= monthlyMax.
 *
 * Returns the parsed overrides (`undefined` when not supplied, `null` when
 * cleared) or an error message suitable for a 400 response.
 */
export function validateFiatLimitPolicyLimits(policy: {
  perTxnMax: number
  dailyMax: number
  monthlyMax: number
  offRampOverrides?: unknown
}):
  | { ok: true; offRampOverrides: OffRampOverridesInput | null | undefined }
  | { ok: false; error: string } {
  const baseError = orderingError(policy, '')
  if (baseError) return { ok: false, error: baseError }

  if (policy.offRampOverrides === undefined) {
    return { ok: true, offRampOverrides: undefined }
  }
  if (policy.offRampOverrides === null) {
    return { ok: true, offRampOverrides: null }
  }

  const parsed = offRampOverridesSchema.safeParse(policy.offRampOverrides)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path.length ? `.${issue.path.join('.')}` : ''
    return {
      ok: false,
      error: `Invalid offRampOverrides${path}: ${issue?.message ?? 'invalid value'}`,
    }
  }

  const o = parsed.data
  const effectiveError = orderingError(
    {
      perTxnMax: o.perTxnMax ?? policy.perTxnMax,
      dailyMax: o.dailyMax ?? policy.dailyMax,
      monthlyMax: o.monthlyMax ?? policy.monthlyMax,
    },
    'offRampOverrides: effective '
  )
  if (effectiveError) return { ok: false, error: effectiveError }

  return { ok: true, offRampOverrides: o }
}
