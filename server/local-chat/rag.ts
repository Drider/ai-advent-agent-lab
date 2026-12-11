import type { LocalRagMetadata } from '../../shared/local-chat'
import type { RagPromptContext } from '../rag/types.ts'
import type { ResolvedRagConfig } from '../rag/config.ts'
import { createEmbeddingClient } from '../rag/embeddings.ts'
import { buildRagPromptContext } from '../rag/prompt.ts'
import { retrieveRagContext } from '../rag/retrieval.ts'
import { createOllamaClient } from './ollama-client'
import { LocalChatServiceError } from './errors'

export type PreparedLocalRag = {
  context: RagPromptContext
  metadata: LocalRagMetadata
}

export type LocalRagInput = {
  query: string
  contextTokens: number
  maxOutputTokens: number
  signal: AbortSignal
}

export async function prepareLocalRagContext(input: LocalRagInput & {
  config: ResolvedRagConfig
  fetch?: typeof globalThis.fetch
}): Promise<PreparedLocalRag> {
  const fetcher = input.fetch ?? globalThis.fetch
  const localFetch: typeof fetch = (url, init) => fetcher(url, { ...init, redirect: 'error' })
  const modelClient = createOllamaClient({ baseURL: new URL(input.config.embedding.endpoint).origin, fetch: localFetch })
  await modelClient.assertLocalEmbeddingModel(input.config.embedding.model, input.signal)
  const result = await retrieveRagContext({
    query: input.query,
    config: input.config,
    abortSignal: input.signal,
    embeddingClient: createEmbeddingClient(input.config.embedding, localFetch),
    allowLexicalFallback: true,
  })
  const budget = result.rankedChunks.length === 0 ? 1
    : Math.min(6_000, Math.floor((input.contextTokens - input.maxOutputTokens) / 2))
  let context: RagPromptContext
  try { context = buildRagPromptContext(result, budget) } catch (error) {
    throw new LocalChatServiceError('CONTEXT_LIMIT', 'The RAG context does not fit the local context budget.', 422,
      error instanceof Error ? error.message : String(error))
  }
  return {
    context,
    metadata: {
      mode: 'on', status: context.status, sources: context.sources,
      buildId: result.build.buildId, durationMs: result.durationMs,
      originalQuery: input.query, searchQuery: input.query, rewriteApplied: false,
      candidateCounts: result.candidateCounts,
      ...(result.embeddingInputTokens === undefined ? {} : { embeddingInputTokens: result.embeddingInputTokens }),
    },
  }
}
