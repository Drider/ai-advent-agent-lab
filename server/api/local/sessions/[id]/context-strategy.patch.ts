import { defineEventHandler, getRouterParam } from 'h3'
import { validateContextStrategySettings } from '../../../../../shared/chat'
import { resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../../../local-chat/config'
import { getLocalChatDatabase } from '../../../../local-chat/db'
import { LocalChatServiceError } from '../../../../local-chat/errors'
import { readLocalRequestBody, writeLocalChatError } from '../../../../local-chat/http'
import { createLocalChatRepository } from '../../../../local-chat/repository'

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')
  if (!id || id.length > 128) {
    return writeLocalChatError(event, new LocalChatServiceError('SESSION_NOT_FOUND', 'Local session not found.', 404))
  }
  try {
    const body = await readLocalRequestBody(event, 1_024)
    let settings
    try { settings = validateContextStrategySettings(JSON.parse(body)) } catch {
      throw new LocalChatServiceError('INVALID_REQUEST', 'Invalid context strategy settings.', 400)
    }
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    return createLocalChatRepository(getLocalChatDatabase(config.databasePath)).updateContextStrategy(id, settings)
  } catch (error) {
    return writeLocalChatError(event, error)
  }
})
