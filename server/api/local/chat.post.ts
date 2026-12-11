import { createUIMessageStreamResponse } from 'ai'
import { defineEventHandler, sendWebResponse } from 'h3'
import type { LocalChatSendRequest } from '../../../shared/local-chat'
import { LOCAL_CHAT_LIMITS, resolveLocalChatConfig, resolveLocalRagConfig, type LocalChatRuntimeConfig } from '../../local-chat/config'
import { prepareLocalRagContext } from '../../local-chat/rag'
import { bindLocalResponseDisconnect } from '../../local-chat/disconnect'
import { LocalChatServiceError, localChatError, toLocalChatServiceError } from '../../local-chat/errors'
import { readLocalRequestBody, writeLocalChatError } from '../../local-chat/http'
import { getLocalChatDatabase } from '../../local-chat/db'
import { createOllamaClient } from '../../local-chat/ollama-client'
import { createLocalChatRepository, LocalChatRepositoryError } from '../../local-chat/repository'
import { getLocalRequestRegistry } from '../../local-chat/request-registry'
import { createLocalChatStream } from '../../local-chat/service'

const MODEL_ID_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._:/+-]{0,255}$/u
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

function parseSendRequest(payload: unknown): LocalChatSendRequest {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new LocalChatServiceError('INVALID_REQUEST', 'Request body must be an object.', 400)
  }
  const body = payload as Record<string, unknown>
  if (typeof body.sessionId !== 'string' || !UUID_PATTERN.test(body.sessionId)
    || typeof body.requestId !== 'string' || !UUID_PATTERN.test(body.requestId)
    || typeof body.modelId !== 'string' || !MODEL_ID_PATTERN.test(body.modelId)
    || typeof body.message !== 'object' || body.message === null || Array.isArray(body.message)) {
    throw new LocalChatServiceError('INVALID_REQUEST', 'Session, request, model, or message ID is invalid.', 400)
  }
  const message = body.message as Record<string, unknown>
  if (typeof message.id !== 'string' || !UUID_PATTERN.test(message.id)
    || typeof message.text !== 'string'
    || !message.text.trim()
    || Buffer.byteLength(message.text, 'utf8') > LOCAL_CHAT_LIMITS.userTextBytes) {
    throw new LocalChatServiceError('INVALID_REQUEST', 'Message must contain up to 16,384 UTF-8 bytes of text.', 400)
  }
  return {
    sessionId: body.sessionId,
    requestId: body.requestId,
    modelId: body.modelId,
    message: { id: message.id, text: message.text },
  }
}

export default defineEventHandler(async (event) => {
  let rawBody: string | undefined
  try { rawBody = await readLocalRequestBody(event, LOCAL_CHAT_LIMITS.requestBodyBytes) } catch (error) {
    return writeLocalChatError(event, error instanceof LocalChatServiceError
      ? error
      : new LocalChatServiceError('INVALID_REQUEST', 'Could not read the request body.', 400))
  }
  if (!rawBody || Buffer.byteLength(rawBody, 'utf8') > LOCAL_CHAT_LIMITS.requestBodyBytes) {
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Request body is empty or too large.', 400))
  }

  let request: LocalChatSendRequest
  try { request = parseSendRequest(JSON.parse(rawBody) as unknown) } catch (error) {
    if (error instanceof LocalChatServiceError) return writeLocalChatError(event, error)
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Request body must be valid JSON.', 400))
  }

  let config: ReturnType<typeof resolveLocalChatConfig>
  try {
    config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
  } catch (error) {
    console.error('[local-chat] invalid local chat configuration', error instanceof Error ? error.message : String(error))
    return writeLocalChatError(event, new LocalChatServiceError('OLLAMA_UNAVAILABLE', 'Local chat configuration is invalid.', 503))
  }

  let repository: ReturnType<typeof createLocalChatRepository>
  try {
    repository = createLocalChatRepository(getLocalChatDatabase(config.databasePath))
  } catch (error) {
    console.error('[local-chat] database could not be opened', error instanceof Error ? error.message : String(error))
    return writeLocalChatError(event, new LocalChatServiceError('PERSISTENCE_FAILED', 'Could not open the local chat database.', 503))
  }

  let handle: ReturnType<ReturnType<typeof getLocalRequestRegistry>['acquire']>['handle'] | undefined
  let reservedRequest = false
  try {
    const registry = getLocalRequestRegistry()
    const acquired = registry.acquire(request.sessionId, request.requestId)
    handle = acquired.handle
    const reservation = repository.beginRequest(request)
    reservedRequest = true
    if (acquired.cancelledBeforeStart) {
      handle.abort(new LocalChatServiceError('REQUEST_CANCELLED', 'Cancelled before generation started.', 499))
    }

    bindLocalResponseDisconnect(event, handle)
    const stream = createLocalChatStream({
      request,
      assistantMessageId: reservation.assistantMessageId,
      handle,
      repository,
      client: createOllamaClient({ baseURL: config.baseURL }),
      prepareRag: input => prepareLocalRagContext({
        ...input,
        config: resolveLocalRagConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig, config),
      }),
    })
    const response = createUIMessageStreamResponse({
      stream,
      headers: { 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' },
    })
    await sendWebResponse(event, response)
    return undefined
  } catch (error) {
    if (reservedRequest && handle) {
      try {
        const partial = repository.getSession(request.sessionId)?.messages.find(message => message.requestId === request.requestId && message.role === 'assistant')?.text ?? ''
        const serviceError = handle.signal.aborted
          ? new LocalChatServiceError('REQUEST_CANCELLED', 'The local request was cancelled.', 499)
          : toLocalChatServiceError(error)
        repository.finishRequest({
          requestId: request.requestId,
          text: partial,
          status: serviceError.code === 'REQUEST_CANCELLED' ? 'stopped' : 'failed',
          error: localChatError(serviceError.code),
        })
      } catch (persistError) {
        console.error('[local-chat] failed to close request after setup error', persistError instanceof Error ? persistError.message : String(persistError))
      }
    }
    handle?.finish()
    const responseError = !reservedRequest && !(error instanceof LocalChatServiceError) && !(error instanceof LocalChatRepositoryError)
      ? new LocalChatServiceError('PERSISTENCE_FAILED', 'Could not save the local request.', 503)
      : error
    return writeLocalChatError(event, responseError)
  }
})
