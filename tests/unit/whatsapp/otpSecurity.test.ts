jest.mock('../../../src/config/redis', () => ({
  getRedisClient: () => null,
}))
jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/stellar/wallet', () => ({
  createCustodialWallet: jest.fn(async (id: string) => ({
    publicKey: `G-${id}`,
  })),
  getWalletByUserId: jest.fn(),
}))
jest.mock('../../../src/db', () => ({
  __esModule: true,
  default: {},
}))

import {
  WHATSAPP_OTP_MAX_ATTEMPTS,
  clearUsersForTests,
  createOrGetUser,
  generateOtp,
  verifyOtp,
} from '../../../src/whatsapp/userManager'

describe('WhatsApp OTP security (#973)', () => {
  beforeEach(() => {
    clearUsersForTests()
  })

  it('generates 6-digit OTPs and invalidates OTP + locks out after max failed attempts', async () => {
    await createOrGetUser('+15551234567')
    const otp = await generateOtp('+15551234567')
    expect(otp).toMatch(/^\d{6}$/)

    for (let i = 0; i < WHATSAPP_OTP_MAX_ATTEMPTS; i++) {
      expect(await verifyOtp('+15551234567', '000000')).toBe(false)
    }

    // Even the real OTP is rejected after max attempts / lockout
    expect(await verifyOtp('+15551234567', otp)).toBe(false)
  })
})
