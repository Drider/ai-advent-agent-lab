import MarkdownIt from 'markdown-it'
import { analyzeCodeFragment } from './code-reader.ts'
import { lineRange, lineStarts, makeSnapshot, MARKDOWN_PARSER_VERSION, normalizeText } from './snapshot.ts'
import type { CorpusSource, DocumentSnapshot, OffsetRange, SectionSpan, SourceSpan, StructureSpan } from './types.ts'

const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false })
const TOP_LEVEL_BLOCKS = new Map<string, StructureSpan['kind']>([
  ['heading_open', 'heading'],
  ['paragraph_open', 'paragraph'],
  ['bullet_list_open', 'list'],
  ['ordered_list_open', 'list'],
  ['blockquote_open', 'paragraph'],
  ['table_open', 'table'],
  ['fence', 'code_block'],
  ['code_block', 'code_block'],
  ['html_block', 'paragraph'],
  ['hr', 'paragraph'],
])
const CODE_LANGUAGES = new Set(['ts', 'typescript', 'js', 'javascript', 'mjs', 'jsx', 'tsx'])

function sentenceRanges(text: string, range: OffsetRange, locale: string): OffsetRange[] {
  const segmenter = new Intl.Segmenter(locale, { granularity: 'sentence' })
  return [...segmenter.segment(text.slice(range.start, range.end))]
    .filter(segment => segment.segment.trim().length > 0)
    .map(segment => ({ start: range.start + segment.index, end: range.start + segment.index + segment.segment.length }))
}

function sectionData(tokens: ReturnType<typeof markdown.parse>, text: string, starts: number[]): SectionSpan[] {
  const headings: Array<{ range: OffsetRange; title: string; level: number }> = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.type !== 'heading_open' || !token.map) continue
    const range = lineRange(text, starts, token.map[0], token.map[1])
    const inline = tokens[index + 1]
    const level = Number(token.tag.slice(1)) || 1
    headings.push({ range, title: inline?.content.trim() || text.slice(range.start, range.end).trim(), level })
  }
  const paths: string[][] = []
  const stack: Array<{ title: string; level: number }> = []
  for (const heading of headings) {
    while (stack.at(-1) && stack.at(-1)!.level >= heading.level) stack.pop()
    paths.push([...stack.map(item => item.title), heading.title])
    stack.push(heading)
  }
  return headings.map((heading, index) => {
    const next = headings.slice(index + 1).find(candidate => candidate.level <= heading.level)
    return {
      start: heading.range.start,
      end: next?.range.start ?? text.length,
      path: paths[index]!,
      headingRange: heading.range,
      resolution: 'exact_text',
    }
  })
}

function tableHeaderRange(text: string, range: OffsetRange): OffsetRange {
  const firstEnd = text.indexOf('\n', range.start)
  if (firstEnd < 0 || firstEnd >= range.end) return { start: range.start, end: range.end }
  const secondEnd = text.indexOf('\n', firstEnd + 1)
  return { start: range.start, end: secondEnd < 0 || secondEnd >= range.end ? range.end : secondEnd + 1 }
}

function blocksAndReferences(text: string, source: CorpusSource, fileName: string): {
  units: OffsetRange[]
  references: StructureSpan[]
  diagnostics: DocumentSnapshot['diagnostics']
} {
  const tokens = markdown.parse(text, {})
  const starts = lineStarts(text)
  const units: OffsetRange[] = []
  const references: StructureSpan[] = []
  const diagnostics: DocumentSnapshot['diagnostics'] = []
  let hasUnsupportedFence = false
  let hasCodeSyntaxErrors = false

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (!token.map) continue
    const kind = TOP_LEVEL_BLOCKS.get(token.type)
    if (!kind) continue
    const range = lineRange(text, starts, token.map[0], token.map[1])
    if (range.end <= range.start) continue
    if (token.level === 0) units.push(range)

    const label = kind === 'heading' ? tokens[index + 1]?.content.trim()
      : kind === 'code_block' && token.type === 'fence' ? token.info.trim().split(/\s+/u)[0]
        : undefined
    const headerRange = kind === 'table' ? tableHeaderRange(text, range) : undefined
    references.push({
      ...range,
      kind,
      ...(label ? { label } : {}),
      ...(headerRange ? { headerRange } : {}),
      method: 'parsed',
    })

    if (kind === 'paragraph' && token.type === 'paragraph_open') {
      for (const sentence of sentenceRanges(text, range, source.language)) {
        references.push({ ...sentence, kind: 'sentence', method: 'heuristic' })
      }
    } else if (kind === 'code_block' && token.type === 'fence') {
      const language = token.info.trim().split(/\s+/u)[0]?.toLowerCase() ?? ''
      if (language && CODE_LANGUAGES.has(language)) {
        const openingLineEnd = text.indexOf('\n', range.start)
        const closingLineStart = text.lastIndexOf('\n', Math.max(range.start, range.end - 2)) + 1
        const codeStart = openingLineEnd < 0 ? range.end : openingLineEnd + 1
        const codeEnd = Math.max(codeStart, closingLineStart)
        const localCode = text.slice(codeStart, codeEnd)
        const code = analyzeCodeFragment(localCode, 0, language)
        for (const ref of code.references) {
          references.push({ ...ref, start: ref.start + codeStart, end: ref.end + codeStart, ...(ref.signatureEnd === undefined ? {} : { signatureEnd: ref.signatureEnd + codeStart }) })
        }
        if (code.parseErrors > 0) {
          hasCodeSyntaxErrors = true
          diagnostics.push({ code: 'CODE_FENCE_SYNTAX_ERRORS', message: `TypeScript parser reported ${code.parseErrors} syntax error${code.parseErrors === 1 ? '' : 's'} in a supported code fence.`, line: token.map[0] + 1 })
        }
      } else if (token.content.trim()) {
        hasUnsupportedFence = true
        diagnostics.push({ code: 'UNSUPPORTED_FENCE_LANGUAGE', message: `Function structure was not parsed for fenced language "${language || 'unspecified'}".`, line: token.map[0] + 1 })
      }
    }
  }

  if (fileName.endsWith('.md') && units.length === 0 && text.trim()) {
    diagnostics.push({ code: 'NO_MARKDOWN_BLOCKS', message: 'Markdown parser did not return source-mapped top-level blocks.' })
  }
  if (hasUnsupportedFence) {
    diagnostics.push({ code: 'PARTIAL_CODE_ANALYSIS', message: 'At least one code fence uses an unsupported language; function split metrics are partial.' })
  }
  return { units, references, diagnostics }
}

export function readMarkdown(bytes: Uint8Array, source: CorpusSource): DocumentSnapshot {
  const text = normalizeText(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const analyzed = blocksAndReferences(text, source, source.path)
  const starts = lineStarts(text)
  const spans: SourceSpan[] = [{
    start: 0,
    end: text.length,
    lineStart: 1,
    lineEnd: Math.max(1, starts.length),
  }]
  const sections = sectionData(markdown.parse(text, {}), text, starts)
  return makeSnapshot({
    source,
    sourceBytes: bytes,
    text,
    parserVersion: MARKDOWN_PARSER_VERSION,
    units: analyzed.units,
    references: analyzed.references,
    sections,
    sourceSpans: spans,
    diagnostics: analyzed.diagnostics,
    analysisCoverage: {
      heading: 'complete',
      paragraph: 'complete',
      sentence: 'complete',
    function: analyzed.diagnostics.some(item => item.code === 'PARTIAL_CODE_ANALYSIS' || item.code === 'CODE_FENCE_SYNTAX_ERRORS') ? 'partial' : 'complete',
      code_block: 'complete',
      table: 'complete',
      list: 'complete',
    },
  })
}

export function markdownProseChars(text: string): number {
  const normalized = normalizeText(text)
  const tokens = markdown.parse(normalized, {})
  const starts = lineStarts(normalized)
  const codeRanges = tokens
    .filter(token => token.map && ['fence', 'code_block'].includes(token.type))
    .map(token => lineRange(normalized, starts, token.map![0], token.map![1]))
  let count = 0
  let cursor = 0
  for (const range of codeRanges) {
    count += [...normalized.slice(cursor, range.start)].length
    cursor = Math.max(cursor, range.end)
  }
  return count + [...normalized.slice(cursor)].length
}
