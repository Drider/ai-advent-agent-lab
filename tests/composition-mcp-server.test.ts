import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, describe, expect, it } from 'vitest'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function parsedResult(result: Awaited<ReturnType<Client['callTool']>>) {
  if (!Array.isArray(result.content)) throw new Error('MCP response has no content')
  const text = result.content.find((part: unknown): part is { type: 'text'; text: string } =>
    typeof part === 'object' && part !== null && 'type' in part && part.type === 'text'
      && 'text' in part && typeof part.text === 'string')
  if (!text) throw new Error('MCP response has no text content')
  return JSON.parse(text.text) as Record<string, unknown>
}

describe('composition MCP server', () => {
  it('exposes three tools and saves a summary built from exactly the search matches', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'composition-server-'))
    temporaryDirectories.push(directory)
    const corpus = join(directory, 'corpus.json')
    const output = join(directory, 'output')
    const documents = [
      { id: 'first', title: 'First failure', text: 'First failure details.' },
      { id: 'second', title: 'Second failure', text: 'Second failure details.' },
      { id: 'other', title: 'Other topic', text: 'Unrelated details.' },
    ]
    await writeFile(corpus, JSON.stringify(documents))
    const client = new Client({ name: 'composition-server-test', version: '1.0.0' })
    const transport = new StdioClientTransport({
      command: 'node',
      args: [resolve('scripts/composition-mcp-server.mjs'), corpus, output],
    })
    try {
      await client.connect(transport)
      const tools = await client.listTools()
      expect(tools.tools.map(candidate => candidate.name)).toEqual(['search', 'summarize', 'save_to_file'])

      const search = parsedResult(await client.callTool({ name: 'search', arguments: { query: 'FAILURE' } }))
      expect(search.matches).toEqual(documents.slice(0, 2))
      const external = [{ id: 'external', title: 'External report', text: 'Data returned by a separate tool.' }]
      expect(parsedResult(await client.callTool({ name: 'search', arguments: { documents: external } }))).toEqual({ matches: external })
      const summary = parsedResult(await client.callTool({ name: 'summarize', arguments: { matches: search.matches } }))
      expect(summary.sourceIds).toEqual(['first', 'second'])
      expect(summary.summary).toContain('First failure details.')
      expect(summary.summary).toContain('Second failure details.')
      expect(summary.summary).not.toContain('Unrelated details.')

      const saved = parsedResult(await client.callTool({ name: 'save_to_file', arguments: {
        fileName: 'failure-summary.md',
        summary: summary.summary,
        sourceIds: summary.sourceIds,
      } }))
      expect(saved.fileName).toBe('failure-summary.md')
      const file = join(output, 'failure-summary.md')
      const contents = await readFile(file, 'utf8')
      expect(contents).toBe(`# Summary\n\n${summary.summary}\n\nSources: first, second\n`)
      expect(saved.bytesWritten).toBe((await stat(file)).size)

      const duplicate = await client.callTool({ name: 'save_to_file', arguments: {
        fileName: 'failure-summary.md', summary: summary.summary, sourceIds: summary.sourceIds,
      } })
      expect(duplicate.isError).toBe(true)
      expect(await readFile(file, 'utf8')).toBe(contents)

      const outsideFile = join(directory, 'outside.md')
      await writeFile(outsideFile, 'original')
      await symlink(outsideFile, join(output, 'linked.md'))
      const linkedSave = await client.callTool({ name: 'save_to_file', arguments: {
        fileName: 'linked.md', summary: summary.summary, sourceIds: summary.sourceIds,
      } })
      expect(linkedSave.isError).toBe(true)
      expect(await readFile(outsideFile, 'utf8')).toBe('original')
    } finally {
      await client.close()
    }
  })

  it('returns an empty search result and rejects invalid dependent inputs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'composition-server-'))
    temporaryDirectories.push(directory)
    const corpus = join(directory, 'corpus.json')
    const output = join(directory, 'output')
    await writeFile(corpus, JSON.stringify([{ id: 'one', title: 'Only topic', text: 'No volcano here.' }]))
    const client = new Client({ name: 'composition-server-test', version: '1.0.0' })
    const transport = new StdioClientTransport({
      command: 'node',
      args: [resolve('scripts/composition-mcp-server.mjs'), corpus, output],
    })
    try {
      await client.connect(transport)
      expect(parsedResult(await client.callTool({ name: 'search', arguments: { query: 'absent' } }))).toEqual({ matches: [] })
      expect((await client.callTool({ name: 'summarize', arguments: { matches: [] } })).isError).toBe(true)
      expect((await client.callTool({ name: 'save_to_file', arguments: {
        fileName: 'empty.md', summary: '', sourceIds: ['one'],
      } })).isError).toBe(true)
      expect((await client.callTool({ name: 'save_to_file', arguments: {
        fileName: '../outside.md', summary: 'text', sourceIds: ['one'],
      } })).isError).toBe(true)
      await expect(stat(join(directory, 'outside.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await client.close()
    }
  })
})
