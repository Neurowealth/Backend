import {
  TELEGRAM_LINK_CODE_TTL_MS,
  TELEGRAM_LINK_MAX_ATTEMPTS,
  cleanupExpiredTelegramLinkCodes,
  clearTelegramUsersForTests,
  consumeLinkCode,
  createLinkCode,
  createOrGetTelegramUser,
  linkTelegramChat,
} from '../../../src/telegram/userManager'
import { createCustodialWallet } from '../../../src/stellar/wallet'
import { logger } from '../../../src/utils/logger'
import { runWithCorrelationIdAsync } from '../../../src/utils/correlation'

const mockGetRedisClient = jest.fn()
jest.mock('../../../src/config/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/stellar/wallet', () => ({
  createCustodialWallet: jest.fn(),
}))

const mockWallet = createCustodialWallet as jest.Mock

class FakeRedis {
  private store = new Map<string, { value: string; expiresAt?: number }>()
  private live(key: string): { value: string; expiresAt?: number } | null {
    const entry = this.store.get(key)
    if (!entry) return null
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.store.delete(key)
      return null
    }
    return entry
  }
  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null
  }
  async set(key: string, value: string, ...args: any[]): Promise<'OK' | null> {
    let expiresAt: number | undefined
    let nx = false
    for (let i = 0; i < args.length; i++) {
      if (String(args[i]).toUpperCase() === 'PX') {
        expiresAt = Date.now() + Number(args[i + 1])
        i++
      } else if (String(args[i]).toUpperCase() === 'NX') {
        nx = true
      }
    }
    if (nx && this.live(key)) return null
    this.store.set(key, { value, expiresAt })
    return 'OK'
  }
  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0
  }
  async eval(script: string, _numKeys: number, ...args: any[]): Promise<any> {
    const key = String(args[0])
    if (script.includes("local value = redis.call('GET'")) {
      const value = this.live(key)?.value ?? null
      if (value !== null) this.store.delete(key)
      return value
    }
    if (script.includes("redis.call('GET', KEYS[1]) == ARGV[1]")) {
      const current = this.live(key)?.value
      if (current === String(args[1])) {
        this.store.delete(key)
        return 1
      }
      return 0
    }
    throw new Error('Unsupported script in FakeRedis')
  }
}

describe('Telegram user manager shared-state behavior (#1016)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetRedisClient.mockReturnValue(null)
    clearTelegramUsersForTests()
    mockWallet.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { publicKey: 'G' + 'A'.repeat(55) }
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('creates only one wallet for concurrent first-contact requests', async () => {
    const users = await Promise.all(
      Array.from({ length: 5 }, () => createOrGetTelegramUser('chat-1'))
    )

    expect(mockWallet).toHaveBeenCalledTimes(1)
    expect(new Set(users.map((user) => user.id)).size).toBe(1)
    expect(users.every((user) => user.chatId === 'chat-1')).toBe(true)
  })

  it('consumes a link code exactly once under concurrent linking', async () => {
    const code = await createLinkCode('chat-1')

    const results = await Promise.allSettled([
      linkTelegramChat('chat-1', code),
      linkTelegramChat('chat-2', code),
    ])

    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1)
    expect(
      results.filter((result) => result.status === 'rejected')
    ).toHaveLength(1)
    expect(await consumeLinkCode(code)).toBeNull()
  })

  it('emits secret-free structured link audit hooks with correlation IDs', async () => {
    const code = await runWithCorrelationIdAsync('telegram-request-1', () =>
      createLinkCode('audit-chat')
    )

    expect(logger.info).toHaveBeenCalledWith(
      '[Security Audit]',
      expect.objectContaining({
        event: 'security.telegram.link_code_generate',
        outcome: 'success',
        correlationId: 'telegram-request-1',
        chatId: 'audit-chat',
      })
    )

    await runWithCorrelationIdAsync('telegram-request-2', () =>
      linkTelegramChat('brute-chat', 'TLG-INVALID0')
    ).catch(() => undefined)
    expect(logger.warn).toHaveBeenCalledWith(
      '[Security Audit]',
      expect.objectContaining({
        event: 'security.telegram.link_verify',
        outcome: 'failure',
        correlationId: 'telegram-request-2',
      })
    )

    for (let i = 1; i < TELEGRAM_LINK_MAX_ATTEMPTS; i++) {
      await linkTelegramChat('brute-chat', 'TLG-INVALID0').catch(
        () => undefined
      )
    }
    await linkTelegramChat('brute-chat', 'TLG-INVALID0').catch(() => undefined)
    expect(logger.warn).toHaveBeenCalledWith(
      '[Security Audit]',
      expect.objectContaining({
        event: 'security.telegram.link_verify',
        outcome: 'lockout',
      })
    )

    const auditPayloads = [
      ...(logger.info as jest.Mock).mock.calls,
      ...(logger.warn as jest.Mock).mock.calls,
    ].map((call) => call[1])
    expect(JSON.stringify(auditPayloads)).not.toContain(code)
  })

  it('expires link codes after their TTL and sweeps them from memory', async () => {
    const base = 1_700_000_000_000
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(base)

    const code = await createLinkCode('chat-ttl')
    nowSpy.mockReturnValue(base + TELEGRAM_LINK_CODE_TTL_MS + 1)

    expect(await consumeLinkCode(code)).toBeNull()
  })

  it('cleanup helper removes expired link codes', async () => {
    const base = 1_700_000_000_000
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(base)
    const code = await createLinkCode('chat-cleanup')

    nowSpy.mockReturnValue(base + TELEGRAM_LINK_CODE_TTL_MS + 1)
    expect(cleanupExpiredTelegramLinkCodes()).toBeGreaterThanOrEqual(1)
    expect(await consumeLinkCode(code)).toBeNull()
  })

  it('uses Redis for shared user/code state when available', async () => {
    const redis = new FakeRedis()
    mockGetRedisClient.mockReturnValue(redis)

    const created = await createOrGetTelegramUser('redis-chat')
    const code = await createLinkCode('redis-chat')

    // Simulate another pod with no local cache.
    clearTelegramUsersForTests()

    const loaded = await createOrGetTelegramUser('redis-chat')
    expect(loaded.id).toBe(created.id)
    expect(mockWallet).toHaveBeenCalledTimes(1)

    expect(await consumeLinkCode(code)).toBe('redis-chat')
    expect(await consumeLinkCode(code)).toBeNull()
  })

  it('generates at least 8-character link codes and rate-limits invalid attempts (#972)', async () => {
    const code = await createLinkCode('entropy-chat')
    expect(code).toMatch(/^TLG-[A-Z0-9]{8,}$/)

    for (let i = 0; i < TELEGRAM_LINK_MAX_ATTEMPTS; i++) {
      await expect(
        linkTelegramChat('brute-chat', 'TLG-INVALID0')
      ).rejects.toThrow('Invalid or expired link code')
    }

    await expect(linkTelegramChat('brute-chat', code)).rejects.toThrow(
      'Too many invalid link attempts'
    )
  })
})
