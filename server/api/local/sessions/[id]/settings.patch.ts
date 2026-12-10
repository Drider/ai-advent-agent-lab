import { defineEventHandler, getRouterParam } from 'h3'
import { LOCAL_CHAT_LIMITS, resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../../../local-chat/config'
import { getLocalChatDatabase } from '../../../../local-chat/db'
import { LocalChatServiceError } from '../../../../local-chat/errors'
import { readLocalRequestBody, writeLocalChatError } from '../../../../local-chat/http'
import { createLocalChatRepository } from '../../../../local-chat/repository'

export default defineEventHandler(async (event) => {
  const sessionId = getRouterParam(event, 'id')
  if (!sessionId || sessionId.length > 128) {
    return writeLocalChatError(event, new LocalChatServiceError('SESSION_NOT_FOUND', 'Local session not found.', 404))
  }

  let rawBody: string
  try {
    rawBody = await readLocalRequestBody(event, 1_024)
  } catch (error) {
    return writeLocalChatError(event, error instanceof LocalChatServiceError
      ? error
      : new LocalChatServiceError('INVALID_REQUEST', 'Could not read the settings request.', 400))
  }

  let payload: unknown
  try { payload = JSON.parse(rawBody) as unknown } catch {
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Settings request must be valid JSON.', 400))
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Settings request must be an object.', 400))
  }

  const settings = payload as Record<string, unknown>
  const contextTokens = settings.contextTokens
  const maxOutputTokens = settings.maxOutputTokens
  const thinkEnabled = settings.thinkEnabled
  if (typeof contextTokens !== 'number' || !Number.isSafeInteger(contextTokens)
    || contextTokens < LOCAL_CHAT_LIMITS.minContextWindowTokens
    || contextTokens > LOCAL_CHAT_LIMITS.maxContextWindowTokens
    || typeof maxOutputTokens !== 'number' || !Number.isSafeInteger(maxOutputTokens)
    || maxOutputTokens < LOCAL_CHAT_LIMITS.minOutputTokens
    || maxOutputTokens > LOCAL_CHAT_LIMITS.maxOutputLimitTokens
    || maxOutputTokens >= contextTokens
    || typeof thinkEnabled !== 'boolean') {
    return writeLocalChatError(event, new LocalChatServiceError('INVALID_REQUEST', 'Local model settings are outside the allowed range.', 400))
  }

  try {
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    return createLocalChatRepository(getLocalChatDatabase(config.databasePath)).updateSessionSettings({
      id: sessionId,
      contextTokens,
      maxOutputTokens,
      thinkEnabled,
    })
  } catch (error) {
    return writeLocalChatError(event, error)
  }
})
