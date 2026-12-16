import crypto from 'node:crypto'
import { createCustodialWallet } from '../stellar/wallet'
import { getMessagingStateStore } from '../messaging/userStateStore'

export type TelegramUser = {
  id: string
  chatId: string
  linked: boolean
  walletAddress: string
  balance: number
}

const linkCodeTtlMs = 10 * 60 * 1000
const LINK_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

function generateLinkCodeValue(): string {
  let suffix = ''
  for (let i = 0; i < 6; i++) {
    suffix += LINK_CODE_ALPHABET[crypto.randomInt(LINK_CODE_ALPHABET.length)]
  }
  return `TLG-${suffix}`
}

export function clearTelegramUsersForTests(): void {
  const store = getMessagingStateStore()
  if (!store.clearForTests) {
    throw new Error(
      'clearTelegramUsersForTests requires MESSAGING_STATE_BACKEND=memory'
    )
  }
  store.clearForTests()
}

export async function getTelegramUser(
  chatId: string
): Promise<TelegramUser | null> {
  return getMessagingStateStore().getTelegramUser(chatId)
}

export async function createOrGetTelegramUser(
  chatId: string
): Promise<TelegramUser> {
  return getMessagingStateStore().createOrGetTelegramUser(
    chatId,
    async (userId) => {
      const wallet = await createCustodialWallet(userId)
      return { walletAddress: wallet.publicKey }
    }
  )
}

function isLinkCodeCollision(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: string; message?: string }
  return (
    candidate.code === 'P2002' || candidate.message === 'Link code collision'
  )
}

export async function createLinkCode(chatId: string): Promise<string> {
  const store = getMessagingStateStore()
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateLinkCodeValue()
    try {
      await store.createTelegramLinkCode(
        code,
        chatId,
        new Date(Date.now() + linkCodeTtlMs)
      )
      return code
    } catch (error) {
      // Extremely rare primary-key collision; retry with a fresh code.
      if (!isLinkCodeCollision(error) || attempt === 4) throw error
    }
  }
  throw new Error('Failed to generate a unique link code')
}

export async function consumeLinkCode(code: string): Promise<string | null> {
  return getMessagingStateStore().consumeTelegramLinkCode(code, new Date())
}

export async function linkTelegramChat(
  chatId: string,
  code: string
): Promise<TelegramUser> {
  const linkedChatId = await consumeLinkCode(code)
  if (!linkedChatId) {
    throw new Error('Invalid or expired link code')
  }

  await createOrGetTelegramUser(chatId)
  return getMessagingStateStore().linkTelegramUser(chatId)
}

export async function getUserWalletAddress(
  chatId: string
): Promise<string | null> {
  return (await getTelegramUser(chatId))?.walletAddress ?? null
}

export async function getBalance(chatId: string): Promise<number | null> {
  return (await getTelegramUser(chatId))?.balance ?? null
}

export async function decrementBalance(
  chatId: string,
  amount: number
): Promise<number> {
  const user = await getTelegramUser(chatId)
  if (!user) throw new Error('User not found')
  const updated = await getMessagingStateStore().updateTelegramBalance(
    chatId,
    (balance) => Math.max(0, balance - amount)
  )
  return updated.balance
}

export async function getUserForTests(
  chatId: string
): Promise<TelegramUser | null> {
  return getTelegramUser(chatId)
}
