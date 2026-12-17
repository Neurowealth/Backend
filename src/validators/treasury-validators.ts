import { z } from 'zod'

const TREASURY_TIERS = ['HOT', 'WARM', 'COLD'] as const

/** Stellar amounts carry at most 7 decimal places (stroops). */
const POSITIVE_DECIMAL_AMOUNT = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,7})?$/

/**
 * Strict body schema for `POST /api/admin/treasury/emergency-sweep` (#915).
 *
 * - `fromTier`/`toTier` must be valid treasury tiers and must differ.
 * - `asset` is a Stellar asset code (1-12 alphanumeric characters).
 * - `assetIssuer`, when present, is a Stellar public key (G...).
 * - `amount` is a positive decimal string, so `"abc"`, `NaN`, negatives and
 *   numbers that lose precision are rejected before anything is written.
 * - `reason` is required so every emergency sweep has an operator rationale.
 */
export const emergencySweepBodySchema = z
  .object({
    fromTier: z.enum(TREASURY_TIERS),
    toTier: z.enum(TREASURY_TIERS),
    asset: z
      .string()
      .regex(
        /^[A-Za-z0-9]{1,12}$/,
        'asset must be a 1-12 character alphanumeric asset code'
      ),
    assetIssuer: z
      .string()
      .regex(
        /^G[A-Z2-7]{55}$/,
        'assetIssuer must be a valid Stellar public key'
      )
      .optional(),
    amount: z
      .string()
      .regex(
        POSITIVE_DECIMAL_AMOUNT,
        'amount must be a decimal string with at most 7 decimal places'
      )
      .refine((value) => Number(value) > 0, 'amount must be greater than 0'),
    reason: z
      .string()
      .trim()
      .min(1, 'reason is required')
      .max(500, 'reason must be at most 500 characters'),
  })
  .strict()
  .refine((body) => body.fromTier !== body.toTier, {
    message: 'fromTier and toTier must differ',
    path: ['toTier'],
  })

export type EmergencySweepBody = z.infer<typeof emergencySweepBodySchema>

/** `Idempotency-Key` header accepted by the emergency sweep route. */
export const emergencySweepIdempotencyKeySchema = z
  .string()
  .trim()
  .min(8, 'Idempotency-Key must be at least 8 characters')
  .max(128, 'Idempotency-Key must be at most 128 characters')
  .regex(
    /^[A-Za-z0-9_\-:.]+$/,
    'Idempotency-Key may only contain letters, digits, "_", "-", ":" and "."'
  )
