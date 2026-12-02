import { createHash } from 'node:crypto'
import type { CorpusSource, DocumentSnapshot, OffsetRange, SectionSpan, SourceSpan, StructureSpan } from './types.ts'

export const NORMALIZER_VERSION = 'lf-preserve-v1'
export const MARKDOWN_PARSER_VERSION = 'markdown-it-block-map-v1'
export const CODE_PARSER_VERSION = 'typescript-compiler-api-v1'
export const PDF_PARSER_VERSION = 'pdfjs-outline-v1'

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function normalizeText(value: string): string {
  return value.replace(/\r\n?/gu, '\n')
}

export function codePointCount(value: string): number {
  let count = 0
  for (const _point of value) count += 1
  return count
}

export function codePointOffset(text: string, from: number, count: number): number {
  let position = from
  for (let remaining = count; remaining > 0 && position < text.length; remaining -= 1) {
    const point = text.codePointAt(position)
    position += point !== undefined && point > 0xffff ? 2 : 1
  }
  return position
}

export function lineStarts(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

export function lineRange(text: string, starts: number[], startLine: number, endLine: number): OffsetRange {
  const start = starts[startLine] ?? text.length
  const end = endLine < starts.length ? starts[endLine]! : text.length
  return { start, end }
}

export function rangesFromUnits(text: string, ranges: OffsetRange[]): OffsetRange[] {
  const ordered = [...ranges]
    .filter(range => range.start >= 0 && range.end > range.start && range.end <= text.length)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const result: OffsetRange[] = []
  let position = 0
  for (const range of ordered) {
    if (range.start > position) result.push({ start: position, end: range.start })
    if (range.end > position) {
      const start = Math.max(position, range.start)
      result.push({ start, end: range.end })
      position = range.end
    }
  }
  if (position < text.length) result.push({ start: position, end: text.length })
  if (result.length === 0 && text.length > 0) return [{ start: 0, end: text.length }]
  return result
}

export function sourceSpansForLines(text: string, ranges: OffsetRange[]): SourceSpan[] {
  const starts = lineStarts(text)
  return ranges.map(range => ({
    ...range,
    lineStart: lineNumberAt(starts, range.start),
    lineEnd: lineNumberAt(starts, Math.max(range.start, range.end - 1)),
  }))
}

export function lineNumberAt(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (starts[middle]! <= offset) low = middle + 1
    else high = middle
  }
  return Math.max(1, low)
}

export function makeSnapshot(input: {
  source: CorpusSource
  sourceBytes: Uint8Array
  text: string
  parserVersion: string
  references?: StructureSpan[]
  sections?: SectionSpan[]
  sourceSpans?: SourceSpan[]
  units?: OffsetRange[]
  diagnostics?: DocumentSnapshot['diagnostics']
  analysisCoverage?: DocumentSnapshot['analysisCoverage']
  pageCount?: number
  emptyPages?: number[]
}): DocumentSnapshot {
  const text = normalizeText(input.text)
  const sourceHash = sha256(input.sourceBytes)
  const documentId = sha256(input.source.sourceId)
  const source = input.source.path.replaceAll('\\', '/')
  const sourceMetadata = {
    sourceId: input.source.sourceId,
    source,
    group: input.source.group,
    sourceType: input.source.sourceType,
    title: input.source.title,
    language: input.source.language,
  }
  const snapshotId = sha256(JSON.stringify([
    documentId,
    sourceHash,
    sourceMetadata,
    input.parserVersion,
    NORMALIZER_VERSION,
  ]))
  const units = rangesFromUnits(text, input.units ?? [])
  return {
    snapshotId,
    documentId,
    sourceId: input.source.sourceId,
    source,
    sourceHash,
    parserVersion: input.parserVersion,
    normalizerVersion: NORMALIZER_VERSION,
    group: input.source.group,
    sourceType: input.source.sourceType,
    title: input.source.title,
    language: input.source.language,
    text,
    units,
    references: input.references ?? [],
    sections: input.sections ?? [],
    sourceSpans: input.sourceSpans ?? sourceSpansForLines(text, units),
    diagnostics: input.diagnostics ?? [],
    analysisCoverage: input.analysisCoverage ?? {},
    skippedWhitespaceChars: 0,
    pageCount: input.pageCount ?? 0,
    emptyPages: input.emptyPages ?? [],
  }
}
