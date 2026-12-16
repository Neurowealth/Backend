import {
  createMemoryMessagingStateStore,
  createPrismaMessagingStateStore,
  type MessagingStateStore,
} from '../../../src/messaging/userStateStore'

describe('memory messaging state store (#1016)', () => {
  let store: MessagingStateStore

  beforeEach(() => {
    store = createMemoryMessagingStateStore()
  })

  it('creates a Telegram user once under concurrent first contact', async () => {
    let provisionCalls = 0
    const provision = jest.fn(async (userId: string) => {
      provisionCalls++
      await new Promise((resolve) => setTimeout(resolve, 25))
      return { walletAddress: `G-${userId}` }
    })

    const [a, b] = await Promise.all([
      store.createOrGetTelegramUser('chat-1', provision),
      store.createOrGetTelegramUser('chat-1', provision),
    ])

    expect(provisionCalls).toBe(1)
    expect(a.id).toBe(b.id)
    expect(a.walletAddress).toBe(`G-${a.id}`)
    expect(await store.getTelegramUser('chat-1')).toEqual(a)
  })

  it('creates a WhatsApp user once under concurrent first contact', async () => {
    const provision = jest.fn(async (userId: string) => {
      await new Promise((resolve) => setTimeout(resolve, 25))
      return { walletAddress: `G-${userId}` }
    })

    const [a, b] = await Promise.all([
      store.createOrGetWhatsAppUser('+15550001', provision),
      store.createOrGetWhatsAppUser('+15550001', provision),
    ])

    expect(provision).toHaveBeenCalledTimes(1)
    expect(a.id).toBe(b.id)
    expect(a.verified).toBe(false)
  })

  it('consumes a link code at most once and rejects expired codes', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    await store.createTelegramLinkCode(
      'TLG-ABC123',
      'chat-1',
      new Date(now.getTime() + 60_000)
    )

    const results = await Promise.all([
      store.consumeTelegramLinkCode('TLG-ABC123', now),
      store.consumeTelegramLinkCode('TLG-ABC123', now),
    ])
    expect(results.sort()).toEqual(['chat-1', null])

    await store.createTelegramLinkCode(
      'TLG-EXP123',
      'chat-1',
      new Date(now.getTime() - 1)
    )
    expect(await store.consumeTelegramLinkCode('TLG-EXP123', now)).toBeNull()
  })

  it('verifies an OTP once, rejects wrong/expired codes, and clears expiry', async () => {
    await store.createOrGetWhatsAppUser('+15550001', async () => ({
      walletAddress: 'G-WALLET',
    }))
    const now = new Date('2026-01-01T00:00:00.000Z')
    await store.setWhatsAppOtp(
      '+15550001',
      '123456',
      new Date(now.getTime() + 60_000)
    )

    expect(await store.verifyWhatsAppOtp('+15550001', '000000', now)).toBe(
      false
    )
    const concurrent = await Promise.all([
      store.verifyWhatsAppOtp('+15550001', '123456', now),
      store.verifyWhatsAppOtp('+15550001', '123456', now),
    ])
    expect(concurrent.sort()).toEqual([false, true])
    expect((await store.getWhatsAppUser('+15550001'))?.verified).toBe(true)

    await store.setWhatsAppOtp(
      '+15550001',
      '654321',
      new Date(now.getTime() + 60_000)
    )
    expect(
      await store.verifyWhatsAppOtp(
        '+15550001',
        '654321',
        new Date(now.getTime() + 61_000)
      )
    ).toBe(false)
    expect((await store.getWhatsAppUser('+15550001'))?.otp).toBeUndefined()
  })

  it('cleans up expired link codes and OTPs', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    await store.createTelegramLinkCode(
      'TLG-OLD001',
      'chat-1',
      new Date(now.getTime() - 1)
    )
    await store.createTelegramLinkCode(
      'TLG-NEW001',
      'chat-1',
      new Date(now.getTime() + 60_000)
    )
    await store.createOrGetWhatsAppUser('+15550001', async () => ({
      walletAddress: 'G-WALLET',
    }))
    await store.setWhatsAppOtp(
      '+15550001',
      '123456',
      new Date(now.getTime() - 1)
    )

    expect(await store.cleanupTelegramLinkCodes(now)).toBe(1)
    expect(await store.cleanupWhatsAppOtps(now)).toBe(1)
    expect(await store.consumeTelegramLinkCode('TLG-NEW001', now)).toBe(
      'chat-1'
    )
  })
})

describe('Prisma messaging state store (#1016)', () => {
  it('uses an advisory lock and provisions the wallet under it on first contact', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      telegramUser: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({
          ...data,
          linked: false,
          balance: '0',
        })),
      },
    }
    const prisma = {
      telegramUser: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    }
    const store = createPrismaMessagingStateStore(prisma)

    const user = await store.createOrGetTelegramUser('chat-1', async (id) => ({
      walletAddress: `G-${id}`,
    }))

    expect(prisma.$transaction).toHaveBeenCalled()
    expect(tx.$queryRaw).toHaveBeenCalled()
    expect(tx.telegramUser.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ chatId: 'chat-1' }),
    })
    expect(user.chatId).toBe('chat-1')
    expect(user.balance).toBe(0)
  })

  it('atomically claims a single-use link code', async () => {
    let usedAt: Date | null = null
    const expiresAt = new Date('2026-01-02T00:00:00.000Z')
    const now = new Date('2026-01-01T00:00:00.000Z')

    const updateMany = jest.fn(async ({ where, data }: any) => {
      const matches =
        where.usedAt === null &&
        usedAt === null &&
        expiresAt > where.expiresAt.gt
      if (!matches) return { count: 0 }
      usedAt = data.usedAt
      return { count: 1 }
    })
    const prisma = {
      telegramLinkCode: {
        updateMany,
        findUnique: jest.fn().mockResolvedValue({ chatId: 'chat-1' }),
      },
    }
    const store = createPrismaMessagingStateStore(prisma)

    const results = await Promise.all([
      store.consumeTelegramLinkCode('TLG-ABC123', now),
      store.consumeTelegramLinkCode('TLG-ABC123', now),
    ])
    expect(results.sort()).toEqual(['chat-1', null])
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        code: 'TLG-ABC123',
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    })
  })

  it('consumes an OTP once under concurrent verification', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    let otpCode: string | null = '123456'
    let otpExpiresAt: Date | null = new Date(now.getTime() + 60_000)

    const prisma = {
      whatsAppUser: {
        findUnique: jest.fn(async () => ({ otpCode, otpExpiresAt })),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (!otpCode || otpCode !== where.otpCode) return { count: 0 }
          if (
            where.otpExpiresAt?.gte &&
            !(otpExpiresAt! >= where.otpExpiresAt.gte)
          ) {
            return { count: 0 }
          }
          otpCode = data.otpCode !== undefined ? data.otpCode : otpCode
          otpExpiresAt =
            data.otpExpiresAt !== undefined ? data.otpExpiresAt : otpExpiresAt
          return { count: 1 }
        }),
      },
    }
    const store = createPrismaMessagingStateStore(prisma)

    const results = await Promise.all([
      store.verifyWhatsAppOtp('+15550001', '123456', now),
      store.verifyWhatsAppOtp('+15550001', '123456', now),
    ])
    expect(results.sort()).toEqual([false, true])
    expect(prisma.whatsAppUser.updateMany).toHaveBeenCalledWith({
      where: {
        phone: '+15550001',
        otpCode: '123456',
        otpExpiresAt: { gte: now },
      },
      data: {
        verified: true,
        otpCode: null,
        otpExpiresAt: null,
      },
    })
  })

  it('clears an expired OTP and rejects it', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    const prisma = {
      whatsAppUser: {
        findUnique: jest.fn().mockResolvedValue({
          otpCode: '123456',
          otpExpiresAt: new Date(now.getTime() - 1),
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    }
    const store = createPrismaMessagingStateStore(prisma)

    expect(await store.verifyWhatsAppOtp('+15550001', '123456', now)).toBe(
      false
    )
    expect(prisma.whatsAppUser.updateMany).toHaveBeenCalledWith({
      where: {
        phone: '+15550001',
        otpCode: '123456',
        otpExpiresAt: { lt: now },
      },
      data: { otpCode: null, otpExpiresAt: null },
    })
  })

  it('purges expired state and returns affected counts', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    const prisma = {
      telegramLinkCode: {
        deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
      whatsAppUser: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    }
    const store = createPrismaMessagingStateStore(prisma)

    expect(await store.cleanupTelegramLinkCodes(now)).toBe(3)
    expect(await store.cleanupWhatsAppOtps(now)).toBe(2)
    expect(prisma.telegramLinkCode.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: now } },
    })
    expect(prisma.whatsAppUser.updateMany).toHaveBeenCalledWith({
      where: { otpExpiresAt: { lt: now } },
      data: { otpCode: null, otpExpiresAt: null },
    })
  })
})
