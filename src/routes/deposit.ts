import { Router, Request, Response } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/authenticate'
import { requireScope } from '../middleware/apiKeyAuth'
import { idempotent } from '../middleware/idempotency'
import { sensitiveRateLimiter } from '../middleware/rateLimiter'
import { validate } from '../middleware/validate'
import { processOnChainTransaction } from '../controllers/transaction-controller'
import { onChainAmountSchema } from '../validators/common-validators'

const router = Router()

// Validation schema for deposit requests. Ensures the caller provides a
// valid user ID, a positive deposit amount, and a recognized asset symbol,
// with optional protocol name and a short memo/note.
const depositSchema = z.object({
  userId: z.string().uuid(),
  amount: onChainAmountSchema,
  assetSymbol: z.string().min(1),
  protocolName: z.string().min(1).optional(),
  memo: z.string().max(280).optional(),
})

// POST / — Initiates an on-chain deposit transaction.
// Middleware chain:
//   1. requireAuth  — ensures the request is authenticated
//   2. requireScope — ensures caller has deposit:write scope
//   3. validate     — validates req.body against depositSchema before consuming idempotency keys (#876)
//   4. idempotent   — ensures retries do not trigger duplicate deposits (#483)
//   5. sensitiveRateLimiter — tight rate limit for money movement
// On success, delegates the actual transaction processing to the shared
// controller, tagging it as a 'DEPOSIT' operation.
router.post(
  '/',
  requireAuth,
  requireScope('deposit:write'),
  validate({ body: depositSchema, errorMessage: 'Validation error' }),
  idempotent({ required: true, failClosed: true, ttlSeconds: 86400 }),
  // #473 — fund movement, same reasoning as withdrawals.
  sensitiveRateLimiter,
  async (req: Request, res: Response, next) => {
    try {
      await processOnChainTransaction(req, res, 'DEPOSIT')
    } catch (error) {
      next(error)
    }
  }
)

export default router
