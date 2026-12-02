import { codePointCount, codePointOffset, sha256 } from './snapshot.ts'
import type { Chunk, ChunkingConfig, DocumentSnapshot, OffsetRange, SectionResolution, Strategy, StructureSpan } from './types.ts'

export const DEFAULT_CHUNKING_CONFIG: ChunkingConfig = { maxChars: 1200, overlapChars: 0, version: 'v1' }

function exactWindowRanges(text: string, limit: number): OffsetRange[] {
  const result: OffsetRange[] = []
  const total = codePointCount(text)
  for (let startPoint = 0; startPoint < total; startPoint += limit) {
    const endPoint = Math.min(total, startPoint + limit)
    result.push({
      start: codePointOffset(text, 0, startPoint),
      end: codePointOffset(text, 0, endPoint),
    })
  }
  return result
}

function sectionAt(document: DocumentSnapshot, offset: number): { path: string[]; resolution: SectionResolution } {
  const candidates = document.sections.filter(section => section.start <= offset && offset < section.end)
  const section = candidates.sort((a, b) => b.path.length - a.path.length || (a.end - a.start) - (b.end - b.start))[0]
  return section ? { path: section.path, resolution: section.resolution } : { path: [], resolution: 'none' }
}

function intersects(a: OffsetRange, b: OffsetRange): boolean {
  return a.start < b.end && b.start < a.end
}

function sourceSpans(document: DocumentSnapshot, range: OffsetRange): Chunk['sourceSpans'] {
  return document.sourceSpans.flatMap(span => {
    const start = Math.max(span.start, range.start)
    const end = Math.min(span.end, range.end)
    if (end <= start) return []
    const lineStart = span.lineStart === undefined
      ? undefined
      : span.lineStart + document.text.slice(span.start, start).split('\n').length - 1
    const lineEnd = span.lineStart === undefined
      ? undefined
      : span.lineStart + document.text.slice(span.start, Math.max(start, end - 1)).split('\n').length - 1
    return [{
      start,
      end,
      ...(span.page === undefined ? {} : { page: span.page }),
      ...(lineStart === undefined ? {} : { lineStart, lineEnd }),
    }]
  })
}

function createChunk(document: DocumentSnapshot, strategy: Strategy, ordinal: number, range: OffsetRange, config: ChunkingConfig): Chunk {
  const text = document.text.slice(range.start, range.end)
  const nonWhitespace = text.search(/\S/u)
  const metadataOffset = nonWhitespace < 0 ? range.start : range.start + nonWhitespace
  const section = sectionAt(document, metadataOffset)
  const references = document.references.filter(reference => intersects(reference, range))
  const names = references.filter(reference => reference.kind === 'function' && reference.label).map(reference => reference.label!)
  const codeLanguage = references.find(reference => reference.kind === 'code_block' && reference.label)?.label
    ?? (document.sourceType === 'code' ? document.language : null)
  const chunkId = sha256(JSON.stringify([
    document.snapshotId,
    strategy,
    config.version,
    config.maxChars,
    config.overlapChars,
    range.start,
    range.end,
  ]))
  return {
    chunkId,
    snapshotId: document.snapshotId,
    documentId: document.documentId,
    sourceId: document.sourceId,
    source: document.source,
    sourceHash: document.sourceHash,
    group: document.group,
    sourceType: document.sourceType,
    title: document.title,
    language: document.language,
    strategy,
    ordinal,
    start: range.start,
    end: range.end,
    text,
    charCount: codePointCount(text),
    byteCount: Buffer.byteLength(text, 'utf8'),
    contentHash: sha256(text),
    sectionPath: section.path,
    sectionResolution: section.resolution,
    sourceSpans: sourceSpans(document, range),
    blockTypes: [...new Set(references.map(reference => reference.kind))],
    symbolNames: [...new Set(names)],
    codeLanguage: codeLanguage ?? null,
    forcedSplit: false,
  }
}

function sameSection(document: DocumentSnapshot, left: number, right: number): boolean {
  const a = sectionAt(document, left).path
  const b = sectionAt(document, right).path
  return JSON.stringify(a) === JSON.stringify(b)
}

function splitAtSafeBoundaries(document: DocumentSnapshot, range: OffsetRange, limit: number): OffsetRange[] {
  const result: OffsetRange[] = []
  let start = range.start
  const candidates = new Set<number>([range.end])
  for (let offset = range.start; offset < range.end; offset += 1) {
    if (document.text[offset] === '\n') candidates.add(offset + 1)
  }
  for (const reference of document.references) {
    if (reference.end > range.start && reference.end < range.end) candidates.add(reference.end)
  }
  const sorted = [...candidates].sort((a, b) => a - b)
  while (start < range.end) {
    const maxEnd = codePointOffset(document.text, start, limit)
    const safeEnd = sorted.filter(end => end > start && end <= maxEnd).at(-1)
    const end = safeEnd ?? maxEnd
    if (end <= start) throw new Error(`Could not advance structural chunk at offset ${start}.`)
    result.push({ start, end })
    start = end
  }
  return result
}

function isHeadingOnly(document: DocumentSnapshot, range: OffsetRange): boolean {
  const contentStart = range.start + document.text.slice(range.start, range.end).search(/\S/u)
  return document.references.some(reference => reference.kind === 'heading' && reference.start <= contentStart && reference.end >= range.end - 1)
}

function structuralRanges(document: DocumentSnapshot, limit: number): OffsetRange[] {
  const ranges: OffsetRange[] = []
  let current: OffsetRange | undefined
  const flush = () => {
    if (current && document.text.slice(current.start, current.end).trim()) ranges.push(current)
    current = undefined
  }

  for (const unit of document.units) {
    const value = document.text.slice(unit.start, unit.end)
    if (!value.trim()) {
      if (current && codePointCount(document.text.slice(current.start, unit.end)) <= limit) current.end = unit.end
      continue
    }
    const isOversized = codePointCount(value) > limit
    if (isOversized) {
      if (current && isHeadingOnly(document, current) && sameSection(document, current.start, unit.start)) {
        ranges.push(...splitAtSafeBoundaries(document, { start: current.start, end: unit.end }, limit))
        current = undefined
        continue
      }
      flush()
      ranges.push(...splitAtSafeBoundaries(document, unit, limit))
      continue
    }
    if (!current) {
      current = { ...unit }
      continue
    }
    if (!sameSection(document, current.start, unit.start) || codePointCount(document.text.slice(current.start, unit.end)) > limit) {
      const shouldAttachHeading = isHeadingOnly(document, current) && sameSection(document, current.start, unit.start)
      if (shouldAttachHeading) {
        ranges.push(...splitAtSafeBoundaries(document, { start: current.start, end: unit.end }, limit))
        current = undefined
      } else {
        flush()
        current = { ...unit }
      }
      continue
    }
    current.end = unit.end
  }
  flush()
  return ranges
}

export function chunkDocument(
  document: DocumentSnapshot,
  strategy: Strategy,
  config: ChunkingConfig = DEFAULT_CHUNKING_CONFIG,
): Chunk[] {
  if (!Number.isInteger(config.maxChars) || config.maxChars < 1 || config.overlapChars !== 0 || config.version !== 'v1') {
    throw new Error('Chunk configuration must use a positive maxChars, zero overlap, and version v1.')
  }
  const ranges = strategy === 'fixed'
    ? exactWindowRanges(document.text, config.maxChars)
    : structuralRanges(document, config.maxChars)
  const chunks = ranges
    .filter(range => document.text.slice(range.start, range.end).trim())
    .map((range, index) => createChunk(document, strategy, index, range, config))

  const protectedKinds = new Set(['function', 'code_block', 'table', 'list'])
  for (const chunk of chunks) {
    chunk.forcedSplit = document.references.some(reference => protectedKinds.has(reference.kind)
      && (reference.start < chunk.start && chunk.start < reference.end || reference.start < chunk.end && chunk.end < reference.end))
  }
  return chunks
}

export function countSkippedWhitespace(document: DocumentSnapshot, chunks: Chunk[]): number {
  const ranges = [...chunks].sort((a, b) => a.start - b.start)
  let cursor = 0
  let count = 0
  for (const chunk of ranges) {
    const gap = document.text.slice(cursor, chunk.start)
    if (/^\s*$/u.test(gap)) count += codePointCount(gap)
    cursor = Math.max(cursor, chunk.end)
  }
  const tail = document.text.slice(cursor)
  if (/^\s*$/u.test(tail)) count += codePointCount(tail)
  return count
}
