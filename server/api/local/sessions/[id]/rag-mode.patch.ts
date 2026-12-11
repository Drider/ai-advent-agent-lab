import { defineEventHandler, getRouterParam } from 'h3'
import { resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../../../local-chat/config'
import { getLocalChatDatabase } from '../../../../local-chat/db'
import { LocalChatServiceError } from '../../../../local-chat/errors'
import { readLocalRequestBody, writeLocalChatError } from '../../../../local-chat/http'
import { createLocalChatRepository } from '../../../../local-chat/repository'

export default defineEventHandler(async (event) => {
  try {
    const id = getRouterParam(event, 'id')
    if (!id || id.length > 128) throw new LocalChatServiceError('SESSION_NOT_FOUND', 'Local session not found.', 404)
    const raw = await readLocalRequestBody(event, 1_024)
    let payload: unknown
    try { payload = JSON.parse(raw) } catch {
      throw new LocalChatServiceError('INVALID_REQUEST', 'RAG mode request must be valid JSON.', 400)
    }
    if (!payload || typeof payload !== 'object' || !('mode' in payload) || (payload.mode !== 'on' && payload.mode !== 'off')) {
      throw new LocalChatServiceError('INVALID_REQUEST', 'RAG mode must be on or off.', 400)
    }
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    return createLocalChatRepository(getLocalChatDatabase(config.databasePath))
      .updateSessionRagMode(id, payload.mode)
  } catch (error) {
    return writeLocalChatError(event, error)
  }
})
