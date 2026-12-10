import { getRequestWebStream, setResponseStatus, type H3Event } from 'h3'
import type { LocalChatError } from '../../shared/local-chat'
import { LocalChatServiceError, localChatError, toLocalChatServiceError } from './errors'

export function writeLocalChatError(event: H3Event, error: unknown): { error: LocalChatError } {
  const serviceError = toLocalChatServiceError(error)
  setResponseStatus(event, serviceError.statusCode)
  return { error: localChatError(serviceError.code) }
}

export async function readLocalRequestBody(event: H3Event, maxBytes: number): Promise<string> {
  const stream = getRequestWebStream(event)
  if (!stream) return ''
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  let tooLarge = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) {
        tooLarge = true
        chunks.length = 0
        continue
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (tooLarge) throw new LocalChatServiceError('INVALID_REQUEST', 'Request body exceeds the allowed size.', 413)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))))
  } catch {
    throw new LocalChatServiceError('INVALID_REQUEST', 'Request body is not valid UTF-8.', 400)
  }
}
