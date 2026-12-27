import { Router, Request, Response } from 'express'
import { z } from 'zod'
import db from '../db'
import { requireAuth, enforceUserAccess } from '../middleware/authenticate'
import { requireScope } from '../middleware/apiKeyAuth'
import { validate } from '../middleware/validate'
import { sendNotFound } from '../utils/errors'
import {
  restoreAlertRule,
  softDeleteAlertRule,
} from '../services/alertRuleLifecycle'
import {
  createAlertRuleSchema,
  updateAlertRuleSchema,
  alertIdParamSchema,
  alertUserParamSchema,
  compositeAlertRuleSchema,
  snoozeAlertSchema,
  acknowledgeAlertSchema,
} from '../validators/alert-validators'
import {
  buildPaginationMeta,
  getPaginationParams,
  paginationSchema,
} from '../utils/pagination'

const router = Router()

// All alert routes require auth.
router.use(requireAuth)

// Fields returned to clients. `threshold` is Decimal in the DB; serialize it as
// a string via Prisma's default JSON handling to avoid float precision loss.
const alertSelect = {
  id: true,
  userId: true,
  metric: true,
  protocolName: true,
  comparator: true,
  threshold: true,
  deliveryChannel: true,
  cooldownMinutes: true,
  lastFiredAt: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const

/**
 * POST /api/alerts
 * Create a new alert rule owned by the authenticated user.
 */
router.post(
  '/',
  requireAuth,
  requireScope('alerts:manage'),
  validate({ body: createAlertRuleSchema.or(compositeAlertRuleSchema) }),
  async (req: Request, res: Response) => {
    const userId = req.auth!.userId

    if (req.body.root) {
      const body = req.body
      const rule = await (db as any).alertRule.create({
        data: {
          userId,
          metric: 'PROTOCOL_APY',
          protocolName: null,
          comparator: 'LT',
          threshold: 0,
          deliveryChannel: body.deliveryChannel ?? 'WEBHOOK',
          cooldownMinutes: body.cooldownMinutes ?? 60,
          isActive: true,
        },
        select: alertSelect,
      })
      return res.status(201).json({ ...rule, conditionTree: body.root })
    }

    const {
      metric,
      protocolName,
      comparator,
      threshold,
      deliveryChannel,
      cooldownMinutes,
    } = req.body

    const rule = await (db as any).alertRule.create({
      data: {
        userId,
        metric,
        protocolName: protocolName ?? null,
        comparator,
        threshold,
        deliveryChannel,
        cooldownMinutes,
      },
      select: alertSelect,
    })

    return res.status(201).json(rule)
  }
)

/**
 * GET /api/alerts/:userId
 * List all alert rules for the given user. Owner-scoped: a caller may only
 * read their own rules (enforceUserAccess compares :userId to req.auth.userId).
 */
router.get(
  '/:userId',
  validate({ params: alertUserParamSchema }),
  validate({
    query: paginationSchema.extend({
      isActive: z.enum(['true', 'false']).optional(),
      metric: z
        .enum([
          'PROTOCOL_APY',
          'PORTFOLIO_VALUE',
          'POSITION_DRAWDOWN',
          'DRIFT',
          'VOLATILITY_REGIME',
          'ANOMALY',
        ])
        .optional(),
      protocolName: z.string().trim().min(1).max(100).optional(),
      sortBy: z
        .enum(['createdAt', 'updatedAt', 'threshold'])
        .default('createdAt'),
      sortOrder: z.enum(['asc', 'desc']).default('desc'),
    }),
  }),
  enforceUserAccess,
  async (req: Request, res: Response) => {
    const userId = req.params.userId as string
    const { page, limit, skip } = getPaginationParams(req.query)
    const query = req.query as {
      isActive?: 'true' | 'false'
      metric?: string
      protocolName?: string
      sortBy: 'createdAt' | 'updatedAt' | 'threshold'
      sortOrder: 'asc' | 'desc'
    }

    const where: any = { userId, deletedAt: null }
    if (query.isActive !== undefined) where.isActive = query.isActive === 'true'
    if (query.metric) where.metric = query.metric
    if (query.protocolName) where.protocolName = query.protocolName

    const [total, rules] = await Promise.all([
      (db as any).alertRule.count({ where }),
      (db as any).alertRule.findMany({
        where,
        select: alertSelect,
        orderBy: [{ [query.sortBy]: query.sortOrder }, { id: 'desc' }],
        skip,
        take: limit,
      }),
    ])

    return res
      .status(200)
      .json({ ...buildPaginationMeta(page, limit, total), rules })
  }
)

/**
 * PATCH /api/alerts/:id
 * Update an alert rule. Ownership is enforced by scoping the lookup to the
 * caller's userId, matching the pattern used by the other :id-keyed resources.
 */
router.patch(
  '/:id',
  requireAuth,
  requireScope('alerts:manage'),
  validate({ params: alertIdParamSchema, body: updateAlertRuleSchema }),
  async (req: Request, res: Response) => {
    const userId = req.auth!.userId

    const existing = await (db as any).alertRule.findFirst({
      where: { id: req.params.id, userId, deletedAt: null },
      select: { id: true, metric: true, protocolName: true },
    })
    if (!existing) return sendNotFound(res, 'Alert rule')

    // Enforce the PROTOCOL_APY/protocolName pairing against the effective
    // (post-update) state, since a PATCH may change either field alone.
    const nextMetric = req.body.metric ?? existing.metric
    const nextProtocolName =
      req.body.protocolName !== undefined
        ? req.body.protocolName
        : existing.protocolName

    if (nextMetric === 'PROTOCOL_APY' && !nextProtocolName) {
      return res.status(400).json({
        error: 'Validation failed',
        details: [
          {
            path: 'protocolName',
            message: 'protocolName is required when metric is PROTOCOL_APY',
          },
        ],
      })
    }
    if (nextMetric !== 'PROTOCOL_APY' && nextProtocolName) {
      return res.status(400).json({
        error: 'Validation failed',
        details: [
          {
            path: 'protocolName',
            message: 'protocolName is only valid when metric is PROTOCOL_APY',
          },
        ],
      })
    }

    const updated = await (db as any).alertRule.update({
      where: { id: req.params.id },
      data: req.body,
      select: alertSelect,
    })

    return res.status(200).json(updated)
  }
)

/**
 * DELETE /api/alerts/:id
 * Delete an alert rule owned by the caller.
 */
router.delete(
  '/:id',
  requireAuth,
  requireScope('alerts:manage'),
  validate({ params: alertIdParamSchema }),
  async (req: Request, res: Response) => {
    const userId = req.auth!.userId

    const deleted = await softDeleteAlertRule(userId, req.params.id)
    if (!deleted) return sendNotFound(res, 'Alert rule')

    return res.status(204).send()
  }
)

router.post(
  '/:id/restore',
  requireAuth,
  requireScope('alerts:manage'),
  validate({ params: alertIdParamSchema }),
  async (req: Request, res: Response) => {
    const restored = await restoreAlertRule(req.auth!.userId, req.params.id)
    if (!restored) return sendNotFound(res, 'Deleted alert rule')
    return res.status(200).json({ restored: true, id: req.params.id })
  }
)

import {
  snoozeAlertRule,
  acknowledgeAlert,
  listAlertFires,
} from '../controllers/alert-ack-controller'

// Snooze, Ack, and Fire history endpoints (#366, #872)
router.post(
  '/:id/snooze',
  requireAuth,
  requireScope('alerts:manage'),
  validate({ params: alertIdParamSchema, body: snoozeAlertSchema }),
  snoozeAlertRule
)
router.post(
  '/:id/ack',
  requireAuth,
  requireScope('alerts:manage'),
  validate({ params: alertIdParamSchema, body: acknowledgeAlertSchema }),
  acknowledgeAlert
)
router.get(
  '/:id/fires',
  requireAuth,
  requireScope('alerts:manage'),
  validate({ params: alertIdParamSchema, query: paginationSchema }),
  listAlertFires
)

export default router
