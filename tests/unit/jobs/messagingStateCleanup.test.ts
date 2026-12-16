import {
  createMemoryMessagingStateStore,
  setMessagingStateStore,
} from '../../../src/messaging/userStateStore'
import { runMessagingStateCleanup } from '../../../src/jobs/messagingStateCleanup'

describe('messaging_state_cleanup job (#1016)', () => {
  let store: ReturnType<typeof createMemoryMessagingStateStore>

  beforeEach(() => {
    store = createMemoryMessagingStateStore()
    setMessagingStateStore(store)
  })

  afterEach(() => {
    setMessagingStateStore(null)
  })

  it('removes expired link codes and clears expired OTPs', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    await store.createTelegramLinkCode(
      'TLG-EXPIRED',
      'chat-1',
      new Date(now.getTime() - 1)
    )
    await store.createTelegramLinkCode(
      'TLG-ACTIVE',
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

    await runMessagingStateCleanup(now)

    expect(await store.consumeTelegramLinkCode('TLG-EXPIRED', now)).toBeNull()
    expect(await store.consumeTelegramLinkCode('TLG-ACTIVE', now)).toBe(
      'chat-1'
    )
    const user = await store.getWhatsAppUser('+15550001')
    expect(user?.otp).toBeUndefined()
  })
})
