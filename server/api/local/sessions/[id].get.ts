import { defineEventHandler, getRouterParam, setResponseStatus } from 'h3'
import { resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../../local-chat/config'
import { getLocalChatDatabase } from '../../../local-chat/db'
import { createLocalChatRepository } from '../../../local-chat/repository'

export default defineEventHandler((event) => {
  const id = getRouterParam(event, 'id')
  if (!id || id.length > 128) {
    setResponseStatus(event, 404)
    return { error: { code: 'SESSION_NOT_FOUND', message: 'Локальный диалог не найден.' } }
  }

  try {
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    const session = createLocalChatRepository(getLocalChatDatabase(config.databasePath)).getSession(id)
    if (!session) {
      setResponseStatus(event, 404)
      return { error: { code: 'SESSION_NOT_FOUND', message: 'Локальный диалог не найден.' } }
    }
    return session
  } catch (error) {
    setResponseStatus(event, 503)
    console.error('[local-chat] failed to read local session', error instanceof Error ? error.message : String(error))
    return { error: { code: 'PERSISTENCE_FAILED', message: 'Не удалось прочитать локальный диалог.' } }
  }
})
