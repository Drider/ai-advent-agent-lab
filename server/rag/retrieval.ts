import { createEmbeddingClient } from './embeddings.ts'
import { openRagRepository } from './repository.ts'
import type { ResolvedRagConfig } from './config.ts'
import type { Chunk, RagReadyBuild } from './types.ts'

export const RAG_TOP_K = 5
export const RAG_MIN_SCORE = 0.35
export const RAG_CONTEXT_TOKEN_BUDGET = 6_000
export const RAG_RETRIEVAL_TIMEOUT_MS = 15_000

export type RagRetrievalResult = {
  build: RagReadyBuild
  query: string
  queryVersion: 'plain-v1'
  rankedChunks: Array<{ chunk: Chunk; score: number }>
  durationMs: number
  embeddingInputTokens?: number
}

export function rankRagChunks(
  queryVector: number[],
  chunks: Array<{ chunk: Chunk; vector: number[] }>,
  options: { topK: number; minScore: number } = { topK: RAG_TOP_K, minScore: RAG_MIN_SCORE },
): Array<{ chunk: Chunk; score: number }> {
  if (!Number.isSafeInteger(options.topK) || options.topK < 1
    || !Number.isFinite(options.minScore) || options.minScore < -1 || options.minScore > 1) {
    throw new Error('RAG search options are invalid.')
  }
  const queryNorm = vectorNorm(queryVector, 'query')
  const ranked = chunks.map(({ chunk, vector }) => {
    if (vector.length !== queryVector.length) throw new Error(`RAG chunk ${chunk.chunkId} has an incompatible embedding dimension.`)
    const chunkNorm = vectorNorm(vector, chunk.chunkId)
    const dot = vector.reduce((sum, value, index) => sum + value * queryVector[index]!, 0)
    const score = Math.max(-1, Math.min(1, dot / (queryNorm * chunkNorm)))
    if (!Number.isFinite(score)) throw new Error(`RAG chunk ${chunk.chunkId} has an invalid cosine similarity.`)
    return { chunk, score }
  })
    .filter(result => result.score >= options.minScore)
    .sort((left, right) => right.score - left.score || left.chunk.chunkId.localeCompare(right.chunk.chunkId))

  const unique: typeof ranked = []
  const contentHashes = new Set<string>()
  for (const result of ranked) {
    if (contentHashes.has(result.chunk.contentHash)) continue
    contentHashes.add(result.chunk.contentHash)
    unique.push(result)
    if (unique.length === options.topK) break
  }
  return unique
}

function vectorNorm(vector: number[], label: string): number {
  if (vector.length === 0 || vector.some(value => !Number.isFinite(value))) throw new Error(`RAG embedding ${label} is invalid.`)
  const squared = vector.reduce((sum, value) => sum + value * value, 0)
  if (squared <= 0 || !Number.isFinite(squared)) throw new Error(`RAG embedding ${label} has zero or invalid norm.`)
  return Math.sqrt(squared)
}

export async function retrieveRagContext(input: {
  query: string
  config: ResolvedRagConfig
  abortSignal?: AbortSignal
}): Promise<RagRetrievalResult> {
  if (!input.query.trim()) throw new Error('RAG search requires a non-empty question.')
  if (input.abortSignal?.aborted) throw input.abortSignal.reason ?? new Error('RAG retrieval aborted.')

  const startedAt = performance.now()
  const repository = openRagRepository(input.config.databasePath, { readonly: true })
  const deadline = AbortSignal.timeout(RAG_RETRIEVAL_TIMEOUT_MS)
  const signal = input.abortSignal ? AbortSignal.any([input.abortSignal, deadline]) : deadline
  try {
    const build = repository.findReadyBuild({
      strategy: 'structure',
      endpoint: input.config.embedding.endpoint,
      model: input.config.embedding.model,
      inputVersion: 'chunk-text-v1',
    })
    if (!build) throw new Error('Нет готового RAG-индекса с совместимой моделью и адресом эмбеддингов.')
    const chunks = repository.readSearchChunks(build.buildId)
    if (chunks.length === 0) throw new Error(`Готовый RAG-индекс ${build.buildId} не содержит чанков.`)

    const embedded = await createEmbeddingClient(input.config.embedding).embed(
      [input.query],
      build.profile,
      { abortSignal: signal },
    )
    if (signal.aborted) throw signal.reason ?? new Error('RAG retrieval aborted.')
    const rankedChunks = rankRagChunks(embedded.items[0]?.vector ?? [], chunks)
    return {
      build,
      query: input.query,
      queryVersion: 'plain-v1',
      rankedChunks,
      durationMs: Math.round(performance.now() - startedAt),
      ...(embedded.inputTokens === undefined ? {} : { embeddingInputTokens: embedded.inputTokens }),
    }
  } finally {
    repository.close()
  }
}
