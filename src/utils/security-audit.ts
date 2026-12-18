import { getCorrelationId } from './correlation'
import { logger } from './logger'

export type SecurityAuditOutcome = 'success' | 'failure' | 'lockout'

export interface SecurityAuditDetails {
  [key: string]: unknown
}

/**
 * Emit a structured, secret-free security audit event.
 *
 * Callers must not pass codes, tokens, or other credentials. The current
 * request correlation ID is included when the event occurs within a request.
 */
export function emitSecurityAuditEvent(
  channel: 'whatsapp' | 'telegram',
  action: 'otp_generate' | 'otp_verify' | 'link_code_generate' | 'link_verify',
  outcome: SecurityAuditOutcome,
  details: SecurityAuditDetails = {}
): void {
  const correlationId = getCorrelationId()
  const payload = {
    event: `security.${channel}.${action}`,
    channel,
    action,
    outcome,
    ...(correlationId ? { correlationId } : {}),
    ...details,
  }

  if (outcome === 'success') {
    logger.info('[Security Audit]', payload)
  } else {
    logger.warn('[Security Audit]', payload)
  }
}
