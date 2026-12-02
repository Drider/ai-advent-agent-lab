import { createError, defineEventHandler, getRouterParam, readBody, setHeader } from 'h3'
import { validateRagMode } from '../../../../shared/rag'
import { getChatDatabase } from '../../../persistence/db'
import { ChatStorageError, createSessionRepository } from '../../../persistence/session-repository'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const id = getRouterParam(event, 'id')
  if (!id) throw createError({ statusCode: 404, statusMessage: 'Session not found' })

  let mode
  try {
    const body = await readBody(event) as { mode?: unknown }
    mode = validateRagMode(body?.mode)
  } catch {
    throw createError({ statusCode: 400, statusMessage: 'RAG mode must be off or on' })
  }

  const db = getChatDatabase()
  try {
    createSessionRepository(db).setRagMode(id, mode)
  } catch (error) {
    if (error instanceof ChatStorageError && error.code === 'SESSION_NOT_FOUND') {
      throw createError({ statusCode: 404, statusMessage: 'Session not found' })
    }
    if (error instanceof ChatStorageError && error.code === 'SESSION_RUNNING') {
      throw createError({ statusCode: 409, statusMessage: 'RAG mode cannot be changed while the chat is responding.' })
    }
    throw error
  }
  const updated = db.prepare('SELECT revision FROM sessions WHERE id = ?').get(id) as { revision: number }
  return { mode, revision: updated.revision }
})
