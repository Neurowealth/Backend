import crypto from 'node:crypto'

/**
 * Injectable source of randomness so callers can be tested deterministically
 * while production code stays on Node's cryptographically secure primitives.
 */
export interface RandomSource {
  uuid(): string
  int(minInclusive: number, maxExclusive: number): number
  bytes(size: number): Buffer
}

export const cryptoRandomSource: RandomSource = {
  uuid: () => crypto.randomUUID(),
  int: (minInclusive, maxExclusive) =>
    crypto.randomInt(minInclusive, maxExclusive),
  bytes: (size) => crypto.randomBytes(size),
}

let activeSource: RandomSource = cryptoRandomSource

/** Swap the RNG source (tests); pass `null` to restore the crypto source. */
export function setRandomSource(source: RandomSource | null): void {
  activeSource = source ?? cryptoRandomSource
}

/** Generate a RFC 4122 v4 UUID from the active RNG source. */
export function secureRandomUUID(): string {
  return activeSource.uuid()
}

/**
 * Uniform integer in `[minInclusive, maxExclusive)`. Rejects empty or
 * non-integer ranges instead of silently returning `NaN`/biased values.
 */
export function secureRandomInt(
  minInclusive: number,
  maxExclusive: number
): number {
  if (!Number.isInteger(minInclusive) || !Number.isInteger(maxExclusive)) {
    throw new RangeError('secureRandomInt bounds must be integers')
  }
  if (maxExclusive <= minInclusive) {
    throw new RangeError('secureRandomInt requires maxExclusive > minInclusive')
  }
  return activeSource.int(minInclusive, maxExclusive)
}

/** URL-safe random token encoded as hex (default 16 bytes = 32 hex chars). */
export function secureRandomToken(size = 16): string {
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError('secureRandomToken size must be a positive integer')
  }
  return activeSource.bytes(size).toString('hex')
}

const SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** Short random alphanumeric suffix using unbiased crypto ints. */
export function secureRandomSuffix(length = 6): string {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError('secureRandomSuffix length must be non-negative')
  }
  let result = ''
  for (let i = 0; i < length; i++) {
    result += SUFFIX_ALPHABET[secureRandomInt(0, SUFFIX_ALPHABET.length)]
  }
  return result
}

/**
 * Cryptographically secure "full jitter" delay in `[0, maxExclusive)`.
 * Returns 0 for non-positive/non-finite ceilings or ceilings that round to 0.
 */
export function secureRandomJitter(maxExclusive: number): number {
  if (!Number.isFinite(maxExclusive) || maxExclusive <= 1) return 0
  // crypto.randomInt caps max at 2^48; clamp absurd backoff ceilings.
  const ceiling = Math.min(Math.floor(maxExclusive), 2 ** 48 - 1)
  if (ceiling <= 1) return 0
  return secureRandomInt(0, ceiling)
}
