import { z } from 'zod'

const nonNegativeInteger = z.coerce
  .number()
  .int('must be an integer')
  .min(0, 'must be a non-negative integer')
  .refine(Number.isSafeInteger, 'must be a safe integer')

const parseableDateString = z
  .string()
  .min(1, 'must not be empty')
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be a valid date')

/**
 * Strict query validation for `GET /api/admin/dlq/inspect`.
 *
 * Query params arrive as strings (or arrays when repeated). Using `z.coerce`
 * with explicit integer/min checks rejects NaN, negatives, decimals, and
 * non-numeric retryCount filters with a 400 instead of silently coercing them
 * to zero (or NaN) and returning misleading results.
 */
export const adminDlqInspectQuerySchema = z
  .object({
    status: z.enum(['PENDING', 'RETRIED', 'RESOLVED']).optional(),
    eventType: z.string().min(1).optional(),
    retryCountMin: nonNegativeInteger.default(0),
    retryCountMax: nonNegativeInteger.optional(),
    timeRangeStart: parseableDateString.optional(),
    timeRangeEnd: parseableDateString.optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50),
    offset: nonNegativeInteger.default(0),
  })
  .refine(
    (query) =>
      query.retryCountMax === undefined ||
      query.retryCountMin <= query.retryCountMax,
    {
      message: 'retryCountMin must be less than or equal to retryCountMax',
      path: ['retryCountMin'],
    }
  )

export type AdminDlqInspectQuery = z.infer<typeof adminDlqInspectQuerySchema>
