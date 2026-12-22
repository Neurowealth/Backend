import { downloadTwilioMedia } from '../../../src/whatsapp/mediaDownloader'
import {
  UnsupportedAudioError,
} from '../../../src/whatsapp/transcription/types'

jest.mock('../../../src/config', () => ({
  config: {
    whatsapp: { twilioSid: 'ACtest', twilioToken: 'test-token' },
    httpClient: { timeoutMs: 40 },
  },
}))

jest.mock('../../../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const originalFetch = global.fetch

describe('downloadTwilioMedia', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    global.fetch = jest.fn() as unknown as typeof fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  it('rejects an oversized Content-Length without reading the response body', async () => {
    const response = new Response(new ReadableStream<Uint8Array>(), {
      status: 200,
      headers: {
        'content-type': 'audio/ogg',
        'content-length': String(20 * 1024 * 1024),
      },
    })
    const getReader = jest.spyOn(response.body!, 'getReader')
    ;(global.fetch as jest.Mock).mockResolvedValue(response)

    await expect(
      downloadTwilioMedia('https://api.twilio.com/media/abc', 'audio/ogg')
    ).rejects.toBeInstanceOf(UnsupportedAudioError)

    expect(getReader).not.toHaveBeenCalled()
  })

  it('aborts when a streamed body exceeds the byte limit', async () => {
    const oversizedChunk = new Uint8Array(16 * 1024 * 1024 + 1)
    ;(global.fetch as jest.Mock).mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(oversizedChunk)
          },
        }),
        { status: 200, headers: { 'content-type': 'audio/ogg' } }
      )
    )

    await expect(
      downloadTwilioMedia('https://api.twilio.com/media/abc', 'audio/ogg')
    ).rejects.toBeInstanceOf(UnsupportedAudioError)
  })

  it('keeps the timeout active while the response body is stalled', async () => {
    ;(global.fetch as jest.Mock).mockImplementation(
      async (_url: string, init: RequestInit) => {
        const signal = init.signal!
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            signal.addEventListener('abort', () => {
              controller.error(new Error('aborted'))
            })
          },
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'audio/ogg' },
        })
      }
    )

    await expect(
      downloadTwilioMedia('https://api.twilio.com/media/abc', 'audio/ogg')
    ).rejects.toThrow(/timed out/)
  })

  it('does not forward Twilio credentials to a redirected CDN URL', async () => {
    ;(global.fetch as jest.Mock)
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example/media?signature=abc' },
        })
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { 'content-type': 'audio/ogg' },
        })
      )

    await downloadTwilioMedia(
      'https://api.twilio.com/media/abc',
      'audio/ogg'
    )

    expect((global.fetch as jest.Mock).mock.calls[0][1].headers).toEqual({
      Authorization: `Basic ${Buffer.from('ACtest:test-token').toString('base64')}`,
    })
    expect((global.fetch as jest.Mock).mock.calls[1][1].headers).toBeUndefined()
  })

  it('never sends Twilio credentials to a non-Twilio host', async () => {
    await expect(
      downloadTwilioMedia('https://attacker.example/media', 'audio/ogg')
    ).rejects.toBeInstanceOf(UnsupportedAudioError)
    expect(global.fetch).not.toHaveBeenCalled()
  })
})
