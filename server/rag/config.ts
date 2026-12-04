import { resolve } from 'node:path'
import type { EmbeddingConfig } from './types.ts'

export type RagRuntimeConfig = {
  ragDatabasePath?: string
  ragEmbeddingBaseUrl?: string
  ragEmbeddingModel?: string
  ragEmbeddingApiKey?: string
  llmApiKey?: string
  ragVectorTopK?: string
  ragLexicalTopK?: string
  ragCandidateTopK?: string
  ragFinalTopK?: string
  ragMinSimilarity?: string
  ragQueryRewriteEnabled?: string
}

export type RagSearchOptions = { vectorTopK: number; lexicalTopK: number; candidateTopK: number; finalTopK: number; minSimilarity: number; rewriteEnabled: boolean }
export type ResolvedRagConfig = { databasePath: string; embedding: EmbeddingConfig; search: RagSearchOptions }

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('RAG top-K must be a positive integer.')
  return parsed
}

export function resolveRagConfig(config: RagRuntimeConfig): ResolvedRagConfig {
  const endpoint = (config.ragEmbeddingBaseUrl?.trim() || 'https://openrouter.ai/api/v1').replace(/\/+$/u, '')
  const parsed = new URL(endpoint)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('RAG embedding endpoint must use HTTP or HTTPS.')
  const vectorTopK = positiveInt(config.ragVectorTopK, 20)
  const lexicalTopK = positiveInt(config.ragLexicalTopK, 20)
  const candidateTopK = positiveInt(config.ragCandidateTopK, 40)
  const finalTopK = positiveInt(config.ragFinalTopK, 5)
  const minSimilarity = config.ragMinSimilarity === undefined || config.ragMinSimilarity === '' ? 0.55 : Number(config.ragMinSimilarity)
  if (finalTopK > candidateTopK || candidateTopK > vectorTopK + lexicalTopK || !Number.isFinite(minSimilarity) || minSimilarity < -1 || minSimilarity > 1) throw new Error('RAG search options are invalid.')
  if (config.ragQueryRewriteEnabled !== undefined && !['true', 'false'].includes(config.ragQueryRewriteEnabled)) throw new Error('RAG rewrite setting must be true or false.')
  return {
    databasePath: resolve(config.ragDatabasePath?.trim() || 'data/rag/index.sqlite'),
    search: { vectorTopK, lexicalTopK, candidateTopK, finalTopK, minSimilarity, rewriteEnabled: config.ragQueryRewriteEnabled !== 'false' },
    embedding: {
      endpoint,
      model: config.ragEmbeddingModel?.trim() || 'qwen/qwen3-embedding-8b',
      apiKey: config.ragEmbeddingApiKey?.trim() || config.llmApiKey?.trim() || '',
      batchSize: 1,
      timeoutMs: 15_000,
    },
  }
}
