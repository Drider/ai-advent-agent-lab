import { resolve } from 'node:path'
import type { EmbeddingConfig } from './types.ts'

export type RagRuntimeConfig = {
  ragDatabasePath?: string
  ragEmbeddingBaseUrl?: string
  ragEmbeddingModel?: string
  ragEmbeddingApiKey?: string
  llmApiKey?: string
}

export type ResolvedRagConfig = { databasePath: string; embedding: EmbeddingConfig }

export function resolveRagConfig(config: RagRuntimeConfig): ResolvedRagConfig {
  const endpoint = (config.ragEmbeddingBaseUrl?.trim() || 'https://openrouter.ai/api/v1').replace(/\/+$/u, '')
  const parsed = new URL(endpoint)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('RAG embedding endpoint must use HTTP or HTTPS.')
  return {
    databasePath: resolve(config.ragDatabasePath?.trim() || 'data/rag/index.sqlite'),
    embedding: {
      endpoint,
      model: config.ragEmbeddingModel?.trim() || 'qwen/qwen3-embedding-8b',
      apiKey: config.ragEmbeddingApiKey?.trim() || config.llmApiKey?.trim() || '',
      batchSize: 1,
      timeoutMs: 15_000,
    },
  }
}
