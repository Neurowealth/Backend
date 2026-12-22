import { config } from '../config'
import { logger } from '../utils/logger'
import {
  TranscriptionUnavailableError,
  UnsupportedAudioError,
  isSupportedAudioType,
} from './transcription/types'

export interface DownloadedMedia {
  buffer: Buffer
  contentType: string
}

const MAX_MEDIA_BYTES = 16 * 1024 * 1024

export async function downloadTwilioMedia(
  mediaUrl: string,
  declaredContentType: string
): Promise<DownloadedMedia> {
  if (declaredContentType && !isSupportedAudioType(declaredContentType)) {
    throw new UnsupportedAudioError(
      `Unsupported audio content type: ${declaredContentType}`
    )
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(mediaUrl)
  } catch {
    throw new UnsupportedAudioError('Invalid Twilio media URL')
  }

  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.hostname !== 'api.twilio.com' ||
    parsedUrl.username ||
    parsedUrl.password
  ) {
    throw new UnsupportedAudioError(
      'Media URL must use the trusted https://api.twilio.com host'
    )
  }

  const sid = config.whatsapp.twilioSid
  const token = config.whatsapp.twilioToken
  if (!sid || !token) {
    throw new TranscriptionUnavailableError(
      'Twilio credentials not configured for media download'
    )
  }

  const auth = Buffer.from(`${sid}:${token}`).toString('base64')
  const controller = new AbortController()
  const timeoutMs = config.httpClient.timeoutMs
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    let response = await fetch(mediaUrl, {
      headers: { Authorization: `Basic ${auth}` },
      signal: controller.signal,
      redirect: 'manual',
    })

    // Twilio media endpoints may redirect to a signed CDN URL. Fetch that
    // URL without account credentials; the signed URL is its own authorization.
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) {
        throw new TranscriptionUnavailableError(
          'Twilio media redirect did not include a location'
        )
      }
      const redirectUrl = new URL(location, mediaUrl)
      if (redirectUrl.protocol !== 'https:') {
        throw new UnsupportedAudioError(
          'Twilio media redirect must use HTTPS'
        )
      }
      response = await fetch(redirectUrl, { signal: controller.signal })
    }

    if (!response.ok) {
      logger.warn(`[Media] Twilio media download HTTP ${response.status}`)
      throw new TranscriptionUnavailableError(
        `Media download error (HTTP ${response.status})`
      )
    }

    const contentLength = response.headers.get('content-length')
    if (contentLength && /^\d+$/.test(contentLength)) {
      const declaredLength = Number(contentLength)
      if (declaredLength > MAX_MEDIA_BYTES) {
        controller.abort()
        throw new UnsupportedAudioError(
          `Audio is too large (${declaredLength} bytes)`
        )
      }
    }

    const resolvedType =
      response.headers.get('content-type')?.split(';')[0]?.trim() ||
      declaredContentType

    if (!isSupportedAudioType(resolvedType)) {
      throw new UnsupportedAudioError(
        `Unsupported audio content type: ${resolvedType}`
      )
    }

    if (!response.body) {
      throw new TranscriptionUnavailableError(
        'Media download returned an empty response body'
      )
    }

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue

      totalBytes += value.byteLength
      if (totalBytes > MAX_MEDIA_BYTES) {
        controller.abort()
        await reader.cancel().catch(() => undefined)
        throw new UnsupportedAudioError(
          `Audio is too large (${totalBytes} bytes)`
        )
      }
      chunks.push(value)
    }

    return {
      buffer: Buffer.concat(
        chunks.map((chunk) => Buffer.from(chunk)),
        totalBytes
      ),
      contentType: resolvedType,
    }
  } catch (err) {
    if (
      err instanceof UnsupportedAudioError ||
      err instanceof TranscriptionUnavailableError
    ) {
      throw err
    }
    if (controller.signal.aborted) {
      throw new TranscriptionUnavailableError(
        `Media download timed out after ${timeoutMs}ms`
      )
    }
    throw new TranscriptionUnavailableError(
      `Media download failed: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    clearTimeout(timer)
  }
}
