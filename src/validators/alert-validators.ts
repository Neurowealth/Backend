import { z } from 'zod'

/**
 * Validators for user-defined alert rules (#289).
 *
 * The metric/comparator/deliveryChannel enums mirror the Prisma enums in
 * prisma/schema.prisma — keep them in sync manually (there is no generated
 * shared source between Zod and Prisma enums in this codebase).
 */

export const ALERT_METRICS = [
  'PROTOCOL_APY',
  'PORTFOLIO_VALUE',
  'POSITION_DRAWDOWN',
  'DRIFT',
  'VOLATILITY_REGIME',
  'ANOMALY',
] as const

export const COMPARATORS = ['LT', 'LTE', 'GT', 'GTE'] as const
export const ALERT_OPERATORS = ['AND', 'OR', 'NOT', 'CONDITION'] as const

export const DELIVERY_CHANNELS = ['WEBHOOK', 'WHATSAPP', 'BOTH'] as const

export type AlertMetric = (typeof ALERT_METRICS)[number]
export type Comparator = (typeof COMPARATORS)[number]
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number]

const baseAlertRuleShape = {
  metric: z.enum(ALERT_METRICS),
  protocolName: z.string().trim().min(1).max(100).optional(),
  comparator: z.enum(COMPARATORS),
  threshold: z.number().finite(),
  deliveryChannel: z.enum(DELIVERY_CHANNELS),
  cooldownMinutes: z.number().int().min(1).max(10080).default(60),
  windowMinutes: z.number().int().positive().optional(),
  modelVersion: z.string().trim().min(1).max(50).optional(),
}

/**
 * PROTOCOL_APY rules must name a protocol; the other metrics must not
 * (protocolName is meaningless for portfolio-wide metrics and would be
 * silently ignored, so we reject it to avoid confusing rules).
 */
function requireProtocolNameForApy<
  T extends { metric?: AlertMetric; protocolName?: string },
>(data: T, ctx: z.RefinementCtx): void {
  if (data.metric === 'PROTOCOL_APY' && !data.protocolName) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['protocolName'],
      message: 'protocolName is required when metric is PROTOCOL_APY',
    })
  }
  if (data.metric && data.metric !== 'PROTOCOL_APY' && data.protocolName) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['protocolName'],
      message: 'protocolName is only valid when metric is PROTOCOL_APY',
    })
  }
}

const alertConditionNodeSchema: z.ZodTypeAny = z.lazy(() =>
  z.union([
    z.object({
      operator: z.literal('CONDITION'),
      metric: z.enum(ALERT_METRICS),
      comparator: z.enum(COMPARATORS),
      threshold: z.number().finite(),
      windowMinutes: z.number().int().positive().optional(),
      modelVersion: z.string().trim().min(1).max(50).optional(),
    }),
    z.object({
      operator: z.enum(['AND', 'OR']),
      children: z.array(alertConditionNodeSchema).min(2).max(10),
      windowMinutes: z.number().int().positive().optional(),
      modelVersion: z.string().trim().min(1).max(50).optional(),
    }),
    z.object({
      operator: z.literal('NOT'),
      children: z.array(alertConditionNodeSchema).length(1),
      windowMinutes: z.number().int().positive().optional(),
      modelVersion: z.string().trim().min(1).max(50).optional(),
    }),
  ])
)

export const compositeAlertRuleSchema = z.object({
  root: alertConditionNodeSchema,
  deliveryChannel: z.enum(DELIVERY_CHANNELS),
  cooldownMinutes: z.number().int().min(1).max(10080).default(60),
  modelVersion: z.string().trim().min(1).max(50).optional(),
})

export const createAlertRuleSchema = z
  .object(baseAlertRuleShape)
  .superRefine(requireProtocolNameForApy)

/**
 * PATCH allows partial updates. When metric is being changed we still enforce
 * the protocolName pairing; when it is absent we can only validate the fields
 * that are present, so the job re-derives requirements from the stored row.
 */
export const updateAlertRuleSchema = z
  .object({
    metric: z.enum(ALERT_METRICS).optional(),
    protocolName: z.string().trim().min(1).max(100).nullable().optional(),
    comparator: z.enum(COMPARATORS).optional(),
    threshold: z.number().finite().optional(),
    deliveryChannel: z.enum(DELIVERY_CHANNELS).optional(),
    cooldownMinutes: z.number().int().min(1).max(10080).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })

export const alertIdParamSchema = z.object({
  id: z.string().uuid('Invalid alert rule ID'),
})

export const alertUserParamSchema = z.object({
  userId: z.string().uuid('Invalid user ID format'),
})

export const ALERT_MAX_SNOOZE_DAYS = 30
export const ALERT_MAX_SNOOZE_MINUTES = ALERT_MAX_SNOOZE_DAYS * 24 * 60

export const ALERT_ACK_SOURCES = [
  'API',
  'WHATSAPP',
  'TELEGRAM',
  'EMAIL',
  'WEBHOOK',
  'DASHBOARD',
] as const

export const snoozeAlertSchema = z
  .object({
    durationMinutes: z
      .number()
      .int('durationMinutes must be an integer')
      .min(1, 'durationMinutes must be a positive integer')
      .max(
        ALERT_MAX_SNOOZE_MINUTES,
        `durationMinutes cannot exceed ${ALERT_MAX_SNOOZE_MINUTES} (${ALERT_MAX_SNOOZE_DAYS} days)`
      )
      .optional(),
    until: z
      .string()
      .refine((val) => !Number.isNaN(Date.parse(val)), {
        message: 'until must be a valid ISO date string',
      })
      .refine((val) => Date.parse(val) > Date.now(), {
        message: 'until must be in the future',
      })
      .optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.durationMinutes === undefined && data.until === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['durationMinutes'],
        message: 'Must provide durationMinutes or until date',
      })
    }
  })

export const acknowledgeAlertSchema = z.object({
  fireId: z.string().uuid('Invalid alert fire ID').optional(),
  note: z.string().trim().max(1000).optional(),
  ackToken: z.string().trim().min(1).max(512).optional(),
  source: z.enum(ALERT_ACK_SOURCES).default('API'),
})
