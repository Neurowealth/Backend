import db from '../../src/db'
import {
  generateUnsubscribeToken,
  processUnsubscribe,
  verifyUnsubscribeToken,
} from '../../src/notifications/service'

jest.mock('../../src/db', () => ({
  __esModule: true,
  default: {
    notificationPreference: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
    notificationPreferenceAuditLog: {
      create: jest.fn(),
    },
  },
}))

const mockDb = db as any

describe('unsubscribe tokens', () => {
  beforeEach(() => {
    process.env.UNSUBSCRIBE_TOKEN_SECRET =
      'test-secret-that-is-long-enough-for-hmac'
    jest.clearAllMocks()
    mockDb.notificationPreference.findUnique.mockResolvedValue(null)
    mockDb.notificationPreference.upsert.mockImplementation(
      async ({ create }: any) => create
    )
    mockDb.notificationPreferenceAuditLog.create.mockResolvedValue({})
  })

  afterEach(() => {
    delete process.env.UNSUBSCRIBE_TOKEN_SECRET
  })

  it('rejects a token forged with a different user id', () => {
    const token = generateUnsubscribeToken('user-a')

    expect(verifyUnsubscribeToken(token, 'user-a')).toBe(true)
    expect(verifyUnsubscribeToken(token, 'user-b')).toBe(false)
  })

  it('binds a token to its channel and category (#879)', () => {
    const token = generateUnsubscribeToken('user-a', 'email', 'marketing')

    expect(verifyUnsubscribeToken(token, 'user-a', 'email', 'marketing')).toBe(
      true
    )
    expect(verifyUnsubscribeToken(token, 'user-a', 'sms', 'marketing')).toBe(
      false
    )
    expect(
      verifyUnsubscribeToken(token, 'user-a', 'email', 'risk_alerts')
    ).toBe(false)
    // Omitting category must not widen a category-scoped token.
    expect(verifyUnsubscribeToken(token, 'user-a', 'email')).toBe(false)
  })

  it('rejects a category-scoped token when the request omits category (#879)', async () => {
    const token = generateUnsubscribeToken('user-a', 'email', 'marketing')

    await expect(
      processUnsubscribe({
        userId: 'user-a',
        channel: 'email',
        token,
      })
    ).rejects.toThrow(/Invalid or expired unsubscribe token/)
    expect(mockDb.notificationPreference.upsert).not.toHaveBeenCalled()
  })

  it('records the real prior preference value in the unsubscribe audit entry (#879)', async () => {
    mockDb.notificationPreference.findUnique.mockResolvedValue({
      userId: 'user-a',
      channel: 'email',
      category: 'marketing',
      enabled: false,
    })
    const token = generateUnsubscribeToken('user-a', 'email', 'marketing')

    await processUnsubscribe({
      userId: 'user-a',
      channel: 'email',
      category: 'marketing',
      token,
      reason: 'too many emails',
    })

    const audits = mockDb.notificationPreferenceAuditLog.create.mock.calls.map(
      (call: any[]) => call[0].data
    )
    const unsubscribeAudit = audits.find(
      (entry: any) => entry.action === 'unsubscribed'
    )
    expect(unsubscribeAudit).toMatchObject({
      userId: 'user-a',
      channel: 'email',
      category: 'marketing',
      previousValue: false,
      newValue: false,
    })
  })
})
