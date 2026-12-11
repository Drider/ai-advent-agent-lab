import type { RagMessageMetadata, RagMode } from './rag'

export type LocalRequestStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'interrupted'

export type LocalRagMetadata = Extract<RagMessageMetadata, { mode: 'on' }> & { verifiedText?: string }

export type LocalPhase = 'checking' | 'searching' | 'loading' | 'thinking' | 'generating' | 'stopping'

export type LocalChatErrorCode =
  | 'OLLAMA_UNAVAILABLE'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_NOT_LOCAL'
  | 'MODEL_UNSUPPORTED'
  | 'MODEL_LOAD_FAILED'
  | 'MODEL_OUT_OF_MEMORY'
  | 'GENERATION_FAILED'
  | 'STREAM_INTERRUPTED'
  | 'EMPTY_RESPONSE'
  | 'CONTEXT_LIMIT'
  | 'LOCAL_MODEL_BUSY'
  | 'REQUEST_CONFLICT'
  | 'REQUEST_CANCELLED'
  | 'REQUEST_TIMEOUT'
  | 'SERVER_RESTART'
  | 'CANCEL_TIMEOUT'
  | 'PERSISTENCE_FAILED'
  | 'INVALID_REQUEST'
  | 'SESSION_NOT_FOUND'
  | 'RAG_UNAVAILABLE'

export interface LocalChatError {
  code: LocalChatErrorCode
  message: string
}

export interface LocalModel {
  id: string
  sizeBytes: number
  capabilities: string[]
  contextWindowTokens?: number
}

export interface LocalSession {
  id: string
  title: string
  modelId: string
  contextTokens: number
  maxOutputTokens: number
  thinkEnabled: boolean
  ragMode: RagMode
  createdAt: string
  updatedAt: string
}

export interface LocalMessage {
  id: string
  requestId: string
  position: number
  role: 'user' | 'assistant'
  text: string
  status: 'complete' | 'partial' | 'interrupted'
  modelId: string
  error?: LocalChatError
  limitReached?: boolean
  rag?: LocalRagMetadata
  createdAt: string
  updatedAt: string
}

export interface LocalRequest {
  id: string
  sessionId: string
  modelId: string
  status: LocalRequestStatus
  error: LocalChatError | null
  limitReached: boolean
  promptTokens: number | null
  startedAt: string
  finishedAt: string | null
}

export interface LocalSessionDetail {
  session: LocalSession
  messages: LocalMessage[]
  lastRequest: LocalRequest | null
}

export interface LocalSessionPage {
  items: LocalSession[]
  nextCursor: string | null
}

export interface LocalChatSendRequest {
  sessionId: string
  requestId: string
  modelId: string
  message: { id: string; text: string }
}

export interface LocalPromptMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type OllamaChunk =
  | { type: 'delta'; text: string }
  | { type: 'activity' }
  | { type: 'done'; limitReached: boolean; promptTokens: number | null }

export type LocalChatUIDataTypes = {
  'local-status': { requestId: string; phase: LocalPhase }
  'local-error': LocalChatError
  'local-limit': { reached: true }
  'local-rag': LocalRagMetadata
}
import type { UIMessage } from 'ai'


export type LocalChatUIMessage = UIMessage<never, LocalChatUIDataTypes>
