import { defineEventHandler, setResponseStatus } from 'h3'
import { LOCAL_CHAT_LIMITS, resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../../local-chat/config'
import { getLocalChatDatabase } from '../../../local-chat/db'
import { LocalChatServiceError } from '../../../local-chat/errors'
import { createLocalChatRepository } from '../../../local-chat/repository'
import { readLocalRequestBody, writeLocalChatError } from '../../../local-chat/http'

const MODEL_ID_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._:/+-]{0,255}$/u

export default defineEventHandler(async (event) => {
  let rawBody: string
  try { rawBody = await readLocalRequestBody(event, LOCAL_CHAT_LIMITS.requestBodyBytes) } catch (error) {
    return writeLocalChatError(event, error instanceof LocalChatServiceError
      ? error
      : new LocalChatServiceError('INVALID_REQUEST', 'Could not read the local session request.', 400))
  }
  if (!rawBody) {
    setResponseStatus(event, 400)
    return { error: { code: 'INVALID_REQUEST', message: 'Тело запроса пустое или превышает допустимый размер.' } }
  }

  let payload: unknown
  try { payload = JSON.parse(rawBody) } catch {
    setResponseStatus(event, 400)
    return { error: { code: 'INVALID_REQUEST', message: 'Запрос должен содержать корректный JSON.' } }
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
    || !('modelId' in payload) || typeof payload.modelId !== 'string'
    || !MODEL_ID_PATTERN.test(payload.modelId)) {
    setResponseStatus(event, 400)
    return { error: { code: 'INVALID_REQUEST', message: 'Выберите корректный ID локальной модели.' } }
  }

  try {
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    const session = createLocalChatRepository(getLocalChatDatabase(config.databasePath)).createSession({ modelId: payload.modelId })
    setResponseStatus(event, 201)
    return session
  } catch (error) {
    setResponseStatus(event, 503)
    console.error('[local-chat] failed to create local session', error instanceof Error ? error.message : String(error))
    return { error: { code: 'PERSISTENCE_FAILED', message: 'Не удалось создать локальный диалог.' } }
  }
})
