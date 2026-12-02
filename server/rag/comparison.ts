import type { Chunk, ChunkIssue, ComparisonReport, CorpusStatistics, DocumentSnapshot, MetricCount, ParserMethod, SizeStatistics, SourceGroup, Strategy, StructureKind } from './types.ts'
import { countSkippedWhitespace } from './chunking.ts'

const GROUPS: SourceGroup[] = ['docs', 'book', 'code']
const METRICS: ChunkIssue['kind'][] = [
  'sentence', 'function', 'table', 'list', 'code_block',
  'heading_without_body', 'body_without_heading', 'code_without_signature', 'table_without_header',
]
const STRUCTURAL_METRICS: Partial<Record<ChunkIssue['kind'], StructureKind>> = {
  sentence: 'sentence', function: 'function', table: 'table', list: 'list', code_block: 'code_block',
}
const PROTECTED = new Set<StructureKind>(['function', 'table', 'list', 'code_block'])

function emptyMetric(): MetricCount {
  return { evaluatedChunks: 0, affectedChunks: 0, partialChunks: 0, notEvaluatedChunks: 0 }
}

function emptySize(): SizeStatistics {
  return {
    count: 0, min: null, median: null, mean: null, p95: null, max: null, totalBytes: 0,
    buckets: { '1-300': 0, '301-600': 0, '601-900': 0, '901-1200': 0 },
  }
}

function sizeStatistics(chunks: Chunk[]): SizeStatistics {
  const lengths = chunks.map(chunk => chunk.charCount).sort((a, b) => a - b)
  if (!lengths.length) return emptySize()
  const nearestRank = (percent: number) => lengths[Math.max(0, Math.ceil(percent * lengths.length) - 1)]!
  const buckets = { '1-300': 0, '301-600': 0, '601-900': 0, '901-1200': 0 }
  for (const length of lengths) {
    if (length <= 300) buckets['1-300'] += 1
    else if (length <= 600) buckets['301-600'] += 1
    else if (length <= 900) buckets['601-900'] += 1
    else if (length <= 1200) buckets['901-1200'] += 1
  }
  return {
    count: lengths.length,
    min: lengths[0]!,
    median: nearestRank(0.5),
    mean: lengths.reduce((sum, length) => sum + length, 0) / lengths.length,
    p95: nearestRank(0.95),
    max: lengths.at(-1)!,
    totalBytes: chunks.reduce((sum, chunk) => sum + chunk.byteCount, 0),
    buckets,
  }
}

function addIssue(target: Map<string, ChunkIssue>, issue: ChunkIssue): void {
  const key = `${issue.chunkId}:${issue.kind}:${issue.evidence.map(range => `${range.start}-${range.end}`).join(',')}`
  target.set(key, issue)
}

function cutIssues(document: DocumentSnapshot, chunks: Chunk[], issues: Map<string, ChunkIssue>, boundaryCounts: Record<string, number>): void {
  const ordered = chunks.filter(chunk => chunk.snapshotId === document.snapshotId).sort((a, b) => a.start - b.start)
  for (let index = 0; index + 1 < ordered.length; index += 1) {
    const left = ordered[index]!
    const right = ordered[index + 1]!
    const position = left.end
    const cutMethods = new Map<ChunkIssue['kind'], ParserMethod>()
    for (const reference of document.references) {
      if (!STRUCTURAL_METRICS[reference.kind as ChunkIssue['kind']]) continue
      const raw = document.text.slice(reference.start, reference.end)
      const leadingWhitespace = raw.match(/^\s*/u)?.[0].length ?? 0
      const trailingWhitespace = raw.match(/\s*$/u)?.[0].length ?? 0
      const contentStart = reference.start + leadingWhitespace
      const contentEnd = Math.max(contentStart, reference.end - trailingWhitespace)
      if (contentStart >= position || contentEnd <= position) continue
      const gap = document.text.slice(left.end, right.start)
      if (gap.trim()) continue
      const kind = reference.kind as ChunkIssue['kind']
      const currentMethod = cutMethods.get(kind)
      if (!currentMethod || (currentMethod === 'heuristic' && reference.method === 'parsed')) cutMethods.set(kind, reference.method)
    }
    for (const [kind, method] of cutMethods) {
      boundaryCounts[kind] = (boundaryCounts[kind] ?? 0) + 1
      addIssue(issues, { chunkId: left.chunkId, kind, method, evidence: [{ start: left.end, end: right.start }] })
      addIssue(issues, { chunkId: right.chunkId, kind, method, evidence: [{ start: left.end, end: right.start }] })
    }
  }
}

function contextIssues(document: DocumentSnapshot, chunks: Chunk[], issues: Map<string, ChunkIssue>): void {
  for (const chunk of chunks.filter(item => item.snapshotId === document.snapshotId)) {
    for (const heading of document.references.filter(reference => reference.kind === 'heading' && reference.start < chunk.end && chunk.start < reference.end)) {
      if (!document.text.slice(heading.end, chunk.end).trim()) {
        addIssue(issues, { chunkId: chunk.chunkId, kind: 'heading_without_body', method: 'heuristic', evidence: [{ start: heading.start, end: heading.end }] })
      }
    }

    const section = document.sections
      .filter(item => item.start <= chunk.start && chunk.start < item.end)
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (section?.headingRange && (chunk.start > section.headingRange.end || !chunk.text.includes(document.text.slice(section.headingRange.start, section.headingRange.end).trim()))) {
      addIssue(issues, { chunkId: chunk.chunkId, kind: 'body_without_heading', method: 'heuristic', evidence: [section.headingRange] })
    }

    for (const fn of document.references.filter(reference => reference.kind === 'function' && reference.signatureEnd !== undefined && reference.start < chunk.end && chunk.start < reference.end)) {
      const hasSignature = chunk.start <= fn.start && chunk.end >= fn.signatureEnd!
      if (!hasSignature) addIssue(issues, { chunkId: chunk.chunkId, kind: 'code_without_signature', method: fn.method, evidence: [{ start: fn.start, end: fn.signatureEnd! }] })
    }

    for (const table of document.references.filter(reference => reference.kind === 'table' && reference.headerRange && reference.start < chunk.end && chunk.start < reference.end)) {
      const header = table.headerRange!
      if (chunk.start > header.start || chunk.end < header.end) {
        addIssue(issues, { chunkId: chunk.chunkId, kind: 'table_without_header', method: table.method, evidence: [header] })
      }
    }
  }
}

function contextFor(text: string, start: number, end: number): { before: string; after: string } {
  const before = text.slice(Math.max(0, start - 100), start)
  const after = text.slice(end, Math.min(text.length, end + 100))
  return { before, after }
}

export function compareChunkings(
  documents: DocumentSnapshot[],
  chunksByStrategy: Record<Strategy, Chunk[]>,
  options: { pairId: string; corpusHash: string; corpus: CorpusStatistics },
): { report: ComparisonReport; issuesByStrategy: Record<Strategy, ChunkIssue[]> } {
  const issuesByStrategy = { fixed: [] as ChunkIssue[], structure: [] as ChunkIssue[] }
  const report: ComparisonReport = {
    pairId: options.pairId,
    createdAt: new Date().toISOString(),
    corpusHash: options.corpusHash,
    embeddingStatus: 'not_generated',
    corpus: options.corpus,
    skippedWhitespaceChars: { fixed: 0, structure: 0 },
    issues: [],
    strategies: {
      fixed: { groups: {} as never, documents: {} },
      structure: { groups: {} as never, documents: {} },
    },
    examples: [],
    reviewSampleIds: { fixed: {}, structure: {} },
  }
  const issueMaps: Record<Strategy, Map<string, ChunkIssue>> = { fixed: new Map(), structure: new Map() }

  for (const strategy of ['fixed', 'structure'] as const) {
    const chunks = chunksByStrategy[strategy]
    report.skippedWhitespaceChars[strategy] = documents.reduce((sum, document) =>
      sum + countSkippedWhitespace(document, chunks.filter(chunk => chunk.snapshotId === document.snapshotId)), 0)
    const boundaryCountsByGroup: Record<SourceGroup, Record<string, number>> = {
      docs: {}, book: {}, code: {},
    }
    for (const document of documents) {
      const documentChunks = chunks.filter(chunk => chunk.snapshotId === document.snapshotId)
      cutIssues(document, documentChunks, issueMaps[strategy], boundaryCountsByGroup[document.group])
      contextIssues(document, documentChunks, issueMaps[strategy])
      report.strategies[strategy].documents[`${document.sourceId}:${document.sourceHash}`] = sizeStatistics(documentChunks)
    }

    for (const group of GROUPS) {
      const groupChunks = chunks.filter(chunk => chunk.group === group)
      const metrics = Object.fromEntries(METRICS.map(kind => [kind, emptyMetric()])) as Record<ChunkIssue['kind'], MetricCount>
      const groupIssues = [...issueMaps[strategy].values()].filter(issue => groupChunks.some(chunk => chunk.chunkId === issue.chunkId))
      for (const chunk of groupChunks) {
        const document = documents.find(item => item.snapshotId === chunk.snapshotId)!
        for (const kind of METRICS) {
          const structuredKind = STRUCTURAL_METRICS[kind]
          const coverageKey = structuredKind
            ?? (kind === 'heading_without_body' || kind === 'body_without_heading' ? 'heading'
              : kind === 'code_without_signature' ? 'function'
                : kind === 'table_without_header' ? 'table' : kind as StructureKind)
          const coverage = document.analysisCoverage[coverageKey]
          const metric = metrics[kind]
          if (coverage === 'not_evaluated' || coverage === undefined) metric.notEvaluatedChunks += 1
          else if (coverage === 'partial') metric.partialChunks += 1
          else metric.evaluatedChunks += 1
          if (groupIssues.some(issue => issue.kind === kind && issue.chunkId === chunk.chunkId)) metric.affectedChunks += 1
        }
      }
      report.strategies[strategy].groups[group] = {
        sizes: sizeStatistics(groupChunks),
        issues: metrics,
        boundaryCounts: {
          ...boundaryCountsByGroup[group],
          forced_split_chunks: groupChunks.filter(chunk => chunk.forcedSplit).length,
        },
      }
      const sample = new Set(groupChunks.slice(0, 5).map(chunk => chunk.chunkId))
      for (const kind of METRICS) {
        for (const issue of groupIssues.filter(item => item.kind === kind).slice(0, 2)) sample.add(issue.chunkId)
      }
      report.reviewSampleIds[strategy][group] = [...sample]
    }
    issuesByStrategy[strategy] = [...issueMaps[strategy].values()].sort((a, b) => a.chunkId.localeCompare(b.chunkId, 'en') || a.kind.localeCompare(b.kind, 'en'))
  }

  report.issues = [...issuesByStrategy.fixed, ...issuesByStrategy.structure]
  const chunksById = new Map([...chunksByStrategy.fixed, ...chunksByStrategy.structure].map(chunk => [chunk.chunkId, chunk]))
  for (const issue of report.issues) {
    if (report.examples.length >= 100) break
    const chunk = chunksById.get(issue.chunkId)
    if (!chunk) continue
    const document = documents.find(item => item.snapshotId === chunk.snapshotId)!
    const evidence = issue.evidence[0] ?? { start: chunk.start, end: chunk.end }
    const context = contextFor(document.text, evidence.start, evidence.end)
    report.examples.push({ issue, strategy: chunk.strategy, source: document.source, title: document.title, text: chunk.text, ...context })
  }
  return { report, issuesByStrategy }
}

export function isProtectedStructure(kind: StructureKind): boolean {
  return PROTECTED.has(kind)
}
