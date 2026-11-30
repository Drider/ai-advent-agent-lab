import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectMcpServers } from '../server/mcp/client'
import { COMPOSITION_TOOL_NAMES, createCompositionAgentTool, runCompositionPipeline } from '../server/mcp/composition-pipeline'
import { createFileTools } from '../server/tools/files'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function connectedCompositionServer() {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'composition-pipeline-'))
  temporaryDirectories.push(outputDirectory)
  const connection = await connectMcpServers([{
    id: 'composition',
    command: 'node',
    args: [
      resolve('scripts/composition-mcp-server.mjs'),
      resolve('examples/composition-corpus.json'),
      outputDirectory,
    ],
  }])
  return { connection, outputDirectory }
}

function result(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
}

function mockedTools(overrides: Partial<Record<'search' | 'summarize' | 'save_to_file', (input: any) => unknown>> = {}) {
  const calls: string[] = []
  const search = vi.fn(async (input: { query: string }) => {
    calls.push('search')
    return overrides.search?.(input) ?? result({ matches: [{ id: 'source-1', title: 'Source', text: 'Source text' }] })
  })
  const summarize = vi.fn(async (input: { matches: Array<{ id: string; title: string; text: string }> }) => {
    calls.push('summarize')
    return overrides.summarize?.(input) ?? result({ summary: 'Source text', sourceIds: ['source-1'] })
  })
  const save = vi.fn(async (input: { fileName: string; summary: string; sourceIds: string[] }) => {
    calls.push('save_to_file')
    return overrides.save_to_file?.(input) ?? result({ fileName: input.fileName, bytesWritten: 11 })
  })
  const tools: ToolSet = {
    [COMPOSITION_TOOL_NAMES[0]]: tool({ inputSchema: z.object({ query: z.string() }), execute: search }),
    [COMPOSITION_TOOL_NAMES[1]]: tool({ inputSchema: z.object({ matches: z.array(z.object({ id: z.string(), title: z.string(), text: z.string() })) }), execute: summarize }),
    [COMPOSITION_TOOL_NAMES[2]]: tool({ inputSchema: z.object({ fileName: z.string(), summary: z.string(), sourceIds: z.array(z.string()) }), execute: save }),
  }
  return { tools, calls, search, summarize, save }
}

describe('composition pipeline', () => {
  it('runs all three tools on a real stdio MCP server and verifies the written file', async () => {
    const { connection, outputDirectory } = await connectedCompositionServer()
    try {
      expect(connection.names).toEqual([...COMPOSITION_TOOL_NAMES])
      const outcome = await runCompositionPipeline({ query: 'tool', fileName: 'tool-summary.md', tools: connection.tools })
      expect(outcome.status).toBe('success')
      if (outcome.status !== 'success') return
      expect(outcome.steps.map(step => [step.name, step.status])).toEqual([
        ['search', 'completed'],
        ['summarize', 'completed'],
        ['save_to_file', 'completed'],
      ])
      expect(outcome.sourceIds).toEqual(['mcp-order', 'mcp-failure', 'mcp-save'])
      const savedFile = join(outputDirectory, outcome.fileName)
      const contents = await readFile(savedFile, 'utf8')
      expect(contents).toContain(outcome.summary)
      expect(contents).toContain(`Sources: ${outcome.sourceIds.join(', ')}`)
      expect((await stat(savedFile)).size).toBe(outcome.bytesWritten)
    } finally {
      await connection.close()
    }
  })

  it('stops after a real search with no matches and writes no file', async () => {
    const { connection, outputDirectory } = await connectedCompositionServer()
    try {
      const outcome = await runCompositionPipeline({ query: 'volcano', fileName: 'volcano-summary.md', tools: connection.tools })
      expect(outcome).toMatchObject({ status: 'stopped', stoppedAt: 'search', reasonCode: 'no_matches' })
      expect(outcome.steps.map(step => step.status)).toEqual(['completed', 'skipped', 'skipped'])
      await expect(stat(join(outputDirectory, 'volcano-summary.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await connection.close()
    }
  })

  it('uses documents supplied by a previous tool instead of the configured corpus', async () => {
    const { connection, outputDirectory } = await connectedCompositionServer()
    const documents = [{ id: 'external-volcano', title: 'Volcano report', text: 'Volcano observations from another tool.' }]
    try {
      const outcome = await runCompositionPipeline({
        query: '', documents, fileName: 'external-summary.md', tools: connection.tools,
      })
      expect(outcome).toMatchObject({ status: 'success', sourceIds: ['external-volcano'] })
      expect(outcome.steps.map(step => step.status)).toEqual(['completed', 'completed', 'completed'])
      expect(await readFile(join(outputDirectory, 'external-summary.md'), 'utf8')).toContain('Volcano observations from another tool.')
    } finally {
      await connection.close()
    }
  })

  it('accepts text returned by the existing read_file tool', async () => {
    const source = await createFileTools({ rootDir: resolve('.') }).read_file.execute!(
      { path: 'examples/composition-corpus.json' },
      { toolCallId: 'read-source', messages: [] } as never,
    )
    if (Symbol.asyncIterator in source) throw new Error('read_file unexpectedly returned a stream')
    expect(source.ok).toBe(true)
    if (!source.ok) return
    const { connection, outputDirectory } = await connectedCompositionServer()
    try {
      const outcome = await runCompositionPipeline({
        documents: [{ id: 'read-file-source', title: source.data.path, text: source.data.text }],
        fileName: 'read-file-summary.md',
        tools: connection.tools,
      })
      expect(outcome).toMatchObject({ status: 'success', sourceIds: ['read-file-source'] })
      expect(await readFile(join(outputDirectory, 'read-file-summary.md'), 'utf8')).toContain(source.data.text.slice(0, 100))
    } finally {
      await connection.close()
    }
  })

  it('passes exact prior results to dependent tools in order', async () => {
    const mock = mockedTools()
    const outcome = await runCompositionPipeline({ query: 'source', fileName: 'source-summary.md', tools: mock.tools })
    expect(outcome).toMatchObject({ status: 'success', fileName: 'source-summary.md', bytesWritten: 11 })
    expect(mock.calls).toEqual(['search', 'summarize', 'save_to_file'])
    expect(mock.search).toHaveBeenCalledWith({ query: 'source' }, expect.anything())
    expect(mock.summarize).toHaveBeenCalledWith({ matches: [{ id: 'source-1', title: 'Source', text: 'Source text' }] }, expect.anything())
    expect(mock.save).toHaveBeenCalledWith({ fileName: 'source-summary.md', summary: 'Source text', sourceIds: ['source-1'] }, expect.anything())
  })

  it('validates application-resolved source documents before invoking search', async () => {
    const mock = mockedTools()
    const pipeline = createCompositionAgentTool({
      tools: mock.tools,
      resolveDocuments: () => undefined,
      validateSourceInput: () => 'The required source result was unavailable.',
    })
    await pipeline.execute!({ query: '', fileName: 'unverified.md' }, { toolCallId: 'pipeline-call', messages: [] } as never)
    expect(mock.calls).toEqual([])
  })

  it.each([
    ['search', { search: () => ({ isError: true, content: [{ type: 'text', text: 'search failed' }] }) }, 'search', 'mcp_error', ['search']],
    ['empty search', { search: () => result({ matches: [] }) }, 'search', 'no_matches', ['search']],
    ['invalid search JSON', { search: () => ({ content: [{ type: 'text', text: '{broken' }] }) }, 'search', 'invalid_output', ['search']],
    ['invalid search', { search: () => result({ matches: [{ id: 1 }] }) }, 'search', 'invalid_output', ['search']],
    ['summarize', { summarize: () => ({ isError: true, content: [{ type: 'text', text: 'summary failed' }] }) }, 'summarize', 'mcp_error', ['search', 'summarize']],
    ['empty summary', { summarize: () => result({ summary: ' ', sourceIds: ['source-1'] }) }, 'summarize', 'empty_summary', ['search', 'summarize']],
    ['unknown source ID', { summarize: () => result({ summary: 'Other text', sourceIds: ['other'] }) }, 'summarize', 'invalid_output', ['search', 'summarize']],
    ['save', { save_to_file: () => ({ isError: true, content: [{ type: 'text', text: 'save failed' }] }) }, 'save_to_file', 'mcp_error', ['search', 'summarize', 'save_to_file']],
    ['save exception', { save_to_file: () => { throw new Error('disk failed') } }, 'save_to_file', 'mcp_error', ['search', 'summarize', 'save_to_file']],
    ['invalid save confirmation', { save_to_file: () => result({ fileName: 'other.md', bytesWritten: 11 }) }, 'save_to_file', 'invalid_output', ['search', 'summarize', 'save_to_file']],
  ] as const)('stops at %s without reporting success', async (_label, overrides, stoppedAt, reasonCode, expectedCalls) => {
    const mock = mockedTools(overrides)
    const outcome = await runCompositionPipeline({ query: 'source', fileName: 'source-summary.md', tools: mock.tools })
    expect(outcome).toMatchObject({ status: 'stopped', stoppedAt, reasonCode })
    expect(mock.calls).toEqual(expectedCalls)
    expect(outcome).not.toHaveProperty('fileName')
  })

  it('does not invoke any MCP tool after cancellation', async () => {
    const mock = mockedTools()
    const controller = new AbortController()
    controller.abort()
    const outcome = await runCompositionPipeline({
      query: 'source', fileName: 'source-summary.md', tools: mock.tools, signal: controller.signal,
    })
    expect(outcome).toMatchObject({ status: 'stopped', stoppedAt: 'search', reasonCode: 'cancelled' })
    expect(mock.calls).toEqual([])
  })

  it('requires source documents when composition was requested from another tool', async () => {
    const mock = mockedTools()
    const pipelineTool = createCompositionAgentTool({ tools: mock.tools, requireDocuments: true })
    const outcome = await pipelineTool.execute!({ query: 'source', fileName: 'source-summary.md' }, {
      toolCallId: 'pipeline-call', messages: [],
    } as never)
    expect(outcome).toMatchObject({ status: 'stopped', stoppedAt: 'search', reasonCode: 'invalid_input' })
    expect(mock.calls).toEqual([])
  })

  it('rejects malformed source documents before calling search', async () => {
    const mock = mockedTools()
    const outcome = await runCompositionPipeline({
      documents: [{ id: ' ', title: 'Source', text: 'Text' }],
      fileName: 'source-summary.md',
      tools: mock.tools,
    })
    expect(outcome).toMatchObject({ status: 'stopped', stoppedAt: 'search', reasonCode: 'invalid_input' })
    expect(mock.calls).toEqual([])
  })
})
