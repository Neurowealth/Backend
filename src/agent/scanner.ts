/**
 * Scanner - Fetches real APY rates from Stellar yield protocols
 */

import { logger } from '../utils/logger'
import { YieldProtocol, ProtocolRate } from './types'
import db from '../db'
import { fetchWithRetry } from '../utils/fetchWithRetry'
import {
  effectiveApy,
  shouldUseEffectiveApy,
} from '../analytics/yieldComposition'
import {
  buildExplicitProtocolLiquiditySnapshot,
  buildStellarDexLiquiditySnapshot,
  recordLiquiditySnapshotSafely,
} from '../analytics/liquiditySnapshot'

const ASSET_SYMBOL = 'USDC'
const MINIMUM_TVL = 10000

// #993 — upstream protocol payloads are untrusted: APY/TVL/shares/fees must be
// finite numbers inside plausible domain bounds before they are ranked on.
// MAX_APY_PERCENT caps the quoted rate at 1000% — anything beyond is a broken
// feed, not a real yield.
const MAX_APY_PERCENT = 1000

/** Strict numeric parse for external fields; null on missing/malformed. */
function parseProviderNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Parse a fractional APY field (e.g. 0.05) into percent and enforce domain
 * bounds. Returns null for malformed, negative, or implausible values.
 */
function parseApyPercent(value: unknown): number | null {
  const fraction = parseProviderNumber(value)
  if (fraction === null) return null
  const percent = fraction * 100
  if (!Number.isFinite(percent) || percent < 0 || percent > MAX_APY_PERCENT) {
    return null
  }
  return percent
}

/** Parse a non-negative USD amount field; null on missing/malformed/negative. */
function parseNonNegativeAmount(value: unknown): number | null {
  const parsed = parseProviderNumber(value)
  if (parsed === null || parsed < 0) return null
  return parsed
}

// Metrics tracking
const metrics: Record<
  string,
  { duration: number; failures: number; lastFetched: number }
> = {}

function recordMetric(name: string, duration: number, failed: boolean) {
  const prev = metrics[name] || { duration: 0, failures: 0, lastFetched: 0 }
  metrics[name] = {
    duration,
    failures: failed ? prev.failures + 1 : 0,
    lastFetched: Date.now(),
  }
}

function isStale(name: string, maxAgeMs = 300000): boolean {
  const m = metrics[name]
  if (!m) return true
  return Date.now() - m.lastFetched > maxAgeMs
}

/**
 * Fetch APY from Blend protocol (real)
 */
async function fetchBlendApy(): Promise<YieldProtocol | null> {
  const start = Date.now()
  try {
    const network =
      process.env.STELLAR_NETWORK?.toLowerCase() === 'mainnet'
        ? 'https://api.blend.capital'
        : 'https://testnet-api.blend.capital'

    const poolId =
      process.env.BLEND_POOL_ID ||
      'GBUQWP3BOUZX34PISXEAMBNIZJLNCLVNX77MHAHVXHVVB4CMYAOK6BAC'

    const data = await fetchWithRetry(`${network}/api/v1/pool/${poolId}`, {
      timeout: 5000,
      retries: 3,
    })

    // Extract USDC reserve APY and TVL from response
    const reserve = data?.reserves?.find(
      (r: any) => r.asset?.code === 'USDC' || r.asset?.symbol === 'USDC'
    )

    const apyRate = parseApyPercent(reserve?.supplyApy)
    if (apyRate === null) {
      throw new Error('Could not parse Blend APY from response')
    }

    let tvl: number | undefined
    if (reserve?.totalSupply !== undefined && reserve?.totalSupply !== null) {
      const parsedTvl = parseNonNegativeAmount(reserve.totalSupply)
      if (parsedTvl === null) {
        logger.warn('Blend returned malformed totalSupply — ignoring TVL', {
          totalSupply: reserve.totalSupply,
        })
      } else {
        tvl = parsedTvl
      }
    }

    const liquiditySnapshot = buildExplicitProtocolLiquiditySnapshot(
      'Blend',
      ASSET_SYMBOL,
      reserve
    )
    if (liquiditySnapshot) {
      await recordLiquiditySnapshotSafely(liquiditySnapshot)
    }

    recordMetric('Blend', Date.now() - start, false)

    return {
      name: 'Blend',
      apy: apyRate,
      tvl,
      assetSymbol: ASSET_SYMBOL,
      lastUpdated: new Date(),
      isAvailable: true,
    }
  } catch (error) {
    recordMetric('Blend', Date.now() - start, true)
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    logger.error('Blend APY fetch failed', { error: errorMessage })
    return null
  }
}

/**
 * Fetch APY from Stellar DEX pools (real via Horizon)
 */
async function fetchStellarDexApy(): Promise<YieldProtocol | null> {
  const start = Date.now()
  try {
    const horizonUrl = process.env.HORIZON_URL || 'https://horizon.stellar.org'
    const usdcIssuer =
      process.env.USDC_ISSUER ||
      'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'

    const data = await fetchWithRetry(
      `${horizonUrl}/liquidity_pools?reserves=${ASSET_SYMBOL}:${usdcIssuer}&limit=10&order=desc`,
      { timeout: 5000, retries: 3 }
    )

    const pools = data?._embedded?.records || []
    if (pools.length === 0) throw new Error('No Stellar DEX pools found')
    const liquiditySnapshot = buildStellarDexLiquiditySnapshot(
      pools,
      `${ASSET_SYMBOL}:${usdcIssuer}`
    )
    if (liquiditySnapshot) {
      await recordLiquiditySnapshotSafely(liquiditySnapshot)
    }

    // Aggregate: weighted average fee APY by TVL
    let totalTvl = 0
    let weightedApy = 0

    for (const pool of pools) {
      // Missing shares default to 0 (contributes no weight); a present but
      // malformed value quarantines the pool. fee_bp defaults to 30 when
      // absent, matching the previous `|| '30'` fallback.
      const tvlValue = parseNonNegativeAmount(pool.total_shares ?? '0')
      const feeBp = parseNonNegativeAmount(pool.fee_bp ?? '30')
      if (tvlValue === null || feeBp === null) {
        logger.warn('Skipping malformed Stellar DEX pool', {
          poolId: pool?.id,
          totalShares: pool?.total_shares,
          feeBp: pool?.fee_bp,
        })
        continue
      }
      const feeApy = (feeBp / 10000) * 365
      totalTvl += tvlValue
      weightedApy += feeApy * tvlValue
    }

    const apyRate = totalTvl > 0 ? weightedApy / totalTvl : 0

    recordMetric('Stellar DEX', Date.now() - start, false)

    return {
      name: 'Stellar DEX',
      apy: apyRate,
      tvl: totalTvl,
      assetSymbol: ASSET_SYMBOL,
      lastUpdated: new Date(),
      isAvailable: true,
    }
  } catch (error) {
    recordMetric('Stellar DEX', Date.now() - start, true)
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    logger.error('Stellar DEX APY fetch failed', { error: errorMessage })
    return null
  }
}

/**
 * Fetch APY from Luma (real)
 */
async function fetchLumaApy(): Promise<YieldProtocol | null> {
  const start = Date.now()
  try {
    const lumaUrl = process.env.LUMA_API_URL || 'https://api.luma.finance'

    const data = await fetchWithRetry(
      `${lumaUrl}/v1/rates?asset=${ASSET_SYMBOL}`,
      { timeout: 5000, retries: 3 }
    )

    const rate = data?.rates?.find(
      (r: any) => r.asset === ASSET_SYMBOL || r.symbol === ASSET_SYMBOL
    )

    if (!rate) throw new Error('USDC rate not found in Luma response')

    const apyRate = parseApyPercent(rate.apy)
    if (apyRate === null) {
      throw new Error('Could not parse Luma APY from response')
    }

    let tvl: number | undefined
    if (rate.tvl !== undefined && rate.tvl !== null) {
      const parsedTvl = parseNonNegativeAmount(rate.tvl)
      if (parsedTvl === null) {
        logger.warn('Luma returned malformed tvl — ignoring TVL', {
          tvl: rate.tvl,
        })
      } else {
        tvl = parsedTvl
      }
    }

    const liquiditySnapshot = buildExplicitProtocolLiquiditySnapshot(
      'Luma',
      ASSET_SYMBOL,
      rate
    )
    if (liquiditySnapshot) {
      await recordLiquiditySnapshotSafely(liquiditySnapshot)
    }

    recordMetric('Luma', Date.now() - start, false)

    return {
      name: 'Luma',
      apy: apyRate,
      tvl,
      assetSymbol: ASSET_SYMBOL,
      lastUpdated: new Date(),
      isAvailable: true,
    }
  } catch (error) {
    recordMetric('Luma', Date.now() - start, true)
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    logger.error('Luma APY fetch failed', { error: errorMessage })
    return null
  }
}

/**
 * Scan all protocol APY rates
 */
export async function scanAllProtocols(): Promise<YieldProtocol[]> {
  const fetchPromises = [fetchBlendApy(), fetchStellarDexApy(), fetchLumaApy()]

  const results = await Promise.allSettled(fetchPromises)
  const protocols: YieldProtocol[] = []

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      protocols.push(result.value)
    } else if (result.status === 'rejected') {
      logger.warn('Protocol fetch promise rejected', {
        error:
          result.reason instanceof Error
            ? result.reason.message
            : 'Unknown error',
      })
    }
  }

  protocols.sort((a, b) => b.apy - a.apy)
  const filtered = protocols.filter((p) => !p.tvl || p.tvl >= MINIMUM_TVL)

  // #349 flag-gated AGENT consumption: when USE_EFFECTIVE_APY=true, the APY the
  // agent ranks by is the haircuted effective yield rather than the raw quoted
  // rate. Gate is OFF by default (byte-for-byte unchanged until the flag is set).
  // The DB keeps RAW quoted splits; only the in-memory ranking is overridden.
  const consumed = shouldUseEffectiveApy()
    ? filtered.map((p) => {
        const eff = effectiveApy({
          baseApy: p.baseApy,
          incentiveApy: p.incentiveApy,
          supplyApy: p.apy,
        })
        return eff !== null ? { ...p, apy: eff } : p
      })
    : filtered

  // Log metrics
  logger.info('Protocol scan complete', {
    protocols: filtered.length,
    topApy: consumed[0]?.apy,
    topProtocol: consumed[0]?.name,
    metrics: Object.entries(metrics).map(([name, m]) => ({
      name,
      fetchDurationMs: m.duration,
      failures: m.failures,
      stale: isStale(name),
    })),
  })

  await saveProtocolRates(consumed)
  return consumed
}

function normalizeNetwork(): string {
  const network = process.env.STELLAR_NETWORK?.toLowerCase()
  const validNetworks = ['mainnet', 'testnet', 'futurenet']
  if (!network || !validNetworks.includes(network)) {
    throw new Error(
      `Invalid STELLAR_NETWORK: "${process.env.STELLAR_NETWORK}". Must be one of: ${validNetworks.join(', ')}`
    )
  }
  return network.toUpperCase()
}

/**
 * Save protocol rates to database for historical tracking
 */
async function saveProtocolRates(protocols: YieldProtocol[]): Promise<void> {
  try {
    const networkLabel = normalizeNetwork()
    for (const protocol of protocols) {
      await db.protocolRate.create({
        data: {
          protocolName: protocol.name,
          assetSymbol: protocol.assetSymbol,
          supplyApy: protocol.apy as any,
          tvl: protocol.tvl === undefined ? undefined : (protocol.tvl as any),
          network: networkLabel as any,
          // #349: yield composition is persisted RAW as returned by the adapter —
          // the DB always holds the quoted split, never a haircuted value, so
          // the flag that gates consumption can be toggled without repopulating.
          baseApy:
            protocol.baseApy === undefined
              ? undefined
              : (protocol.baseApy as any),
          incentiveApy:
            protocol.incentiveApy === undefined
              ? undefined
              : (protocol.incentiveApy as any),
          rewardTokens:
            protocol.rewardTokens === undefined
              ? undefined
              : (protocol.rewardTokens as any),
          rawResponse: JSON.stringify({
            fetchedAt: new Date(),
            source: protocol.name,
          }),
        },
      })
    }
  } catch (error) {
    logger.error('Failed to save protocol rates', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

export async function getCurrentOnChainApy(
  protocolName: string
): Promise<number | null> {
  try {
    const latestRate = await db.protocolRate.findFirst({
      where: { protocolName, assetSymbol: ASSET_SYMBOL },
      orderBy: { fetchedAt: 'desc' },
    })
    if (!latestRate) {
      logger.warn(`No on-chain APY found for ${protocolName}`)
      return null
    }
    return latestRate.supplyApy.toNumber()
  } catch (error) {
    logger.error('Failed to get current on-chain APY', {
      protocolName,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return null
  }
}

export async function getBestProtocol(): Promise<YieldProtocol | null> {
  const protocols = await scanAllProtocols()
  return protocols.length > 0 ? protocols[0] : null
}
