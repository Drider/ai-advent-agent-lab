import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { PDF_PARSER_VERSION, makeSnapshot, normalizeText, rangesFromUnits } from './snapshot.ts'
import type { CorpusSource, DocumentDiagnostic, DocumentSnapshot, OffsetRange, SectionSpan, SourceSpan, StructureSpan } from './types.ts'

type OutlineHeading = { title: string; depth: number; path: string[]; page: number; order: number }
type LocatedHeading = OutlineHeading & { start: number; headingRange?: OffsetRange; resolution: 'exact_text' | 'page_approximate' }
type PdfDocument = Awaited<ReturnType<typeof getDocument>['promise']>

function normalizedSearchMap(value: string): { text: string; positions: number[] } {
  let text = ''
  const positions: number[] = []
  let whitespace = false
  for (let offset = 0; offset < value.length;) {
    const point = value.codePointAt(offset)!
    const character = String.fromCodePoint(point)
    const lower = character.toLocaleLowerCase('ru-RU').replaceAll('ё', 'е')
    if (/\s/u.test(character)) {
      if (text && !whitespace) {
        text += ' '
        positions.push(offset)
      }
      whitespace = true
    } else {
      for (const folded of lower) {
        text += folded
        positions.push(offset)
      }
      whitespace = false
    }
    offset += point > 0xffff ? 2 : 1
  }
  return { text: text.trim(), positions }
}

function findHeading(pageText: string, title: string, from = 0): { range: OffsetRange; searchEnd: number } | undefined {
  const source = normalizedSearchMap(pageText)
  const query = normalizedSearchMap(title).text
  if (!query) return undefined
  const index = source.text.indexOf(query, from)
  if (index < 0) return undefined
  const next = index + query.length
  const start = source.positions[index]
  const end = source.positions[next - 1]
  if (start === undefined || end === undefined) return undefined
  return {
    range: { start, end: end + (pageText.codePointAt(end)! > 0xffff ? 2 : 1) },
    searchEnd: next,
  }
}

function isPageReference(value: unknown): value is { num: number; gen: number } {
  return typeof value === 'object' && value !== null && 'num' in value && 'gen' in value
}

async function flattenOutline(document: PdfDocument): Promise<OutlineHeading[]> {
  const outline = await document.getOutline()
  const result: OutlineHeading[] = []
  let order = 0
  const visit = async (items: NonNullable<typeof outline>, parents: string[], depth: number): Promise<void> => {
    for (const item of items) {
      const path = [...parents, item.title.trim()]
      if (item.dest) {
        try {
          const destination = typeof item.dest === 'string' ? await document.getDestination(item.dest) : item.dest
          const reference = destination?.[0]
          const page = typeof reference === 'number'
            ? reference + 1
            : isPageReference(reference)
              ? await document.getPageIndex(reference) + 1
              : undefined
          if (page !== undefined && Number.isInteger(page)) result.push({ title: item.title.trim(), depth, path, page, order: order++ })
        } catch {
          // A malformed outline destination remains visible as a diagnostic in readPdf.
        }
      }
      if (item.items.length) await visit(item.items, path, depth + 1)
    }
  }
  if (outline) await visit(outline, [], 0)
  return result
}

function splitSentences(text: string, range: OffsetRange, locale: string): OffsetRange[] {
  return [...new Intl.Segmenter(locale, { granularity: 'sentence' }).segment(text.slice(range.start, range.end))]
    .filter(segment => segment.segment.trim().length > 0)
    .map(segment => ({ start: range.start + segment.index, end: range.start + segment.index + segment.segment.length }))
}

function looksLikeCode(line: string): boolean {
  const value = line.trim()
  if (!value) return false
  return /(?:\b(?:void|int|char|bool|string|public|private|return|while|for|if|class)\b|[{};]|\w+\s*\([^)]*\)\s*\{|\w+\s*!=\s*\w+)/u.test(value)
    && !/[.!?]\s*$/u.test(value)
}

function codeRangesInPage(text: string, pageRange: OffsetRange): OffsetRange[] {
  const lines: Array<{ start: number; end: number; code: boolean }> = []
  let start = pageRange.start
  for (let index = pageRange.start; index <= pageRange.end; index += 1) {
    if (index !== pageRange.end && text[index] !== '\n') continue
    const end = index === pageRange.end ? index : index + 1
    const valueEnd = index
    lines.push({ start, end, code: looksLikeCode(text.slice(start, valueEnd)) })
    start = end
  }
  const ranges: OffsetRange[] = []
  let opened: number | undefined
  for (const line of lines) {
    if (line.code && opened === undefined) opened = line.start
    if (!line.code && opened !== undefined) {
      ranges.push({ start: opened, end: line.start })
      opened = undefined
    }
  }
  if (opened !== undefined) ranges.push({ start: opened, end: pageRange.end })
  return ranges
}

function locateHeadings(headings: OutlineHeading[], pageTexts: string[], pageRanges: OffsetRange[]): LocatedHeading[] {
  const byPage = new Map<number, OutlineHeading[]>()
  for (const heading of headings) byPage.set(heading.page, [...(byPage.get(heading.page) ?? []), heading])
  const result: LocatedHeading[] = []
  for (const [page, items] of byPage) {
    const localText = pageTexts[page - 1] ?? ''
    let searchFrom = 0
    for (const [index, item] of items.entries()) {
      const match = findHeading(localText, item.title, searchFrom)
      if (match) searchFrom = match.searchEnd
      const pageRange = pageRanges[page - 1]!
      const approximate = pageRange.start + Math.floor((index / Math.max(items.length, 1)) * (pageRange.end - pageRange.start))
      result.push({
        ...item,
        start: match ? pageRange.start + match.range.start : approximate,
        ...(match ? { headingRange: { start: pageRange.start + match.range.start, end: pageRange.start + match.range.end } } : {}),
        resolution: match ? 'exact_text' : 'page_approximate',
      })
    }
  }
  return result.sort((a, b) => a.page - b.page || a.start - b.start || a.order - b.order)
}

function buildSections(headings: LocatedHeading[], textLength: number): SectionSpan[] {
  return headings.map((heading, index) => {
    const next = headings.slice(index + 1).find(item => item.depth <= heading.depth)
    return {
      start: heading.start,
      end: next?.start ?? textLength,
      path: heading.path,
      ...(heading.headingRange ? { headingRange: heading.headingRange } : {}),
      resolution: heading.resolution,
    }
  }).filter(section => section.end > section.start)
}

function splitUnitsAtSectionBoundaries(units: OffsetRange[], sections: SectionSpan[]): OffsetRange[] {
  const boundaries = [...new Set(sections.flatMap(section => [section.start, section.end]))].sort((a, b) => a - b)
  return units.flatMap(unit => {
    const cuts = boundaries.filter(boundary => unit.start < boundary && boundary < unit.end)
    const result: OffsetRange[] = []
    let start = unit.start
    for (const boundary of cuts) {
      result.push({ start, end: boundary })
      start = boundary
    }
    result.push({ start, end: unit.end })
    return result
  })
}

export async function readPdf(bytes: Uint8Array, source: CorpusSource): Promise<DocumentSnapshot> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, isEvalSupported: false })
  try {
    const document = await task.promise
    const pageTexts: string[] = []
    const pageRanges: OffsetRange[] = []
    const sourceSpans: SourceSpan[] = []
    const diagnostics: DocumentDiagnostic[] = []
    const references: StructureSpan[] = []
    const sentenceUnits: OffsetRange[] = []
    const emptyPages: number[] = []
    let fullText = ''

    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      if (pageNumber > 1) fullText += '\n\n'
      const page = await document.getPage(pageNumber)
      const content = await page.getTextContent()
      let pageText = ''
      for (const item of content.items) {
        if (!('str' in item)) continue
        pageText += item.str
        pageText += item.hasEOL ? '\n' : ' '
      }
      pageText = normalizeText(pageText)
      const start = fullText.length
      fullText += pageText
      const range = { start, end: fullText.length }
      pageRanges.push(range)
      pageTexts.push(pageText)
      if (!pageText.trim()) {
        emptyPages.push(pageNumber)
        diagnostics.push({ code: 'EMPTY_PAGE', message: 'No selectable text was extracted from this PDF page.', page: pageNumber })
        page.cleanup()
        continue
      }
      sourceSpans.push({ ...range, page: pageNumber, lineStart: 1, lineEnd: pageText.split('\n').length })

      const codeRanges = codeRangesInPage(fullText, range)
      for (const codeRange of codeRanges) references.push({ ...codeRange, kind: 'code_block', method: 'heuristic' })
      const pageSentences = splitSentences(fullText, range, source.language)
      for (const sentence of pageSentences) {
        const code = codeRanges.some(candidate => candidate.start < sentence.end && sentence.start < candidate.end)
        if (!code) {
          references.push({ ...sentence, kind: 'sentence', method: 'heuristic' })
          sentenceUnits.push(sentence)
        }
      }
      page.cleanup()
    }

    if (!fullText.trim()) throw new Error('PDF contains no selectable text.')
    const outline = await flattenOutline(document)
    const located = locateHeadings(outline, pageTexts, pageRanges)
    for (const item of located) {
      references.push({
        start: item.headingRange?.start ?? item.start,
        end: item.headingRange?.end ?? Math.min(item.start + item.title.length, pageRanges[item.page - 1]!.end),
        kind: 'heading',
        label: item.title,
        method: item.resolution === 'exact_text' ? 'parsed' : 'heuristic',
      })
      if (item.resolution === 'page_approximate') {
        diagnostics.push({ code: 'APPROXIMATE_OUTLINE_HEADING', message: `Could not match outline title "${item.title}" to page text; section uses a page-level position.`, page: item.page })
      }
    }

    const sections = buildSections(located, fullText.length)
    const allUnits = splitUnitsAtSectionBoundaries(rangesFromUnits(fullText, sentenceUnits), sections)
    const snapshots = makeSnapshot({
      source,
      sourceBytes: bytes,
      text: fullText,
      parserVersion: PDF_PARSER_VERSION,
      units: allUnits,
      references,
      sections,
      sourceSpans,
      diagnostics,
      pageCount: document.numPages,
      emptyPages,
      analysisCoverage: {
        heading: 'partial',
        sentence: 'partial',
        paragraph: 'not_evaluated',
        function: 'not_evaluated',
        code_block: 'partial',
        table: 'not_evaluated',
        list: 'not_evaluated',
      },
    })
    return snapshots
  } finally {
    await task.destroy()
  }
}
