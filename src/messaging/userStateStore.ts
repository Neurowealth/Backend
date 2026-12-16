import crypto from 'node:crypto'
import db from '../db'

export type TelegramUserRecord = {
  id: string
  chatId: string
  linked: boolean
  walletAddress: string
  balance: number
}

export type WhatsAppUserRecord = {
  id: string
  phone: string
  verified: boolean
  walletAddress: string
  balance: number
  otp?: {
    code: string
    expiresAt: number
  }
}

export type WalletProvisioner = (
  userId: string
) => Promise<{ walletAddress: string }>

export interface MessagingStateStore {
  getTelegramUser(chatId: string): Promise<TelegramUserRecord | null>
  createOrGetTelegramUser(
    chatId: string,
    provisionWallet: WalletProvisioner
  ): Promise<TelegramUserRecord>
  linkTelegramUser(chatId: string): Promise<TelegramUserRecord>
  updateTelegramBalance(
    chatId: string,
    transform: (balance: number) => number
  ): Promise<TelegramUserRecord>
  createTelegramLinkCode(
    code: string,
    chatId: string,
    expiresAt: Date
  ): Promise<void>
  consumeTelegramLinkCode(code: string, now: Date): Promise<string | null>
  cleanupTelegramLinkCodes(now: Date): Promise<number>

  getWhatsAppUser(phone: string): Promise<WhatsAppUserRecord | null>
  createOrGetWhatsAppUser(
    phone: string,
    provisionWallet: WalletProvisioner
  ): Promise<WhatsAppUserRecord>
  setWhatsAppOtp(phone: string, code: string, expiresAt: Date): Promise<boolean>
  verifyWhatsAppOtp(phone: string, code: string, now: Date): Promise<boolean>
  updateWhatsAppBalance(
    phone: string,
    transform: (balance: number) => number
  ): Promise<WhatsAppUserRecord>
  cleanupWhatsAppOtps(now: Date): Promise<number>

  /** Synchronous wipe used by unit tests with the in-memory backend. */
  clearForTests?(): void
}

// ─────────────────────────────────────────────────────────────────────────────
// In-memory backend (tests / single-process local runs via env override)
// ─────────────────────────────────────────────────────────────────────────────

export function createMemoryMessagingStateStore(): MessagingStateStore {
  const telegramUsers = new Map<string, TelegramUserRecord>()
  const linkCodes = new Map<
    string,
    { chatId: string; expiresAt: number; usedAt: number | null }
  >()
  const whatsAppUsers = new Map<string, WhatsAppUserRecord>()
  const telegramInflight = new Map<string, Promise<TelegramUserRecord>>()
  const whatsAppInflight = new Map<string, Promise<WhatsAppUserRecord>>()

  return {
    async getTelegramUser(chatId) {
      return telegramUsers.get(chatId) ?? null
    },

    async createOrGetTelegramUser(chatId, provisionWallet) {
      const existing = telegramUsers.get(chatId)
      if (existing) return existing

      const pending = telegramInflight.get(chatId)
      if (pending) return pending

      const creation = (async () => {
        const userId = crypto.randomUUID()
        const { walletAddress } = await provisionWallet(userId)
        const record: TelegramUserRecord = {
          id: userId,
          chatId,
          linked: false,
          walletAddress,
          balance: 0,
        }
        telegramUsers.set(chatId, record)
        return record
      })()

      telegramInflight.set(chatId, creation)
      try {
        return await creation
      } finally {
        telegramInflight.delete(chatId)
      }
    },

    async linkTelegramUser(chatId) {
      const user = telegramUsers.get(chatId)
      if (!user) throw new Error('User not found')
      user.linked = true
      return user
    },

    async updateTelegramBalance(chatId, transform) {
      const user = telegramUsers.get(chatId)
      if (!user) throw new Error('User not found')
      user.balance = transform(user.balance)
      return user
    },

    async createTelegramLinkCode(code, chatId, expiresAt) {
      if (linkCodes.has(code)) {
        throw new Error('Link code collision')
      }
      linkCodes.set(code, {
        chatId,
        expiresAt: expiresAt.getTime(),
        usedAt: null,
      })
    },

    async consumeTelegramLinkCode(code, now) {
      const record = linkCodes.get(code)
      if (!record) return null
      if (record.usedAt !== null) return null
      if (now.getTime() > record.expiresAt) {
        linkCodes.delete(code)
        return null
      }
      record.usedAt = now.getTime()
      return record.chatId
    },

    async cleanupTelegramLinkCodes(now) {
      let deleted = 0
      for (const [code, record] of linkCodes) {
        if (now.getTime() > record.expiresAt) {
          linkCodes.delete(code)
          deleted++
        }
      }
      return deleted
    },

    async getWhatsAppUser(phone) {
      return whatsAppUsers.get(phone) ?? null
    },

    async createOrGetWhatsAppUser(phone, provisionWallet) {
      const existing = whatsAppUsers.get(phone)
      if (existing) return existing

      const pending = whatsAppInflight.get(phone)
      if (pending) return pending

      const creation = (async () => {
        const userId = crypto.randomUUID()
        const { walletAddress } = await provisionWallet(userId)
        const record: WhatsAppUserRecord = {
          id: userId,
          phone,
          verified: false,
          walletAddress,
          balance: 0,
        }
        whatsAppUsers.set(phone, record)
        return record
      })()

      whatsAppInflight.set(phone, creation)
      try {
        return await creation
      } finally {
        whatsAppInflight.delete(phone)
      }
    },

    async setWhatsAppOtp(phone, code, expiresAt) {
      const user = whatsAppUsers.get(phone)
      if (!user) return false
      user.otp = { code, expiresAt: expiresAt.getTime() }
      return true
    },

    async verifyWhatsAppOtp(phone, code, now) {
      const user = whatsAppUsers.get(phone)
      if (!user?.otp) return false

      if (now.getTime() > user.otp.expiresAt) {
        delete user.otp
        return false
      }
      if (user.otp.code !== code) return false

      user.verified = true
      delete user.otp
      return true
    },

    async updateWhatsAppBalance(phone, transform) {
      const user = whatsAppUsers.get(phone)
      if (!user) throw new Error('User not found')
      user.balance = transform(user.balance)
      return user
    },

    async cleanupWhatsAppOtps(now) {
      let cleared = 0
      for (const user of whatsAppUsers.values()) {
        if (user.otp && now.getTime() > user.otp.expiresAt) {
          delete user.otp
          cleared++
        }
      }
      return cleared
    },

    clearForTests() {
      telegramUsers.clear()
      linkCodes.clear()
      whatsAppUsers.clear()
      telegramInflight.clear()
      whatsAppInflight.clear()
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Prisma/Postgres backend (production default)
// ─────────────────────────────────────────────────────────────────────────────

type TelegramUserRow = {
  id: string
  chatId: string
  linked: boolean
  walletAddress: string
  balance: unknown
}

type WhatsAppUserRow = {
  id: string
  phone: string
  verified: boolean
  walletAddress: string
  balance: unknown
  otpCode: string | null
  otpExpiresAt: Date | null
}

function mapTelegramUser(row: TelegramUserRow): TelegramUserRecord {
  return {
    id: row.id,
    chatId: row.chatId,
    linked: row.linked,
    walletAddress: row.walletAddress,
    balance: Number(row.balance),
  }
}

function mapWhatsAppUser(row: WhatsAppUserRow): WhatsAppUserRecord {
  const record: WhatsAppUserRecord = {
    id: row.id,
    phone: row.phone,
    verified: row.verified,
    walletAddress: row.walletAddress,
    balance: Number(row.balance),
  }
  if (row.otpCode && row.otpExpiresAt) {
    record.otp = {
      code: row.otpCode,
      expiresAt: row.otpExpiresAt.getTime(),
    }
  }
  return record
}

export function createPrismaMessagingStateStore(
  prisma: any = db
): MessagingStateStore {
  return {
    async getTelegramUser(chatId) {
      const row = await prisma.telegramUser.findUnique({ where: { chatId } })
      return row ? mapTelegramUser(row) : null
    },

    async createOrGetTelegramUser(chatId, provisionWallet) {
      // Fast path: avoid a transaction once the rows exist.
      const existing = await prisma.telegramUser.findUnique({
        where: { chatId },
      })
      if (existing) return mapTelegramUser(existing)

      // Serialize first contact per chat across replicas with a
      // transaction-scoped advisory lock so exactly one wallet is provisioned.
      return prisma.$transaction(
        async (tx: any) => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`telegram:${chatId}`}))`
          const again = await tx.telegramUser.findUnique({
            where: { chatId },
          })
          if (again) return mapTelegramUser(again)

          const userId = crypto.randomUUID()
          const { walletAddress } = await provisionWallet(userId)
          const row = await tx.telegramUser.create({
            data: { id: userId, chatId, walletAddress },
          })
          return mapTelegramUser(row)
        },
        { timeout: 15_000, maxWait: 5_000 }
      )
    },

    async linkTelegramUser(chatId) {
      const row = await prisma.telegramUser.update({
        where: { chatId },
        data: { linked: true },
      })
      return mapTelegramUser(row)
    },

    async updateTelegramBalance(chatId, transform) {
      return prisma.$transaction(async (tx: any) => {
        await tx.$queryRaw`SELECT 1 FROM "telegram_users" WHERE "chatId" = ${chatId} FOR UPDATE`
        const row = await tx.telegramUser.findUnique({ where: { chatId } })
        if (!row) throw new Error('User not found')
        const updated = await tx.telegramUser.update({
          where: { chatId },
          data: { balance: transform(Number(row.balance)) },
        })
        return mapTelegramUser(updated)
      })
    },

    async createTelegramLinkCode(code, chatId, expiresAt) {
      await prisma.telegramLinkCode.create({
        data: { code, chatId, expiresAt },
      })
    },

    async consumeTelegramLinkCode(code, now) {
      // Atomic single-use claim: only one concurrent request can flip
      // usedAt from null. Expired or already-used codes match zero rows.
      const claimed = await prisma.telegramLinkCode.updateMany({
        where: {
          code,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      })
      if (claimed.count !== 1) return null

      const row = await prisma.telegramLinkCode.findUnique({
        where: { code },
        select: { chatId: true },
      })
      return row?.chatId ?? null
    },

    async cleanupTelegramLinkCodes(now) {
      const result = await prisma.telegramLinkCode.deleteMany({
        where: { expiresAt: { lt: now } },
      })
      return result.count
    },

    async getWhatsAppUser(phone) {
      const row = await prisma.whatsAppUser.findUnique({ where: { phone } })
      return row ? mapWhatsAppUser(row) : null
    },

    async createOrGetWhatsAppUser(phone, provisionWallet) {
      const existing = await prisma.whatsAppUser.findUnique({
        where: { phone },
      })
      if (existing) return mapWhatsAppUser(existing)

      return prisma.$transaction(
        async (tx: any) => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`whatsapp:${phone}`}))`
          const again = await tx.whatsAppUser.findUnique({
            where: { phone },
          })
          if (again) return mapWhatsAppUser(again)

          const userId = crypto.randomUUID()
          const { walletAddress } = await provisionWallet(userId)
          const row = await tx.whatsAppUser.create({
            data: { id: userId, phone, walletAddress },
          })
          return mapWhatsAppUser(row)
        },
        { timeout: 15_000, maxWait: 5_000 }
      )
    },

    async setWhatsAppOtp(phone, code, expiresAt) {
      const result = await prisma.whatsAppUser.updateMany({
        where: { phone },
        data: { otpCode: code, otpExpiresAt: expiresAt },
      })
      return result.count === 1
    },

    async verifyWhatsAppOtp(phone, code, now) {
      const user = await prisma.whatsAppUser.findUnique({
        where: { phone },
        select: { otpCode: true, otpExpiresAt: true },
      })
      if (!user?.otpCode || !user.otpExpiresAt) return false

      if (now.getTime() > user.otpExpiresAt.getTime()) {
        await prisma.whatsAppUser.updateMany({
          where: {
            phone,
            otpCode: user.otpCode,
            otpExpiresAt: { lt: now },
          },
          data: { otpCode: null, otpExpiresAt: null },
        })
        return false
      }

      if (user.otpCode !== code) return false

      // Single-use + concurrency-safe: the first verification clears otpCode,
      // so a racing request matches zero rows and fails closed.
      const consumed = await prisma.whatsAppUser.updateMany({
        where: {
          phone,
          otpCode: code,
          otpExpiresAt: { gte: now },
        },
        data: {
          verified: true,
          otpCode: null,
          otpExpiresAt: null,
        },
      })
      return consumed.count === 1
    },

    async updateWhatsAppBalance(phone, transform) {
      return prisma.$transaction(async (tx: any) => {
        await tx.$queryRaw`SELECT 1 FROM "whatsapp_users" WHERE "phone" = ${phone} FOR UPDATE`
        const row = await tx.whatsAppUser.findUnique({ where: { phone } })
        if (!row) throw new Error('User not found')
        const updated = await tx.whatsAppUser.update({
          where: { phone },
          data: { balance: transform(Number(row.balance)) },
        })
        return mapWhatsAppUser(updated)
      })
    },

    async cleanupWhatsAppOtps(now) {
      const result = await prisma.whatsAppUser.updateMany({
        where: { otpExpiresAt: { lt: now } },
        data: { otpCode: null, otpExpiresAt: null },
      })
      return result.count
    },
  }
}

let activeStore: MessagingStateStore | null = null

/**
 * Resolve the shared state backend. Postgres is the default; tests set
 * `MESSAGING_STATE_BACKEND=memory` in tests/setup-env.ts.
 */
export function getMessagingStateStore(): MessagingStateStore {
  if (!activeStore) {
    activeStore =
      process.env.MESSAGING_STATE_BACKEND === 'memory'
        ? createMemoryMessagingStateStore()
        : createPrismaMessagingStateStore()
  }
  return activeStore
}

/** Override the store in tests; pass null to reset to env-selected default. */
export function setMessagingStateStore(
  store: MessagingStateStore | null
): void {
  activeStore = store
}

/** Purge expired link codes and OTPs. Idempotent and safe across replicas. */
export async function cleanupExpiredMessagingState(
  now: Date = new Date()
): Promise<{ linkCodesDeleted: number; otpsCleared: number }> {
  const store = getMessagingStateStore()
  const [linkCodesDeleted, otpsCleared] = await Promise.all([
    store.cleanupTelegramLinkCodes(now),
    store.cleanupWhatsAppOtps(now),
  ])
  return { linkCodesDeleted, otpsCleared }
}
