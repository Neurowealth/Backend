import { logger, logBackgroundJob } from '../utils/logger'
import {
  generateCorrelationId,
  runWithCorrelationIdAsync,
} from '../utils/correlation'
import { recordJobSuccess, recordJobFailure } from '../utils/job-metrics'
import { recordBackgroundJob } from '../utils/metrics'
import { cleanupExpiredMessagingState } from '../messaging/userStateStore'
import { scheduleResilientJob } from './resilientScheduler'

const JOB_NAME = 'messaging_state_cleanup'

function cleanupIntervalMs(): number {
  const raw = Number(process.env.MESSAGING_STATE_CLEANUP_INTERVAL_MS)
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 5 * 60_000
}

/**
 * Purge expired Telegram link codes and clear expired WhatsApp OTPs.
 * Both operations are idempotent and safe to run from any replica.
 */
export async function runMessagingStateCleanup(
  now = new Date()
): Promise<void> {
  const correlationId = generateCorrelationId()
  return runWithCorrelationIdAsync(correlationId, async () => {
    const start = Date.now()
    try {
      const result = await cleanupExpiredMessagingState(now)
      const durationMs = Date.now() - start
      const duration = durationMs / 1000

      logBackgroundJob(JOB_NAME, 'success', duration, correlationId, result)
      recordBackgroundJob(JOB_NAME, 'success', duration)
      recordJobSuccess(JOB_NAME, durationMs)
    } catch (error) {
      const durationMs = Date.now() - start
      const duration = durationMs / 1000
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error'

      logBackgroundJob(JOB_NAME, 'failed', duration, correlationId, {
        error: errorMessage,
      })
      recordBackgroundJob(JOB_NAME, 'failed', duration)
      recordJobFailure(JOB_NAME, durationMs, error)
      logger.error(`[${JOB_NAME}] Cleanup failed`, {
        error: errorMessage,
        correlationId,
      })
      throw error
    }
  })
}

/** Schedule periodic purging of expired messaging state. */
export function scheduleMessagingStateCleanup(): NodeJS.Timeout {
  const handle = scheduleResilientJob({
    jobName: JOB_NAME,
    task: () => runMessagingStateCleanup(),
    intervalMs: cleanupIntervalMs(),
  })
  logger.info('[MessagingStateCleanup] Cleanup job scheduled')
  return handle
}
