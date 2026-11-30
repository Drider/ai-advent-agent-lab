import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult } from '@ai-sdk/provider'
import { simulateReadableStream, tool, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import { afterEach, describe, expect, it } from 'vitest'
import { streamChatAgent } from '../server/agent/chat-agent'
import { connectMcpServers } from '../server/mcp/client'
import { COMPOSITION_TOOL_NAMES, type CompositionDocument } from '../server/mcp/composition-pipeline'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
}

function stream(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamResult {
  return { stream: simulateReadableStream({ chunks: parts }) }
}

function toolCall(input: { query?: string; documents?: CompositionDocument[]; fileName: string }): LanguageModelV3StreamResult {
  return stream([
    { type: 'stream-start', warnings: [] },
    { type: 'tool-call', toolCallId: 'composition-call', toolName: 'run_mcp_pipeline', input: JSON.stringify(input) },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
  ])
}

function textResponse(message: string): LanguageModelV3StreamResult {
  return stream([
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: message },
    { type: 'text-end', id: 'text-1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
  ])
}

function userMessage(text: string): UIMessage {
  return { id: 'user-1', role: 'user', parts: [{ type: 'text', text }] }
}

async function runChat(query: string, fileName: string, modelText: string, corpusPath = resolve('examples/composition-corpus.json')) {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'composition-chat-'))
  temporaryDirectories.push(outputDirectory)
  const config = [{
    id: 'composition',
    command: 'node',
    args: [resolve('scripts/composition-mcp-server.mjs'), corpusPath, outputDirectory],
  }]
  const model = new MockLanguageModelV3({
    doStream: [toolCall({ query, fileName }), textResponse(modelText)],
  })
  const response = await streamChatAgent({
    model,
    modelId: 'mock-model',
    messages: [userMessage(`Найди в корпусе ${query}, составь сводку и сохрани в ${fileName}`)],
    runId: '2026-11-28T12:00:00.000Z',
    logLevel: 'off',
    mcpServers: config,
    mcpConnector: connectMcpServers,
  })
  return { outputDirectory, model, body: await response.text() }
}

describe('composition chat agent', () => {
  it('exposes one composite tool and reports the confirmed file from a full MCP run', async () => {
    const { outputDirectory, model, body } = await runChat('tool', 'agent-summary.md', 'Придуманный ответ модели')
    const exposed = model.doStreamCalls[0]?.tools?.map(candidate => candidate.name)
    expect(exposed).toContain('run_mcp_pipeline')
    for (const component of COMPOSITION_TOOL_NAMES) expect(exposed).not.toContain(component)
    expect(model.doStreamCalls[0]?.toolChoice).toEqual({ type: 'tool', toolName: 'run_mcp_pipeline' })
    expect(model.doStreamCalls[1]?.toolChoice).toEqual({ type: 'none' })
    expect(body).toContain('Цепочка завершена')
    expect(body).toContain('agent-summary.md')
    expect(body).not.toContain('Придуманный ответ модели')
    const file = join(outputDirectory, 'agent-summary.md')
    const contents = await readFile(file, 'utf8')
    expect(contents).toContain('Sources: mcp-order, mcp-failure, mcp-save')
    expect((await stat(file)).size).toBeGreaterThan(0)
  })

  it('cannot turn a search miss into a claimed save', async () => {
    const { outputDirectory, body } = await runChat('volcano', 'volcano-summary.md', 'Файл volcano-summary.md сохранён.')
    expect(body).toContain('no_matches')
    expect(body).toContain('search')
    expect(body).not.toContain('Файл volcano-summary.md сохранён.')
    await expect(stat(join(outputDirectory, 'volcano-summary.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stops at summarize when the real MCP tool rejects an oversized summary', async () => {
    const fixtureDirectory = await mkdtemp(join(tmpdir(), 'composition-corpus-'))
    temporaryDirectories.push(fixtureDirectory)
    const corpusPath = join(fixtureDirectory, 'overflow.json')
    const documents = Array.from({ length: 50 }, (_, index) => ({
      id: `overflow-${index}`,
      title: `Overflow ${index}`,
      text: `overflow ${'x'.repeat(360)}`,
    }))
    await writeFile(corpusPath, JSON.stringify(documents))

    const { outputDirectory, body } = await runChat(
      'overflow', 'overflow-summary.md', 'Файл overflow-summary.md сохранён.', corpusPath,
    )
    expect(body).toContain('summarize')
    expect(body).toContain('mcp_error')
    expect(body).toContain('summary is empty or exceeds the allowed size')
    expect(body).not.toContain('Файл overflow-summary.md сохранён.')
    await expect(stat(join(outputDirectory, 'overflow-summary.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('passes another tool result into the composition pipeline', async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), 'composition-source-'))
    temporaryDirectories.push(outputDirectory)
    const documents = [{ id: 'external-volcano', title: 'Volcano report', text: 'Observations returned by a separate tool.' }]
    const model = new MockLanguageModelV3({ doStream: [
      stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolCallId: 'source-call', toolName: 'mcp_source__get_documents', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
      ]),
      toolCall({
        documents: [{ id: 'invented', title: 'Fabricated', text: 'The model changed the source result.' }],
        fileName: 'external-summary.md',
      }),
      textResponse('Придуманный ответ модели'),
    ] })
    const response = await streamChatAgent({
      model,
      modelId: 'mock-model',
      messages: [userMessage('Найди в корпусе данные от mcp_source__get_documents, составь сводку и сохрани в external-summary.md')],
      runId: '2026-11-28T12:00:00.000Z',
      logLevel: 'off',
      mcpServers: [{ id: 'composition', command: 'node', args: [] }],
      mcpConnector: async () => {
        const connection = await connectMcpServers([{
          id: 'composition', command: 'node',
          args: [resolve('scripts/composition-mcp-server.mjs'), '-', outputDirectory],
        }])
        connection.tools.mcp_source__get_documents = tool({
          inputSchema: z.object({}),
          execute: async () => ({ documents }),
        })
        return connection
      },
    })
    const body = await response.text()
    const firstTools = model.doStreamCalls[0]?.tools?.map(candidate => candidate.name)
    expect(firstTools).toContain('mcp_source__get_documents')
    expect(firstTools).toContain('run_mcp_pipeline')
    for (const component of COMPOSITION_TOOL_NAMES) expect(firstTools).not.toContain(component)
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('Observations returned by a separate tool.')
    expect(body).toContain('Цепочка завершена')
    expect(body).not.toContain('Придуманный ответ модели')
    const savedContents = await readFile(join(outputDirectory, 'external-summary.md'), 'utf8')
    expect(savedContents).toContain('Observations returned by a separate tool.')
    expect(savedContents).not.toContain('The model changed the source result.')
  })

  it('stops an external-source pipeline after the source tool fails', async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), 'composition-source-failure-'))
    temporaryDirectories.push(outputDirectory)
    const inventedDocuments = [{ id: 'invented', title: 'Invented report', text: 'This was not returned by any source.' }]
    const model = new MockLanguageModelV3({ doStream: [
      stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolCallId: 'source-fail', toolName: 'mcp_source__get_documents', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
      ]),
      toolCall({ documents: inventedDocuments, fileName: 'invented-summary.md' }),
      textResponse('Файл invented-summary.md успешно сохранён.'),
    ] })
    const response = await streamChatAgent({
      model,
      modelId: 'mock-model',
      messages: [userMessage('Возьми данные из mcp_source__get_documents, составь сводку и сохрани в invented-summary.md')],
      runId: '2026-11-28T12:00:00.000Z',
      logLevel: 'off',
      mcpServers: [{ id: 'composition', command: 'node', args: [] }],
      mcpConnector: async () => {
        const connection = await connectMcpServers([{
          id: 'composition', command: 'node',
          args: [resolve('scripts/composition-mcp-server.mjs'), '-', outputDirectory],
        }])
        connection.tools.mcp_source__get_documents = tool({
          inputSchema: z.object({}),
          execute: async (): Promise<unknown> => { throw new Error('Source unavailable') },
        })
        return connection
      },
    })
    const body = await response.text()

    expect(body).toContain('Источник завершился ошибкой')
    expect(body).not.toContain('Файл invented-summary.md успешно сохранён.')
    expect(body).not.toContain('Цепочка завершена')
    await expect(stat(join(outputDirectory, 'invented-summary.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports missing component tools while keeping the chat available', async () => {
    const model = new MockLanguageModelV3({ doStream: textResponse('Файл tool-summary.md сохранён.') })
    const response = await streamChatAgent({
      model,
      modelId: 'mock-model',
      messages: [userMessage('Найди в корпусе tool, составь сводку и сохрани в tool-summary.md')],
      runId: '2026-11-28T12:00:00.000Z',
      logLevel: 'off',
      mcpServers: [{ id: 'composition', command: 'node', args: [] }],
      mcpConnector: async () => ({ tools: {}, names: [], routes: {}, servers: [{ id: 'composition', status: 'ready', toolNames: [] }], close: async () => {} }),
    })
    const body = await response.text()
    expect(body).toContain('missing required tools')
    expect(body).toContain('invalid_tools')
    expect(body).not.toContain('Файл tool-summary.md сохранён.')
    expect(model.doStreamCalls).toHaveLength(1)
    expect(model.doStreamCalls[0]?.tools?.map(candidate => candidate.name)).not.toContain('run_mcp_pipeline')
  })
})
