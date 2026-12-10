import { defineEventHandler, getQuery, setResponseStatus } from 'h3'
import { LOCAL_CHAT_LIMITS, resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../../local-chat/config'
import { getLocalChatDatabase } from '../../../local-chat/db'
import { createLocalChatRepository } from '../../../local-chat/repository'

export default defineEventHandler((event) => {
  try {
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    const query = getQuery(event)
    const rawLimit = query.limit
    let limit: number = LOCAL_CHAT_LIMITS.defaultPageSize
    if (rawLimit !== undefined) {
      const value = Array.isArray(rawLimit) ? rawLimit[0] : rawLimit
      if (typeof value !== 'string' || !/^\d{1,3}$/u.test(value)) {
        setResponseStatus(event, 400)
        return { error: { code: 'INVALID_REQUEST', message: 'Укажите корректный размер страницы.' } }
      }
      limit = Number(value)
      if (limit < 1 || limit > LOCAL_CHAT_LIMITS.maxPageSize) {
        setResponseStatus(event, 400)
        return { error: { code: 'INVALID_REQUEST', message: 'Размер страницы должен быть от 1 до 100.' } }
      }
    }
    const rawCursor = query.cursor
    const cursor = typeof rawCursor === 'string' ? rawCursor : undefined
    const page = createLocalChatRepository(getLocalChatDatabase(config.databasePath)).listSessions({ limit, ...(cursor ? { cursor } : {}) })
    return page
  } catch (error) {
    if (error instanceof Error && error.message === 'Invalid local session cursor.') {
      setResponseStatus(event, 400)
      return { error: { code: 'INVALID_REQUEST', message: 'Указатель страницы диалогов повреждён.' } }
    }
    setResponseStatus(event, 503)
    console.error('[local-chat] failed to list local sessions', error instanceof Error ? error.message : String(error))
    return { error: { code: 'PERSISTENCE_FAILED', message: 'Не удалось прочитать список локальных диалогов.' } }
  }
})
