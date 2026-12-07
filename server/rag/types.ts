export type Strategy = 'fixed' | 'structure'
export type ChunkingConfig = { maxChars: number; overlapChars: 0; version: 'v1' }
export type SourceGroup = 'docs' | 'book' | 'code'
export type SourceType = 'markdown' | 'pdf' | 'code'
export type ParserMethod = 'parsed' | 'heuristic'
export type OffsetRange = { start: number; end: number }
export type SourceSpan = OffsetRange & { page?: number; lineStart?: number; lineEnd?: number }

export type StructureKind = 'heading' | 'paragraph' | 'sentence' | 'function' | 'code_block' | 'table' | 'list'
export type StructureSpan = OffsetRange & {
  kind: StructureKind
  label?: string
  signatureEnd?: number
  headerRange?: OffsetRange
  method: ParserMethod
}

export type SectionResolution = 'exact_text' | 'page_approximate' | 'none'
export type SectionSpan = OffsetRange & {
  path: string[]
  headingRange?: OffsetRange
  resolution: SectionResolution
}

export type CorpusSource = {
  sourceId: string
  path: string
  group: SourceGroup
  sourceType: SourceType
  title: string
  language: string
}

export type CorpusManifest = { version: 1; sources: CorpusSource[] }
export type CorpusStatistics = {
  docsProseChars: number
  codeChars: number
  pdfChars: number
  pages: number
  emptyPages: number[]
  documentationMinimum: number
}

export type AnalysisCoverage = Partial<Record<StructureKind, 'complete' | 'partial' | 'not_evaluated'>>
export type DocumentDiagnostic = { code: string; message: string; page?: number; line?: number }
export type DocumentSnapshot = {
  snapshotId: string
  documentId: string
  sourceId: string
  source: string
  sourceHash: string
  parserVersion: string
  normalizerVersion: string
  group: SourceGroup
  sourceType: SourceType
  title: string
  language: string
  text: string
  units: OffsetRange[]
  references: StructureSpan[]
  sections: SectionSpan[]
  sourceSpans: SourceSpan[]
  diagnostics: DocumentDiagnostic[]
  analysisCoverage: AnalysisCoverage
  skippedWhitespaceChars: number
  pageCount: number
  emptyPages: number[]
}

export type QualityFlag = {
  kind: string
  method: ParserMethod | 'manual'
  evidence: OffsetRange[]
}

export type Chunk = {
  chunkId: string
  snapshotId: string
  documentId: string
  sourceId: string
  source: string
  sourceHash: string
  group: SourceGroup
  sourceType: SourceType
  title: string
  language: string
  strategy: Strategy
  ordinal: number
  start: number
  end: number
  text: string
  charCount: number
  byteCount: number
  contentHash: string
  sectionPath: string[]
  sectionResolution: SectionResolution
  sourceSpans: SourceSpan[]
  blockTypes: StructureKind[]
  symbolNames: string[]
  codeLanguage: string | null
  forcedSplit: boolean
}

export type ChunkIssue = {
  chunkId: string
  kind: 'sentence' | 'function' | 'table' | 'list' | 'code_block' | 'heading_without_body' | 'body_without_heading' | 'code_without_signature' | 'table_without_header'
  method: ParserMethod | 'manual'
  evidence: OffsetRange[]
}

export type MetricCount = { evaluatedChunks: number; affectedChunks: number; partialChunks: number; notEvaluatedChunks: number }
export type SizeStatistics = { count: number; min: number | null; median: number | null; mean: number | null; p95: number | null; max: number | null; totalBytes: number; buckets: Record<'1-300' | '301-600' | '601-900' | '901-1200', number> }
export type ComparisonReport = {
  pairId: string
  createdAt: string
  corpusHash: string
  embeddingStatus: 'not_generated' | 'ready' | 'failed'
  embeddingCacheHits?: number
  embeddedInputs?: number
  inputTokens?: number
  corpus: CorpusStatistics
  skippedWhitespaceChars: Record<Strategy, number>
  issues: ChunkIssue[]
  strategies: Record<Strategy, {
    groups: Record<SourceGroup, { sizes: SizeStatistics; issues: Record<ChunkIssue['kind'], MetricCount>; boundaryCounts: Record<string, number> }>
    documents: Record<string, SizeStatistics>
  }>
  examples: Array<{ issue: ChunkIssue; strategy: Strategy; source: string; title: string; text: string; before: string; after: string }>
  reviewSampleIds: Record<Strategy, Partial<Record<SourceGroup, string[]>>>
}

export type EmbeddingProfile = {
  endpoint: string
  model: string
  dimensions: number
  inputVersion: 'chunk-text-v1'
}
export type EmbeddedInput = { inputHash: string; vector: number[] }
export type EmbedBatchResult = { items: EmbeddedInput[]; inputTokens?: number }
export type EmbeddingConfig = { endpoint: string; model: string; apiKey: string; batchSize: number; timeoutMs: number }

export type InspectedChunk = {
  chunk: Chunk
  issues: ChunkIssue[]
  embedding: { model: string; dimensions: number; vector: number[] }
}

export type IndexOptions = {
  manifestPath: string
  rootDir: string
  outputDir: string
  minimumDocsProseChars?: number
  endpoint?: string
  model?: string
}

export type IndexResult = {
  pairId: string
  buildIds: Record<Strategy, string>
  status: 'ready'
  cacheHits: number
  embeddedInputs: number
  inputTokens?: number
  reportDirectory: string
}

export type RagReadyBuild = {
  buildId: string
  strategy: Strategy
  profile: EmbeddingProfile
  completedAt: string
}

export type RagPromptContext = {
  status: 'ready' | 'no_matches'
  sources: import('../../shared/rag').RagSource[]
  contextText: string
  estimatedTokens: number
  queryInstruction?: string
}

export type RagTurnSnapshot =
  | { version: 1; mode: 'off' }
  | {
      version: 1
      mode: 'on'
      query: string
      buildId: string
      profile: EmbeddingProfile
      search: { topK: number; minScore: number; queryVersion: 'plain-v1'; maxEstimatedContextTokens: number }
      context: RagPromptContext
      durationMs: number
      embeddingInputTokens?: number
    }
  | {
      version: 3
      mode: 'on'
      query: string
      searchQuery: string
      rewrite?: import('./query-rewrite.ts').RagQueryRewriteResult
      queryResolution?: import('./query-rewrite.ts').RagQueryRewriteResult['resolution']
      clarificationQuestion?: string
      comparison?: import('../../shared/rag').RagQueryComparison
      candidateCounts: { vector: number; lexical: number; fused: number; filtered: number }
      buildId: string
      profile: EmbeddingProfile
      search: import('./config.ts').RagSearchOptions & { queryVersion: 'hybrid-v1' | 'hybrid-v2'; maxEstimatedContextTokens: number }
      context: RagPromptContext
      durationMs: number
      embeddingInputTokens?: number
    }
  | {
      version: 2
      mode: 'on'
      query: string
      searchQuery: string
      rewrite?: import('./query-rewrite.ts').RagQueryRewriteResult
      candidateCounts: { vector: number; lexical: number; fused: number; filtered: number }
      buildId: string
      profile: EmbeddingProfile
      search: import('./config.ts').RagSearchOptions & { queryVersion: 'hybrid-v1' | 'hybrid-v2'; maxEstimatedContextTokens: number }
      context: RagPromptContext
      durationMs: number
      embeddingInputTokens?: number
    }
