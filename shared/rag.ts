export type RagMode = 'off' | 'on'

export type RagAnswerFailureReason = 'no_context' | 'model_refusal' | 'empty_response' | 'missing_evidence' | 'quote_not_found' | 'citation_mismatch' | 'parser_error'
export type RagAnswerCheck = {
  status: 'verified' | 'no_answer' | 'invalid_answer'
  reason?: RagAnswerFailureReason
  quoteCount: number
  notFoundQuoteCount: number
}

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
  retrieval?: { channels: Array<'vector' | 'lexical' | 'rewrite'>; bm25Score?: number; fusionScore: number; acceptedBy: 'similarity' | 'lexical' }
  text: string
}

export type RagComparisonSource = Pick<RagSource, 'chunkId' | 'source' | 'title' | 'sectionPath' | 'sourceSpans' | 'score'> & {
  text: string
  includedInPrompt: boolean
}

export type RagQueryComparison = {
  status: 'ready' | 'unchanged' | 'unavailable'
  before?: { query: string; sources: RagComparisonSource[]; candidateCounts?: { vector: number; lexical: number; fused: number; filtered: number }; durationMs: number; embeddingInputTokens?: number }
  after: { query: string; sources: RagComparisonSource[]; candidateCounts?: { vector: number; lexical: number; fused: number; filtered: number }; durationMs: number; embeddingInputTokens?: number }
}

export type RagMessageMetadata =
  | { mode: 'off' }
  | {
      mode: 'on'
      status: 'ready' | 'no_matches'
      answerCheck?: RagAnswerCheck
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
      queryResolution?: 'standalone' | 'contextualized' | 'needs_clarification' | 'fallback'
      clarificationQuestion?: string
      rewriteDurationMs?: number
      comparison?: RagQueryComparison
    }

export function validateRagMode(value: unknown): RagMode {
  if (value !== 'off' && value !== 'on') throw new Error('RAG mode must be off or on')
  return value
}
