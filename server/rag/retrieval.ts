import { createEmbeddingClient, type EmbeddingClient } from './embeddings.ts'
import { openRagRepository } from './repository.ts'
import type { ResolvedRagConfig } from './config.ts'
import type { Chunk, RagReadyBuild, Strategy } from './types.ts'
import type { LanguageModel } from 'ai'
import { buildAnchoredLexicalQuery, buildLexicalQuery, exactAnchors, filterCandidates, fuseCandidates } from './hybrid.ts'
import { rewriteRagQuery, type RagQueryRewriteResult } from './query-rewrite.ts'
import type { RagQueryHistory } from './query-history.ts'

export const RAG_TOP_K = 5
export const RAG_MIN_SCORE = 0.55
export const RAG_CONTEXT_TOKEN_BUDGET = 6_000
export const RAG_RETRIEVAL_TIMEOUT_MS = 15_000

export type RankedRagChunk = { chunk: Chunk; score: number; retrieval?: { channels: Array<'vector' | 'lexical' | 'rewrite'>; bm25Score?: number; fusionScore: number; acceptedBy: 'similarity' | 'lexical' } }
export type RagSearchPass = {
  query: string
  rankedChunks: RankedRagChunk[]
  candidateCounts?: { vector: number; lexical: number; fused: number; filtered: number }
  durationMs: number
  embeddingInputTokens?: number
}
export type RagRetrievalResult = {
  build: RagReadyBuild
  query: string
  queryVersion: 'plain-v1' | 'hybrid-v2'
  rankedChunks: RankedRagChunk[]
  searchQuery?: string
  rewrite?: RagQueryRewriteResult
  candidateCounts?: RagSearchPass['candidateCounts']
  searchOptions?: ResolvedRagConfig['search']
  durationMs: number
  embeddingInputTokens?: number
  comparison?: { status: 'ready' | 'unchanged' | 'unavailable'; before?: RagSearchPass; after: RagSearchPass }
  queryResolution?: RagQueryRewriteResult['resolution']
  clarificationQuestion?: string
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
  embeddingClient?: EmbeddingClient
  query: string
  config: ResolvedRagConfig
  abortSignal?: AbortSignal
  rewriteModel?: LanguageModel
  history?: RagQueryHistory
  strategy?: 'vector' | 'hybrid'
  applyFilter?: boolean
  buildStrategy?: Strategy
  searchQueryOverride?: string
  allowLexicalFallback?: boolean
  precomputedEmbedding?: { query: string; vector: number[]; inputTokens?: number }
  fallbackEmbedding?: { query: string; vector: number[]; inputTokens?: number }
}): Promise<RagRetrievalResult> {
  if (!input.query.trim()) throw new Error('RAG search requires a non-empty question.')
  if (input.abortSignal?.aborted) throw input.abortSignal.reason ?? new Error('RAG retrieval aborted.')

  const startedAt = performance.now()
  const deadline = AbortSignal.timeout(20_000)
  const signal = input.abortSignal ? AbortSignal.any([input.abortSignal, deadline]) : deadline
  const repository = openRagRepository(input.config.databasePath, { readonly: true })
  try {
    const build = repository.findReadyBuild({
      strategy: input.buildStrategy ?? 'structure',
      endpoint: input.config.embedding.endpoint,
      model: input.config.embedding.model,
      inputVersion: 'chunk-text-v1',
    })
    if (!build) throw new Error('Нет готового RAG-индекса с совместимой моделью и адресом эмбеддингов.')
    const chunks = repository.readSearchChunks(build.buildId)
    if (chunks.length === 0) throw new Error(`Готовый RAG-индекс ${build.buildId} не содержит чанков.`)
    const rewrite = input.config.search.rewriteEnabled && input.rewriteModel
      ? await rewriteRagQuery({ query: input.query, history: input.history, model: input.rewriteModel, abortSignal: signal })
      : undefined
    if (signal.aborted) throw signal.reason ?? new Error('RAG retrieval aborted.')
    const searchQuery = input.searchQueryOverride ?? rewrite?.searchQuery ?? input.query
    const client = input.embeddingClient ?? createEmbeddingClient(input.config.embedding)
    const runSearch = async (query: string, precomputed?: { query: string; vector: number[]; inputTokens?: number }) => {
      if (precomputed && precomputed.query !== query) throw new Error('Precomputed RAG embedding does not match the search query.')
      const started = performance.now()
      const embedded = precomputed
        ? { items: [{ vector: precomputed.vector }], inputTokens: precomputed.inputTokens }
        : await client.embed([query], build.profile, { abortSignal: signal })
      if (signal.aborted) throw signal.reason ?? new Error('RAG retrieval aborted.')
      const scored = rankRagChunks(embedded.items[0]?.vector ?? [], chunks, { topK: chunks.length, minScore: -1 })
      const vector = scored.slice(0, input.config.search.vectorTopK)
      let rankedChunks: RagRetrievalResult['rankedChunks']
      let candidateCounts: RagRetrievalResult['candidateCounts']
      if (input.strategy === 'vector') {
        rankedChunks = rankRagChunks(embedded.items[0]?.vector ?? [], chunks, { topK: input.config.search.finalTopK, minScore: input.applyFilter === false ? -1 : input.config.search.minSimilarity })
        candidateCounts = { vector: vector.length, lexical: 0, fused: vector.length, filtered: rankedChunks.length }
      } else {
        const anchors = exactAnchors(query)
        const match = anchors.length ? buildAnchoredLexicalQuery(anchors) : buildLexicalQuery(query)
        const byId = new Map(scored.map(item => [item.chunk.chunkId, item]))
        const lexical = match ? repository.searchLexical(build.buildId, match, input.config.search.lexicalTopK)
          .flatMap(hit => {
            const item = byId.get(hit.chunkId)
            return item ? [{ chunk: item.chunk, score: item.score, bm25Score: hit.bm25Score }] : []
          }) : []
        const fused = fuseCandidates(vector, lexical, input.config.search.candidateTopK, {
          preserveVectorCount: Math.min(4, Math.max(0, input.config.search.finalTopK - 1)),
        })
        const filtered = input.applyFilter === false ? fused.slice(0, input.config.search.finalTopK)
        : filterCandidates(fused, input.config.search.minSimilarity, input.config.search.finalTopK, {
          query,
          allowLexicalFallback: input.allowLexicalFallback,
        })
        rankedChunks = filtered.map(item => ({
          chunk: item.chunk,
          score: item.score,
          retrieval: {
            channels: [
              ...(item.vectorRank === undefined ? [] : ['vector' as const]),
              ...(item.lexicalRank === undefined ? [] : ['lexical' as const]),
            ],
            ...(item.bm25Score === undefined ? {} : { bm25Score: item.bm25Score }),
            fusionScore: item.fusionScore,
            acceptedBy: item.acceptedBy ?? 'similarity',
          },
        }))
        candidateCounts = { vector: vector.length, lexical: lexical.length, fused: fused.length, filtered: filtered.length }
      }
      return {
        query,
        rankedChunks,
        ...(candidateCounts ? { candidateCounts } : {}),
        durationMs: Math.round(performance.now() - started),
        ...(embedded.inputTokens === undefined ? {} : { embeddingInputTokens: embedded.inputTokens }),
      }
    }

    const clarificationRequired = rewrite?.resolution === 'needs_clarification'
    const after = clarificationRequired
      ? { query: searchQuery, rankedChunks: [] as RagRetrievalResult['rankedChunks'], candidateCounts: { vector: 0, lexical: 0, fused: 0, filtered: 0 }, durationMs: 0 }
      : await runSearch(searchQuery, input.precomputedEmbedding)
    let before: RagSearchPass | undefined
    let comparisonStatus: 'ready' | 'unchanged' | 'unavailable' = 'unchanged'
    if (!clarificationRequired && searchQuery !== input.query) {
      try {
        if (input.fallbackEmbedding && input.fallbackEmbedding.query !== input.query) throw new Error('Fallback RAG embedding must match the original query.')
        before = await runSearch(input.query, input.fallbackEmbedding)
        comparisonStatus = 'ready'
      } catch (error) {
        if (input.abortSignal?.aborted) throw error
        comparisonStatus = 'unavailable'
      }
    }
    const rankedChunks = after.rankedChunks
    const candidateCounts = after.candidateCounts
    const embeddingInputTokens = [after.embeddingInputTokens, before?.embeddingInputTokens]
      .reduce<number>((sum, value) => sum + (value ?? 0), 0)
    return {
      build,
      query: input.query,
      queryVersion: input.strategy === 'vector' ? 'plain-v1' : 'hybrid-v2',
      searchQuery,
      ...(rewrite ? { rewrite } : {}),
      searchOptions: input.config.search,
      ...(candidateCounts ? { candidateCounts } : {}),
      rankedChunks,
      durationMs: Math.round(performance.now() - startedAt),
      ...(after.embeddingInputTokens !== undefined || before?.embeddingInputTokens !== undefined ? { embeddingInputTokens } : {}),
      ...(!clarificationRequired ? { comparison: {
        status: comparisonStatus,
        ...(before ? { before } : {}),
        after,
      } } : {}),
      ...(rewrite ? { queryResolution: rewrite.resolution } : {}),
      ...(clarificationRequired && rewrite?.clarificationQuestion ? { clarificationQuestion: rewrite.clarificationQuestion } : {}),
    }
  } finally {
    repository.close()
  }
}
