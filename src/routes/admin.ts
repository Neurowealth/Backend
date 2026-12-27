/**
 * Admin Routes - Operational tooling for Stellar event listener and DLQ management
 * Protected by admin authentication middleware and rate limiting.
 *
 * Rate limiting is applied where the router is mounted, in src/index.ts:
 *   app.use('/api/admin', adminRateLimiter, adminRouter)
 *
 * Do NOT add router.use(adminRateLimiter) here — that would apply it twice,
 * halving the effective limit for every admin request.
 */

import { Router, Request, Response } from 'express'
import { getEventMetrics } from '../stellar/events'
import { DeadLetterQueue } from '../stellar/dlq'
import { logger } from '../utils/logger'
import {
  requireAdminAuth,
  requireAdminScope,
  getAdminAuth,
  hasAdminScope,
  validateScopesInput,
} from '../middleware/adminAuth'
import { getAllProviderHealth, adminSetProviderCircuit } from '../fiat/registry'
import {
  DEFAULT_FIAT_LIMIT_POLICIES,
  KYC_TIERS,
  type KycTierValue,
  type FiatLimitPolicyConfig,
} from '../fiat/limits'
import db from '../db'
import { revokeSession } from '../services/refresh-token.service'
import { alertingService } from '../services/alerting'
import { verifyAuditChain } from '../audit/chain'
import { getJobDashboardSnapshot } from '../utils/job-metrics'
import {
  listBreakers,
  manualTripBreaker,
  manualResetBreaker,
} from '../agent/breakerService'
import {
  featureFlagManager,
  getCurrentEnvironment,
} from '../config/featureFlags'
import { messageDeliveryService } from '../messaging'
import { config } from '../config/env'
import {
  buildPaginationMeta,
  parseLimitOffsetParams,
  parsePageParam,
} from '../utils/pagination'
import {
  createErasureRequest,
  approveErasureRequest,
  rejectErasureRequest,
  executeErasure,
  listErasureRequests,
  previewErasure,
  previewErasureRequest,
  ErasureGuardError,
} from '../compliance/privacyErasure'
import { erasureRateLimiter } from '../middleware/rateLimiter'
import { adminAuditExportQuerySchema } from '../validators/admin-audit-export'
import { adminDlqInspectQuerySchema } from '../validators/admin-dlq-validators'
import { validateFiatLimitPolicyLimits } from '../validators/fiat-limit-policy-validators'
import {
  emergencySweepBodySchema,
  emergencySweepIdempotencyKeySchema,
} from '../validators/treasury-validators'
import {
  startImpersonation,
  endImpersonation,
} from '../controllers/admin-impersonation-controller'

const router = Router()
const prisma = db

const HIGH_RISK_ADMIN_ACTIONS = new Set([
  'EXECUTE_ERASURE',
  'CREATE_ERASURE_REQUEST',
  'APPROVE_ERASURE_REQUEST',
  'REJECT_ERASURE_REQUEST',
  'REVOKE_ALL_USER_SESSIONS',
  'REVOKE_USER_SESSION',
  'REVOKE_ADMIN_KEY',
  'ROTATE_ADMIN_KEY',
  'CREATE_ADMIN_KEY',
  'EMERGENCY_DISABLE_ALL_FEATURE_FLAGS',
  'TREASURY_SIGNER_ROTATION_INITIATE',
  'TREASURY_SIGNER_ROTATION_FINALIZE',
  'TREASURY_POLICY_ENABLE',
  'FIAT_PROVIDER_FAILOVER',
  'UPDATE_FIAT_LIMIT_POLICIES',
  'OVERRIDE_USER_KYC_TIER',
  'DLQ_RESOLVE',
  'DLQ_REPLAY',
  'OUTBOX_CANCEL',
  'OUTBOX_FORCE_RETRY',
  'TREASURY_EMERGENCY_SWEEP',
])

type AuditClient = {
  adminAuditLog: {
    create: (args: unknown) => Promise<unknown>
  }
}

class AuditPersistenceError extends Error {
  constructor(action: string) {
    super(`Failed to persist admin audit entry for ${action}`)
    this.name = 'AuditPersistenceError'
  }
}

/**
 * Persist an admin audit row without ever rejecting.
 *
 * Callers that fire-and-forget can no longer produce an unhandled promise
 * rejection when the audit store is unavailable (issue #910). High-risk
 * mutations check the returned boolean and fail before committing/responding.
 */
async function auditLog(
  req: Request,
  res: Response,
  action: string,
  result: string,
  details?: Record<string, any>,
  client: AuditClient = prisma as unknown as AuditClient
): Promise<boolean> {
  const adminAuth = getAdminAuth(res)
  if (!adminAuth) {
    logger.error(
      '[Admin Audit] Missing valid admin identity [SECURITY ALERT]',
      { action }
    )
    return false
  }
  const auditPayload = {
    adminIdentity: `${adminAuth.name} (${adminAuth.role})`,
    adminId: adminAuth.id,
    action,
    target: req.originalUrl || req.path,
    result,
    details,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') || null,
    method: req.method,
    path: req.originalUrl || req.path,
  }

  logger.info('[Admin Audit]', auditPayload)

  try {
    await client.adminAuditLog.create({
      data: {
        adminKeyId: adminAuth.id,
        adminName: adminAuth.name,
        adminRole: adminAuth.role,
        action,
        target: req.originalUrl || req.path,
        result,
        details,
        ipAddress: req.ip,
        userAgent: req.get('user-agent') || null,
        method: req.method,
        path: req.originalUrl || req.path,
      },
    })
    return true
  } catch (error: unknown) {
    const isHighRisk = HIGH_RISK_ADMIN_ACTIONS.has(action)
    logger.error(
      isHighRisk
        ? '[Admin Audit] CRITICAL: Failed to persist high-risk audit entry [SECURITY ALERT]'
        : '[Admin Audit] Failed to persist audit entry [ALERT]',
      {
        error: error instanceof Error ? error.message : String(error),
        action,
        alert: true,
      }
    )
    return false
  }
}

async function runAdminTransaction<T>(
  fn: (client: any) => Promise<T>
): Promise<T> {
  const client = prisma as any
  if (typeof client.$transaction === 'function') {
    return client.$transaction((tx: any) => fn(tx))
  }
  return fn(client)
}

// ── Auth applied once here — rate limiting is applied in index.ts ─────────
router.use(requireAdminAuth)

router.get(
  '/audit/verify',
  requireAdminScope('super'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const blocks = await prisma.auditBlock.findMany({
        orderBy: { height: 'asc' },
      })

      const proof = verifyAuditChain(
        blocks.map((block: any) => ({
          ...block,
          createdAt: block.createdAt.toISOString(),
        }))
      )

      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Transfer-Encoding', 'chunked')
      res.status(200)
      res.write(
        JSON.stringify({
          valid: proof.valid,
          height: proof.height,
          blocksChecked: proof.blocksChecked,
          firstInvalidBlock: proof.firstInvalidBlock ?? null,
        })
      )
      res.end()

      if (!proof.valid) {
        await alertingService.emit(
          {
            title: 'Audit chain drift detected',
            description: `Audit verification failed at height ${proof.height}.`,
            severity: 'critical',
            component: 'audit-chain',
            metadata: {
              firstInvalidBlock: proof.firstInvalidBlock ?? null,
              blocksChecked: proof.blocksChecked,
            },
          },
          'audit:chain-integrity'
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Audit verification failed', { error: message })
      await alertingService.emit(
        {
          title: 'Audit verification failed',
          description: `Could not verify the audit chain: ${message}`,
          severity: 'critical',
          component: 'audit-chain',
          metadata: { error: message },
        },
        'audit:chain-integrity'
      )
      res
        .status(500)
        .json({ success: false, error: 'Audit verification failed' })
    }
  }
)

router.get(
  '/jobs/dashboard',
  requireAdminScope('metrics:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const jobSnapshot = await getJobDashboardSnapshot()
      const dlqSize = await DeadLetterQueue.getSize()
      const dlqBreakdown = await DeadLetterQueue.getStatusBreakdown()

      res.status(200).json({
        timestamp: jobSnapshot.timestamp,
        jobs: jobSnapshot.jobs,
        dlq: {
          size: dlqSize,
          statusBreakdown: dlqBreakdown,
          triageRunbook: '/docs/JOB_TRIAGE_RUNBOOK.md',
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Failed to generate job dashboard:', {
        error: message,
      })
      res
        .status(500)
        .json({ error: 'Failed to generate job dashboard', message })
    }
  }
)

router.get(
  '/audit/prove',
  requireAdminScope('super'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const from = Number(req.query.from ?? 0)
      const to = Number(req.query.to ?? Number.MAX_SAFE_INTEGER)

      const blocks = await prisma.auditBlock.findMany({
        where: {
          height: {
            gte: Number.isFinite(from) ? from : 0,
            lte: Number.isFinite(to) ? to : Number.MAX_SAFE_INTEGER,
          },
        },
        orderBy: { height: 'asc' },
        select: {
          height: true,
          prevHash: true,
          hash: true,
          blockType: true,
          payloadHash: true,
          payloadCount: true,
          createdAt: true,
        },
      })

      res.status(200).json({
        success: true,
        data: {
          from: Number.isFinite(from) ? from : 0,
          to: Number.isFinite(to) ? to : Number.MAX_SAFE_INTEGER,
          blocks: blocks.map((block: any) => ({
            ...block,
            createdAt: block.createdAt.toISOString(),
          })),
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Audit proof failed', { error: message })
      res.status(500).json({ success: false, error: 'Audit proof failed' })
    }
  }
)

function escapeCsv(val: unknown): string {
  if (val === null || val === undefined) return ''
  const raw = typeof val === 'object' ? JSON.stringify(val) : String(val)
  const str = raw.replace(/\r\n|\r|\n/g, '\r\n')
  if (
    str.includes(',') ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

/**
 * GET /api/admin/audit/export — Paginated, filterable export of AdminAuditLog records (#682)
 *
 * Requirements:
 *  - Scope: `read` admin scope.
 *  - Itself audited: records `EXPORT_ADMIN_AUDIT_LOGS` into AdminAuditLog.
 *  - Filtering: startDate/from, endDate/to, action, adminKeyId, result.
 *  - Pagination: page, limit (max 200).
 *  - Format: json (default) or csv.
 */
router.get(
  '/audit/export',
  requireAdminScope('read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }

    try {
      const parsedQuery = adminAuditExportQuerySchema.safeParse(req.query)
      if (!parsedQuery.success) {
        return res.status(400).json({
          success: false,
          error: 'Invalid admin audit export query parameters',
          details: parsedQuery.error.issues,
        })
      }
      const {
        page,
        limit,
        format,
        from,
        startDate,
        to,
        endDate,
        action,
        adminKeyId,
        result: resultFilter,
      } = parsedQuery.data
      const skip = (page - 1) * limit

      const fromRaw = from ?? startDate
      const toRaw = to ?? endDate

      const fromDate = fromRaw ? new Date(fromRaw) : undefined
      const toDate = toRaw ? new Date(toRaw) : undefined

      const where: any = {}
      if (fromDate || toDate) {
        where.createdAt = {}
        if (fromDate) where.createdAt.gte = fromDate
        if (toDate) where.createdAt.lte = toDate
      }
      if (action) where.action = action
      if (adminKeyId) where.adminKeyId = adminKeyId
      if (resultFilter) where.result = resultFilter

      const [total, logs] = await Promise.all([
        prisma.adminAuditLog.count({ where }),
        prisma.adminAuditLog.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
      ])
      const [retentionControl] = await prisma.$queryRaw<
        Array<{ legalHold: boolean; retentionDays: number }>
      >`SELECT "legalHold", "retentionDays"
        FROM public.admin_audit_retention_control
        WHERE id = TRUE`

      // Self-audit: record this export operation in AdminAuditLog (#682)
      await prisma.adminAuditLog.create({
        data: {
          adminKeyId: adminAuth.id,
          adminName: adminAuth.name,
          adminRole: adminAuth.role,
          action: 'EXPORT_ADMIN_AUDIT_LOGS',
          target: req.originalUrl || req.path,
          result: 'success',
          details: {
            page,
            limit,
            count: logs.length,
            total,
            format,
            filters: {
              from: fromDate?.toISOString() ?? null,
              to: toDate?.toISOString() ?? null,
              action: action ?? null,
              adminKeyId: adminKeyId ?? null,
              result: resultFilter ?? null,
            },
          },
          ipAddress: req.ip,
          userAgent: req.get('user-agent') || null,
          method: req.method,
          path: req.originalUrl || req.path,
        },
      })

      if (format === 'csv') {
        const headers = [
          'id',
          'adminKeyId',
          'adminName',
          'adminRole',
          'action',
          'target',
          'result',
          'ipAddress',
          'userAgent',
          'method',
          'path',
          'createdAt',
          'details',
        ]
        const csvLines = [headers.join(',')]
        for (const log of logs) {
          const row = [
            escapeCsv(log.id),
            escapeCsv(log.adminKeyId),
            escapeCsv(log.adminName),
            escapeCsv(log.adminRole),
            escapeCsv(log.action),
            escapeCsv(log.target),
            escapeCsv(log.result),
            escapeCsv(log.ipAddress),
            escapeCsv(log.userAgent),
            escapeCsv(log.method),
            escapeCsv(log.path),
            escapeCsv(log.createdAt.toISOString()),
            escapeCsv(log.details),
          ]
          csvLines.push(row.join(','))
        }

        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="admin-audit-export-${Date.now()}.csv"`
        )
        return res.status(200).send(csvLines.join('\r\n'))
      }

      return res.status(200).json({
        success: true,
        data: logs,
        pagination: buildPaginationMeta(page, limit, total),
        exportMeta: {
          exportedAt: new Date().toISOString(),
          exportedBy: adminAuth.id,
          legalHoldActive:
            config.retention.adminAuditLegalHold ||
            retentionControl?.legalHold === true,
          retentionPeriodDays:
            retentionControl?.retentionDays ??
            config.retention.adminAuditLogsDays,
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Audit log export failed', { error: message })
      auditLog(req, res, 'EXPORT_ADMIN_AUDIT_LOGS', 'failure', {
        error: message,
      })
      return res.status(500).json({
        success: false,
        error: 'Failed to export admin audit logs',
        message,
      })
    }
  }
)

/**
 * GET /api/admin/stellar/metrics
 * Returns current event processing metrics.
 * Required scope: metrics:read
 */
router.get(
  '/stellar/metrics',
  requireAdminScope('metrics:read'),
  (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const metrics = getEventMetrics()
      auditLog(req, res, 'GET_STELLAR_METRICS', 'success')

      res.status(200).json({
        success: true,
        data: {
          totalProcessed: metrics.totalProcessed,
          totalErrors: metrics.totalErrors,
          processingRatePerMinute: metrics.processingRatePerMinute,
          errorRate: (metrics.errorRate * 100).toFixed(2) + '%',
          ledgerLag: metrics.ledgerLag,
          lastDbOperationMs: metrics.lastDbOperationMs,
          lastUpdated: metrics.lastUpdated.toISOString(),
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to get metrics', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'GET_STELLAR_METRICS', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve metrics',
      })
    }
  }
)

/**
 * GET /api/admin/dlq/inspect
 * Returns current DLQ contents with advanced filtering and pagination.
 * Required scope: dlq:read
 *
 * Query params:
 *   status        — PENDING | RETRIED | RESOLVED (optional)
 *   eventType     — filter by event type (optional)
 *   retryCountMin — minimum retry count (optional, default 0)
 *   retryCountMax — maximum retry count (optional)
 *   timeRangeStart — ISO 8601 timestamp for earliest event (optional)
 *   timeRangeEnd   — ISO 8601 timestamp for latest event (optional)
 *   limit         — max items to return (default 50, max 500)
 *   offset        — pagination offset (default 0)
 */
router.get(
  '/dlq/inspect',
  requireAdminScope('dlq:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const parsedQuery = adminDlqInspectQuerySchema.safeParse(req.query)
      if (!parsedQuery.success) {
        return res.status(400).json({
          success: false,
          error: 'Invalid DLQ inspect query parameters',
          details: parsedQuery.error.issues,
        })
      }

      const {
        status,
        eventType,
        retryCountMin: minRetryCount,
        retryCountMax: maxRetryCount,
        timeRangeStart,
        timeRangeEnd,
        limit: maxLimit,
        offset: pageOffset,
      } = parsedQuery.data

      const allEvents = await DeadLetterQueue.getAll()

      let filtered = allEvents

      if (status) {
        filtered = filtered.filter((e) => e.status === status)
      }

      if (eventType) {
        filtered = filtered.filter((e) => e.eventType === eventType)
      }

      filtered = filtered.filter((e) => e.retryCount >= minRetryCount)
      if (maxRetryCount !== undefined) {
        filtered = filtered.filter((e) => e.retryCount <= maxRetryCount)
      }

      if (timeRangeStart) {
        const startDate = new Date(timeRangeStart)
        // e.createdAt is an ISO string (see DeadLetterQueue.toDomain) — parse
        // before comparing against the Date bound.
        filtered = filtered.filter((e) => new Date(e.createdAt) >= startDate)
      }

      if (timeRangeEnd) {
        const endDate = new Date(timeRangeEnd)
        filtered = filtered.filter((e) => new Date(e.createdAt) <= endDate)
      }

      const items = filtered.slice(pageOffset, pageOffset + maxLimit)

      auditLog(req, res, 'INSPECT_DLQ', 'success', {
        statusFilter: status,
        eventTypeFilter: eventType,
        retryCountRange: { min: minRetryCount, max: maxRetryCount },
        timeRange: { start: timeRangeStart, end: timeRangeEnd },
        totalInQueue: allEvents.length,
        filteredCount: filtered.length,
        returnedCount: items.length,
        pagination: { offset: pageOffset, limit: maxLimit },
      })

      res.status(200).json({
        success: true,
        data: {
          totalInQueue: allEvents.length,
          filteredCount: filtered.length,
          returnedCount: items.length,
          pagination: {
            offset: pageOffset,
            limit: maxLimit,
            hasMore: pageOffset + maxLimit < filtered.length,
          },
          items: items.map((event) => ({
            id: event.id,
            contractId: event.contractId,
            txHash: event.txHash,
            eventType: event.eventType,
            ledger: event.ledger,
            status: event.status,
            retryCount: event.retryCount,
            error: event.error,
            createdAt: event.createdAt,
            updatedAt: event.updatedAt,
          })),
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to inspect DLQ', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'INSPECT_DLQ', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to inspect DLQ',
      })
    }
  }
)

/**
 * POST /api/admin/dlq/retry
 * Manually retry all pending DLQ events.
 * Required scope: dlq:write
 *
 * Body: { dryRun?: boolean }
 */
router.post(
  '/dlq/retry',
  requireAdminScope('dlq:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { dryRun = false } = req.body

      if (dryRun) {
        const events = await DeadLetterQueue.getAll()
        const pending = events.filter(
          (e) => e.status === 'PENDING' || e.status === 'RETRIED'
        )

        auditLog(req, res, 'DLQ_RETRY_DRY_RUN', 'success', {
          wouldRetry: pending.length,
        })

        return res.status(200).json({
          success: true,
          data: {
            dryRun: true,
            wouldRetry: pending.length,
            events: pending.map((e) => ({
              id: e.id,
              txHash: e.txHash,
              eventType: e.eventType,
              retryCount: e.retryCount,
            })),
          },
          timestamp: new Date().toISOString(),
        })
      }

      logger.info('[Admin] Starting DLQ retry operation')
      auditLog(req, res, 'DLQ_RETRY_START', 'success')

      const { retryDeadLetterEvents } = await import('../stellar/events')
      await retryDeadLetterEvents()

      const result = await DeadLetterQueue.getAll()
      const resolved = result.filter((e) => e.status === 'RESOLVED').length
      const failed = result.filter((e) => e.status === 'RETRIED').length

      logger.info('[Admin] DLQ retry completed', { resolved, failed })
      auditLog(req, res, 'DLQ_RETRY_COMPLETED', 'success', {
        resolved,
        failed,
        totalRemaining: result.length,
      })

      res.status(200).json({
        success: true,
        data: { resolved, failed, totalRemaining: result.length },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] DLQ retry failed', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'DLQ_RETRY_COMPLETED', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'DLQ retry operation failed',
      })
    }
  }
)

/**
 * POST /api/admin/dlq/resolve
 * Manually mark a specific DLQ event as resolved.
 * Required scope: dlq:write
 *
 * Body: { eventId: string }
 */
router.post(
  '/dlq/resolve',
  requireAdminScope('dlq:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { eventId } = req.body

      if (!eventId || typeof eventId !== 'string') {
        auditLog(req, res, 'DLQ_RESOLVE', 'failure', {
          error: 'Missing or invalid eventId',
        })
        return res.status(400).json({
          success: false,
          error: 'eventId is required and must be a string',
        })
      }

      const resolved = await DeadLetterQueue.resolve(eventId)

      if (!resolved) {
        auditLog(req, res, 'DLQ_RESOLVE', 'failure', {
          eventId,
          error: 'not_found',
        })
        return res.status(404).json({
          success: false,
          error: `Event ${eventId} not found in DLQ`,
        })
      }

      logger.info('[Admin] Event manually resolved', { eventId })
      const audited = await auditLog(req, res, 'DLQ_RESOLVE', 'success', {
        eventId,
      })
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.status(200).json({
        success: true,
        data: { eventId, status: 'RESOLVED' },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to resolve DLQ event', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'DLQ_RESOLVE', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to resolve event',
      })
    }
  }
)

/**
 * POST /api/admin/dlq/discard
 * Permanently discard a DLQ entry (#610). Intended for garbage that will
 * never process successfully. The deletion is audited.
 * Required scope: dlq:write
 *
 * Body: { eventId: string, reason: string }
 */
router.post(
  '/dlq/discard',
  requireAdminScope('dlq:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { eventId, reason } = req.body as {
        eventId?: unknown
        reason?: unknown
      }

      if (!eventId || typeof eventId !== 'string') {
        auditLog(req, res, 'DLQ_DISCARD', 'failure', {
          error: 'Missing or invalid eventId',
        })
        return res.status(400).json({
          success: false,
          error: 'eventId is required and must be a string',
        })
      }
      if (!reason || typeof reason !== 'string' || reason.trim().length < 3) {
        auditLog(req, res, 'DLQ_DISCARD', 'failure', {
          eventId,
          error: 'reason_required',
        })
        return res.status(400).json({
          success: false,
          error: 'reason is required (min 3 chars) — discard is permanent',
        })
      }

      const discarded = await DeadLetterQueue.discard(eventId)
      if (!discarded) {
        auditLog(req, res, 'DLQ_DISCARD', 'failure', {
          eventId,
          error: 'not_found',
        })
        return res.status(404).json({
          success: false,
          error: `Event ${eventId} not found in DLQ`,
        })
      }

      logger.warn('[Admin] DLQ event discarded', { eventId, reason })
      auditLog(req, res, 'DLQ_DISCARD', 'success', { eventId, reason })

      res.status(200).json({
        success: true,
        data: { eventId, action: 'DISCARDED' },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to discard DLQ event', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'DLQ_DISCARD', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to discard event',
      })
    }
  }
)

/**
 * POST /api/admin/dlq/requeue
 * Reset a DLQ entry's retryCount to 0 and status to PENDING so the backoff
 * schedule restarts (#610). Intended for entries whose underlying cause has
 * been fixed outside the queue (an RPC endpoint restored, a bad migration
 * rolled back). The requeue is audited.
 * Required scope: dlq:write
 *
 * Body: { eventId: string, reason: string }
 */
router.post(
  '/dlq/requeue',
  requireAdminScope('dlq:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { eventId, reason } = req.body as {
        eventId?: unknown
        reason?: unknown
      }

      if (!eventId || typeof eventId !== 'string') {
        auditLog(req, res, 'DLQ_REQUEUE', 'failure', {
          error: 'Missing or invalid eventId',
        })
        return res.status(400).json({
          success: false,
          error: 'eventId is required and must be a string',
        })
      }
      if (!reason || typeof reason !== 'string' || reason.trim().length < 3) {
        auditLog(req, res, 'DLQ_REQUEUE', 'failure', {
          eventId,
          error: 'reason_required',
        })
        return res.status(400).json({
          success: false,
          error: 'reason is required (min 3 chars) — explain what was fixed',
        })
      }

      const requeued = await DeadLetterQueue.requeue(eventId)
      if (!requeued) {
        auditLog(req, res, 'DLQ_REQUEUE', 'failure', {
          eventId,
          error: 'not_found',
        })
        return res.status(404).json({
          success: false,
          error: `Event ${eventId} not found in DLQ`,
        })
      }

      logger.info('[Admin] DLQ event requeued', { eventId, reason })
      auditLog(req, res, 'DLQ_REQUEUE', 'success', { eventId, reason })

      res.status(200).json({
        success: true,
        data: { eventId, action: 'REQUEUED', status: 'PENDING', retryCount: 0 },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to requeue DLQ event', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'DLQ_REQUEUE', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to requeue event',
      })
    }
  }
)

/**
 * POST /api/admin/dlq/replay
 * Safely replay selected DLQ events back into the processing pipeline.
 * Required scope: dlq:write
 *
 * Body: { eventIds: string[], dryRun?: boolean }
 * Only retries events in PENDING or RETRIED status to prevent infinite loops.
 */
router.post(
  '/dlq/replay',
  requireAdminScope('dlq:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { eventIds, dryRun = false } = req.body

      if (!Array.isArray(eventIds) || eventIds.length === 0) {
        auditLog(req, res, 'DLQ_REPLAY', 'failure', {
          error: 'eventIds must be a non-empty array',
        })
        return res.status(400).json({
          success: false,
          error: 'eventIds must be a non-empty array',
        })
      }

      if (eventIds.length > 1000) {
        auditLog(req, res, 'DLQ_REPLAY', 'failure', {
          error: 'Too many events to replay (max 1000)',
        })
        return res.status(400).json({
          success: false,
          error: 'Maximum 1000 events per replay operation',
        })
      }

      const allEvents = await DeadLetterQueue.getAll()
      const targetEvents = allEvents.filter(
        (e) =>
          eventIds.includes(e.id) && ['PENDING', 'RETRIED'].includes(e.status)
      )

      if (targetEvents.length === 0) {
        auditLog(req, res, 'DLQ_REPLAY', 'failure', {
          requestedCount: eventIds.length,
          replayableCount: 0,
          error: 'No eligible events found for replay',
        })
        return res.status(404).json({
          success: false,
          error:
            'No eligible events found for replay (only PENDING and RETRIED events can be replayed)',
        })
      }

      if (dryRun) {
        auditLog(req, res, 'DLQ_REPLAY_DRY_RUN', 'success', {
          requestedCount: eventIds.length,
          replayableCount: targetEvents.length,
          blockedCount: eventIds.length - targetEvents.length,
        })

        return res.status(200).json({
          success: true,
          data: {
            dryRun: true,
            requestedCount: eventIds.length,
            replayableCount: targetEvents.length,
            blockedCount: eventIds.length - targetEvents.length,
            events: targetEvents.map((e) => ({
              id: e.id,
              txHash: e.txHash,
              eventType: e.eventType,
              retryCount: e.retryCount,
              status: e.status,
            })),
          },
          timestamp: new Date().toISOString(),
        })
      }

      logger.info('[Admin] Starting selective DLQ replay', {
        eventCount: targetEvents.length,
      })

      const { retryDeadLetterEvents } = await import('../stellar/events')
      await retryDeadLetterEvents()

      const result = await DeadLetterQueue.getAll()
      const resolved = result.filter((e) => e.status === 'RESOLVED').length
      const failed = result.filter((e) => e.status === 'RETRIED').length

      logger.info('[Admin] Selective DLQ replay completed', {
        replayedCount: targetEvents.length,
        resolved,
        failed,
      })

      const audited = await auditLog(
        req,
        res,
        'DLQ_REPLAY_COMPLETED',
        'success',
        {
          requestedCount: eventIds.length,
          replayedCount: targetEvents.length,
          blockedCount: eventIds.length - targetEvents.length,
          resolved,
          failed,
        }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.status(200).json({
        success: true,
        data: {
          requestedCount: eventIds.length,
          replayedCount: targetEvents.length,
          blockedCount: eventIds.length - targetEvents.length,
          resolved,
          failed,
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] DLQ replay operation failed', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'DLQ_REPLAY_COMPLETED', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'DLQ replay operation failed',
      })
    }
  }
)

/**
 * POST /api/admin/stellar/backfill
 * Manually trigger event backfill for a ledger range.
 * Required scope: backfill:write
 *
 * Body: { startLedger: number, endLedger?: number }
 */
router.post(
  '/stellar/backfill',
  requireAdminScope('backfill:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { startLedger, endLedger } = req.body

      if (!startLedger || typeof startLedger !== 'number' || startLedger < 0) {
        auditLog(req, res, 'STELLAR_BACKFILL', 'failure', {
          error: 'Invalid startLedger',
        })
        return res.status(400).json({
          success: false,
          error: 'startLedger is required and must be a non-negative number',
        })
      }

      if (
        endLedger &&
        (typeof endLedger !== 'number' || endLedger < startLedger)
      ) {
        auditLog(req, res, 'STELLAR_BACKFILL', 'failure', {
          error: 'Invalid endLedger',
        })
        return res.status(400).json({
          success: false,
          error: 'endLedger must be a number >= startLedger',
        })
      }

      logger.info('[Admin] Starting manual backfill', {
        startLedger,
        endLedger,
      })
      auditLog(req, res, 'STELLAR_BACKFILL', 'success', {
        startLedger,
        endLedger,
      })

      const { backfillEvents } = await import('../stellar/events')
      await backfillEvents(startLedger, endLedger)

      res.status(200).json({
        success: true,
        data: {
          startLedger,
          endLedger: endLedger || 'latest',
          status: 'backfill_initiated',
        },
        message: 'Backfill operation initiated. Check logs for progress.',
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Backfill operation failed', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'STELLAR_BACKFILL', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Backfill operation failed',
      })
    }
  }
)

/**
 * POST /api/admin/keys
 * Issue a new scoped admin API key.
 * Required scope: keys:write
 *
 * Body: { name: string, role: string, scopes: string[], expiresAt?: string }
 * Returns the raw token ONCE — it is never stored in plaintext.
 */
router.post(
  '/keys',
  requireAdminScope('keys:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { name, role, scopes, expiresAt } = req.body

      if (!name || typeof name !== 'string') {
        return res
          .status(400)
          .json({ success: false, error: 'name is required' })
      }
      if (!role || typeof role !== 'string') {
        return res
          .status(400)
          .json({ success: false, error: 'role is required' })
      }
      if (!validateScopesInput(scopes)) {
        return res.status(400).json({
          success: false,
          error: 'scopes must be a non-empty array of valid admin scopes',
        })
      }

      if (!scopes.every((scope) => hasAdminScope(adminAuth, scope))) {
        await auditLog(req, res, 'CREATE_ADMIN_KEY', 'denied', {
          requestedScopes: scopes,
        })
        return res.status(403).json({
          success: false,
          error: 'Cannot grant admin scopes beyond your own privileges',
        })
      }

      const crypto = await import('node:crypto')
      const bcrypt = await import('bcryptjs')

      // 32 random bytes → 64-char hex token
      const rawToken = crypto.randomBytes(32).toString('hex')
      const hash = await bcrypt.hash(rawToken, 12)
      const tokenPrefix =
        'sha256:' + crypto.createHash('sha256').update(rawToken).digest('hex')

      const key = await runAdminTransaction(async (tx) => {
        const audited = await auditLog(
          req,
          res,
          'CREATE_ADMIN_KEY',
          'success',
          { name, role, scopes },
          tx
        )
        if (!audited) throw new AuditPersistenceError('CREATE_ADMIN_KEY')

        return tx.adminApiKey.create({
          data: {
            name,
            role,
            scopes,
            hash,
            tokenPrefix,
            expiresAt: expiresAt ? new Date(expiresAt) : null,
          },
          select: {
            id: true,
            name: true,
            role: true,
            scopes: true,
            expiresAt: true,
            createdAt: true,
          },
        })
      })

      // Raw token returned ONCE — caller must store it securely.
      res.status(201).json({
        success: true,
        data: {
          ...key,
          token: rawToken,
          warning: 'Store this token securely. It will not be shown again.',
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      // Unique constraint violation — name already taken
      if (error?.code === 'P2002') {
        return res.status(409).json({
          success: false,
          error: 'A key with that name already exists',
        })
      }
      logger.error('[Admin] Failed to create admin key', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'CREATE_ADMIN_KEY', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res
        .status(500)
        .json({ success: false, error: 'Failed to create admin key' })
    }
  }
)

/**
 * DELETE /api/admin/keys/:id
 * Revoke an admin API key immediately.
 * Required scope: keys:write
 */
router.delete(
  '/keys/:id',
  requireAdminScope('keys:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { id } = req.params

      const existing = await prisma.adminApiKey.findUnique({
        where: { id },
        select: { id: true, name: true, scopes: true, revokedAt: true },
      })

      if (!existing) {
        return res
          .status(404)
          .json({ success: false, error: 'Admin key not found' })
      }

      if (existing.revokedAt) {
        return res
          .status(409)
          .json({ success: false, error: 'Admin key is already revoked' })
      }

      if (
        !existing.scopes.every((scope) =>
          hasAdminScope(adminAuth, scope as Parameters<typeof hasAdminScope>[1])
        )
      ) {
        await auditLog(req, res, 'REVOKE_ADMIN_KEY', 'denied', {
          keyId: id,
          scopes: existing.scopes,
        })
        return res.status(403).json({
          success: false,
          error:
            'Cannot revoke an admin key with scopes beyond your own privileges',
        })
      }

      await runAdminTransaction(async (tx) => {
        const audited = await auditLog(
          req,
          res,
          'REVOKE_ADMIN_KEY',
          'success',
          { keyId: id, name: existing.name },
          tx
        )
        if (!audited) throw new AuditPersistenceError('REVOKE_ADMIN_KEY')

        await tx.adminApiKey.update({
          where: { id },
          data: { revokedAt: new Date() },
        })
      })

      logger.info('[Admin] Admin key revoked', {
        keyId: id,
        name: existing.name,
      })

      res.status(200).json({
        success: true,
        data: { id, status: 'revoked' },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to revoke admin key', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'REVOKE_ADMIN_KEY', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res
        .status(500)
        .json({ success: false, error: 'Failed to revoke admin key' })
    }
  }
)

/**
 * POST /api/admin/keys/:id/rotate
 * Rotate an admin API key - revokes old key and creates new one with same scopes.
 * Required scope: keys:write (#491)
 */
router.post(
  '/keys/:id/rotate',
  requireAdminScope('keys:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { id } = req.params

      const existing = await prisma.adminApiKey.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          role: true,
          scopes: true,
          revokedAt: true,
          expiresAt: true,
        },
      })

      if (!existing) {
        return res
          .status(404)
          .json({ success: false, error: 'Admin key not found' })
      }

      if (existing.revokedAt) {
        return res
          .status(409)
          .json({ success: false, error: 'Cannot rotate a revoked key' })
      }

      if (
        !existing.scopes.every((scope) =>
          hasAdminScope(adminAuth, scope as Parameters<typeof hasAdminScope>[1])
        )
      ) {
        await auditLog(req, res, 'ROTATE_ADMIN_KEY', 'denied', {
          keyId: id,
          scopes: existing.scopes,
        })
        return res.status(403).json({
          success: false,
          error:
            'Cannot rotate an admin key with scopes beyond your own privileges',
        })
      }

      const crypto = await import('node:crypto')
      const bcrypt = await import('bcryptjs')

      // Generate new token
      const rawToken = crypto.randomBytes(32).toString('hex')
      const hash = await bcrypt.hash(rawToken, 12)
      const tokenPrefix =
        'sha256:' + crypto.createHash('sha256').update(rawToken).digest('hex')

      const newKey = await runAdminTransaction(async (tx) => {
        // Persist the audit row before mutating so a failure leaves the old
        // key active and creates no replacement. Inside a real transaction the
        // audit row and key mutations commit or roll back together.
        const audited = await auditLog(
          req,
          res,
          'ROTATE_ADMIN_KEY',
          'success',
          {
            oldKeyId: id,
            name: existing.name,
            role: existing.role,
            scopes: existing.scopes,
          },
          tx
        )
        if (!audited) throw new AuditPersistenceError('ROTATE_ADMIN_KEY')

        const created = await tx.adminApiKey.create({
          data: {
            name: `${existing.name} (rotated)`,
            role: existing.role,
            scopes: existing.scopes,
            hash,
            tokenPrefix,
            expiresAt: existing.expiresAt,
          },
          select: {
            id: true,
            name: true,
            role: true,
            scopes: true,
            expiresAt: true,
            createdAt: true,
          },
        })

        await tx.adminApiKey.update({
          where: { id },
          data: { revokedAt: new Date() },
        })

        return created
      })

      logger.info('[Admin] Admin key rotated', {
        oldKeyId: id,
        newKeyId: newKey.id,
      })

      res.status(201).json({
        success: true,
        data: {
          ...newKey,
          token: rawToken,
          warning: 'Store this token securely. It will not be shown again.',
          oldKeyId: id,
          oldKeyStatus: 'revoked',
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to rotate admin key', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'ROTATE_ADMIN_KEY', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to rotate admin key',
      })
    }
  }
)

/**
 * GET /api/admin/keys
 * List all admin API keys (metadata only — no hashes).
 * Required scope: keys:read
 */
router.get(
  '/keys',
  requireAdminScope('keys:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const keys = await prisma.adminApiKey.findMany({
        select: {
          id: true,
          name: true,
          role: true,
          scopes: true,
          expiresAt: true,
          revokedAt: true,
          lastUsedAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      })

      auditLog(req, res, 'LIST_ADMIN_KEYS', 'success', { count: keys.length })

      res.status(200).json({
        success: true,
        data: keys,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to list admin keys', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res
        .status(500)
        .json({ success: false, error: 'Failed to list admin keys' })
    }
  }
)

/**
 * GET /api/admin/wallets/rotation-status
 * Reports the progress of wallet key rotation.
 * Required scope: keys:read
 */
router.get(
  '/wallets/rotation-status',
  requireAdminScope('keys:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const totalWallets = await prisma.custodialWallet.count()
      const v1Wallets = await prisma.custodialWallet.count({
        where: { keyVersion: 1 },
      })
      const v2Wallets = await prisma.custodialWallet.count({
        where: { keyVersion: 2 },
      })

      const percentV1 =
        totalWallets === 0 ? 0 : (v1Wallets / totalWallets) * 100

      auditLog(req, res, 'GET_ROTATION_STATUS', 'success', {
        totalWallets,
        v1Wallets,
        percentV1,
      })

      res.status(200).json({
        success: true,
        data: {
          totalWallets,
          v1Wallets,
          v2Wallets,
          percentV1,
          isRotationComplete: v1Wallets === 0,
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      logger.error('[Admin] Failed to get rotation status', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'GET_ROTATION_STATUS', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res
        .status(500)
        .json({ success: false, error: 'Failed to get rotation status' })
    }
  }
)

/**
 * GET /api/admin/fiat/providers
 * Reports per-provider health (circuit state, success/failure counts) for
 * every registered fiat ramp provider (#313).
 * Required scope: fiat:read
 */
router.get(
  '/fiat/providers',
  requireAdminScope('fiat:read'),
  (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const providers = getAllProviderHealth()
      auditLog(req, res, 'GET_FIAT_PROVIDER_HEALTH', 'success')
      res.status(200).json({ success: true, data: { providers } })
    } catch (error) {
      logger.error('[Admin] Failed to get fiat provider health', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'GET_FIAT_PROVIDER_HEALTH', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res
        .status(500)
        .json({ success: false, error: 'Failed to get fiat provider health' })
    }
  }
)

/**
 * POST /api/admin/fiat/providers/:name/failover
 * Manually force a fiat provider's circuit open (stop routing new
 * quotes/orders to it) or closed (resume routing). Bypasses the automatic
 * failure-count threshold so operators can react ahead of it (#313).
 * Body: { "state": "open" | "closed" }
 * Required scope: fiat:write
 */
router.post(
  '/fiat/providers/:name/failover',
  requireAdminScope('fiat:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    const { name } = req.params
    const { state } = req.body ?? {}

    if (state !== 'open' && state !== 'closed') {
      return res.status(400).json({
        success: false,
        error: 'Body must include state: "open" | "closed"',
      })
    }

    try {
      const health = adminSetProviderCircuit(name, state)
      const audited = await auditLog(
        req,
        res,
        'FIAT_PROVIDER_FAILOVER',
        'success',
        { provider: name, state }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }
      res.status(200).json({ success: true, data: health })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'FIAT_PROVIDER_FAILOVER', 'failure', {
        provider: name,
        state,
        error: message,
      })
      res.status(404).json({ success: false, error: message })
    }
  }
)

/**
 * GET /api/admin/fiat/limit-policies
 * Returns the active per-tier fiat limit and velocity policy table (#362).
 * Merges DB overrides over `DEFAULT_FIAT_LIMIT_POLICIES`.
 * Required scope: fiat:read
 */
router.get(
  '/fiat/limit-policies',
  requireAdminScope('fiat:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const rows =
        typeof (prisma as any).fiatLimitPolicy?.findMany === 'function'
          ? await (prisma as any).fiatLimitPolicy.findMany()
          : []
      const byTier = new Map<string, any>()
      for (const r of rows ?? []) {
        byTier.set(r.tier, r)
      }

      const policies: FiatLimitPolicyConfig[] = KYC_TIERS.map((tier) => {
        const row = byTier.get(tier)
        if (!row) return DEFAULT_FIAT_LIMIT_POLICIES[tier]
        return {
          tier,
          perTxnMax: Number(row.perTxnMax),
          dailyMax: Number(row.dailyMax),
          monthlyMax: Number(row.monthlyMax),
          maxTxnsPerHour: Number(row.maxTxnsPerHour),
          maxTxnsPerDay: Number(row.maxTxnsPerDay),
          currency: row.currency || 'USD',
          offRampOverrides: row.offRampOverrides ?? null,
        }
      })

      await auditLog(req, res, 'GET_FIAT_LIMIT_POLICIES', 'success')
      return res.status(200).json({ success: true, data: { policies } })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Failed to get fiat limit policies', {
        error: message,
      })
      await auditLog(req, res, 'GET_FIAT_LIMIT_POLICIES', 'failure', {
        error: message,
      })
      return res
        .status(500)
        .json({ success: false, error: 'Failed to get fiat limit policies' })
    }
  }
)

/**
 * PUT /api/admin/fiat/limit-policies
 * Upsert one or more per-tier fiat limit policies (#362). Audit-logged.
 * Required scope: fiat:write
 */
router.put(
  '/fiat/limit-policies',
  requireAdminScope('fiat:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }

    const rawPolicies: any[] = Array.isArray(req.body?.policies)
      ? req.body.policies
      : req.body?.tier
        ? [req.body]
        : []

    if (rawPolicies.length === 0) {
      return res.status(400).json({
        success: false,
        error:
          'Request body must contain a policy object or { policies: [...] }',
      })
    }

    for (const p of rawPolicies) {
      if (!KYC_TIERS.includes(p?.tier)) {
        return res.status(400).json({
          success: false,
          error: `Invalid tier "${String(p?.tier)}". Must be one of ${KYC_TIERS.join(', ')}`,
        })
      }
      if (
        typeof p.perTxnMax !== 'number' ||
        p.perTxnMax < 0 ||
        typeof p.dailyMax !== 'number' ||
        p.dailyMax < 0 ||
        typeof p.monthlyMax !== 'number' ||
        p.monthlyMax < 0 ||
        typeof p.maxTxnsPerHour !== 'number' ||
        p.maxTxnsPerHour < 0 ||
        typeof p.maxTxnsPerDay !== 'number' ||
        p.maxTxnsPerDay < 0 ||
        typeof p.currency !== 'string' ||
        !p.currency.trim()
      ) {
        return res.status(400).json({
          success: false,
          error:
            'Each policy must provide non-negative numeric perTxnMax, dailyMax, monthlyMax, maxTxnsPerHour, maxTxnsPerDay and a non-empty currency',
        })
      }
      // #914: offRampOverrides must be a strict, finite, non-negative object
      // and the base and effective OFF_RAMP limits must keep
      // perTxnMax <= dailyMax <= monthlyMax.
      const limitsCheck = validateFiatLimitPolicyLimits(p)
      if (!limitsCheck.ok) {
        return res.status(400).json({
          success: false,
          error: `Policy ${p.tier}: ${limitsCheck.error}`,
        })
      }
      p.offRampOverrides = limitsCheck.offRampOverrides
    }

    try {
      const updated: FiatLimitPolicyConfig[] = []
      for (const p of rawPolicies) {
        const tier = p.tier as KycTierValue
        const currency = p.currency.trim().toUpperCase()
        const row = await (prisma as any).fiatLimitPolicy.upsert({
          where: { tier },
          create: {
            tier,
            perTxnMax: p.perTxnMax,
            dailyMax: p.dailyMax,
            monthlyMax: p.monthlyMax,
            maxTxnsPerHour: Math.floor(p.maxTxnsPerHour),
            maxTxnsPerDay: Math.floor(p.maxTxnsPerDay),
            currency,
            offRampOverrides: p.offRampOverrides ?? null,
          },
          update: {
            perTxnMax: p.perTxnMax,
            dailyMax: p.dailyMax,
            monthlyMax: p.monthlyMax,
            maxTxnsPerHour: Math.floor(p.maxTxnsPerHour),
            maxTxnsPerDay: Math.floor(p.maxTxnsPerDay),
            currency,
            offRampOverrides:
              p.offRampOverrides !== undefined ? p.offRampOverrides : undefined,
          },
        })
        updated.push({
          tier: row.tier,
          perTxnMax: Number(row.perTxnMax),
          dailyMax: Number(row.dailyMax),
          monthlyMax: Number(row.monthlyMax),
          maxTxnsPerHour: Number(row.maxTxnsPerHour),
          maxTxnsPerDay: Number(row.maxTxnsPerDay),
          currency: row.currency,
          offRampOverrides: row.offRampOverrides ?? null,
        })
      }

      const audited = await auditLog(
        req,
        res,
        'UPDATE_FIAT_LIMIT_POLICIES',
        'success',
        { policies: updated }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      return res
        .status(200)
        .json({ success: true, data: { policies: updated } })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Failed to update fiat limit policies', {
        error: message,
      })
      await auditLog(req, res, 'UPDATE_FIAT_LIMIT_POLICIES', 'failure', {
        error: message,
      })
      return res
        .status(500)
        .json({ success: false, error: 'Failed to update fiat limit policies' })
    }
  }
)

/**
 * POST /api/admin/users/:id/kyc-tier
 * Manual KYC tier override for a user with a mandatory `reviewNote` (#362).
 * Audit-logged as a high-risk admin action.
 * Required scope: fiat:write
 */
router.post(
  '/users/:id/kyc-tier',
  requireAdminScope('fiat:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }

    const userId = req.params.id
    const { tier, reviewNote, providerRef } = req.body ?? {}

    if (!KYC_TIERS.includes(tier)) {
      return res.status(400).json({
        success: false,
        error: `tier must be one of ${KYC_TIERS.join(', ')}`,
      })
    }

    if (typeof reviewNote !== 'string' || reviewNote.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: 'reviewNote is required for manual KYC tier override',
      })
    }

    try {
      const verifiedAt = tier === 'TIER_0' ? null : new Date()
      const profile = await (prisma as any).kycProfile.upsert({
        where: { userId },
        create: {
          userId,
          tier,
          providerRef: typeof providerRef === 'string' ? providerRef : null,
          verifiedAt,
          reviewNote: reviewNote.trim(),
        },
        update: {
          tier,
          ...(typeof providerRef === 'string' ? { providerRef } : {}),
          verifiedAt,
          reviewNote: reviewNote.trim(),
        },
      })

      const audited = await auditLog(
        req,
        res,
        'OVERRIDE_USER_KYC_TIER',
        'success',
        {
          userId,
          tier: profile.tier,
          reviewNote: profile.reviewNote,
        }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      return res.status(200).json({
        success: true,
        data: {
          userId: profile.userId,
          tier: profile.tier,
          providerRef: profile.providerRef ?? null,
          verifiedAt: profile.verifiedAt
            ? new Date(profile.verifiedAt).toISOString()
            : null,
          reviewNote: profile.reviewNote,
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Failed to override user KYC tier', {
        userId,
        error: message,
      })
      await auditLog(req, res, 'OVERRIDE_USER_KYC_TIER', 'failure', {
        userId,
        tier,
        error: message,
      })
      return res
        .status(500)
        .json({ success: false, error: 'Failed to override user KYC tier' })
    }
  }
)

// ── Durable outbox admin tooling (#325) ─────────────────────────────────────

/**
 * GET /api/admin/outbox
 * List/query outbox ops with filters. Required scope: outbox:read
 *
 * Query params: status, kind, priority, userId, limit (max 500), offset
 */
router.get(
  '/outbox',
  requireAdminScope('outbox:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { status, kind, priority, userId } = req.query
      const { limit, offset } = parseLimitOffsetParams(req.query)
      const { listOps } = await import('../outbox/service')

      const result = await listOps({
        status: status as any,
        kind: kind as any,
        priority: priority as any,
        userId: userId as string | undefined,
        limit,
        offset,
      })

      auditLog(req, res, 'OUTBOX_LIST', 'success', {
        status,
        kind,
        priority,
        userId,
        returned: result.ops.length,
      })

      res.status(200).json({
        success: true,
        data: result,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'OUTBOX_LIST', 'failure', { error: message })
      res
        .status(500)
        .json({ success: false, error: 'Failed to list outbox ops' })
    }
  }
)

/**
 * GET /api/admin/outbox/stats
 * Queue depth by status/priority — throughput view. Required scope: outbox:read
 */
router.get(
  '/outbox/stats',
  requireAdminScope('outbox:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { getQueueStats } = await import('../outbox/service')
      const stats = await getQueueStats()
      auditLog(req, res, 'OUTBOX_STATS', 'success')
      res.status(200).json({
        success: true,
        data: { stats },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'OUTBOX_STATS', 'failure', { error: message })
      res
        .status(500)
        .json({ success: false, error: 'Failed to get outbox stats' })
    }
  }
)

/**
 * GET /api/admin/outbox/:id
 * Inspect a single outbox op. Required scope: outbox:read
 */
router.get(
  '/outbox/:id',
  requireAdminScope('outbox:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { getOp } = await import('../outbox/service')
      const op = await getOp(req.params.id)
      if (!op) {
        auditLog(req, res, 'OUTBOX_GET', 'failure', {
          opId: req.params.id,
          error: 'not_found',
        })
        return res
          .status(404)
          .json({ success: false, error: 'Outbox op not found' })
      }
      auditLog(req, res, 'OUTBOX_GET', 'success', { opId: op.id })
      res.status(200).json({ success: true, data: op })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'OUTBOX_GET', 'failure', { error: message })
      res.status(500).json({ success: false, error: 'Failed to get outbox op' })
    }
  }
)

/**
 * POST /api/admin/outbox/:id/retry
 * Force a FAILED op back to PENDING for the dispatcher to re-attempt.
 * Required scope: outbox:write
 */
router.post(
  '/outbox/:id/retry',
  requireAdminScope('outbox:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { forceRetry } = await import('../outbox/service')
      const op = await forceRetry(req.params.id)
      const audited = await auditLog(
        req,
        res,
        'OUTBOX_FORCE_RETRY',
        'success',
        { opId: op.id }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }
      res.status(200).json({ success: true, data: op })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'OUTBOX_FORCE_RETRY', 'failure', {
        opId: req.params.id,
        error: message,
      })
      res.status(400).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/outbox/:id/cancel
 * Cancel an unsent (PENDING only) op. Required scope: outbox:write
 */
router.post(
  '/outbox/:id/cancel',
  requireAdminScope('outbox:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { cancelOp } = await import('../outbox/service')
      const op = await cancelOp(req.params.id)
      const audited = await auditLog(req, res, 'OUTBOX_CANCEL', 'success', {
        opId: op.id,
      })
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }
      res.status(200).json({ success: true, data: op })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'OUTBOX_CANCEL', 'failure', {
        opId: req.params.id,
        error: message,
      })
      res.status(400).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/approvals/:id/cancel
 * Admin cancellation of a PENDING_APPROVAL request (#314) — the issue's
 * "requester or admin" cancel rule; the requester's own path is
 * POST /api/v1/approvals/:id/cancel. Required scope: approvals:write
 */
router.post(
  '/approvals/:id/cancel',
  requireAdminScope('approvals:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { cancel } = await import('../approvals/service')
      const result = await cancel(req.params.id, adminAuth.id, {
        isAdmin: true,
      })
      auditLog(req, res, 'APPROVAL_ADMIN_CANCEL', 'success', {
        requestId: req.params.id,
      })
      res.status(200).json({ success: true, data: result })
    } catch (error) {
      const statusCode =
        error && typeof error === 'object' && 'statusCode' in error
          ? (error as { statusCode: number }).statusCode
          : 400
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'APPROVAL_ADMIN_CANCEL', 'failure', {
        requestId: req.params.id,
        error: message,
      })
      res.status(statusCode).json({ success: false, error: message })
    }
  }
)

/**
 * GET /api/admin/referrals/flagged
 * Lists referral conversions the fraud heuristic held for manual review
 * (#397) instead of auto-activating. Required scope: referrals:read
 */
router.get(
  '/referrals/flagged',
  requireAdminScope('referrals:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { listFlaggedConversions } = await import('../referral/service')
      const flagged = await listFlaggedConversions()
      auditLog(req, res, 'LIST_FLAGGED_REFERRALS', 'success', {
        count: flagged.length,
      })
      res.status(200).json({ success: true, data: flagged })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'LIST_FLAGGED_REFERRALS', 'failure', {
        error: message,
      })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/referrals/:id/review
 * Resolves a FLAGGED referral conversion (#397) — body: { "decision":
 * "approve" | "reject" }. Approving activates it exactly as an unflagged
 * conversion would have; rejecting moves it to EXPIRED so it can never be
 * paid out. Required scope: referrals:write
 */
router.post(
  '/referrals/:id/review',
  requireAdminScope('referrals:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    const { decision } = req.body ?? {}
    if (decision !== 'approve' && decision !== 'reject') {
      return res.status(400).json({
        success: false,
        error: 'decision must be "approve" or "reject"',
      })
    }

    try {
      const { resolveFlaggedConversion } = await import('../referral/service')
      await resolveFlaggedConversion(req.params.id, decision, adminAuth.id)
      auditLog(req, res, 'REFERRAL_REVIEW', 'success', {
        conversionId: req.params.id,
        decision,
      })
      res
        .status(200)
        .json({ success: true, data: { id: req.params.id, decision } })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'REFERRAL_REVIEW', 'failure', {
        conversionId: req.params.id,
        decision,
        error: message,
      })
      // Not-found / wrong-state errors from resolveFlaggedConversion are
      // caller mistakes (stale UI, double-submit), not server failures.
      res.status(409).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/erasure — GDPR/CCPA right-to-erasure endpoint (#873)
 * Required scope: super
 *
 * Direct execution without the dual-control workflow is disabled.
 * - With `dryRun: true` and `userId`, returns a non-destructive preview via `previewErasure`.
 * - For actual execution (`dryRun` omitted/false), callers MUST supply an already-approved
 *   `requestId` and typed `confirm: "DELETE <userId>"`; execution delegates to `executeErasure`,
 *   which enforces dual control, typed confirmation, compliance/loan holds, atomic request
 *   status transitions, and session revocation.
 *
 * Body: { userId?: string, dryRun?: boolean, requestId?: string, confirm?: string }
 */
router.post(
  '/erasure',
  erasureRateLimiter,
  requireAdminScope('super'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const {
        userId,
        dryRun = false,
        requestId,
        confirm,
      } = (req.body ?? {}) as {
        userId?: string
        dryRun?: boolean
        requestId?: string
        confirm?: string
      }

      if (dryRun) {
        if (!userId || typeof userId !== 'string') {
          return res.status(400).json({
            success: false,
            error: 'userId is required and must be a string for dryRun',
          })
        }

        const preview = await previewErasure(userId)

        auditLog(req, res, 'ERASURE_DRY_RUN', 'success', {
          userId,
          dryRun: true,
        })

        return res.status(200).json({
          success: true,
          dryRun: true,
          data: preview,
          timestamp: new Date().toISOString(),
          message: 'Dry-run complete — no data was modified',
        })
      }

      if (!requestId || typeof requestId !== 'string') {
        return res.status(400).json({
          success: false,
          error:
            'Direct erasure without an approved request is disabled. Submit a request via POST /api/admin/erasure/requests, have a second super admin approve it, and execute with requestId and confirm: "DELETE <userId>".',
        })
      }

      if (typeof confirm !== 'string') {
        return res.status(422).json({
          success: false,
          error:
            'Typed confirmation is required. Send confirm: "DELETE <userId>".',
        })
      }

      const summary = await executeErasure(requestId, adminAuth.name, confirm)

      const audited = await auditLog(req, res, 'EXECUTE_ERASURE', 'success', {
        requestId,
        summary,
      })
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      return res.status(200).json({
        success: true,
        dryRun: false,
        data: summary,
        timestamp: new Date().toISOString(),
        message:
          'Erasure operation complete — user data has been erased via approved workflow',
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      logger.error('[Admin] Erasure operation failed', {
        error: message,
        userId: req.body?.userId,
        requestId: req.body?.requestId,
      })
      auditLog(
        req,
        res,
        req.body?.dryRun ? 'ERASURE_DRY_RUN' : 'EXECUTE_ERASURE',
        'failure',
        {
          error: message,
          userId: req.body?.userId,
          requestId: req.body?.requestId,
        }
      )
      return res
        .status(error instanceof ErasureGuardError ? error.httpStatus : 500)
        .json({
          success: false,
          error:
            error instanceof ErasureGuardError
              ? error.message
              : 'Erasure operation failed',
        })
    }
  }
)

/**
 * GET /api/admin/users/:id/sessions — list sessions for a user (#376)
 */
router.get(
  '/users/:id/sessions',
  requireAdminScope('sessions:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const sessions = await prisma.session.findMany({
        where: { userId: req.params.id },
        select: {
          id: true,
          label: true,
          deviceType: true,
          approxLocation: true,
          ipAddress: true,
          createdAt: true,
          lastSeenAt: true,
          revokedAt: true,
          revokedReason: true,
          expiresAt: true,
        },
        orderBy: { createdAt: 'desc' },
      })

      auditLog(req, res, 'LIST_USER_SESSIONS', 'success', {
        userId: req.params.id,
        count: sessions.length,
      })

      res.status(200).json({ success: true, data: sessions })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'LIST_USER_SESSIONS', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/users/:id/sessions/revoke-all — admin revoke all sessions (#376)
 */
router.post(
  '/users/:id/sessions/revoke-all',
  requireAdminScope('sessions:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      // #472: an admin kill-switch that only sets revokedAt leaves every
      // outstanding refresh token live, so the user (or whoever captured one)
      // can mint new access tokens after the admin has revoked them. revokeSession()
      // clears the refresh material as part of the revoke.
      const sessions = await prisma.session.findMany({
        where: { userId: req.params.id, revokedAt: null },
        select: { id: true, deviceType: true, approxLocation: true },
      })

      await Promise.all(
        sessions.map((session) =>
          revokeSession(session.id, 'admin', {
            userId: req.params.id,
            deviceType: session.deviceType,
            approxLocation: session.approxLocation,
          })
        )
      )

      const audited = await auditLog(
        req,
        res,
        'REVOKE_ALL_USER_SESSIONS',
        'success',
        {
          userId: req.params.id,
          count: sessions.length,
          reason: req.body?.reason ?? 'admin_action',
        }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.status(200).json({
        success: true,
        data: { revokedCount: sessions.length },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'REVOKE_ALL_USER_SESSIONS', 'failure', {
        error: message,
      })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * GET /api/admin/agent/decisions — unrestricted, admin-scoped decision listing (#343)
 *
 * Unrestricted visibility for support/audit: no affectedUserIds filter. Paginated
 * and filterable by outcome / fromProtocol / date range. Always audit-logged.
 */
router.get(
  '/agent/decisions',
  requireAdminScope('agent:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const outcome = req.query.outcome as string | undefined
      const fromProtocol = req.query.fromProtocol as string | undefined
      const from = req.query.from as string | undefined
      const to = req.query.to as string | undefined
      const correlationId = req.query.correlationId as string | undefined
      const batchKey = req.query.batchKey as string | undefined
      const page = parsePageParam(req.query.page)
      const { limit } = parseLimitOffsetParams(req.query, {
        defaultLimit: 10,
        maxLimit: 50,
      })
      const skip = (page - 1) * limit

      const where: any = {}
      if (outcome) where.outcome = outcome
      if (fromProtocol) where.fromProtocol = fromProtocol
      if (correlationId) where.correlationId = correlationId
      if (batchKey) where.batchKey = batchKey
      if (from || to) {
        where.createdAt = {}
        if (from) where.createdAt.gte = new Date(from)
        if (to) where.createdAt.lte = new Date(to)
      }

      const [total, rows] = await Promise.all([
        prisma.rebalanceDecision.count({ where }),
        prisma.rebalanceDecision.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
      ])

      const toNum = (v: unknown): number | null => {
        if (v === null || v === undefined) return null
        if (typeof v === 'object' && v !== null && 'toNumber' in (v as any)) {
          try {
            return (v as any).toNumber()
          } catch {
            return Number(v as any)
          }
        }
        const n = Number(v)
        return Number.isFinite(n) ? n : null
      }

      // Outbox join for deep-link → failure context
      const outboxIds = rows
        .map((r: any) => r.outboxOpId)
        .filter(Boolean) as string[]
      let statusByOpId = new Map<string, string>()
      if (outboxIds.length > 0) {
        const ops = await prisma.outboxOp.findMany({
          where: { id: { in: outboxIds } },
          select: { id: true, status: true },
        })
        statusByOpId = new Map(ops.map((o: any) => [o.id, o.status]))
      }

      const decisions = rows.map((row: any) => ({
        id: row.id,
        correlationId: row.correlationId,
        batchKey: row.batchKey,
        fromProtocol: row.fromProtocol,
        toProtocol: row.toProtocol ?? null,
        outcome: row.outcome,
        blockedReason: row.blockedReason ?? null,
        strategyName: row.strategyName ?? null,
        strategyIsFollowed: row.strategyIsFollowed,
        followedStrategyId: row.followedStrategyId ?? null,
        thresholds: row.thresholds,
        currentApy: toNum(row.currentApy),
        chosenApy: toNum(row.chosenApy),
        rawImprovement: toNum(row.rawImprovement),
        estCostPercent: toNum(row.estCostPercent),
        netImprovement: toNum(row.netImprovement),
        candidates: row.candidates ?? [],
        rationale: row.rationale ?? null,
        affectedUserIds: row.affectedUserIds,
        affectedPositions: row.affectedPositions,
        outboxOpId: row.outboxOpId ?? null,
        outboxStatus: row.outboxOpId
          ? (statusByOpId.get(row.outboxOpId) ?? null)
          : null,
        heldSince: row.heldSince ? new Date(row.heldSince).toISOString() : null,
        lastEvaluatedAt: row.lastEvaluatedAt
          ? new Date(row.lastEvaluatedAt).toISOString()
          : null,
        createdAt: new Date(row.createdAt).toISOString(),
      }))

      auditLog(req, res, 'LIST_AGENT_DECISIONS', 'success', {
        total,
        page,
        limit,
        filters: { outcome, fromProtocol, from, to, correlationId, batchKey },
      })

      res.status(200).json({ page, limit, total, decisions })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'LIST_AGENT_DECISIONS', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * GET /api/v1/admin/reserves — reserve sponsorship overview (#339)
 * Admin-scoped, audit-logged.
 */
router.get(
  '/reserves',
  requireAdminScope('reserves:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const rows: any[] = await prisma.reserveSponsorship.findMany({
        where: { status: 'ACTIVE' },
      })
      const outstanding = rows.reduce(
        (sum: number, r: any) => sum + Number(r.xlmReserved),
        0
      )

      // per-sponsor balances (best-effort)
      const bySponsor = new Map<string, { count: number; reserved: number }>()
      for (const r of rows) {
        const cur = bySponsor.get(r.sponsorAccount) ?? { count: 0, reserved: 0 }
        cur.count++
        cur.reserved += Number(r.xlmReserved)
        bySponsor.set(r.sponsorAccount, cur)
      }

      const perSponsor: Array<{
        sponsorAccount: string
        activeCount: number
        reservedXlm: number
        availableXlm: number | null
      }> = []
      for (const [sponsorAccount, info] of bySponsor) {
        let availableXlm: number | null = null
        try {
          const { getAccount } = await import('../stellar/client')
          const acct: any = await getAccount(sponsorAccount).catch(() => null)
          if (acct && acct.balances) {
            const native = acct.balances.find(
              (b: any) => b.asset_type === 'native'
            )
            const bal = native ? parseFloat(native.balance) : 0
            const liab = native?.selling_liabilities
              ? parseFloat(native.selling_liabilities)
              : 0
            availableXlm = bal - liab
          }
        } catch (err) {
          logger.debug('Failed to fetch sponsor account for reserve dashboard', { err })
        }
        perSponsor.push({
          sponsorAccount,
          activeCount: info.count,
          reservedXlm: info.reserved,
          availableXlm,
        })
      }

      // drift is computed by reconciliation job; expose last known drift gauge
      // For endpoint we recompute quickly: out-of-sync where ledger says gone
      // For MVP return counts only, detailed drift is in job logs/alerts

      auditLog(req, res, 'LIST_RESERVES', 'success', {
        outstanding,
        sponsors: perSponsor.length,
      })

      res.status(200).json({
        success: true,
        data: {
          outstandingXlm: outstanding,
          perSponsor,
          totalActive: rows.length,
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'LIST_RESERVES', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

// ── Agent circuit breaker (#345) ─────────────────────────────────────────────

/**
 * GET /api/v1/admin/agent/breakers
 * List every circuit breaker (GLOBAL / PROTOCOL / USER) with current state.
 */
router.get(
  '/agent/breakers',
  requireAdminScope('agent:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const breakers = await listBreakers()
      auditLog(req, res, 'LIST_AGENT_BREAKERS', 'success', {
        count: breakers.length,
      })
      res.status(200).json({ success: true, data: breakers })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'LIST_AGENT_BREAKERS', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/v1/admin/agent/breakers
 * Manually trip (open) a breaker: { scope, scopeKey?, reason }.
 * GLOBAL has no scopeKey; PROTOCOL/USER require one.
 */
router.post(
  '/agent/breakers',
  requireAdminScope('agent:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { scope, scopeKey, reason } = req.body ?? {}

      if (!['GLOBAL', 'PROTOCOL', 'USER'].includes(scope)) {
        auditLog(req, res, 'TRIP_AGENT_BREAKER', 'failure', {
          error: 'invalid_scope',
        })
        res.status(400).json({
          success: false,
          error: 'scope must be GLOBAL, PROTOCOL or USER',
        })
        return
      }

      if (scope !== 'GLOBAL') {
        if (typeof scopeKey !== 'string' || scopeKey.trim() === '') {
          auditLog(req, res, 'TRIP_AGENT_BREAKER', 'failure', {
            error: 'missing_scope_key',
          })
          res.status(400).json({
            success: false,
            error: 'scopeKey is required for PROTOCOL and USER trips',
          })
          return
        }
      }

      if (typeof reason !== 'string' || reason.trim() === '') {
        auditLog(req, res, 'TRIP_AGENT_BREAKER', 'failure', {
          error: 'missing_reason',
        })
        res.status(400).json({ success: false, error: 'reason is required' })
        return
      }

      const adminIdentity = `${adminAuth.name} (${adminAuth.role})`
      const scopeKeyValue = scope === 'GLOBAL' ? '' : scopeKey.trim()
      const result = await manualTripBreaker(
        scope,
        scopeKeyValue,
        reason.trim(),
        adminIdentity
      )

      auditLog(req, res, 'TRIP_AGENT_BREAKER', 'success', {
        scope,
        scopeKey: scopeKeyValue,
        breakerId: result.id,
      })
      res.status(200).json({ success: true, data: result })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'TRIP_AGENT_BREAKER', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/v1/admin/agent/breakers/:id/reset
 * Manually close (reset) a breaker: { reason }.
 */
router.post(
  '/agent/breakers/:id/reset',
  requireAdminScope('agent:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { reason } = req.body ?? {}

      if (typeof reason !== 'string' || reason.trim() === '') {
        auditLog(req, res, 'RESET_AGENT_BREAKER', 'failure', {
          error: 'missing_reason',
        })
        res.status(400).json({ success: false, error: 'reason is required' })
        return
      }

      const adminIdentity = `${adminAuth.name} (${adminAuth.role})`
      const result = await manualResetBreaker(
        req.params.id,
        reason.trim(),
        adminIdentity
      )

      if (!result) {
        auditLog(req, res, 'RESET_AGENT_BREAKER', 'failure', {
          error: 'not_found',
          id: req.params.id,
        })
        res.status(404).json({ success: false, error: 'Breaker not found' })
        return
      }

      auditLog(req, res, 'RESET_AGENT_BREAKER', 'success', {
        breakerId: result.id,
      })
      res.status(200).json({ success: true, data: result })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'RESET_AGENT_BREAKER', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/treasury/emergency-sweep
 * Always full multisig threshold — never reads requiresApprovalAbove.
 * Required scope: treasury:write
 */
router.post(
  '/treasury/emergency-sweep',
  requireAdminScope('treasury:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }

    // #915: require an Idempotency-Key so a double-click or client retry can
    // never enqueue a second CRITICAL on-chain sweep.
    const idemKey = emergencySweepIdempotencyKeySchema.safeParse(
      req.get('Idempotency-Key')
    )
    if (!idemKey.success) {
      return res.status(400).json({
        success: false,
        error:
          req.get('Idempotency-Key') === undefined
            ? 'Idempotency-Key header is required'
            : (idemKey.error.issues[0]?.message ?? 'Invalid Idempotency-Key'),
      })
    }

    const parsed = emergencySweepBodySchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid emergency sweep request',
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      })
    }

    const { fromTier, toTier, asset, assetIssuer, amount, reason } = parsed.data
    try {
      const { executeEmergencySweep } = await import('../jobs/treasurySweep')
      const result = await executeEmergencySweep(
        fromTier,
        toTier,
        asset,
        amount,
        adminAuth.name,
        reason,
        assetIssuer,
        { idempotencyKey: idemKey.data }
      )
      await auditLog(req, res, 'TREASURY_EMERGENCY_SWEEP', 'success', {
        fromTier,
        toTier,
        asset,
        assetIssuer,
        amount,
        reason,
        sweepId: result.sweepId,
        outboxOpId: result.outboxOpId,
        duplicate: result.duplicate,
      })
      return res.status(result.duplicate ? 200 : 201).json({
        success: true,
        data: {
          status: 'submitted',
          sweepId: result.sweepId,
          outboxOpId: result.outboxOpId,
          duplicate: result.duplicate,
        },
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      await auditLog(req, res, 'TREASURY_EMERGENCY_SWEEP', 'failure', {
        fromTier,
        toTier,
        asset,
        amount,
        error: message,
      })
      const status =
        error instanceof Error &&
        error.name === 'EmergencySweepIdempotencyConflictError'
          ? 409
          : 400
      return res.status(status).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/treasury/policies
 * Creates a new (versioned) sweep policy for a tier pair. Required scope: treasury:write
 */
router.post(
  '/treasury/policies',
  requireAdminScope('treasury:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { createPolicyVersion } = await import('../treasury/policy')
      const policy = await createPolicyVersion(req.body, adminAuth.name)
      auditLog(req, res, 'TREASURY_POLICY_CREATE', 'success', {
        fromTier: req.body.fromTier,
        toTier: req.body.toTier,
        version: policy.version,
      })
      res.status(201).json({
        success: true,
        data: policy,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'TREASURY_POLICY_CREATE', 'failure', {
        error: message,
      })
      res.status(400).json({ success: false, error: message })
    }
  }
)

/**
 * GET /api/admin/treasury/policies
 * Lists active sweep policies. Required scope: treasury:read
 */
router.get(
  '/treasury/policies',
  requireAdminScope('treasury:read'),
  async (_req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const policies = await db.treasurySweepPolicy.findMany({
        where: { isActive: true },
      })
      res.status(200).json({
        success: true,
        data: policies,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/treasury/sweep/preview
 * Dry run: what would move under the current policies. Writes nothing and
 * sends nothing to the chain. Required scope: treasury:read
 */
router.post(
  '/treasury/sweep/preview',
  requireAdminScope('treasury:read'),
  async (req: Request, res: Response) => {
    if (!getAdminAuth(res)) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { previewTreasurySweep } = await import('../jobs/treasurySweep')
      const preview = await previewTreasurySweep()
      auditLog(req, res, 'TREASURY_SWEEP_PREVIEW', 'success', {
        plans: preview.plans.length,
      })
      res.status(200).json({
        success: true,
        data: preview,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'TREASURY_SWEEP_PREVIEW', 'failure', {
        error: message,
      })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/treasury/policies/:id/enable
 * Turns sweeps on for a policy. Body: { "confirmation": "SWEEP" }.
 * Required scope: treasury:write
 */
router.post(
  '/treasury/policies/:id/enable',
  requireAdminScope('treasury:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { enablePolicy } = await import('../treasury/policy')
      const policy = await enablePolicy(
        req.params.id,
        req.body?.confirmation,
        adminAuth.name
      )
      const audited = await auditLog(
        req,
        res,
        'TREASURY_POLICY_ENABLE',
        'success',
        {
          policyId: policy.id,
          fromTier: policy.fromTier,
          toTier: policy.toTier,
          version: policy.version,
        }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }
      res.status(200).json({
        success: true,
        data: policy,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'TREASURY_POLICY_ENABLE', 'failure', {
        policyId: req.params.id,
        error: message,
      })
      res.status(400).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/treasury/signer-rotations
 * Initiates a signer rotation into DUAL_ACTIVE. Required scope: treasury:write
 */
router.post(
  '/treasury/signer-rotations',
  requireAdminScope('treasury:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { treasuryAccountId, oldSignerKey, newSignerKey } = req.body
      const { initiateRotation } = await import('../treasury/signerRotation')
      const rotation = await initiateRotation(
        treasuryAccountId,
        oldSignerKey,
        newSignerKey,
        adminAuth.name
      )
      const audited = await auditLog(
        req,
        res,
        'TREASURY_SIGNER_ROTATION_INITIATE',
        'success',
        { rotationId: rotation.id, treasuryAccountId }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }
      res.status(201).json({
        success: true,
        data: rotation,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'TREASURY_SIGNER_ROTATION_INITIATE', 'failure', {
        error: message,
      })
      res.status(400).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/admin/treasury/signer-rotations/:id/finalize
 * Finalizes a DUAL_ACTIVE rotation. Required scope: treasury:write
 */
router.post(
  '/treasury/signer-rotations/:id/finalize',
  requireAdminScope('treasury:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { finalizeRotation } = await import('../treasury/signerRotation')
      const rotation = await finalizeRotation(req.params.id, adminAuth.name)
      const audited = await auditLog(
        req,
        res,
        'TREASURY_SIGNER_ROTATION_FINALIZE',
        'success',
        { rotationId: req.params.id }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }
      res.status(200).json({
        success: true,
        data: rotation,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'TREASURY_SIGNER_ROTATION_FINALIZE', 'failure', {
        rotationId: req.params.id,
        error: message,
      })
      res.status(400).json({ success: false, error: message })
    }
  }
)

// ── Telegram & WhatsApp Message Delivery Management & Recovery (#493) ─────

/**
 * GET /api/admin/messages
 * List tracked message deliveries with optional filtering. Required scope: messages:read
 */
router.get(
  '/messages',
  requireAdminScope('messages:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { channel, status, recipient, userId, category } = req.query
      const { limit, offset } = parseLimitOffsetParams(req.query)

      const result = await messageDeliveryService.listMessages({
        channel: channel as any,
        status: status as any,
        recipient: recipient as string | undefined,
        userId: userId as string | undefined,
        category: category as string | undefined,
        limit,
        offset,
      })

      auditLog(req, res, 'MESSAGES_LIST', 'success', {
        channel,
        status,
        recipient,
        returned: result.messages.length,
        total: result.total,
      })

      res.status(200).json({
        success: true,
        data: result,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'MESSAGES_LIST', 'failure', { error: message })
      res.status(500).json({ success: false, error: 'Failed to list messages' })
    }
  }
)

/**
 * GET /api/admin/messages/stats
 * Overview queue depth and delivery statistics by channel. Required scope: messages:read
 */
router.get(
  '/messages/stats',
  requireAdminScope('messages:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const stats = await messageDeliveryService.getMessageStats()
      auditLog(req, res, 'MESSAGES_STATS', 'success')
      res.status(200).json({
        success: true,
        data: stats,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'MESSAGES_STATS', 'failure', { error: message })
      res
        .status(500)
        .json({ success: false, error: 'Failed to retrieve message stats' })
    }
  }
)

/**
 * GET /api/admin/messages/:id
 * Inspect a single message delivery record. Required scope: messages:read
 */
router.get(
  '/messages/:id',
  requireAdminScope('messages:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const msg = await messageDeliveryService.getMessage(req.params.id)
      if (!msg) {
        auditLog(req, res, 'MESSAGE_GET', 'failure', {
          id: req.params.id,
          error: 'not_found',
        })
        res.status(404).json({ success: false, error: 'Message not found' })
        return
      }

      auditLog(req, res, 'MESSAGE_GET', 'success', { id: msg.id })
      res.status(200).json({ success: true, data: msg })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'MESSAGE_GET', 'failure', { error: message })
      res
        .status(500)
        .json({ success: false, error: 'Failed to retrieve message' })
    }
  }
)

/**
 * POST /api/admin/messages/:id/retry
 * Safe manual recovery: force-retry a failed or dead-lettered message. Required scope: messages:write
 */
router.post(
  '/messages/:id/retry',
  requireAdminScope('messages:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const msg = await messageDeliveryService.getMessage(req.params.id)
      if (!msg) {
        auditLog(req, res, 'MESSAGE_RETRY', 'failure', {
          id: req.params.id,
          error: 'not_found',
        })
        res.status(404).json({ success: false, error: 'Message not found' })
        return
      }

      const retried = await messageDeliveryService.retryMessage(req.params.id)
      auditLog(req, res, 'MESSAGE_RETRY', 'success', {
        id: retried.id,
        channel: retried.channel,
        status: retried.status,
      })

      res.status(200).json({
        success: true,
        data: retried,
        message: `Message ${retried.id} retry initiated; current status: ${retried.status}`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'MESSAGE_RETRY', 'failure', { error: message })
      res
        .status(500)
        .json({ success: false, error: `Failed to retry message: ${message}` })
    }
  }
)

/**
 * POST /api/admin/messages/retry-dead-letters
 * Safe manual recovery: bulk retry all dead-lettered messages. Required scope: messages:write
 */
router.post(
  '/messages/retry-dead-letters',
  requireAdminScope('messages:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { channel } = req.body ?? {}
      const result = await messageDeliveryService.retryAllDeadLetters(channel)

      auditLog(req, res, 'MESSAGE_RETRY_DEAD_LETTERS', 'success', {
        channel,
        retriedCount: result.count,
      })

      res.status(200).json({
        success: true,
        data: result,
        message: `Successfully re-enqueued ${result.count} dead-lettered messages for delivery`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'MESSAGE_RETRY_DEAD_LETTERS', 'failure', {
        error: message,
      })
      res.status(500).json({
        success: false,
        error: `Failed to retry dead-lettered messages: ${message}`,
      })
    }
  }
)

/**
 * DELETE /api/admin/messages/:id
 * Safe manual recovery: cancel an unsent or dead-lettered message. Required scope: messages:write
 */
router.delete(
  '/messages/:id',
  requireAdminScope('messages:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const msg = await messageDeliveryService.getMessage(req.params.id)
      if (!msg) {
        auditLog(req, res, 'MESSAGE_CANCEL', 'failure', {
          id: req.params.id,
          error: 'not_found',
        })
        res.status(404).json({ success: false, error: 'Message not found' })
        return
      }

      const cancelled = await messageDeliveryService.cancelMessage(
        req.params.id
      )
      auditLog(req, res, 'MESSAGE_CANCEL', 'success', {
        id: cancelled.id,
        status: cancelled.status,
      })

      res.status(200).json({
        success: true,
        data: cancelled,
        message: `Message ${cancelled.id} cancelled successfully`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'MESSAGE_CANCEL', 'failure', { error: message })
      res
        .status(500)
        .json({ success: false, error: `Failed to cancel message: ${message}` })
    }
  }
)

// ── Privacy Erasure Routes (#489) ───────────────────────────────────────────

/**
 * GET /api/admin/erasure/requests
 * List all erasure requests with optional status filter.
 * Required scope: read
 */
router.get(
  '/erasure/requests',
  requireAdminScope('read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { status } = req.query
      const { limit, offset } = parseLimitOffsetParams(req.query)
      const result = await listErasureRequests({
        status: status as any,
        limit,
        offset,
      })

      res.json({
        success: true,
        data: result,
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to list erasure requests', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to list erasure requests',
      })
    }
  }
)

/**
 * POST /api/admin/erasure/requests
 * Create a new erasure request for a user.
 * Required scope: write
 *
 * Body: { userId: string, reason: string }
 */
router.post(
  '/erasure/requests',
  erasureRateLimiter,
  requireAdminScope('write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { userId, reason } = req.body
      const adminAuth = res.locals.adminAuth

      if (!userId || !reason) {
        return res.status(400).json({
          success: false,
          error: 'userId and reason are required',
        })
      }

      const request = await createErasureRequest(userId, adminAuth.name, reason)

      const audited = await auditLog(
        req,
        res,
        'CREATE_ERASURE_REQUEST',
        'success',
        { requestId: request.id, userId }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.status(201).json({
        success: true,
        data: request,
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to create erasure request', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'CREATE_ERASURE_REQUEST', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error:
          error instanceof Error ? error.message : 'Failed to create request',
      })
    }
  }
)

/**
 * POST /api/admin/erasure/requests/:id/approve
 * Approve an erasure request.
 * Required scope: super
 */
router.post(
  '/erasure/requests/:id/approve',
  erasureRateLimiter,
  requireAdminScope('super'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { id } = req.params

      const request = await approveErasureRequest(id, adminAuth.name)

      const audited = await auditLog(
        req,
        res,
        'APPROVE_ERASURE_REQUEST',
        'success',
        { requestId: id }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.json({
        success: true,
        data: request,
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to approve erasure request', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'APPROVE_ERASURE_REQUEST', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res
        .status(error instanceof ErasureGuardError ? error.httpStatus : 500)
        .json({
          success: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to approve request',
        })
    }
  }
)

/**
 * POST /api/admin/erasure/requests/:id/reject
 * Reject an erasure request.
 * Required scope: super
 *
 * Body: { rejectionReason: string }
 */
router.post(
  '/erasure/requests/:id/reject',
  erasureRateLimiter,
  requireAdminScope('super'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { id } = req.params
      const { rejectionReason } = req.body
      const adminAuth = res.locals.adminAuth

      if (!rejectionReason) {
        return res.status(400).json({
          success: false,
          error: 'rejectionReason is required',
        })
      }

      const request = await rejectErasureRequest(
        id,
        adminAuth.name,
        rejectionReason
      )

      const audited = await auditLog(
        req,
        res,
        'REJECT_ERASURE_REQUEST',
        'success',
        { requestId: id }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.json({
        success: true,
        data: request,
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to reject erasure request', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'REJECT_ERASURE_REQUEST', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error:
          error instanceof Error ? error.message : 'Failed to reject request',
      })
    }
  }
)

/**
 * POST /api/admin/erasure/requests/:id/execute
 * Execute an approved erasure request. THIS IS IRREVERSIBLE.
 * Required scope: super
 *
 * Guardrails:
 * - Without `confirm` in the body this is a dry run: it returns the preview and
 *   the exact phrase required, and changes nothing.
 * - With `confirm: "DELETE <userId>"` the erasure runs, provided the caller is
 *   a different admin than the approver (dual control).
 * - The user's sessions are revoked before any data is deleted.
 *
 * Body: { confirm?: string }
 */
router.post(
  '/erasure/requests/:id/execute',
  erasureRateLimiter,
  requireAdminScope('super'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { id } = req.params
      const confirm =
        typeof req.body?.confirm === 'string' ? req.body.confirm : undefined

      if (confirm === undefined) {
        const dryRun = await previewErasureRequest(id)
        return res.json({
          success: true,
          dryRun: true,
          data: dryRun,
          timestamp: new Date().toISOString(),
        })
      }

      const summary = await executeErasure(id, adminAuth.name, confirm)

      const audited = await auditLog(req, res, 'EXECUTE_ERASURE', 'success', {
        requestId: id,
        summary,
      })
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.json({
        success: true,
        dryRun: false,
        data: summary,
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to execute erasure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'EXECUTE_ERASURE', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res
        .status(error instanceof ErasureGuardError ? error.httpStatus : 500)
        .json({
          success: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to execute erasure',
        })
    }
  }
)

/**
 * GET /api/admin/erasure/preview/:userId
 * Preview what would be deleted for a user.
 * Required scope: read
 */
router.get(
  '/erasure/preview/:userId',
  erasureRateLimiter,
  requireAdminScope('read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { userId } = req.params

      const preview = await previewErasure(userId)

      res.json({
        success: true,
        data: preview,
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to preview erasure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to preview erasure',
      })
    }
  }
)

// ── Referral Fraud Review Routes (#490) ─────────────────────────────────────

import {
  listConversionsForReview,
  approveReferralConversion,
  rejectReferralConversion,
} from '../referral/service'

/**
 * GET /api/admin/referrals/review
 * List referral conversions flagged for manual review.
 * Required scope: referrals:read
 */
router.get(
  '/referrals/review',
  requireAdminScope('referrals:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const conversions = await listConversionsForReview()

      res.json({
        success: true,
        data: conversions,
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to list referral reviews', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error: 'Failed to list referral reviews',
      })
    }
  }
)

/**
 * POST /api/admin/referrals/review/:id/approve
 * Approve a referral conversion after manual review.
 * Required scope: referrals:write
 */
router.post(
  '/referrals/review/:id/approve',
  requireAdminScope('referrals:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { id } = req.params

      await approveReferralConversion(id, adminAuth.name)

      auditLog(req, res, 'APPROVE_REFERRAL', 'success', { conversionId: id })

      res.json({
        success: true,
        message: 'Referral conversion approved',
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to approve referral conversion', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'APPROVE_REFERRAL', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error:
          error instanceof Error ? error.message : 'Failed to approve referral',
      })
    }
  }
)

/**
 * POST /api/admin/referrals/review/:id/reject
 * Reject a referral conversion after manual review.
 * Required scope: referrals:write
 *
 * Body: { rejectionReason: string }
 */
router.post(
  '/referrals/review/:id/reject',
  requireAdminScope('referrals:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { id } = req.params
      const { rejectionReason } = req.body

      if (!rejectionReason) {
        return res.status(400).json({
          success: false,
          error: 'rejectionReason is required',
        })
      }

      await rejectReferralConversion(id, adminAuth.name, rejectionReason)

      auditLog(req, res, 'REJECT_REFERRAL', 'success', {
        conversionId: id,
        reason: rejectionReason,
      })

      res.json({
        success: true,
        message: 'Referral conversion rejected',
        timestamp: new Date().toISOString(),
      })
    } catch (error: any) {
      logger.error('[Admin] Failed to reject referral conversion', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      auditLog(req, res, 'REJECT_REFERRAL', 'failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      res.status(500).json({
        success: false,
        error:
          error instanceof Error ? error.message : 'Failed to reject referral',
      })
    }
  }
)

// ── Feature Flag Operational & Rollback Routes (#494) ────────────────────────

/**
 * GET /api/v1/admin/feature-flags
 * List all feature flags and their evaluation status for the current environment.
 */
router.get(
  '/feature-flags',
  requireAdminScope('flags:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const env = getCurrentEnvironment()
      const entityId =
        typeof req.query.entityId === 'string' ? req.query.entityId : undefined
      const flags = featureFlagManager.getAllFlags(
        entityId ? { entityId } : undefined
      )
      res.status(200).json({
        success: true,
        data: {
          environment: env,
          flags,
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * GET /api/v1/admin/feature-flags/history
 * List emergency rollback and configuration change history.
 */
router.get(
  '/feature-flags/history',
  requireAdminScope('flags:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const history = featureFlagManager.getRollbackHistory()
      res.status(200).json({
        success: true,
        data: history,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/v1/admin/feature-flags/emergency-disable-all
 * Platform-wide emergency kill switch to activate maintenance mode and disable flags.
 */
router.post(
  '/feature-flags/emergency-disable-all',
  requireAdminScope('flags:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { reason } = req.body ?? {}
      if (typeof reason !== 'string' || reason.trim() === '') {
        auditLog(req, res, 'EMERGENCY_DISABLE_ALL_FEATURE_FLAGS', 'failure', {
          error: 'missing_reason',
        })
        res.status(400).json({ success: false, error: 'reason is required' })
        return
      }

      const adminIdentity = res.locals.adminAuth
        ? `${res.locals.adminAuth.name} (${res.locals.adminAuth.role})`
        : 'unknown'

      featureFlagManager.emergencyDisableAll(reason.trim(), adminIdentity)
      const audited = await auditLog(
        req,
        res,
        'EMERGENCY_DISABLE_ALL_FEATURE_FLAGS',
        'success',
        { reason: reason.trim() }
      )
      if (!audited) {
        return res.status(500).json({
          success: false,
          error: 'Failed to persist admin audit log',
        })
      }

      res.status(200).json({
        success: true,
        message:
          'Platform-wide emergency kill switch activated; all flags disabled',
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'EMERGENCY_DISABLE_ALL_FEATURE_FLAGS', 'failure', {
        error: message,
      })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * GET /api/v1/admin/feature-flags/:key
 * Retrieve specific feature flag details and evaluation.
 */
router.get(
  '/feature-flags/:key',
  requireAdminScope('flags:read'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { key } = req.params
      const flag = featureFlagManager.getFlag(key)
      if (!flag) {
        res
          .status(404)
          .json({ success: false, error: `Feature flag "${key}" not found` })
        return
      }

      const entityId =
        typeof req.query.entityId === 'string' ? req.query.entityId : undefined
      const currentEvaluation = featureFlagManager.evaluate(
        key,
        entityId ? { entityId } : undefined
      )

      res.status(200).json({
        success: true,
        data: {
          ...flag,
          currentEvaluation,
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * PUT /api/v1/admin/feature-flags/:key
 * Update runtime override for a feature flag.
 */
router.put(
  '/feature-flags/:key',
  requireAdminScope('flags:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { key } = req.params
      const flag = featureFlagManager.getFlag(key)
      if (!flag) {
        auditLog(req, res, 'UPDATE_FEATURE_FLAG', 'failure', {
          error: 'not_found',
          key,
        })
        res
          .status(404)
          .json({ success: false, error: `Feature flag "${key}" not found` })
        return
      }

      const { enabled, rolloutPercentage, allowlist, blocklist, killSwitch } =
        req.body ?? {}

      if (enabled !== undefined && typeof enabled !== 'boolean') {
        res
          .status(400)
          .json({ success: false, error: 'enabled must be a boolean' })
        return
      }

      if (
        rolloutPercentage !== undefined &&
        (typeof rolloutPercentage !== 'number' ||
          rolloutPercentage < 0 ||
          rolloutPercentage > 100)
      ) {
        res.status(400).json({
          success: false,
          error: 'rolloutPercentage must be a number between 0 and 100',
        })
        return
      }

      if (allowlist !== undefined && !Array.isArray(allowlist)) {
        res.status(400).json({
          success: false,
          error: 'allowlist must be an array of strings',
        })
        return
      }

      if (blocklist !== undefined && !Array.isArray(blocklist)) {
        res.status(400).json({
          success: false,
          error: 'blocklist must be an array of strings',
        })
        return
      }

      if (killSwitch !== undefined && typeof killSwitch !== 'boolean') {
        res
          .status(400)
          .json({ success: false, error: 'killSwitch must be a boolean' })
        return
      }

      const adminIdentity = res.locals.adminAuth
        ? `${res.locals.adminAuth.name} (${res.locals.adminAuth.role})`
        : 'unknown'

      featureFlagManager.setOverride(
        key,
        {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(rolloutPercentage !== undefined ? { rolloutPercentage } : {}),
          ...(allowlist !== undefined ? { allowlist } : {}),
          ...(blocklist !== undefined ? { blocklist } : {}),
          ...(killSwitch !== undefined ? { killSwitch } : {}),
        },
        adminIdentity
      )

      auditLog(req, res, 'UPDATE_FEATURE_FLAG', 'success', {
        key,
        override: req.body,
      })

      res.status(200).json({
        success: true,
        data: featureFlagManager.evaluate(key),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'UPDATE_FEATURE_FLAG', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/v1/admin/feature-flags/:key/staged-rollout
 * Advance or adjust staged rollout percentage (0-100).
 */
router.post(
  '/feature-flags/:key/staged-rollout',
  requireAdminScope('flags:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { key } = req.params
      const flag = featureFlagManager.getFlag(key)
      if (!flag) {
        auditLog(req, res, 'STAGED_ROLLOUT_FEATURE_FLAG', 'failure', {
          error: 'not_found',
          key,
        })
        res
          .status(404)
          .json({ success: false, error: `Feature flag "${key}" not found` })
        return
      }

      const { percentage } = req.body ?? {}
      if (
        typeof percentage !== 'number' ||
        percentage < 0 ||
        percentage > 100
      ) {
        auditLog(req, res, 'STAGED_ROLLOUT_FEATURE_FLAG', 'failure', {
          error: 'invalid_percentage',
          percentage,
        })
        res.status(400).json({
          success: false,
          error: 'percentage must be a number between 0 and 100',
        })
        return
      }

      const adminIdentity = res.locals.adminAuth
        ? `${res.locals.adminAuth.name} (${res.locals.adminAuth.role})`
        : 'unknown'

      featureFlagManager.stagedRollout(key, percentage, adminIdentity)
      auditLog(req, res, 'STAGED_ROLLOUT_FEATURE_FLAG', 'success', {
        key,
        percentage,
      })

      res.status(200).json({
        success: true,
        data: featureFlagManager.evaluate(key),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'STAGED_ROLLOUT_FEATURE_FLAG', 'failure', {
        error: message,
      })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/v1/admin/feature-flags/:key/rollback
 * Fast emergency rollback for a specific feature flag.
 */
router.post(
  '/feature-flags/:key/rollback',
  requireAdminScope('flags:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { key } = req.params
      const flag = featureFlagManager.getFlag(key)
      if (!flag) {
        auditLog(req, res, 'ROLLBACK_FEATURE_FLAG', 'failure', {
          error: 'not_found',
          key,
        })
        res
          .status(404)
          .json({ success: false, error: `Feature flag "${key}" not found` })
        return
      }

      const { reason } = req.body ?? {}
      if (typeof reason !== 'string' || reason.trim() === '') {
        auditLog(req, res, 'ROLLBACK_FEATURE_FLAG', 'failure', {
          error: 'missing_reason',
        })
        res.status(400).json({ success: false, error: 'reason is required' })
        return
      }

      const adminIdentity = res.locals.adminAuth
        ? `${res.locals.adminAuth.name} (${res.locals.adminAuth.role})`
        : 'unknown'

      const rollbackEvent = featureFlagManager.rollback(
        key,
        reason.trim(),
        adminIdentity
      )

      auditLog(req, res, 'ROLLBACK_FEATURE_FLAG', 'success', {
        key,
        reason: reason.trim(),
        rollbackEvent,
      })

      res.status(200).json({
        success: true,
        data: rollbackEvent,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'ROLLBACK_FEATURE_FLAG', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

/**
 * POST /api/v1/admin/feature-flags/:key/reset
 * Reset a feature flag back to its default environment configuration.
 */
router.post(
  '/feature-flags/:key/reset',
  requireAdminScope('flags:write'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res
        .status(401)
        .json({ success: false, error: 'Admin authentication required' })
    }
    try {
      const { key } = req.params
      const flag = featureFlagManager.getFlag(key)
      if (!flag) {
        auditLog(req, res, 'RESET_FEATURE_FLAG', 'failure', {
          error: 'not_found',
          key,
        })
        res
          .status(404)
          .json({ success: false, error: `Feature flag "${key}" not found` })
        return
      }

      const adminIdentity = res.locals.adminAuth
        ? `${res.locals.adminAuth.name} (${res.locals.adminAuth.role})`
        : 'unknown'

      featureFlagManager.reset(key, adminIdentity)
      auditLog(req, res, 'RESET_FEATURE_FLAG', 'success', { key })

      res.status(200).json({
        success: true,
        data: featureFlagManager.evaluate(key),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      auditLog(req, res, 'RESET_FEATURE_FLAG', 'failure', { error: message })
      res.status(500).json({ success: false, error: message })
    }
  }
)

// -- Admin Impersonation (#548, #762) ------------------------------------------

router.post(
  '/impersonation',
  requireAdminScope('admin:impersonate'),
  async (req: Request, res: Response) => {
    const adminAuth = getAdminAuth(res)
    if (!adminAuth) {
      return res.status(401).json({ error: 'Unauthorized' })
    }
    const { targetUserId, reason } = req.body ?? {}
    if (!targetUserId || typeof targetUserId !== 'string') {
      return res.status(400).json({ error: 'targetUserId is required' })
    }

    const result = await startImpersonation(
      adminAuth.id,
      adminAuth.name,
      targetUserId,
      {
        ipAddress: req.ip,
        reason: typeof reason === 'string' ? reason : undefined,
        userAgent: req.get('user-agent'),
      }
    )

    if (!result.success) {
      const status = result.error === 'Target user not found' ? 404 : 400
      return res.status(status).json({ error: result.error })
    }

    return res.status(200).json({
      success: true,
      token: result.token,
      sessionId: result.sessionId,
    })
  }
)

const handleEndImpersonation = async (req: Request, res: Response) => {
  const adminAuth = getAdminAuth(res)
  if (!adminAuth) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  const sessionId =
    req.params.sessionId ||
    req.body?.sessionId ||
    (req.query?.sessionId as string)
  if (!sessionId || typeof sessionId !== 'string') {
    return res.status(400).json({ error: 'sessionId is required' })
  }

  const result = await endImpersonation(sessionId, {
    adminId: adminAuth.id,
    ipAddress: req.ip,
  })

  if (!result.success) {
    return res.status(400).json({ error: result.error })
  }

  return res.status(200).json({ success: true, status: 'revoked' })
}

router.delete(
  '/impersonation',
  requireAdminScope('admin:impersonate'),
  handleEndImpersonation
)
router.delete(
  '/impersonation/:sessionId',
  requireAdminScope('admin:impersonate'),
  handleEndImpersonation
)

export default router
