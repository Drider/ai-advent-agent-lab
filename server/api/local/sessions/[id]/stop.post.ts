import { defineEventHandler, getRouterParam, setResponseStatus } from 'h3'
import { LOCAL_CHAT_LIMITS, resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../../../local-chat/config'
import { getLocalChatDatabase } from '../../../../local-chat/db'
import { LocalChatServiceError } from '../../../../local-chat/errors'
import { readLocalRequestBody, writeLocalChatError } from '../../../../local-chat/http'
import { createLocalChatRepository } from '../../../../local-chat/repository'
import { getLocalRequestRegistry } from '../../../../local-chat/request-registry'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

export default defineEventHandler(async (event) => {
  const sessionId = getRouterParam(event, 'id')
  if (!sessionId || !UUID_PATTERN.test(sessionId)) {
    return writeLocalChatError(event, new LocalChatServiceError('SESSION_NOT_FOUND', 'Local session not found.', 404))
  }

  let rawBody: string | undefined
  try { rawBody = await readLocalRequestBody(event, 1024) } catch (error) {
    return writeLocalChatError(event, error instanceof LocalChatServiceError
      ? error
      : new LocalChatServiceError('INVALID_REQUEST', 'Could not read the stop request.', 400))
  }
  if (!rawBody) {
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Stop request is empty.', 400))
  }

  let payload: unknown
  try { payload = JSON.parse(rawBody) as unknown } catch {
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Stop request must be valid JSON.', 400))
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
    || !('requestId' in payload) || typeof payload.requestId !== 'string' || !UUID_PATTERN.test(payload.requestId)) {
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Request ID is invalid.', 400))
  }
  const requestId = payload.requestId

  try {
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    const repository = createLocalChatRepository(getLocalChatDatabase(config.databasePath))
    if (!repository.hasSession(sessionId)) {
      return writeLocalChatError(event, new LocalChatServiceError('SESSION_NOT_FOUND', 'Local session not found.', 404))
    }
    const existing = repository.getRequest(sessionId, requestId)
    if (existing && existing.status !== 'running') return { status: existing.status, cancelled: false }

    const reason = new LocalChatServiceError('REQUEST_CANCELLED', 'Cancelled by the user.', 499)
    const cancellation = getLocalRequestRegistry().cancel(sessionId, requestId, reason)
    if (!existing) {
      setResponseStatus(event, 202)
      return { status: 'pending', cancelled: true }
    }
    if (!cancellation.active) {
      return writeLocalChatError(event, new LocalChatServiceError('CANCEL_TIMEOUT', 'The running local request could not be reached for cancellation.', 504))
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      cancellation.active.done,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, LOCAL_CHAT_LIMITS.cancelTimeoutMs) }),
    ])
    if (timer) clearTimeout(timer)

    const finalRequest = repository.getRequest(sessionId, requestId)
    if (!finalRequest || finalRequest.status === 'running') {
      return writeLocalChatError(event, new LocalChatServiceError('CANCEL_TIMEOUT', 'Ollama has not acknowledged cancellation yet.', 504))
    }
    return { status: finalRequest.status, cancelled: finalRequest.status === 'stopped' }
  } catch (error) {
    return writeLocalChatError(event, error instanceof LocalChatServiceError
      ? error
      : new LocalChatServiceError('PERSISTENCE_FAILED', 'Could not read the local request status.', 503))
  }
})
