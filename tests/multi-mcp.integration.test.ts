import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult } from '@ai-sdk/provider'
import { simulateReadableStream, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, describe, expect, it } from 'vitest'
import { streamChatAgent } from '../server/agent/chat-agent'
import { connectMcpServers, type McpConnection, type McpServerConfig } from '../server/mcp/client'
import type { CompositionDocument } from '../server/mcp/composition-pipeline'

const fixture = resolve('tests/fixtures/mcp-server.mjs')
const temporaryDirectories: string[] = []
const connections: McpConnection[] = []

afterEach(async () => {
  await Promise.all(connections.splice(0).map(connection => connection.close()))
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
}

function stream(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamResult {
  return { stream: simulateReadableStream({ chunks: parts }) }
}

function toolCall(toolCallId: string, toolName: string, input: unknown): LanguageModelV3StreamResult {
  return stream([
    { type: 'stream-start', warnings: [] },
    { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
  ])
}

function textResponse(message: string): LanguageModelV3StreamResult {
  return stream([
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'text-final' },
    { type: 'text-delta', id: 'text-final', delta: message },
    { type: 'text-end', id: 'text-final' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
  ])
}

function userMessage(text: string): UIMessage {
  return { id: 'multi-mcp-user', role: 'user', parts: [{ type: 'text', text }] }
}

function serverConfig(input: {
  id: string
  mode: string
  marker: string
  directory: string
  outputDirectory?: string
}): McpServerConfig {
  const pidFile = join(input.directory, `${input.id}.pid`)
  return {
    id: input.id,
    command: process.execPath,
    args: [fixture, input.mode, input.marker, pidFile, ...(input.outputDirectory ? [input.outputDirectory] : [])],
  }
}

async function readPid(pidFile: string): Promise<number> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      if (Number.isInteger(pid) && pid > 0) return pid
    } catch {
      await new Promise(resolveWait => setTimeout(resolveWait, 20))
    }
  }
  throw new Error(`Fixture did not create its pid file: ${pidFile}`)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function expectProcessExited(pid: number): Promise<void> {
  const deadline = Date.now() + 6_000
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise(resolveWait => setTimeout(resolveWait, 25))
  }
  expect(isProcessAlive(pid)).toBe(false)
}

describe('multi-server MCP stdio integration', () => {
  it('routes identical tool names to the right real process and survives a missing peer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-routing-'))
    temporaryDirectories.push(directory)
    const config = [
      serverConfig({ id: 'alpha', mode: 'ready', marker: 'alpha marker', directory }),
      { id: 'broken', command: join(directory, 'missing-mcp-executable'), args: [] },
      serverConfig({ id: 'beta', mode: 'ready', marker: 'beta marker', directory }),
    ]
    const connection = await connectMcpServers(config, { failureMode: 'partial', timeoutMs: 3_000 })
    connections.push(connection)

    expect(connection.names).toEqual(['mcp_alpha__lookup', 'mcp_beta__lookup'])
    expect(connection.servers).toMatchObject([
      { id: 'alpha', status: 'ready' },
      { id: 'broken', status: 'unavailable' },
      { id: 'beta', status: 'ready' },
    ])
    const alpha = await connection.tools.mcp_alpha__lookup!.execute!({ query: 'same' }, { toolCallId: 'alpha', messages: [] } as never)
    const beta = await connection.tools.mcp_beta__lookup!.execute!({ query: 'same' }, { toolCallId: 'beta', messages: [] } as never)
    expect(JSON.stringify(alpha)).toContain('alpha marker')
    expect(JSON.stringify(beta)).toContain('beta marker')

    const pids = await Promise.all(['alpha', 'beta'].map(id => readPid(join(directory, `${id}.pid`))))
    await connection.close()
    await Promise.all(pids.map(expectProcessExited))
  }, 20_000)

  it('isolates a server that dies during a call while its peer remains usable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-runtime-failure-'))
    temporaryDirectories.push(directory)
    const issues: Array<{ serverId: string; code: string }> = []
    const connection = await connectMcpServers([
      serverConfig({ id: 'crash', mode: 'exit-on-call', marker: 'crash', directory }),
      serverConfig({ id: 'healthy', mode: 'ready', marker: 'healthy', directory }),
    ], {
      failureMode: 'partial',
      timeoutMs: 3_000,
      toolTimeoutMs: 1_000,
      onIssue: issue => issues.push({ serverId: issue.serverId, code: issue.code }),
    })
    connections.push(connection)

    await expect(connection.tools.mcp_crash__lookup!.execute!({ query: 'fail' }, { toolCallId: 'crash', messages: [] } as never)).rejects.toThrow()
    expect(connection.servers.find(server => server.id === 'crash')?.status).toBe('unavailable')
    expect(issues).toContainEqual({ serverId: 'crash', code: 'unavailable' })
    const healthy = await connection.tools.mcp_healthy__lookup!.execute!({ query: 'still works' }, { toolCallId: 'healthy', messages: [] } as never)
    expect(JSON.stringify(healthy)).toContain('healthy')

    const pids = await Promise.all(['crash', 'healthy'].map(id => readPid(join(directory, `${id}.pid`))))
    await connection.close()
    await Promise.all(pids.map(expectProcessExited))
  }, 20_000)

  it('bounds a hung tool call, marks its write outcome unknown, and keeps its peer available', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-hung-call-'))
    temporaryDirectories.push(directory)
    const issues: Array<{ serverId: string; code: string; outcomeUnknown?: boolean }> = []
    const connection = await connectMcpServers([
      serverConfig({ id: 'hung', mode: 'hang-call', marker: 'hung', directory }),
      serverConfig({ id: 'healthy', mode: 'ready', marker: 'healthy', directory }),
    ], {
      failureMode: 'partial',
      timeoutMs: 3_000,
      toolTimeoutMs: 50,
      onIssue: issue => issues.push({ serverId: issue.serverId, code: issue.code, outcomeUnknown: issue.outcomeUnknown }),
    })
    connections.push(connection)

    await expect(connection.tools.mcp_hung__lookup!.execute!({ query: 'write' }, { toolCallId: 'hung', messages: [] } as never)).rejects.toThrow('timed out')
    expect(connection.servers.find(server => server.id === 'hung')).toMatchObject({ status: 'unavailable' })
    expect(issues).toContainEqual({ serverId: 'hung', code: 'tool_timeout', outcomeUnknown: true })
    const healthy = await connection.tools.mcp_healthy__lookup!.execute!({ query: 'continues' }, { toolCallId: 'healthy', messages: [] } as never)
    expect(JSON.stringify(healthy)).toContain('continues')
    await connection.close()

    const hungPid = await readPid(join(directory, 'hung.pid'))
    await expectProcessExited(hungPid)
  }, 20_000)

  it('cleans up a process that never completes startup discovery', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-hung-startup-'))
    temporaryDirectories.push(directory)
    const pidFile = join(directory, 'slow.pid')
    const connectionPromise = connectMcpServers([
      serverConfig({ id: 'slow', mode: 'hang-startup', marker: 'slow', directory }),
    ], { failureMode: 'partial', timeoutMs: 1_000 })
    const [connection, pid] = await Promise.all([connectionPromise, readPid(pidFile)])
    connections.push(connection)

    expect(connection.servers[0]).toMatchObject({ status: 'unavailable', issue: { code: 'startup_timeout' } })
    await expectProcessExited(pid)
    await connection.close()
  }, 15_000)

  it('runs a multi-step source-to-composition flow through three stdio servers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-flow-'))
    temporaryDirectories.push(directory)
    const outputDirectory = join(directory, 'output')
    const documents: CompositionDocument[] = [{
      id: 'fixture-commit-1',
      title: 'Fixture commit',
      text: 'The integration fixture reports one verified commit marker.',
    }]
    const config = [
      serverConfig({ id: 'time', mode: 'time-flow', marker: 'time fixture', directory }),
      serverConfig({ id: 'git', mode: 'git-flow', marker: 'git fixture', directory }),
      serverConfig({ id: 'composition', mode: 'composition-flow', marker: 'composition fixture', directory, outputDirectory }),
    ]
    const model = new MockLanguageModelV3({ doStream: [
      toolCall('time-call', 'mcp_time__get_current_time', { timezone: 'Europe/Moscow' }),
      toolCall('git-documents-call', 'mcp_git__get_documents', {}),
      toolCall('composition-call', 'run_mcp_pipeline', { documents, fileName: 'three-server-flow.md' }),
      textResponse('Неподтверждённый ответ модели.'),
    ] })
    const response = await streamChatAgent({
      model,
      modelId: 'mock-model',
      messages: [userMessage('Получи текущее время в Москве, возьми документы из Git, составь сводку и сохрани в three-server-flow.md')],
      runId: '2026-11-28T10:00:00.000Z',
      logLevel: 'off',
      mcpServers: config,
      mcpConnector: async (servers, options) => {
        const connection = await connectMcpServers(servers, options)
        connections.push(connection)
        return connection
      },
    })

    const body = await response.text()
    expect(model.doStreamCalls[0]?.tools?.map(candidate => candidate.name)).toEqual(expect.arrayContaining([
      'mcp_time__get_current_time', 'mcp_git__get_documents', 'run_mcp_pipeline',
    ]))
    expect(model.doStreamCalls[0]?.tools?.map(candidate => candidate.name)).not.toContain('mcp_composition__save_to_file')
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('2026-11-28T10:00:00.000Z')
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('fixture-commit-1')

    expect(body).toContain('Цепочка завершена')
    expect(body).toContain('three-server-flow.md')
    expect(body).toContain('fixture-commit-1')
    expect(body).not.toContain('Неподтверждённый ответ модели.')
    expect(await readFile(join(outputDirectory, 'three-server-flow.md'), 'utf8')).toContain('verified commit marker')

    const pids = await Promise.all(['time', 'git', 'composition'].map(id => readPid(join(directory, `${id}.pid`))))
    await Promise.all(pids.map(expectProcessExited))
  }, 30_000)

  it('keeps the healthy source and composition servers working when Time cannot start', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-partial-flow-'))
    temporaryDirectories.push(directory)
    const outputDirectory = join(directory, 'output')
    const documents: CompositionDocument[] = [{
      id: 'fixture-commit-1',
      title: 'Fixture commit',
      text: 'The integration fixture reports one verified commit marker.',
    }]
    const config = [
      { id: 'time', command: join(directory, 'missing-uvx-executable'), args: [] },
      serverConfig({ id: 'git', mode: 'git-flow', marker: 'git fixture', directory }),
      serverConfig({ id: 'composition', mode: 'composition-flow', marker: 'composition fixture', directory, outputDirectory }),
    ]
    const model = new MockLanguageModelV3({ doStream: [
      toolCall('git-documents-call', 'mcp_git__get_documents', {}),
      toolCall('composition-call', 'run_mcp_pipeline', { documents, fileName: 'partial-servers-flow.md' }),
      textResponse('Время 12:34 и файл partial-servers-flow.md точно сохранены моделью.'),
    ] })
    const response = await streamChatAgent({
      model,
      modelId: 'mock-model',
      messages: [userMessage('Собери данные из Git, проверь время и составь сводку, сохрани в partial-servers-flow.md')],
      runId: '2026-11-28T10:01:00.000Z',
      logLevel: 'off',
      mcpServers: config,
      mcpConnector: async (servers, options) => {
        const connection = await connectMcpServers(servers, options)
        connections.push(connection)
        return connection
      },
    })
    const body = await response.text()

    expect(body).toContain('time')
    expect(body).toContain('unavailable')
    expect(body).toContain('Цепочка завершена')
    expect(body).toContain('partial-servers-flow.md')
    expect(body).toContain('fixture-commit-1')
    expect(body).not.toContain('12:34')
    expect(await readFile(join(outputDirectory, 'partial-servers-flow.md'), 'utf8')).toContain('verified commit marker')
  }, 30_000)

  it('keeps Git and Time results while reporting unavailable composition', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-no-composition-'))
    temporaryDirectories.push(directory)
    const config = [
      serverConfig({ id: 'time', mode: 'time-flow', marker: 'time fixture', directory }),
      serverConfig({ id: 'git', mode: 'ready', marker: 'git fixture', directory }),
      { id: 'composition', command: join(directory, 'missing-composition-server'), args: [] },
    ]
    const model = new MockLanguageModelV3({ doStream: [
      toolCall('time-call', 'mcp_time__get_current_time', { timezone: 'Europe/Moscow' }),
      toolCall('git-call', 'mcp_git__lookup', { query: 'status' }),
      textResponse('Композиция завершилась, файл composition-failure.md сохранён.')
    ] })
    const response = await streamChatAgent({
      model,
      modelId: 'mock-model',
      messages: [userMessage('Получить текущее время и Git status, составь сводку и сохрани её в composition-failure.md')],
      runId: '2026-11-28T10:02:00.000Z',
      logLevel: 'off',
      mcpServers: config,
      mcpConnector: async (servers, options) => {
        const connection = await connectMcpServers(servers, options)
        connections.push(connection)
        return connection
      },
    })
    const body = await response.text()

    expect(body).toContain('composition')
    expect(body).toContain('unavailable')
    expect(body).toContain('2026-11-28T10:00:00.000Z')
    expect(body).toContain('git fixture')
    expect(body).not.toContain('Композиция завершилась, файл composition-failure.md сохранён.')
    expect(model.doStreamCalls[0]?.tools?.map(candidate => candidate.name)).toContain('mcp_git__lookup')
    expect(model.doStreamCalls[0]?.tools?.map(candidate => candidate.name)).not.toContain('run_mcp_pipeline')
  }, 30_000)

  it('kills a stdio process that ignores stdin close and SIGTERM', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-close-deadline-'))
    temporaryDirectories.push(directory)
    const connection = await connectMcpServers([
      serverConfig({ id: 'stubborn', mode: 'ignore-shutdown', marker: 'stubborn', directory }),
    ], { failureMode: 'partial', timeoutMs: 3_000, closeTimeoutMs: 5_000 })
    connections.push(connection)
    const pid = await readPid(join(directory, 'stubborn.pid'))

    await connection.close()
    await expectProcessExited(pid)
  }, 15_000)
})

const realIntegrationEnabled = process.env.RUN_MULTI_MCP_INTEGRATION === '1'
describe.skipIf(!realIntegrationEnabled)('registered MCP server integration', () => {
  it('starts the configured Git, composition, and third-party Time servers together', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multi-mcp-real-'))
    temporaryDirectories.push(directory)
    const gitRepository = resolve('')
    const corpusPath = resolve('examples/composition-corpus.json')
    const config: McpServerConfig[] = [
      { id: 'git', command: process.execPath, args: [resolve('scripts/git-mcp-server.mjs'), gitRepository] },
      { id: 'composition', command: process.execPath, args: [resolve('scripts/composition-mcp-server.mjs'), corpusPath, join(directory, 'output')] },
      { id: 'time', command: 'uvx', args: ['mcp-server-time==2026.11.27', '--local-timezone=Europe/Moscow'] },
    ]
    const connection = await connectMcpServers(config, { failureMode: 'strict', timeoutMs: 60_000 })
    connections.push(connection)
    expect(connection.servers.map(server => server.status)).toEqual(['ready', 'ready', 'ready'])
    expect(connection.names).toEqual(expect.arrayContaining([
      'mcp_git__git_status', 'mcp_composition__search', 'mcp_time__get_current_time',
    ]))
    const gitStatus = await connection.tools.mcp_git__git_status!.execute!({}, { toolCallId: 'real-git', messages: [] } as never)
    const compositionSearch = await connection.tools.mcp_composition__search!.execute!({ query: 'tool' }, { toolCallId: 'real-composition', messages: [] } as never)
    const currentTime = await connection.tools.mcp_time__get_current_time!.execute!({ timezone: 'Europe/Moscow' }, { toolCallId: 'real-time', messages: [] } as never)
    expect(JSON.stringify(gitStatus)).toContain('##')
    expect(JSON.stringify(compositionSearch)).toContain('matches')
    expect(JSON.stringify(currentTime)).toContain('Europe/Moscow')
  }, 90_000)
})
