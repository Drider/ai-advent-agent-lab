import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { readCode } from './code-reader.ts'
import { markdownProseChars, readMarkdown } from './markdown-reader.ts'
import { readPdf } from './pdf-reader.ts'
import { sha256 } from './snapshot.ts'
import type { CorpusManifest, CorpusSource, CorpusStatistics, DocumentSnapshot, SourceGroup } from './types.ts'

const VALID_GROUPS = new Set<SourceGroup>(['docs', 'book', 'code'])
const VALID_TYPES = new Set(['markdown', 'pdf', 'code'])
const DOC_PROSE_MINIMUM = 54_000

export type CorpusSnapshot = { corpusHash: string; documents: DocumentSnapshot[]; statistics: CorpusStatistics }

function parseManifest(value: unknown): CorpusManifest {
  if (!value || typeof value !== 'object' || !('sources' in value) || !Array.isArray(value.sources)) {
    throw new Error('Corpus manifest must contain a sources array.')
  }
  if (!('version' in value) || value.version !== 1) throw new Error('Corpus manifest version must be 1.')
  const ids = new Set<string>()
  const paths = new Set<string>()
  const sources = value.sources.map((item, index): CorpusSource => {
    if (!item || typeof item !== 'object') throw new Error(`Corpus source ${index + 1} must be an object.`)
    const source = item as Record<string, unknown>
    if (typeof source.sourceId !== 'string' || !source.sourceId.trim() || ids.has(source.sourceId)) {
      throw new Error(`Corpus source ${index + 1} has a missing or duplicate sourceId.`)
    }
    if (typeof source.path !== 'string' || !source.path.trim() || isAbsolute(source.path) || source.path.includes('\0') || source.path.includes('\\')) {
      throw new Error(`Corpus source ${index + 1} must use a safe relative path.`)
    }
    const parts = source.path.split('/')
    if (parts.some(part => part === '' || part === '.' || part === '..')) throw new Error(`Corpus source path is unsafe: ${source.path}`)
    if (paths.has(source.path)) throw new Error(`Corpus manifest repeats path: ${source.path}`)
    if (typeof source.group !== 'string' || !VALID_GROUPS.has(source.group as SourceGroup)) throw new Error(`Corpus source ${source.sourceId} has an invalid group.`)
    if (typeof source.sourceType !== 'string' || !VALID_TYPES.has(source.sourceType)) throw new Error(`Corpus source ${source.sourceId} has an invalid sourceType.`)
    if (typeof source.title !== 'string' || !source.title.trim() || typeof source.language !== 'string' || !source.language.trim()) {
      throw new Error(`Corpus source ${source.sourceId} must define title and language.`)
    }
    ids.add(source.sourceId)
    paths.add(source.path)
    return {
      sourceId: source.sourceId,
      path: source.path,
      group: source.group as SourceGroup,
      sourceType: source.sourceType as CorpusSource['sourceType'],
      title: source.title,
      language: source.language,
    }
  }).sort((a, b) => a.sourceId.localeCompare(b.sourceId, 'en'))
  if (sources.length === 0) throw new Error('Corpus manifest must include at least one source.')
  return { version: 1, sources }
}

export async function loadCorpusManifest(path: string): Promise<CorpusManifest> {
  const raw = await readFile(path, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`Corpus manifest is not valid JSON: ${path}`)
  }
  return parseManifest(parsed)
}

async function assertSafeRegularFile(rootDir: string, relativePath: string): Promise<string> {
  const root = await realpath(rootDir)
  const absolute = resolve(root, relativePath)
  const rel = relative(root, absolute)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`Source path escapes the corpus root: ${relativePath}`)
  let current = root
  for (const part of relativePath.split('/')) {
    current = resolve(current, part)
    const stats = await lstat(current)
    if (stats.isSymbolicLink()) throw new Error(`Corpus sources cannot be symlinks: ${relativePath}`)
  }
  const stats = await lstat(absolute)
  if (!stats.isFile()) throw new Error(`Corpus source is not a regular file: ${relativePath}`)
  return absolute
}

function emptyStatistics(): CorpusStatistics {
  return { docsProseChars: 0, codeChars: 0, pdfChars: 0, pages: 0, emptyPages: [], documentationMinimum: DOC_PROSE_MINIMUM }
}

export async function readCorpus(
  manifest: CorpusManifest,
  rootDir: string,
  options: { minimumDocsProseChars?: number } = {},
): Promise<CorpusSnapshot> {
  const documents: DocumentSnapshot[] = []
  const statistics = emptyStatistics()
  const sourceHashes: Array<{ sourceId: string; sourceHash: string; snapshotId: string }> = []

  for (const source of [...manifest.sources].sort((a, b) => a.sourceId.localeCompare(b.sourceId, 'en'))) {
    const path = await assertSafeRegularFile(rootDir, source.path)
    const bytes = await readFile(path)
    const document = source.sourceType === 'pdf'
      ? await readPdf(bytes, source)
      : source.sourceType === 'code'
        ? readCode(bytes, source)
        : readMarkdown(bytes, source)

    documents.push(document)
    sourceHashes.push({ sourceId: source.sourceId, sourceHash: document.sourceHash, snapshotId: document.snapshotId })
    if (source.group === 'docs' && source.sourceType === 'markdown') {
      statistics.docsProseChars += markdownProseChars(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } else if (source.group === 'code') {
      statistics.codeChars += [...document.text].length
    } else if (source.group === 'book') {
      statistics.pdfChars += [...document.text].length
      statistics.pages += document.pageCount
      statistics.emptyPages.push(...document.emptyPages)
    }
  }

  const minimum = options.minimumDocsProseChars ?? 0
  if (statistics.docsProseChars < minimum) {
    throw new Error(`Documentation corpus has ${statistics.docsProseChars} prose characters; at least ${minimum} are required before embeddings.`)
  }
  return {
    corpusHash: sha256(JSON.stringify({ manifest: manifest.sources, sources: sourceHashes })),
    documents,
    statistics,
  }
}

export { DOC_PROSE_MINIMUM }
