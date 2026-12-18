import {
  WHATSAPP_OTP_LOCKOUT_BASE_MS,
  WHATSAPP_OTP_MAX_ATTEMPTS,
  WHATSAPP_OTP_TTL_MS,
  cleanupExpiredWhatsAppOtps,
  clearUsersForTests,
  createOrGetUser,
  generateOtp,
  getUserForTests,
  verifyOtp,
} from '../../../src/whatsapp/userManager'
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
    if (script.includes('pcall(cjson.decode')) {
      const entry = this.live(key)
      const raw = entry?.value
      if (!raw) return 0
      const record = JSON.parse(raw)
      const now = Number(args[1])
      if (Number(record.expiresAt) < now) {
        this.store.delete(key)
        return -1
      }
      if (record.code !== String(args[2])) {
        const maxAttempts = Number(args[3]) || 5
        const attempts = (Number(record.attempts) || 0) + 1
        if (attempts >= maxAttempts) {
          this.store.delete(key)
          return -2
        }
        record.attempts = attempts
        this.store.set(key, {
          value: JSON.stringify(record),
          expiresAt: entry?.expiresAt,
        })
        return 0
      }
      this.store.delete(key)
      return 1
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

describe('WhatsApp user manager shared-state behavior (#1016)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetRedisClient.mockReturnValue(null)
    clearUsersForTests()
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
      Array.from({ length: 5 }, () => createOrGetUser('whatsapp:+15551234567'))
    )

    expect(mockWallet).toHaveBeenCalledTimes(1)
    expect(new Set(users.map((user) => user.id)).size).toBe(1)
    expect(users.every((user) => user.phone === '+15551234567')).toBe(true)
  })

  it('generates a 6-digit crypto OTP and verifies it once under concurrency', async () => {
    await createOrGetUser('+15551234567')
    const code = await generateOtp('+15551234567')
    expect(code).toMatch(/^\d{6}$/)

    const results = await Promise.all([
      verifyOtp('+15551234567', code),
      verifyOtp('+15551234567', code),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(getUserForTests('+15551234567')?.verified).toBe(true)
  })

  it('emits secret-free structured OTP audit hooks with correlation IDs', async () => {
    await createOrGetUser('+15551234567')
    const code = await runWithCorrelationIdAsync('whatsapp-request-1', () =>
      generateOtp('+15551234567')
    )

    expect(logger.info).toHaveBeenCalledWith(
      '[Security Audit]',
      expect.objectContaining({
        event: 'security.whatsapp.otp_generate',
        outcome: 'success',
        correlationId: 'whatsapp-request-1',
        phone: '+15551234567',
      })
    )

    await runWithCorrelationIdAsync('whatsapp-request-2', () =>
      verifyOtp('+15551234567', '000000')
    )
    expect(logger.warn).toHaveBeenCalledWith(
      '[Security Audit]',
      expect.objectContaining({
        event: 'security.whatsapp.otp_verify',
        outcome: 'failure',
        correlationId: 'whatsapp-request-2',
      })
    )

    const wrongCode = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < WHATSAPP_OTP_MAX_ATTEMPTS - 1; i++) {
      await verifyOtp('+15551234567', wrongCode)
    }
    expect(logger.warn).toHaveBeenCalledWith(
      '[Security Audit]',
      expect.objectContaining({
        event: 'security.whatsapp.otp_verify',
        outcome: 'lockout',
      })
    )

    const auditPayloads = [
      ...(logger.info as jest.Mock).mock.calls,
      ...(logger.warn as jest.Mock).mock.calls,
    ].map((call) => call[1])
    expect(JSON.stringify(auditPayloads)).not.toContain(code)
  })

  it('rejects a wrong code without consuming the pending OTP', async () => {
    await createOrGetUser('+15551234567')
    const code = await generateOtp('+15551234567')

    expect(await verifyOtp('+15551234567', '000000')).toBe(false)
    if (code !== '000000') {
      expect(await verifyOtp('+15551234567', code)).toBe(true)
    }
  })

  it('expires OTPs after their TTL and cleans up in-memory state', async () => {
    const base = 1_700_000_000_000
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(base)

    await createOrGetUser('+15551234567')
    const code = await generateOtp('+15551234567')
    nowSpy.mockReturnValue(base + WHATSAPP_OTP_TTL_MS + 1)

    expect(await verifyOtp('+15551234567', code)).toBe(false)

    const code2 = await generateOtp('+15551234567')
    nowSpy.mockReturnValue(base + WHATSAPP_OTP_TTL_MS * 2 + 2)
    expect(cleanupExpiredWhatsAppOtps()).toBeGreaterThanOrEqual(1)
    expect(await verifyOtp('+15551234567', code2)).toBe(false)
  })

  it('uses Redis for shared user and OTP state when available', async () => {
    const redis = new FakeRedis()
    mockGetRedisClient.mockReturnValue(redis)

    const created = await createOrGetUser('+15551234567')
    const code = await generateOtp('+15551234567')

    // Simulate another pod with no local cache.
    clearUsersForTests()

    expect(await verifyOtp('whatsapp:+15551234567', code)).toBe(true)
    const user = getUserForTests('+15551234567')
    expect(user?.id).toBe(created.id)
    expect(user?.verified).toBe(true)
    expect(mockWallet).toHaveBeenCalledTimes(1)
  })

  it('invalidates OTP after max failed attempts and applies per-phone backoff (#1021)', async () => {
    const base = 1_700_000_000_000
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(base)

    await createOrGetUser('+15551234567')
    const code = await generateOtp('+15551234567')
    const wrongCode = code === '000000' ? '111111' : '000000'

    for (let i = 0; i < WHATSAPP_OTP_MAX_ATTEMPTS; i++) {
      expect(await verifyOtp('+15551234567', wrongCode)).toBe(false)
    }

    // OTP must be invalidated even when the correct code is subsequently presented
    expect(getUserForTests('+15551234567')?.otp).toBeUndefined()
    expect(await verifyOtp('+15551234567', code)).toBe(false)

    // Even a freshly generated OTP is blocked during the lockout window
    const freshCode = await generateOtp('+15551234567')
    expect(await verifyOtp('+15551234567', freshCode)).toBe(false)

    // Once the backoff window expires, verification succeeds
    nowSpy.mockReturnValue(base + WHATSAPP_OTP_LOCKOUT_BASE_MS + 1)
    expect(await verifyOtp('+15551234567', freshCode)).toBe(true)
    expect(getUserForTests('+15551234567')?.verified).toBe(true)
  })

  it('enforces max failed attempts and lockout across Redis shared state (#1021)', async () => {
    const redis = new FakeRedis()
    mockGetRedisClient.mockReturnValue(redis)
    const base = 1_700_000_000_000
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(base)

    await createOrGetUser('+15551234567')
    const code = await generateOtp('+15551234567')
    const wrongCode = code === '000000' ? '111111' : '000000'

    for (let i = 0; i < WHATSAPP_OTP_MAX_ATTEMPTS; i++) {
      expect(await verifyOtp('+15551234567', wrongCode)).toBe(false)
    }

    // Correct code rejected because OTP was invalidated and phone is locked out
    expect(await verifyOtp('+15551234567', code)).toBe(false)

    // Fresh OTP succeeds after backoff elapses
    const freshCode = await generateOtp('+15551234567')
    expect(await verifyOtp('+15551234567', freshCode)).toBe(false)
    nowSpy.mockReturnValue(base + WHATSAPP_OTP_LOCKOUT_BASE_MS + 1)
    expect(await verifyOtp('+15551234567', freshCode)).toBe(true)
  })
})
