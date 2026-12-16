import crypto from 'node:crypto'

/**
 * Central random-number utility for security-sensitive flows.
 *
 * Application code should not call `Math.random()` directly for IDs, jitter,
 * one-time codes, or selection logic. Instead use the helpers in this module so
 * every caller draws from a cryptographically secure source by default while
 * tests can inject a deterministic source via `setRandomSourceForTests`.
 */
export interface RandomSource {
  /** Generate a RFC 4122 UUID. */
  uuid(): string
  /** Return a float in [0, 1). */
  float(): number
  /** Return an integer in [minInclusive, maxExclusive). */
  int(minInclusive: number, maxExclusive: number): number
  /** Return `size` cryptographically random bytes. */
  bytes(size: number): Buffer
}

export const cryptoRandomSource: RandomSource = {
  uuid: () => crypto.randomUUID(),
  // 32 bits of cryptographic randomness maps cleanly onto [0, 1).
  float: () => crypto.randomInt(0, 0x1_0000_0000) / 0x1_0000_0000,
  int: (minInclusive, maxExclusive) =>
    crypto.randomInt(minInclusive, maxExclusive),
  bytes: (size) => crypto.randomBytes(size),
}

let activeSource: RandomSource = cryptoRandomSource

/**
 * Replace the active random source for deterministic tests. Pass `null` to
 * restore the production crypto-backed source.
 */
export function setRandomSourceForTests(
  source: Partial<RandomSource> | null
): void {
  activeSource = source
    ? { ...cryptoRandomSource, ...source }
    : cryptoRandomSource
}

export function getRandomSource(): RandomSource {
  return activeSource
}

export function randomUUID(): string {
  return activeSource.uuid()
}

export function randomFloat(): number {
  return activeSource.float()
}

export function randomInt(minInclusive: number, maxExclusive: number): number {
  return activeSource.int(minInclusive, maxExclusive)
}

export function randomBytes(size: number): Buffer {
  return activeSource.bytes(size)
}

export function randomHex(byteLength = 8): string {
  return activeSource.bytes(byteLength).toString('hex')
}

const DEFAULT_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

/** Generate a random code from `alphabet` using the active RNG source. */
export function randomCode(
  length: number,
  alphabet: string = DEFAULT_CODE_ALPHABET
): string {
  let code = ''
  for (let i = 0; i < length; i++) {
    code += alphabet[activeSource.int(0, alphabet.length)]
  }
  return code
}

/**
 * Full-jitter delay in [0, maxDelayMs). Accepts an optional float source for
 * callers that want to pin the jitter in tests without mutating global state.
 */
export function fullJitterDelayMs(
  maxDelayMs: number,
  random: () => number = activeSource.float
): number {
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0) return 0
  return Math.floor(random() * maxDelayMs)
}
