export type RagMode = 'off' | 'on'

export type RagSource = {
  citationId: string
  chunkId: string
  source: string
  title: string
  sectionPath: string[]
  sourceSpans: Array<{
    start: number
    end: number
    page?: number
    lineStart?: number
    lineEnd?: number
  }>
  score: number
  retrieval?: { channels: Array<'vector' | 'lexical'>; bm25Score?: number; fusionScore: number; acceptedBy: 'similarity' | 'exact_match' }
  text: string
}

export type RagMessageMetadata =
  | { mode: 'off' }
  | {
      mode: 'on'
      status: 'ready' | 'no_matches'
      buildId: string
      sources: RagSource[]
      durationMs: number
      embeddingInputTokens?: number
      originalQuery?: string
      searchQuery?: string
      rewriteApplied?: boolean
      rewriteFallbackReason?: string
      rewriteUsage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
      candidateCounts?: { vector: number; lexical: number; fused: number; filtered: number }
    }

export function validateRagMode(value: unknown): RagMode {
  if (value !== 'off' && value !== 'on') throw new Error('RAG mode must be off or on')
  return value
}
