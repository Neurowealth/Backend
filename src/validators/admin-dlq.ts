import { z } from 'zod'

/**
 * Strict non-negative integer parsed from a query-string value.
 *
 * `Number.parseInt` silently accepts prefixes ("12abc" -> 12), negatives and
 * float strings, so malformed retry-count filters used to fall through as
 * NaN/negative comparisons instead of returning a 400. Requiring the whole
 * string to be digits rejects those inputs while still giving the handler a
 * real number.
 */
const nonNegativeIntQuery = z
  .string()
  .trim()
  .regex(/^\d+$/, 'must be a non-negative integer')
  .transform((value) => Number(value))
  .pipe(
    z
      .number()
      .int('must be an integer')
      .min(0, 'must be greater than or equal to 0')
      .max(Number.MAX_SAFE_INTEGER, 'must be a safe integer')
  )

/** Query validation for GET /api/admin/dlq/inspect. */
export const dlqInspectQuerySchema = z
  .object({
    retryCountMin: nonNegativeIntQuery.optional(),
    retryCountMax: nonNegativeIntQuery.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.retryCountMax !== undefined &&
      value.retryCountMin !== undefined &&
      value.retryCountMin > value.retryCountMax
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['retryCountMax'],
        message: 'retryCountMax must be greater than or equal to retryCountMin',
      })
    }
  })
  // The route also accepts status/eventType/time range/limit/offset; keep them
  // untouched so existing handlers and defaults continue to work.
  .passthrough()

export type DlqInspectQuery = z.infer<typeof dlqInspectQuerySchema>
