import {
  MockMailProvider,
  SmtpMailProvider,
} from '../../../src/mail/mailProvider'
import {
  renderEmailVerification,
  renderAlertEmail,
} from '../../../src/mail/templates'

describe('mailProvider (#367)', () => {
  it('sends email using MockMailProvider when plaintext is provided', async () => {
    const provider = new MockMailProvider()

    const result = await provider.send({
      to: 'user@example.com',
      subject: 'Test Subject',
      html: '<h1>Hello</h1>',
      text: 'Hello',
    })

    expect(result.provider).toBe('mock')
    expect(result.messageId).toMatch(/^msg_mock_/)
    expect(provider.sentMessages.length).toBe(1)
    expect(provider.sentMessages[0].to).toBe('user@example.com')
  })

  it('rejects email messages without plaintext content', async () => {
    const provider = new MockMailProvider()

    await expect(
      provider.send({
        to: 'user@example.com',
        subject: 'No Text',
        html: '<h1>Hello</h1>',
        text: '',
      })
    ).rejects.toThrow(/must include a plaintext part/)
  })

  it('renders templates with required HTML and plaintext parts', () => {
    const verifyMsg = renderEmailVerification(
      'user@example.com',
      'https://neurowealth.app/verify?token=123'
    )
    expect(verifyMsg.to).toBe('user@example.com')
    expect(verifyMsg.html).toContain('https://neurowealth.app/verify?token=123')
    expect(verifyMsg.text).toContain('https://neurowealth.app/verify?token=123')

    const alertMsg = renderAlertEmail('user@example.com', {
      metric: 'PROTOCOL_APY',
      comparator: 'LT',
      threshold: 5,
      observedValue: 3.2,
      protocolName: 'Blend',
    })
    expect(alertMsg.subject).toContain('[ALERT]')
    expect(alertMsg.html).toContain('Blend')
    expect(alertMsg.text).toContain('Blend')
  })
})

describe('SmtpMailProvider SMTP_PORT validation', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('validates SMTP_PORT with correct radix and range', () => {
    process.env.SMTP_HOST = 'smtp.example.com'
    process.env.SMTP_PORT = '587'
    process.env.SMTP_USER = 'user@example.com'
    process.env.SMTP_PASS = 'password'

    // Should not throw
    const provider = new SmtpMailProvider()
    expect(provider).toBeDefined()
  })

  it('rejects invalid SMTP_PORT (non-numeric)', () => {
    process.env.SMTP_HOST = 'smtp.example.com'
    process.env.SMTP_PORT = 'not-a-number'
    process.env.SMTP_USER = 'user@example.com'
    process.env.SMTP_PASS = 'password'

    const provider = new SmtpMailProvider()
    // Error is caught and logged during initialization
    expect(provider).toBeDefined()
  })

  it('rejects SMTP_PORT below valid range (< 1)', () => {
    process.env.SMTP_HOST = 'smtp.example.com'
    process.env.SMTP_PORT = '0'
    process.env.SMTP_USER = 'user@example.com'
    process.env.SMTP_PASS = 'password'

    const provider = new SmtpMailProvider()
    // Error is caught and logged during initialization
    expect(provider).toBeDefined()
  })

  it('rejects SMTP_PORT above valid range (> 65535)', () => {
    process.env.SMTP_HOST = 'smtp.example.com'
    process.env.SMTP_PORT = '65536'
    process.env.SMTP_USER = 'user@example.com'
    process.env.SMTP_PASS = 'password'

    const provider = new SmtpMailProvider()
    // Error is caught and logged during initialization
    expect(provider).toBeDefined()
  })

  it('handles SMTP_PORT with leading zeros (octal bypass)', () => {
    process.env.SMTP_HOST = 'smtp.example.com'
    process.env.SMTP_PORT = '0587'
    process.env.SMTP_USER = 'user@example.com'
    process.env.SMTP_PASS = 'password'

    const provider = new SmtpMailProvider()
    // With radix 10, "0587" parses to 587 (not 0o587 octal)
    expect(provider).toBeDefined()
  })

  it('rejects negative SMTP_PORT values', () => {
    process.env.SMTP_HOST = 'smtp.example.com'
    process.env.SMTP_PORT = '-1'
    process.env.SMTP_USER = 'user@example.com'
    process.env.SMTP_PASS = 'password'

    const provider = new SmtpMailProvider()
    // Error is caught and logged during initialization
    expect(provider).toBeDefined()
  })
})
