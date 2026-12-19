import type { Network } from '@prisma/client'
import type { FlagEvaluationResult } from '../config/featureFlags'

declare global {
  namespace Express {
    interface Request {
      correlationId?: string
      userId?: string
      stellarPubKey?: string
      authKind?: 'session' | 'api_key'
      authScopes?: string[]
      apiKeyId?: string
      /** Verified API key id for rate-limit bucket attribution (issue #911). */
      rateLimitApiKeyId?: string
      /** Guards against re-running rate-limit key verification for one request. */
      rateLimitApiKeyLookupDone?: boolean
      apiKeyAllowWithdrawals?: boolean
      /** Opt-out flag for content-type restriction middleware (e.g. webhooks) (#981). */
      allowUrlEncoded?: boolean
      /** Per-route body size limit override set by allowBodySizeOverride() (#981). */
      bodySizeLimitOverride?: string
      isFeatureEnabled?: (flagKey: string) => boolean
      evaluateFeatureFlag?: (flagKey: string) => FlagEvaluationResult
      auth?: {
        userId: string
        sessionId: string
        walletAddress: string
        network: Network
        actingAsUserId?: string // set by requireSubAccountPermission when parent acts on child
      }
    }

    interface Locals {
      correlationId?: string
    }
  }
}

export {}
