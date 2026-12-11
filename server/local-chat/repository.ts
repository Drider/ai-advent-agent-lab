import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  LocalChatError,
  LocalChatSendRequest,
  LocalContextState,
  LocalMessage,
  LocalRagMetadata,
  LocalRequest,
  LocalRequestStatus,
  LocalSession,
  LocalSessionDetail,
  LocalSessionPage,
} from '../../shared/local-chat'
import { LOCAL_CHAT_LIMITS } from './config'
import { validateRagMode, type RagMessageMetadata, type RagMode } from '../../shared/rag'
import { validateContextStrategySettings, type ChatContextStrategySettings } from '../../shared/chat'

interface SessionRow {
  id: string
  title: string
  model_id: string
  context_tokens: number
  max_output_tokens: number
  think_enabled: number
  rag_mode: RagMode
  context_strategy_json: string
  context_state_json: string
  created_at: string
  updated_at: string
}

interface RequestRow {
  id: string
  session_id: string
  model_id: string
  status: LocalRequestStatus
  error_json: string | null
  limit_reached: number
  prompt_tokens: number | null
  started_at: string
  finished_at: string | null
}

interface MessageRow {
  rag_json: string | null
  id: string
  request_id: string
  position: number
  role: 'user' | 'assistant'
  text: string
  status: LocalMessage['status']
  model_id: string
  error_json: string | null
  limit_reached: number
  created_at: string
  updated_at: string
}

export class LocalChatRepositoryError extends Error {
  constructor(readonly code: 'SESSION_NOT_FOUND' | 'REQUEST_CONFLICT' | 'LOCAL_MODEL_BUSY' | 'REQUEST_CANCELLED', message: string) {
    super(message)
    this.name = 'LocalChatRepositoryError'
  }
}

function sessionFromRow(row: SessionRow): LocalSession {
  return {
    id: row.id,
    title: row.title,
    modelId: row.model_id,
    contextTokens: row.context_tokens,
    maxOutputTokens: row.max_output_tokens,
    thinkEnabled: row.think_enabled === 1,
    ragMode: row.rag_mode,
    contextStrategy: validateContextStrategySettings(JSON.parse(row.context_strategy_json)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function requestFromRow(row: RequestRow): LocalRequest {
  return {
    id: row.id,
    sessionId: row.session_id,
    modelId: row.model_id,
    status: row.status,
    error: row.error_json ? JSON.parse(row.error_json) as LocalChatError : null,
    limitReached: row.limit_reached === 1,
    promptTokens: row.prompt_tokens,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function messageFromRow(row: MessageRow): LocalMessage {
  return {
    id: row.id,
    requestId: row.request_id,
    position: row.position,
    role: row.role,
    text: row.text,
    status: row.status,
    modelId: row.model_id,
    ...(row.error_json ? { error: JSON.parse(row.error_json) as LocalChatError } : {}),
    ...(row.limit_reached === 1 ? { limitReached: true } : {}),
    ...(row.rag_json ? { rag: JSON.parse(row.rag_json) as LocalRagMetadata } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function titleFromMessage(text: string): string {
  return Array.from(text.trim()).slice(0, 60).join('') || 'Новый локальный диалог'
}

function decodeCursor(cursor: string): { updatedAt: string; id: string } | undefined {
  if (!cursor) return undefined
  try {
    const [updatedAt, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('\0')
    if (!updatedAt || !id || id.length > 128) return undefined
    return { updatedAt, id }
  } catch {
    return undefined
  }
}

function encodeCursor(session: LocalSession): string {
  return Buffer.from(`${session.updatedAt}\0${session.id}`).toString('base64url')
}

function requestHash(input: LocalChatSendRequest): string {
  return createHash('sha256').update(JSON.stringify({
    sessionId: input.sessionId,
    modelId: input.modelId,
    messageId: input.message.id,
    text: input.message.text,
  })).digest('hex')
}

export interface LocalChatRepository {
  updateContextStrategy(id: string, settings: ChatContextStrategySettings): LocalSession
  saveContextState(sessionId: string, requestId: string, state: LocalContextState): void
  updateSessionRagMode(id: string, mode: RagMode): LocalSession
  saveRagMetadata(requestId: string, rag: RagMessageMetadata): void
  createSession(input: { modelId: string }): LocalSession
  updateSessionSettings(input: { id: string; contextTokens: number; maxOutputTokens: number; thinkEnabled: boolean }): LocalSession
  listSessions(input: { limit: number; cursor?: string }): LocalSessionPage
  getSession(id: string): LocalSessionDetail | null
  getRequest(sessionId: string, requestId: string): LocalRequest | null
  beginRequest(input: LocalChatSendRequest): { request: LocalRequest; assistantMessageId: string }
  savePartial(requestId: string, text: string): boolean
  finishRequest(input: {
    requestId: string
    text: string
    status: Exclude<LocalRequestStatus, 'running'>
    error?: LocalChatError
    limitReached?: boolean
    promptTokens?: number | null
    rag?: LocalRagMetadata
  }): LocalRequest
  recoverRunningRequests(): number
  hasSession(id: string): boolean
}

export function createLocalChatRepository(db: Database.Database): LocalChatRepository {
  const runTransaction = <T>(callback: () => T): T => db.transaction(callback).immediate()
  const getRequestRow = db.prepare('SELECT * FROM local_requests WHERE id = ?')

  function updateContextStrategy(id: string, settings: ChatContextStrategySettings): LocalSession {
    const validated = validateContextStrategySettings(settings)
    return runTransaction(() => {
      if (!hasSession(id)) throw new LocalChatRepositoryError('SESSION_NOT_FOUND', 'Local session not found.')
      if (db.prepare("SELECT 1 FROM local_requests WHERE session_id = ? AND status = 'running'").get(id)) {
        throw new LocalChatRepositoryError('LOCAL_MODEL_BUSY', 'Context strategy cannot change during a request.')
      }
      db.prepare('UPDATE local_sessions SET context_strategy_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(validated), new Date().toISOString(), id)
      return sessionFromRow(db.prepare('SELECT * FROM local_sessions WHERE id = ?').get(id) as SessionRow)
    })
  }

  function saveContextState(sessionId: string, requestId: string, state: LocalContextState): void {
    const result = db.prepare(`UPDATE local_sessions SET context_state_json = ? WHERE id = ?
      AND EXISTS (SELECT 1 FROM local_requests WHERE id = ? AND session_id = ? AND status = 'running')`)
      .run(JSON.stringify(state), sessionId, requestId, sessionId)
    if (result.changes !== 1) throw new Error('Local request is no longer running.')
  }

  function updateSessionRagMode(id: string, mode: RagMode): LocalSession {
    validateRagMode(mode)
    return runTransaction(() => {
      if (!hasSession(id)) throw new LocalChatRepositoryError('SESSION_NOT_FOUND', 'Local session not found.')
      if (db.prepare("SELECT 1 FROM local_requests WHERE session_id = ? AND status = 'running'").get(id)) {
        throw new LocalChatRepositoryError('LOCAL_MODEL_BUSY', 'RAG mode cannot change during a request.')
      }
      db.prepare('UPDATE local_sessions SET rag_mode = ?, updated_at = ? WHERE id = ?')
        .run(mode, new Date().toISOString(), id)
      return sessionFromRow(db.prepare('SELECT * FROM local_sessions WHERE id = ?').get(id) as SessionRow)
    })
  }

  function saveRagMetadata(requestId: string, rag: RagMessageMetadata): void {
    const result = db.prepare(`UPDATE local_messages SET rag_json = ?, updated_at = ?
      WHERE request_id = ? AND role = 'assistant'
        AND EXISTS (SELECT 1 FROM local_requests WHERE id = ? AND status = 'running')`)
      .run(JSON.stringify(rag), new Date().toISOString(), requestId, requestId)
    if (result.changes !== 1) throw new Error('Local request is no longer running.')
  }

  function hasSession(id: string): boolean {
    return Boolean(db.prepare('SELECT 1 FROM local_sessions WHERE id = ?').get(id))
  }

  function createSession(input: { modelId: string }): LocalSession {
    const id = randomUUID()
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO local_sessions (id, title, model_id, created_at, updated_at)
      VALUES (?, 'Новый локальный диалог', ?, ?, ?)`).run(id, input.modelId, now, now)
    return sessionFromRow(db.prepare('SELECT * FROM local_sessions WHERE id = ?').get(id) as SessionRow)
  }

  function updateSessionSettings(input: { id: string; contextTokens: number; maxOutputTokens: number; thinkEnabled: boolean }): LocalSession {
    return runTransaction(() => {
      const sessionExists = db.prepare('SELECT 1 FROM local_sessions WHERE id = ?').get(input.id)
      if (!sessionExists) throw new LocalChatRepositoryError('SESSION_NOT_FOUND', 'Local session not found.')
      const running = db.prepare("SELECT 1 FROM local_requests WHERE session_id = ? AND status = 'running' LIMIT 1").get(input.id)
      if (running) throw new LocalChatRepositoryError('LOCAL_MODEL_BUSY', 'Local model settings cannot change during a request.')

      db.prepare(`UPDATE local_sessions SET context_tokens = ?, max_output_tokens = ?, think_enabled = ?, updated_at = ?
        WHERE id = ?`).run(input.contextTokens, input.maxOutputTokens, input.thinkEnabled ? 1 : 0, new Date().toISOString(), input.id)
      return sessionFromRow(db.prepare('SELECT * FROM local_sessions WHERE id = ?').get(input.id) as SessionRow)
    })
  }

  function listSessions(input: { limit: number; cursor?: string }): LocalSessionPage {
    const limit = Math.max(1, Math.min(LOCAL_CHAT_LIMITS.maxPageSize, Math.trunc(input.limit)))
    const cursor = input.cursor ? decodeCursor(input.cursor) : undefined
    if (input.cursor && !cursor) throw new Error('Invalid local session cursor.')
    const rows = cursor
      ? db.prepare(`SELECT * FROM local_sessions
          WHERE updated_at < ? OR (updated_at = ? AND id < ?)
          ORDER BY updated_at DESC, id DESC LIMIT ?`).all(cursor.updatedAt, cursor.updatedAt, cursor.id, limit + 1) as SessionRow[]
      : db.prepare('SELECT * FROM local_sessions ORDER BY updated_at DESC, id DESC LIMIT ?').all(limit + 1) as SessionRow[]
    const hasMore = rows.length > limit
    const items = rows.slice(0, limit).map(sessionFromRow)
    return { items, nextCursor: hasMore && items.length ? encodeCursor(items[items.length - 1]!) : null }
  }

  function getSession(id: string): LocalSessionDetail | null {
    const sessionRow = db.prepare('SELECT * FROM local_sessions WHERE id = ?').get(id) as SessionRow | undefined
    if (!sessionRow) return null
    const messageRows = db.prepare('SELECT * FROM local_messages WHERE session_id = ? ORDER BY position ASC').all(id) as MessageRow[]
    const lastRequestRow = db.prepare('SELECT * FROM local_requests WHERE session_id = ? ORDER BY started_at DESC, id DESC LIMIT 1').get(id) as RequestRow | undefined
    return {
      session: sessionFromRow(sessionRow),
      messages: messageRows.map(messageFromRow),
      lastRequest: lastRequestRow ? requestFromRow(lastRequestRow) : null,
      contextState: JSON.parse(sessionRow.context_state_json) as LocalContextState,
    }
  }

  function getRequest(sessionId: string, requestId: string): LocalRequest | null {
    const row = db.prepare('SELECT * FROM local_requests WHERE id = ? AND session_id = ?').get(requestId, sessionId) as RequestRow | undefined
    return row ? requestFromRow(row) : null
  }

  function beginRequest(input: LocalChatSendRequest): { request: LocalRequest; assistantMessageId: string } {
    const assistantMessageId = randomUUID()
    const now = new Date().toISOString()
    const hash = requestHash(input)

    return runTransaction(() => {
      const session = db.prepare('SELECT id, title FROM local_sessions WHERE id = ?').get(input.sessionId) as { id: string; title: string } | undefined
      if (!session) throw new LocalChatRepositoryError('SESSION_NOT_FOUND', 'Local session not found.')

      const duplicate = getRequestRow.get(input.requestId) as RequestRow | undefined
      if (duplicate) {
        const existingHash = db.prepare('SELECT payload_hash FROM local_requests WHERE id = ?').get(input.requestId) as { payload_hash: string }
        if (existingHash.payload_hash !== hash) {
          throw new LocalChatRepositoryError('REQUEST_CONFLICT', 'Request ID was reused with a different payload.')
        }
        throw new LocalChatRepositoryError('REQUEST_CONFLICT', 'This request has already been accepted. Refresh the dialog to see its current state.')
      }

      const running = db.prepare("SELECT id FROM local_requests WHERE status = 'running' LIMIT 1").get() as { id: string } | undefined
      if (running) throw new LocalChatRepositoryError('LOCAL_MODEL_BUSY', 'Another local model request is already running.')

      db.prepare(`INSERT INTO local_requests
        (id, session_id, payload_hash, model_id, status, started_at)
        VALUES (?, ?, ?, ?, 'running', ?)`).run(input.requestId, input.sessionId, hash, input.modelId, now)

      const nextPosition = db.prepare('SELECT COALESCE(MAX(position) + 1, 0) AS value FROM local_messages WHERE session_id = ?')
        .get(input.sessionId) as { value: number }
      db.prepare(`INSERT INTO local_messages
        (id, session_id, request_id, position, role, text, status, model_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'user', ?, 'complete', ?, ?, ?)`)
        .run(input.message.id, input.sessionId, input.requestId, nextPosition.value, input.message.text, input.modelId, now, now)
      db.prepare(`INSERT INTO local_messages
        (id, session_id, request_id, position, role, text, status, model_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'assistant', '', 'interrupted', ?, ?, ?)`)
        .run(assistantMessageId, input.sessionId, input.requestId, nextPosition.value + 1, input.modelId, now, now)

      if (session.title === 'Новый локальный диалог') {
        db.prepare('UPDATE local_sessions SET title = ?, model_id = ?, updated_at = ? WHERE id = ?')
          .run(titleFromMessage(input.message.text), input.modelId, now, input.sessionId)
      } else {
        db.prepare('UPDATE local_sessions SET model_id = ?, updated_at = ? WHERE id = ?')
          .run(input.modelId, now, input.sessionId)
      }

      return { request: requestFromRow(getRequestRow.get(input.requestId) as RequestRow), assistantMessageId }
    })
  }

  function savePartial(requestId: string, text: string): boolean {
    const now = new Date().toISOString()
    return runTransaction(() => {
      const request = getRequestRow.get(requestId) as RequestRow | undefined
      if (!request || request.status !== 'running') return false
      db.prepare(`UPDATE local_messages SET text = ?, status = 'partial', updated_at = ?
        WHERE request_id = ? AND role = 'assistant'`).run(text, now, requestId)
      db.prepare('UPDATE local_sessions SET updated_at = ? WHERE id = ?').run(now, request.session_id)
      return true
    })
  }

  function finishRequest(input: {
    requestId: string
    text: string
    status: Exclude<LocalRequestStatus, 'running'>
    error?: LocalChatError
    limitReached?: boolean
    promptTokens?: number | null
    rag?: LocalRagMetadata
  }): LocalRequest {
    const now = new Date().toISOString()
    return runTransaction(() => {
      const request = getRequestRow.get(input.requestId) as RequestRow | undefined
      if (!request) throw new Error('Local request not found.')
      if (request.status !== 'running') return requestFromRow(request)

      const messageStatus: LocalMessage['status'] = input.status === 'completed'
        ? 'complete'
        : input.text.length > 0 ? 'partial' : 'interrupted'
      db.prepare(`UPDATE local_requests SET status = ?, error_json = ?, limit_reached = ?, prompt_tokens = ?, finished_at = ?
        WHERE id = ? AND status = 'running'`)
        .run(input.status, input.error ? JSON.stringify(input.error) : null, input.limitReached ? 1 : 0, input.promptTokens ?? null, now, input.requestId)
      db.prepare(`UPDATE local_messages SET text = ?, status = ?, error_json = ?, limit_reached = ?, updated_at = ?, rag_json = COALESCE(?, rag_json)
        WHERE request_id = ? AND role = 'assistant'`)
        .run(input.text, messageStatus, input.error ? JSON.stringify(input.error) : null, input.limitReached ? 1 : 0, now,
          input.rag ? JSON.stringify(input.rag) : null, input.requestId)
      db.prepare('UPDATE local_sessions SET updated_at = ? WHERE id = ?').run(now, request.session_id)
      return requestFromRow(getRequestRow.get(input.requestId) as RequestRow)
    })
  }

  function recoverRunningRequests(): number {
    const now = new Date().toISOString()
    const error: LocalChatError = { code: 'SERVER_RESTART', message: 'Сервер перезапустился во время генерации. Частичный ответ сохранён.' }
    return runTransaction(() => {
      const requests = db.prepare("SELECT id, session_id FROM local_requests WHERE status = 'running'").all() as Array<{ id: string; session_id: string }>
      const updateRequest = db.prepare(`UPDATE local_requests SET status = 'interrupted', error_json = ?, finished_at = ?
        WHERE id = ? AND status = 'running'`)
      const updateAssistant = db.prepare(`UPDATE local_messages SET status = CASE WHEN text = '' THEN 'interrupted' ELSE 'partial' END,
        error_json = ?, updated_at = ? WHERE request_id = ? AND role = 'assistant'`)
      const updateSession = db.prepare('UPDATE local_sessions SET updated_at = ? WHERE id = ?')
      for (const request of requests) {
        updateRequest.run(JSON.stringify(error), now, request.id)
        updateAssistant.run(JSON.stringify(error), now, request.id)
        updateSession.run(now, request.session_id)
      }
      return requests.length
    })
  }

  return { createSession, updateSessionSettings, updateSessionRagMode, updateContextStrategy, saveContextState, saveRagMetadata, listSessions, getSession, getRequest, beginRequest, savePartial, finishRequest, recoverRunningRequests, hasSession }
}
