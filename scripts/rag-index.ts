import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { analyzeCorpus, runIndexing } from '../server/rag/pipeline.ts'
import { DOC_PROSE_MINIMUM } from '../server/rag/corpus.ts'
import { acquireWriterLock, openRagRepository } from '../server/rag/repository.ts'

const DEFAULT_MANIFEST = 'examples/rag-corpus.json'
const DEFAULT_OUTPUT = 'data/rag'

function help(): string {
  return `RAG indexing tools

Usage:
  npm run rag:analyze [-- --manifest path --output path --min-docs-chars count]
  npm run rag:index   [-- --manifest path --output path --min-docs-chars count]
  npm run rag:migrate [-- --output path]
  npm run rag:inspect -- --build BUILD_ID --chunk CHUNK_ID [--output path]

Commands:
  analyze   Read the corpus, create both chunkings, and write comparison reports. No API key or network needed.
  index     Create both SQLite indexes and generate/cache embeddings through the configured API provider.
  migrate   Upgrade an existing RAG SQLite index to the current schema without embedding API calls.
  inspect   Print one chunk from a ready build. No API key or network needed.

Options:
  --manifest path         Corpus JSON manifest (default: ${DEFAULT_MANIFEST})
  --output path           RAG data directory (default: ${DEFAULT_OUTPUT})
  --min-docs-chars count  Minimum prose characters in documentation sources (default: ${DOC_PROSE_MINIMUM} for the default corpus, 0 for custom manifests)
  --build id              Ready index build ID for inspect
  --chunk id              Chunk ID for inspect
  --endpoint url          Override the embedding API base URL
  --model name            Override the embedding model
  --help                  Show this help
`
}

function parseArgs(args: string[]): { command: string; options: Map<string, string> } {
  const command = args[0] ?? 'help'
  if (command === '--help' || command === '-h') return { command: 'help', options: new Map() }
  const options = new Map<string, string>()
  for (let index = 1; index < args.length; index += 1) {
    const key = args[index]!
    if (key === '--help') return { command: 'help', options }
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Option ${key} requires a value.`)
    if (options.has(key)) throw new Error(`Option ${key} was provided more than once.`)
    options.set(key, value)
    index += 1
  }
  const accepted = new Set(['--manifest', '--output', '--min-docs-chars', '--build', '--chunk', '--endpoint', '--model'])
  for (const key of options.keys()) if (!accepted.has(key)) throw new Error(`Unknown option: ${key}`)
  return { command, options }
}

function numberOption(options: Map<string, string>, name: string, fallback: number): number {
  const raw = options.get(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer.`)
  return value
}

function printInspect(buildId: string, chunkId: string, outputDir: string): void {
  const repository = openRagRepository(resolve(outputDir, 'index.sqlite'), { readonly: true })
  try {
    const inspected = repository.inspectChunk(buildId, chunkId)
    const { chunk, issues, embedding } = inspected
    const locations = chunk.sourceSpans.map(span => span.page !== undefined
      ? `page ${span.page}`
      : `lines ${span.lineStart ?? '?'}-${span.lineEnd ?? '?'}`)
    process.stdout.write([
      `${chunk.strategy} / ${chunk.chunkId}`,
      `Source: ${chunk.source} (${chunk.sourceId})`,
      `Title: ${chunk.title}`,
      `Group: ${chunk.group}; type: ${chunk.sourceType}; language: ${chunk.language}`,
      `Section: ${chunk.sectionPath.join(' / ') || '(none)'} [${chunk.sectionResolution}]`,
      `Location: ${locations.join(', ') || '(unknown)'}`,
      `Offsets: ${chunk.start}-${chunk.end}; ${chunk.charCount} Unicode characters; ${chunk.byteCount} bytes`,
      `Blocks: ${chunk.blockTypes.join(', ') || '(none)'}; symbols: ${chunk.symbolNames.join(', ') || '(none)'}`,
      `Forced split: ${chunk.forcedSplit ? 'yes' : 'no'}`,
      `Quality issues: ${issues.map(issue => issue.kind).join(', ') || '(none)'}`,
      `Embedding: ${embedding.model}; ${embedding.dimensions} dimensions`,
      '',
      chunk.text,
      '',
    ].join('\n'))
  } finally {
    repository.close()
  }
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2))
  if (command === 'help') {
    process.stdout.write(help())
    return
  }
  if (!['analyze', 'index', 'inspect', 'migrate'].includes(command)) throw new Error(`Unknown command: ${command}\n\n${help()}`)

  const manifestPath = resolve(options.get('--manifest') ?? DEFAULT_MANIFEST)
  const outputDir = resolve(options.get('--output') ?? DEFAULT_OUTPUT)
  const defaultManifest = resolve(DEFAULT_MANIFEST)
  const minimumDocsProseChars = numberOption(options, '--min-docs-chars', manifestPath === defaultManifest ? DOC_PROSE_MINIMUM : 0)
  const rootDir = process.cwd()

  if (command === 'migrate') {
    const databasePath = resolve(outputDir, 'index.sqlite')
    if (!existsSync(databasePath)) throw new Error(`RAG database does not exist: ${databasePath}`)
    const releaseLock = acquireWriterLock(databasePath)
    try {
      const repository = openRagRepository(databasePath)
      repository.close()
      process.stdout.write(`Migrated RAG database: ${databasePath}\n`)
    } finally {
      releaseLock()
    }
    return
  }

  if (command === 'analyze') {
    const result = await analyzeCorpus({ manifestPath, rootDir, outputDir, minimumDocsProseChars })
    process.stdout.write(`Wrote chunking comparison: ${result.reportPath}\n`)
    process.stdout.write(`Documentation prose: ${result.report.corpus.docsProseChars}; fixed chunks: ${result.report.strategies.fixed.groups.docs.sizes.count}; structural chunks: ${result.report.strategies.structure.groups.docs.sizes.count}\n`)
    return
  }

  if (command === 'index') {
    const lockPath = resolve(outputDir, 'index.sqlite')
    const releaseLock = acquireWriterLock(lockPath)
    try {
      const result = await runIndexing({
        manifestPath,
        rootDir,
        outputDir,
        minimumDocsProseChars,
        ...(options.has('--endpoint') ? { endpoint: options.get('--endpoint')! } : {}),
        ...(options.has('--model') ? { model: options.get('--model')! } : {}),
      })
      process.stdout.write(`Ready pair: ${result.pairId}\n`)
      process.stdout.write(`Fixed build: ${result.buildIds.fixed}\nStructural build: ${result.buildIds.structure}\n`)
      process.stdout.write(`Unique embeddings: ${result.embeddedInputs}; cache hits: ${result.cacheHits}${result.inputTokens === undefined ? '' : `; API input tokens: ${result.inputTokens}`}\n`)
      process.stdout.write(`Report: ${result.reportDirectory}\n`)
    } finally {
      releaseLock()
    }
    return
  }

  const buildId = options.get('--build')
  const chunkId = options.get('--chunk')
  if (!buildId || !chunkId) throw new Error('inspect requires both --build and --chunk.')
  printInspect(buildId, chunkId, outputDir)
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Unknown RAG command failure.'}\n`)
  process.exitCode = 1
})
