import { parseNumericEnv } from './numeric-env'

export interface AgentThresholdConfig {
  minimumImprovement: number
  maxGasPercent: number
}

/**
 * Parse safety-critical agent thresholds once at startup or on demand.
 *
 * The legacy REBALANCE_THRESHOLD_PERCENT name remains accepted for existing
 * deployments, while MINIMUM_APY_IMPROVEMENT_PERCENT is the canonical key.
 */
export function parseAgentThresholdConfig(): AgentThresholdConfig {
  return {
    minimumImprovement: parseNumericEnv(
      'MINIMUM_APY_IMPROVEMENT_PERCENT',
      '0.5',
      {
        aliases: ['REBALANCE_THRESHOLD_PERCENT'],
        min: 0,
        max: 100,
      }
    ),
    maxGasPercent: parseNumericEnv('MAX_GAS_PERCENT', '0.1', {
      min: 0,
      max: 100,
    }),
  }
}
