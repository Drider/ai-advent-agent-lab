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
    }

export function validateRagMode(value: unknown): RagMode {
  if (value !== 'off' && value !== 'on') throw new Error('RAG mode must be off or on')
  return value
}
