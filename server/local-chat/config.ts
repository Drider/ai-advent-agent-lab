import { resolve } from 'node:path'
import { resolveRagConfig, type ResolvedRagConfig } from '../rag/config.ts'

export const LOCAL_CHAT_LIMITS = {
  requestBodyBytes: 65_536,
  userTextBytes: 16_384,
  modelIdCharacters: 256,
  serviceTimeoutMs: 5_000,
  preloadTimeoutMs: 120_000,
  firstChunkTimeoutMs: 60_000,
  idleChunkTimeoutMs: 30_000,
  requestTimeoutMs: 600_000,
  cancelTimeoutMs: 5_000,
  partialSaveIntervalMs: 1_000,
  defaultPageSize: 50,
  maxPageSize: 100,
  cancellationIntentTtlMs: 30_000,
  maxCancellationIntents: 100,
  contextWindowTokens: 8_192,
  minContextWindowTokens: 1_024,
  maxContextWindowTokens: 131_072,
  maxOutputTokens: 1_024,
  minOutputTokens: 1,
  maxOutputLimitTokens: 8_192,
  modelKeepAlive: '5m',
} as const

export interface LocalChatRuntimeConfig {
  localRagDatabasePath?: unknown
  localRagEmbeddingBaseUrl?: unknown
  localRagEmbeddingModel?: unknown
  localRagMinSimilarity?: unknown
  localLlmBaseUrl?: unknown
  localLlmDefaultModel?: unknown
  localChatDatabasePath?: unknown
}

export interface LocalChatConfig {
  baseURL: string
  defaultModelId: string
  databasePath: string
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  return normalized === 'localhost'
    || normalized === '::1'
    || /^127(?:\.\d{1,3}){3}$/u.test(normalized)
    || normalized.endsWith('.localhost')
}

export function resolveLocalRagConfig(input: LocalChatRuntimeConfig, localChat: LocalChatConfig): ResolvedRagConfig {
  const endpoint = typeof input.localRagEmbeddingBaseUrl === 'string' && input.localRagEmbeddingBaseUrl.trim()
    ? input.localRagEmbeddingBaseUrl.trim().replace(/\/+$/u, '') : `${localChat.baseURL}/v1`
  const parsed = new URL(endpoint)
  if (!['http:', 'https:'].includes(parsed.protocol) || !isLoopbackHostname(parsed.hostname)
    || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/v1') {
    throw new Error('Local RAG embedding endpoint must be a loopback HTTP(S) URL ending in /v1.')
  }
  return resolveRagConfig({
    ragDatabasePath: typeof input.localRagDatabasePath === 'string' ? input.localRagDatabasePath : 'data/rag-local/index.sqlite',
    ragEmbeddingBaseUrl: endpoint,
    ragEmbeddingModel: typeof input.localRagEmbeddingModel === 'string' && input.localRagEmbeddingModel.trim()
      ? input.localRagEmbeddingModel.trim() : 'qwen3-embedding:0.6b',
    ragEmbeddingApiKey: 'ollama',
    ragMinSimilarity: input.localRagMinSimilarity === undefined ? '0.55' : String(input.localRagMinSimilarity),
    ragQueryRewriteEnabled: 'false',
  })
}

export function resolveLocalChatConfig(input: LocalChatRuntimeConfig): LocalChatConfig {
  const rawBaseURL = typeof input.localLlmBaseUrl === 'string'
    ? input.localLlmBaseUrl.trim()
    : 'http://127.0.0.1:11434'

  let parsed: URL
  try {
    parsed = new URL(rawBaseURL)
  } catch {
    throw new Error('LOCAL_LLM_BASE_URL must be a valid loopback HTTP URL.')
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopbackHostname(parsed.hostname)
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new Error('LOCAL_LLM_BASE_URL must be a loopback HTTP(S) origin without credentials or URL parameters.')
  }

  const defaultModelId = typeof input.localLlmDefaultModel === 'string' && input.localLlmDefaultModel.trim()
    ? input.localLlmDefaultModel.trim()
    : 'qwen3.5:4b'
  if (defaultModelId.length > LOCAL_CHAT_LIMITS.modelIdCharacters || /[\u0000-\u001f\u007f]/u.test(defaultModelId)) {
    throw new Error('LOCAL_LLM_DEFAULT_MODEL is invalid.')
  }

  const databasePath = typeof input.localChatDatabasePath === 'string' && input.localChatDatabasePath.trim()
    ? input.localChatDatabasePath.trim()
    : 'data/local-chat.sqlite'
  const resolvedDatabasePath = resolve(databasePath)
  if (resolvedDatabasePath === resolve(process.cwd(), 'data/chat.sqlite')) {
    throw new Error('LOCAL_CHAT_DATABASE_PATH must not point at the cloud chat database.')
  }

  return {
    baseURL: parsed.origin,
    defaultModelId,
    databasePath: resolvedDatabasePath,
  }
}
