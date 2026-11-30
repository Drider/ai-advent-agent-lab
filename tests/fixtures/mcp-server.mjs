import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const [mode = 'ready', marker = 'fixture', pidFile, outputDirectory] = process.argv.slice(2)

function result(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function errorResult(message) {
  return { isError: true, content: [{ type: 'text', text: message }] }
}

async function main() {
  if (pidFile) await writeFile(pidFile, String(process.pid), { mode: 0o600 })
  if (mode === 'hang-startup') {
    setInterval(() => {}, 60_000)
    return
  }

  if (mode === 'ignore-shutdown') {
    process.on('SIGTERM', () => {})
    setInterval(() => {}, 60_000)
  }

  const server = new McpServer({ name: `fixture-${marker}`, version: '1.0.0' })

  if (mode === 'ready' || mode === 'tool-error' || mode === 'exit-on-call' || mode === 'hang-call' || mode === 'ignore-shutdown') {
    server.registerTool('lookup', {
      description: `Look up a fixture value from ${marker}`,
      inputSchema: { query: z.string() },
    }, async ({ query }) => {
      if (mode === 'tool-error') return errorResult(`${marker} intentionally failed`)
      if (mode === 'exit-on-call') process.exit(17)
      if (mode === 'hang-call') return await new Promise(() => {})
      return result({ marker, query, pid: process.pid })
    })
  }

  if (mode === 'time-flow') {
    server.registerTool('get_current_time', {
      description: 'Return a deterministic fixture time.',
      inputSchema: { timezone: z.string() },
    }, async ({ timezone }) => result({ marker, timezone, time: '2026-11-28T10:00:00.000Z' }))
  }

  if (mode === 'git-flow') {
    server.registerTool('get_documents', {
      description: 'Return known source documents for the composition integration flow.',
      inputSchema: {},
    }, async () => result({ documents: [{
      id: 'fixture-commit-1',
      title: 'Fixture commit',
      text: 'The integration fixture reports one verified commit marker.',
    }] }))
  }

  if (mode === 'composition-flow') {
    if (!outputDirectory) throw new Error('composition-flow requires an output directory')
    const outputRoot = resolve(outputDirectory)
    await mkdir(outputRoot, { recursive: true })
    server.registerTool('search', {
      description: 'Search the exact source documents provided by the pipeline.',
      inputSchema: {
        documents: z.array(z.object({ id: z.string(), title: z.string(), text: z.string() })).max(500).optional(),
        query: z.string().optional(),
      },
    }, async ({ documents = [], query }) => {
      const matches = query
        ? documents.filter(document => `${document.title}\n${document.text}`.toLowerCase().includes(query.toLowerCase()))
        : documents
      return result({ matches })
    })
    server.registerTool('summarize', {
      description: 'Build an extractive summary from exact matched documents.',
      inputSchema: {
        matches: z.array(z.object({ id: z.string(), title: z.string(), text: z.string() })).min(1).max(500),
      },
    }, async ({ matches }) => result({
      summary: matches.map(document => `- ${document.title} [${document.id}]: ${document.text}`).join('\n'),
      sourceIds: matches.map(document => document.id),
    }))
    server.registerTool('save_to_file', {
      description: 'Create a new Markdown output file.',
      inputSchema: {
        fileName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.md$/u),
        summary: z.string().min(1),
        sourceIds: z.array(z.string().min(1)).min(1).max(500),
      },
    }, async ({ fileName, summary, sourceIds }) => {
      const filePath = resolve(outputRoot, fileName)
      await writeFile(filePath, `# Summary\n\n${summary}\n\nSources: ${sourceIds.join(', ')}\n`, { flag: 'wx', mode: 0o600 })
      return result({ fileName, bytesWritten: Buffer.byteLength(summary, 'utf8') })
    })
  }

  await server.connect(new StdioServerTransport())
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
