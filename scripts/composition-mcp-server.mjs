import { mkdir, readFile, lstat, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const MAX_CORPUS_BYTES = 1024 * 1024
const MAX_DOCUMENTS = 500
const MAX_DOCUMENT_TEXT_BYTES = 16 * 1024
const MAX_SUMMARY_BYTES = 16 * 1024

function errorResult(error) {
  return {
    isError: true,
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  }
}

function jsonResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function validateDocuments(documents) {
  if (!Array.isArray(documents) || documents.length > MAX_DOCUMENTS) {
    throw new Error(`documents must be an array with at most ${MAX_DOCUMENTS} entries`)
  }
  if (Buffer.byteLength(JSON.stringify(documents), 'utf8') > MAX_CORPUS_BYTES) {
    throw new Error('documents exceed the 1 MiB size limit')
  }

  const ids = new Set()
  return documents.map((document, index) => {
    if (!document || typeof document !== 'object' || Array.isArray(document)
      || typeof document.id !== 'string' || !document.id.trim()
      || typeof document.title !== 'string' || !document.title.trim()
      || typeof document.text !== 'string' || !document.text.trim()) {
      throw new Error(`document ${index} must have non-empty id, title, and text fields`)
    }
    if (ids.has(document.id)) throw new Error(`duplicate document id: ${document.id}`)
    if (Buffer.byteLength(document.text, 'utf8') > MAX_DOCUMENT_TEXT_BYTES) {
      throw new Error(`document ${document.id} exceeds ${MAX_DOCUMENT_TEXT_BYTES} UTF-8 bytes`)
    }
    ids.add(document.id)
    return { id: document.id, title: document.title, text: document.text }
  })
}

async function loadCorpus(path) {
  if (!path || !isAbsolute(path)) throw new Error('corpus path must be absolute')
  const stats = await lstat(path)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_CORPUS_BYTES) {
    throw new Error('corpus must be a regular JSON file no larger than 1 MiB')
  }

  let documents
  try {
    const content = await readFile(path)
    if (content.byteLength > MAX_CORPUS_BYTES) throw new Error('corpus is too large')
    documents = JSON.parse(content.toString('utf8'))
  } catch {
    throw new Error('corpus is not valid JSON or exceeds the size limit')
  }
  return validateDocuments(documents)
}

function createTools({ documents, outputDirectory }) {
  const server = new McpServer({ name: 'composition-mcp', version: '1.0.0' })

  server.registerTool('search', {
    title: 'Search input documents or configured corpus',
    description: 'Search supplied documents or the configured corpus. When documents are supplied without a query, return all of them.',
    inputSchema: {
      query: z.string().trim().min(1).max(200).optional(),
      documents: z.array(z.object({
        id: z.string(),
        title: z.string(),
        text: z.string(),
      })).max(MAX_DOCUMENTS).optional(),
    },
  }, async ({ query, documents: inputDocuments }) => {
    try {
      if (!query && inputDocuments === undefined) throw new Error('query or documents are required')
      const source = inputDocuments === undefined ? documents : validateDocuments(inputDocuments)
      const needle = query?.toLowerCase()
      const matches = needle
        ? source.filter(document => document.title.toLowerCase().includes(needle)
          || document.text.toLowerCase().includes(needle))
        : source
      return jsonResult({ matches })
    } catch (error) {
      return errorResult(error)
    }
  })

  server.registerTool('summarize', {
    title: 'Create an extractive summary',
    description: 'Create a short extractive summary from the supplied exact documents and return their source IDs. Does not add outside facts.',
    inputSchema: {
      matches: z.array(z.object({
        id: z.string().min(1),
        title: z.string().min(1),
        text: z.string().min(1),
      })).min(1).max(MAX_DOCUMENTS),
    },
  }, async ({ matches }) => {
    try {
      if (matches.some(document => Buffer.byteLength(document.text, 'utf8') > MAX_DOCUMENT_TEXT_BYTES)) {
        throw new Error('a source document exceeds the allowed text size')
      }
      const summary = matches.map(({ id, title, text }) => {
        const excerpt = text.trim().slice(0, 360).trim()
        const clipped = excerpt.length < text.trim().length ? `${excerpt}…` : excerpt
        return `- ${title} [${id}]: ${clipped}`
      }).join('\n')
      if (!summary.trim() || Buffer.byteLength(summary, 'utf8') > MAX_SUMMARY_BYTES) {
        throw new Error('summary is empty or exceeds the allowed size')
      }
      return jsonResult({ summary, sourceIds: matches.map(document => document.id) })
    } catch (error) {
      return errorResult(error)
    }
  })

  server.registerTool('save_to_file', {
    title: 'Save pipeline result',
    description: 'Create a new Markdown file in the configured output directory. Existing files are never overwritten.',
    inputSchema: {
      fileName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.md$/u),
      summary: z.string().trim().min(1).max(MAX_SUMMARY_BYTES),
      sourceIds: z.array(z.string().min(1)).min(1).max(MAX_DOCUMENTS),
    },
  }, async ({ fileName, summary, sourceIds }) => {
    try {
      if (basename(fileName) !== fileName || fileName === '.' || fileName === '..') {
        throw new Error('fileName must be a simple Markdown file name')
      }
      const rootStats = await lstat(outputDirectory)
      if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
        throw new Error('configured output path must be a real directory')
      }
      const absolutePath = resolve(outputDirectory, fileName)
      if (dirname(absolutePath) !== outputDirectory) throw new Error('fileName must stay inside the output directory')
      const content = `# Summary\n\n${summary.trim()}\n\nSources: ${sourceIds.join(', ')}\n`
      await writeFile(absolutePath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      return jsonResult({ fileName, bytesWritten: Buffer.byteLength(content, 'utf8') })
    } catch (error) {
      return errorResult(error)
    }
  })

  return server
}

async function main() {
  const [requestedCorpus, requestedOutput] = process.argv.slice(2)
  if (!requestedCorpus || !requestedOutput || (requestedCorpus !== '-' && !isAbsolute(requestedCorpus)) || !isAbsolute(requestedOutput)) {
    throw new Error('usage: node scripts/composition-mcp-server.mjs <absolute-corpus.json|-> <absolute-output-directory>')
  }
  const documents = requestedCorpus === '-' ? [] : await loadCorpus(requestedCorpus)
  await mkdir(requestedOutput, { recursive: true, mode: 0o700 })
  const outputDirectory = await realpath(requestedOutput)
  const server = createTools({ documents, outputDirectory })
  await server.connect(new StdioServerTransport())
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
