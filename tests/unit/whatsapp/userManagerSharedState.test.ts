import {
  WHATSAPP_OTP_TTL_MS,
  cleanupExpiredWhatsAppOtps,
  clearUsersForTests,
  createOrGetUser,
  generateOtp,
  getUserForTests,
  verifyOtp,
} from '../../../src/whatsapp/userManager'
import { createCustodialWallet } from '../../../src/stellar/wallet'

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
      const raw = this.live(key)?.value
      if (!raw) return 0
      const record = JSON.parse(raw)
      const now = Number(args[1])
      if (Number(record.expiresAt) < now) {
        this.store.delete(key)
        return -1
      }
      if (record.code !== String(args[2])) return 0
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
})
