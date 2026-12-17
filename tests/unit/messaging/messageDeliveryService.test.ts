process.env.NODE_ENV = 'test'
process.env.TELEGRAM_BOT_TOKEN = 'test-token'
process.env.TWILIO_ACCOUNT_SID = 'AC' + '0'.repeat(32)
process.env.TWILIO_AUTH_TOKEN = '0'.repeat(32)
process.env.WHATSAPP_FROM = 'whatsapp:+14155238886'

import {
  MessageDeliveryService,
  messageDeliveryService,
} from '../../../src/messaging/service'
import db from '../../../src/db'
import type { MessageDeliveryRecord } from '../../../src/messaging/types'
import * as telegramClient from '../../../src/utils/telegram-client'
import * as twilioClient from '../../../src/utils/twilio-client'
import { alertingService } from '../../../src/services/alerting'
import { config } from '../../../src/config'

jest.mock('../../../src/services/alerting', () => ({
  alertingService: {
    emit: jest.fn().mockResolvedValue(undefined),
  },
}))

describe('MessageDeliveryService (#493)', () => {
  const originalLeaseMs = config.messaging.sendingLeaseMs

  beforeEach(() => {
    messageDeliveryService.clearStoreForTests()
    config.messaging.sendingLeaseMs = originalLeaseMs
    jest.restoreAllMocks()
  })

  afterEach(() => {
    config.messaging.sendingLeaseMs = originalLeaseMs
  })

  describe('Delivery Status Tracking', () => {
    it('tracks successful Telegram message delivery with provider message ID', async () => {
      jest.spyOn(telegramClient, 'sendTelegramMessage').mockResolvedValue({
        ok: true,
        messageId: 'tlg-msg-12345',
      })

      const record = await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '123456789',
        body: 'Hello via Telegram',
        category: 'NOTIFICATION',
      })

      expect(record.status).toBe('DELIVERED')
      expect(record.providerMessageId).toBe('tlg-msg-12345')
      expect(record.deliveredAt).toBeInstanceOf(Date)
      expect(record.attempts).toBe(1)
      expect(record.lastError).toBeNull()

      const retrieved = await messageDeliveryService.getMessage(record.id)
      expect(retrieved).not.toBeNull()
      expect(retrieved?.status).toBe('DELIVERED')
    })

    it('tracks successful WhatsApp message delivery with Twilio SID', async () => {
      jest
        .spyOn(twilioClient, 'sendTwilioMessageNow')
        .mockResolvedValue('SM-twilio-sid-1')

      const record = await messageDeliveryService.send({
        channel: 'WHATSAPP',
        recipient: '+15551234567',
        body: 'Hello via WhatsApp',
        category: 'ALERT',
      })

      expect(record.status).toBe('DELIVERED')
      expect(record.providerMessageId).toBe('SM-twilio-sid-1')
      expect(record.attempts).toBe(1)
      expect(record.deliveredAt).toBeInstanceOf(Date)
    })
  })

  describe('Retry Policy & Backoff', () => {
    it('re-enqueues message for retry on transient failure with exponential backoff', async () => {
      const transientError = new telegramClient.TelegramApiError(
        'Rate limited',
        {
          statusCode: 429,
          retryAfterSeconds: 5,
          isTransient: true,
        }
      )
      jest
        .spyOn(telegramClient, 'sendTelegramMessage')
        .mockRejectedValue(transientError)

      const record = await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '123456789',
        body: 'Test retry',
        maxAttempts: 3,
      })

      expect(record.status).toBe('PENDING')
      expect(record.attempts).toBe(1)
      expect(record.nextAttemptAt).toBeInstanceOf(Date)
      expect(record.lastError).toContain('Rate limited')
    })

    it('computes exponential jittered backoff respecting retry_after', () => {
      const backoffWithHeader = messageDeliveryService.calculateBackoff(1, 10)
      expect(backoffWithHeader).toBe(10000)

      const backoffAttempt1 = messageDeliveryService.calculateBackoff(1)
      expect(backoffAttempt1).toBeGreaterThanOrEqual(50)
    })
  })

  describe('Fallback Handling', () => {
    it('triggers fallback channel when primary channel fails and fallback is configured', async () => {
      // Primary fails with terminal error
      jest
        .spyOn(twilioClient, 'sendTwilioMessageNow')
        .mockRejectedValue(new Error('21211: Invalid phone number'))
      // Fallback succeeds
      jest.spyOn(telegramClient, 'sendTelegramMessage').mockResolvedValue({
        ok: true,
        messageId: 'tlg-fallback-id',
      })

      const record = await messageDeliveryService.send({
        channel: 'WHATSAPP',
        recipient: '+15550000000',
        body: 'Security Alert',
        fallbackChannel: 'TELEGRAM',
        fallbackRecipient: '987654321',
      })

      expect(record.status).toBe('DELIVERED')
      expect(record.fallbackTriggered).toBe(true)
      expect(record.fallbackChannel).toBe('TELEGRAM')
      expect(record.fallbackRecipient).toBe('987654321')
      expect(record.providerMessageId).toBe('tlg-fallback-id')
    })

    it('invokes Twilio directly (not enqueue-only) and retries/falls back on provider failure (#877)', async () => {
      const enqueueSpy = jest.spyOn(twilioClient, 'sendWhatsAppMessage')
      const transientErr = Object.assign(new Error('Twilio 503 unavailable'), {
        status: 503,
      })
      const sendNowSpy = jest
        .spyOn(twilioClient, 'sendTwilioMessageNow')
        .mockRejectedValueOnce(transientErr)

      const retrying = await messageDeliveryService.send({
        channel: 'WHATSAPP',
        recipient: '+15551230000',
        body: 'Needs real Twilio delivery',
        maxAttempts: 3,
      })

      expect(enqueueSpy).not.toHaveBeenCalled()
      expect(sendNowSpy).toHaveBeenCalledWith(
        {
          to: 'whatsapp:+15551230000',
          body: 'Needs real Twilio delivery',
        },
        'whatsapp'
      )
      expect(retrying.status).toBe('PENDING')
      expect(retrying.providerMessageId).toBeNull()
      expect(retrying.deliveredAt).toBeNull()
      expect(retrying.nextAttemptAt).toBeInstanceOf(Date)
      expect(retrying.lastError).toContain('Twilio 503 unavailable')
    })

    it('resolves linked Telegram chat by wallet address on WhatsApp delivery failure (#878)', async () => {
      const userManager = await import('../../../src/telegram/userManager')
      const walletMod = await import('../../../src/stellar/wallet')
      userManager.clearTelegramUsersForTests()

      const walletAddress = 'G' + 'F'.repeat(55)
      jest.spyOn(walletMod, 'createCustodialWallet').mockResolvedValue({
        publicKey: walletAddress,
      } as any)

      const code = await userManager.createLinkCode('tlg-chat-878')
      await userManager.linkTelegramChat('tlg-chat-878', code)

      jest.spyOn(db.user, 'findUnique').mockResolvedValue({
        walletAddress,
      } as any)
      jest
        .spyOn(twilioClient, 'sendTwilioMessageNow')
        .mockRejectedValue(new Error('21211: Invalid phone number'))
      const tlgSpy = jest
        .spyOn(telegramClient, 'sendTelegramMessage')
        .mockResolvedValue({
          ok: true,
          messageId: 'tlg-resolved-fallback-1',
        })

      const record = await messageDeliveryService.send({
        channel: 'WHATSAPP',
        recipient: '+15550001111',
        userId: 'user-linked-878',
        body: 'Alert with automatic Telegram fallback',
      })

      expect(record.status).toBe('DELIVERED')
      expect(record.fallbackTriggered).toBe(true)
      expect(record.fallbackChannel).toBe('TELEGRAM')
      expect(record.fallbackRecipient).toBe('tlg-chat-878')
      expect(record.providerMessageId).toBe('tlg-resolved-fallback-1')
      expect(tlgSpy).toHaveBeenCalledWith({
        chatId: 'tlg-chat-878',
        text: 'Alert with automatic Telegram fallback',
      })
    })

    it('does not fabricate a Telegram fallback recipient for unlinked or unknown users (#878)', async () => {
      const userManager = await import('../../../src/telegram/userManager')
      const walletMod = await import('../../../src/stellar/wallet')
      userManager.clearTelegramUsersForTests()

      const unlinkedWallet = 'G' + 'U'.repeat(55)
      jest.spyOn(walletMod, 'createCustodialWallet').mockResolvedValue({
        publicKey: unlinkedWallet,
      } as any)

      // Create Telegram user WITHOUT linking it (linked: false)
      await userManager.createOrGetTelegramUser('tlg-unlinked-chat')

      jest.spyOn(db.user, 'findUnique').mockResolvedValue({
        walletAddress: unlinkedWallet,
      } as any)
      jest
        .spyOn(twilioClient, 'sendTwilioMessageNow')
        .mockRejectedValue(new Error('21211: Invalid phone number'))
      const tlgSpy = jest.spyOn(telegramClient, 'sendTelegramMessage')

      const unlinkedRecord = await messageDeliveryService.send({
        channel: 'WHATSAPP',
        recipient: '+15550002222',
        userId: 'user-unlinked-878',
        body: 'Should dead-letter for unlinked user',
      })

      expect(unlinkedRecord.status).toBe('DEAD_LETTER')
      expect(unlinkedRecord.fallbackTriggered).toBe(false)
      expect(unlinkedRecord.fallbackRecipient).toBeNull()
      expect(tlgSpy).not.toHaveBeenCalled()

      // Missing Telegram user altogether
      jest.spyOn(db.user, 'findUnique').mockResolvedValue({
        walletAddress: 'G' + 'M'.repeat(55),
      } as any)

      const missingRecord = await messageDeliveryService.send({
        channel: 'WHATSAPP',
        recipient: '+15550003333',
        userId: 'user-missing-878',
        body: 'Should dead-letter for user without Telegram',
      })

      expect(missingRecord.status).toBe('DEAD_LETTER')
      expect(missingRecord.fallbackTriggered).toBe(false)
      expect(missingRecord.fallbackRecipient).toBeNull()
      expect(tlgSpy).not.toHaveBeenCalled()
    })
  })

  describe('Dead Letter Queue & Alerting', () => {
    it('moves to DEAD_LETTER and emits alert when attempts and fallback are exhausted', async () => {
      const terminalErr = new Error('403: Forbidden - bot blocked by user')
      jest
        .spyOn(telegramClient, 'sendTelegramMessage')
        .mockRejectedValue(terminalErr)

      const emitSpy = jest.spyOn(alertingService, 'emit')

      const record = await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '123456789',
        body: 'Test failure',
        maxAttempts: 1,
      })

      expect(record.status).toBe('DEAD_LETTER')
      expect(record.lastError).toContain('bot blocked by user')
      expect(emitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: 'warning',
          component: 'messaging',
          title: expect.stringContaining('Dead-Lettered'),
        }),
        expect.stringContaining('dead_letter:')
      )
    })
  })

  describe('Safe Manual Recovery', () => {
    it('retries a dead-lettered message manually', async () => {
      // First attempt fails to DEAD_LETTER
      jest
        .spyOn(telegramClient, 'sendTelegramMessage')
        .mockRejectedValueOnce(new Error('Fatal failure'))

      const record = await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '123456789',
        body: 'Manual recovery test',
        maxAttempts: 1,
      })

      expect(record.status).toBe('DEAD_LETTER')

      // Now manual retry succeeds
      jest.spyOn(telegramClient, 'sendTelegramMessage').mockResolvedValueOnce({
        ok: true,
        messageId: 'recovered-123',
      })

      const recovered = await messageDeliveryService.retryMessage(record.id)
      expect(recovered.status).toBe('DELIVERED')
      expect(recovered.providerMessageId).toBe('recovered-123')
    })

    it('bulk retries all dead-lettered messages', async () => {
      // Seed 2 dead letter records
      jest
        .spyOn(telegramClient, 'sendTelegramMessage')
        .mockRejectedValue(new Error('Down'))

      await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '111',
        body: 'msg1',
        maxAttempts: 1,
      })
      await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '222',
        body: 'msg2',
        maxAttempts: 1,
      })

      const stats = await messageDeliveryService.getMessageStats()
      expect(stats.byStatus.deadLetter).toBe(2)

      const result =
        await messageDeliveryService.retryAllDeadLetters('TELEGRAM')
      expect(result.count).toBe(2)
    })

    it('cancels an unsent or dead-letter message safely', async () => {
      jest
        .spyOn(telegramClient, 'sendTelegramMessage')
        .mockRejectedValueOnce(new Error('Down'))

      const record = await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '111',
        body: 'to cancel',
        maxAttempts: 1,
      })

      const cancelled = await messageDeliveryService.cancelMessage(record.id)
      expect(cancelled.status).toBe('FAILED')
      expect(cancelled.lastError).toContain('Cancelled by administrator')
    })

    it('lists and filters messages accurately', async () => {
      jest.spyOn(telegramClient, 'sendTelegramMessage').mockResolvedValue({
        ok: true,
        messageId: 'm1',
      })
      jest.spyOn(twilioClient, 'sendTwilioMessageNow').mockResolvedValue('m2')

      await messageDeliveryService.send({
        channel: 'TELEGRAM',
        recipient: '111',
        body: 'Telegram msg',
        category: 'BOT_REPLY',
      })
      await messageDeliveryService.send({
        channel: 'WHATSAPP',
        recipient: '+15551112222',
        body: 'WhatsApp msg',
        category: 'ALERT',
      })

      const all = await messageDeliveryService.listMessages()
      expect(all.total).toBe(2)

      const onlyTelegram = await messageDeliveryService.listMessages({
        channel: 'TELEGRAM',
      })
      expect(onlyTelegram.total).toBe(1)
      expect(onlyTelegram.messages[0].channel).toBe('TELEGRAM')

      const onlyAlerts = await messageDeliveryService.listMessages({
        category: 'ALERT',
      })
      expect(onlyAlerts.total).toBe(1)
      expect(onlyAlerts.messages[0].category).toBe('ALERT')
    })
  })

  describe('Stale SENDING lease recovery (#834)', () => {
    it('reclaims stale SENDING rows to PENDING and processes them on sweep', async () => {
      config.messaging.sendingLeaseMs = 1000
      const now = new Date()
      const stale = new Date(now.getTime() - 5000)

      await (messageDeliveryService as any).persistRecord({
        id: 'stale-sending-1',
        channel: 'TELEGRAM',
        recipient: '123456789',
        userId: null,
        category: 'NOTIFICATION',
        body: 'stuck in sending',
        status: 'SENDING',
        priority: 'NORMAL',
        attempts: 1,
        maxAttempts: 3,
        nextAttemptAt: null,
        lastError: null,
        providerMessageId: null,
        metadata: null,
        fallbackChannel: null,
        fallbackRecipient: null,
        fallbackTriggered: false,
        deliveredAt: null,
        createdAt: stale,
        updatedAt: stale,
      })

      jest.spyOn(telegramClient, 'sendTelegramMessage').mockResolvedValue({
        ok: true,
        messageId: 'recovered-after-crash',
      })

      const result = await messageDeliveryService.processPendingQueue(10)

      expect(result.processed).toBe(1)
      expect(result.delivered).toBe(1)

      const record = await messageDeliveryService.getMessage('stale-sending-1')
      expect(record?.status).toBe('DELIVERED')
      expect(record?.attempts).toBe(3)
      expect(record?.providerMessageId).toBe('recovered-after-crash')
    })

    it('does not reclaim fresh SENDING rows', async () => {
      config.messaging.sendingLeaseMs = 10 * 60 * 1000
      const now = new Date()

      await (messageDeliveryService as any).persistRecord({
        id: 'fresh-sending-1',
        channel: 'TELEGRAM',
        recipient: '123456789',
        userId: null,
        category: 'NOTIFICATION',
        body: 'actively sending',
        status: 'SENDING',
        priority: 'NORMAL',
        attempts: 1,
        maxAttempts: 3,
        nextAttemptAt: null,
        lastError: null,
        providerMessageId: null,
        metadata: null,
        fallbackChannel: null,
        fallbackRecipient: null,
        fallbackTriggered: false,
        deliveredAt: null,
        createdAt: now,
        updatedAt: now,
      })

      const sendSpy = jest
        .spyOn(telegramClient, 'sendTelegramMessage')
        .mockResolvedValue({
          ok: true,
          messageId: 'should-not-send',
        })

      const reclaim = await messageDeliveryService.reclaimStaleSendingMessages()
      const processed = await messageDeliveryService.processPendingQueue(10)

      expect(reclaim).toEqual({ reclaimed: 0, deadLettered: 0 })
      expect(processed.processed).toBe(0)
      expect(sendSpy).not.toHaveBeenCalled()

      const record = await messageDeliveryService.getMessage('fresh-sending-1')
      expect(record?.status).toBe('SENDING')
      expect(record?.attempts).toBe(1)
    })

    it('reclaims stale SENDING rows to DEAD_LETTER when attempts are exhausted', async () => {
      config.messaging.sendingLeaseMs = 1000
      const now = new Date()
      const stale = new Date(now.getTime() - 5000)

      await (messageDeliveryService as any).persistRecord({
        id: 'stale-sending-dead-letter',
        channel: 'TELEGRAM',
        recipient: '123456789',
        userId: null,
        category: 'NOTIFICATION',
        body: 'stuck and exhausted',
        status: 'SENDING',
        priority: 'NORMAL',
        attempts: 2,
        maxAttempts: 3,
        nextAttemptAt: null,
        lastError: null,
        providerMessageId: null,
        metadata: null,
        fallbackChannel: null,
        fallbackRecipient: null,
        fallbackTriggered: false,
        deliveredAt: null,
        createdAt: stale,
        updatedAt: stale,
      })

      const emitSpy = jest.spyOn(alertingService, 'emit')
      const sendSpy = jest.spyOn(telegramClient, 'sendTelegramMessage')

      const reclaim = await messageDeliveryService.reclaimStaleSendingMessages()

      expect(reclaim).toEqual({ reclaimed: 0, deadLettered: 1 })
      expect(sendSpy).not.toHaveBeenCalled()

      const record = await messageDeliveryService.getMessage(
        'stale-sending-dead-letter'
      )
      expect(record?.status).toBe('DEAD_LETTER')
      expect(record?.attempts).toBe(3)
      expect(record?.nextAttemptAt).toBeNull()
      expect(record?.lastError).toContain('attempts exhausted')

      expect(emitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          component: 'messaging',
          title: expect.stringContaining('Dead-Lettered'),
        }),
        'dead_letter:stale-sending-dead-letter'
      )
    })
  })
})

describe('Message delivery queue claims', () => {
  type Delegate = typeof db.messageDelivery
  const delegate: {
    [Method in 'create' | 'findMany' | 'findUnique' | 'updateMany']: (
      ...args: Parameters<Delegate[Method]>
    ) => Promise<Awaited<ReturnType<Delegate[Method]>>>
  } = db.messageDelivery
  let rows: Map<string, MessageDeliveryRecord>
  const input = {
    channel: 'TELEGRAM' as const,
    recipient: 'chat-id',
    body: 'queued message',
  }

  beforeEach(() => {
    rows = new Map()
    messageDeliveryService.clearStoreForTests()
    jest.spyOn(delegate, 'create').mockImplementation(async ({ data }) => {
      const row = { ...data } as MessageDeliveryRecord
      rows.set(row.id, row)
      return row as Awaited<ReturnType<typeof delegate.create>>
    })
    jest
      .spyOn(delegate, 'findMany')
      .mockImplementation(
        async () =>
          [...rows.values()]
            .filter((row) => row.status === 'PENDING')
            .map((row) => ({ ...row })) as Awaited<
            ReturnType<typeof delegate.findMany>
          >
      )
    jest.spyOn(delegate, 'findUnique').mockResolvedValue(null)
    jest
      .spyOn(delegate, 'updateMany')
      .mockImplementation(async ({ where, data }) => {
        let count = 0
        for (const row of rows.values()) {
          if (where?.id !== undefined && row.id !== where.id) continue
          if (row.status !== where?.status) continue
          if (
            where?.updatedAt instanceof Date &&
            row.updatedAt.getTime() !== where.updatedAt.getTime()
          )
            continue
          if (
            where?.updatedAt &&
            typeof where.updatedAt === 'object' &&
            'lt' in where.updatedAt &&
            where.updatedAt.lt instanceof Date &&
            row.updatedAt >= where.updatedAt.lt
          )
            continue
          Object.assign(row, data)
          count++
        }
        return { count }
      })
    jest
      .spyOn(messageDeliveryService, 'refreshQueueMetrics')
      .mockResolvedValue(undefined)
  })

  afterEach(() => jest.restoreAllMocks())

  it('sends each queued message once when two sweeps read the same rows', async () => {
    const send = jest
      .spyOn(telegramClient, 'sendTelegramMessage')
      .mockResolvedValue({ ok: true, messageId: 'provider-id' })
    await messageDeliveryService.send(input, { immediate: false })
    const results = await Promise.all([
      messageDeliveryService.processPendingQueue(),
      messageDeliveryService.processPendingQueue(),
    ])

    expect(send).toHaveBeenCalledTimes(1)
    expect(results.map(({ processed }) => processed).sort()).toEqual([0, 1])
  })

  it('retries a stale claim and leaves a recent claim in flight', async () => {
    const send = jest
      .spyOn(telegramClient, 'sendTelegramMessage')
      .mockResolvedValue({ ok: true, messageId: 'provider-id' })
    const stale = await messageDeliveryService.send(input, { immediate: false })
    const fresh = await messageDeliveryService.send(input, { immediate: false })
    rows.set(stale.id, {
      ...stale,
      status: 'SENDING',
      updatedAt: new Date(Date.now() - 6 * 60_000),
    })
    rows.set(fresh.id, { ...fresh, status: 'SENDING' })

    await expect(
      messageDeliveryService.processPendingQueue()
    ).resolves.toMatchObject({
      processed: 1,
      delivered: 1,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(rows.get(stale.id)?.status).toBe('DELIVERED')
    expect(rows.get(fresh.id)?.status).toBe('SENDING')
  })

  it('keeps production messages out of the in-memory store', async () => {
    jest
      .spyOn(telegramClient, 'sendTelegramMessage')
      .mockResolvedValue({ ok: true, messageId: 'provider-id' })
    const env = process.env
    process.env = { ...env, NODE_ENV: 'production' }
    try {
      const messages = await Promise.all(
        Array.from({ length: 100 }, () => messageDeliveryService.send(input))
      )
      expect(rows.size).toBe(100)
      expect(messages.every((record) => record.status === 'DELIVERED')).toBe(
        true
      )
      const results = await Promise.all(
        messages.map(({ id }) => messageDeliveryService.getMessage(id))
      )
      expect(results.every((record) => record === null)).toBe(true)
    } finally {
      process.env = env
    }
  })
})
