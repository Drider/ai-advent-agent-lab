import { createMCPClient, type ListToolsResult, type MCPTransport } from '@ai-sdk/mcp'
import type { ToolSet } from 'ai'
import { createStdioTransport } from './stdio-transport'
import { wrapMcpTool } from './tool-execution'

const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 60_000

export interface McpServerConfig {
  id: string
  command: string
  args: string[]
}

export interface McpClientLike {
  listTools(options?: {
    params?: { cursor?: string }
    options?: { signal?: AbortSignal; timeout?: number }
  }): Promise<ListToolsResult>
  toolsFromDefinitions(definitions: ListToolsResult): ToolSet
  close(): Promise<void>
}

export type McpClientFactory = (input: {
  server: McpServerConfig
  transport: MCPTransport
  signal?: AbortSignal
  timeoutMs?: number
}) => Promise<McpClientLike>

export interface McpConnectionOptions {
  createClient?: McpClientFactory
  createTransport?: (server: McpServerConfig) => MCPTransport
  signal?: AbortSignal
  timeoutMs?: number
  toolTimeoutMs?: number
  closeTimeoutMs?: number
  failureMode?: 'strict' | 'partial'
  onIssue?: (issue: McpIssue) => void
}

export type McpIssue = {
  serverId: string
  phase: 'connect' | 'discovery' | 'tool' | 'close'
  code: 'unavailable' | 'startup_timeout' | 'invalid_tools' | 'tool_timeout' | 'tool_error' | 'unsupported_output' | 'close_error'
  message: string
  toolName?: string
  outcomeUnknown?: boolean
}

export type McpServerStatus = {
  id: string
  status: 'ready' | 'unavailable'
  toolNames: string[]
  issue?: McpIssue
}

export interface McpConnection {
  tools: ToolSet
  names: string[]
  routes: Record<string, { serverId: string; toolName: string }>
  servers: McpServerStatus[]
  close(): Promise<void>
}

function defaultCreateTransport(server: McpServerConfig, closeTimeoutMs: number): MCPTransport {
  return createStdioTransport({
    command: server.command,
    args: server.args,
    stderr: 'inherit',
  }, closeTimeoutMs)
}

const defaultCreateClient: McpClientFactory = async ({ transport, signal, timeoutMs }) => {
  return await createMCPClient({
    transport,
    clientName: 'agent-chat-mcp-client',
    version: '1.0.0',
    initializationOptions: {
      signal,
      timeout: timeoutMs,
    },
    maxRetries: 0,
  }) as unknown as McpClientLike
}

function validationError(message: string): Error {
  return new Error(`MCP_SERVERS_JSON ${message}`)
}

export function parseMcpServers(raw: string | undefined): McpServerConfig[] {
  const input = raw?.trim() || '[]'
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    throw validationError('must be valid JSON')
  }

  if (!Array.isArray(parsed)) {
    throw validationError('must be an array')
  }

  const ids = new Set<string>()
  return parsed.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw validationError(`entry ${index} must be an object`)
    }
    const candidate = entry as Record<string, unknown>
    const id = candidate.id
    const command = candidate.command
    const args = candidate.args
    if (typeof id !== 'string' || !/^[a-z0-9_]+$/u.test(id)) {
      throw validationError(`entry ${index} id must contain only lowercase letters, digits, and underscores`)
    }
    if (ids.has(id)) {
      throw validationError(`contains duplicate server id: ${id}`)
    }
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw validationError(`entry ${index} command must be a non-empty string`)
    }
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
      throw validationError(`entry ${index} args must be an array of strings`)
    }
    ids.add(id)
    return { id, command, args: [...args] }
  })
}

async function listAllTools(client: McpClientLike, requestOptions: { signal?: AbortSignal; timeout?: number }): Promise<ListToolsResult> {
  const tools: ListToolsResult['tools'] = []
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  do {
    if (cursor !== undefined) {
      if (seenCursors.has(cursor)) throw new Error(`MCP tool listing repeated cursor: ${cursor}`)
      seenCursors.add(cursor)
    }
    const page = await client.listTools({
      ...(cursor === undefined ? {} : { params: { cursor } }),
      options: requestOptions,
    })
    tools.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor !== undefined && cursor.length > 0)
  return { tools }
}

export async function connectMcpServers(
  servers: McpServerConfig[],
  options: McpConnectionOptions = {},
): Promise<McpConnection> {
  const createClient = options.createClient ?? defaultCreateClient
  const closeTimeoutMs = Math.max(1, options.closeTimeoutMs ?? 5_000)
  const createTransport = options.createTransport ?? ((server: McpServerConfig) => defaultCreateTransport(server, closeTimeoutMs))
  const resources: Array<{ serverId: string; resource: { close(): Promise<void> } }> = []
  const resourcesClosing = new WeakMap<object, Promise<void>>()
  const tools: ToolSet = Object.create(null) as ToolSet
  const names: string[] = []
  const routes: McpConnection['routes'] = Object.create(null) as McpConnection['routes']
  const serverStates: McpServerStatus[] = servers.map(server => ({ id: server.id, status: 'unavailable', toolNames: [] }))
  const serverStateById = new Map(serverStates.map(state => [state.id, state]))
  const issues: McpIssue[] = []
  const reportIssue = (issue: McpIssue) => {
    issues.push(issue)
    options.onIssue?.(issue)
  }
  const closeResource = (resource: { close(): Promise<void> }, serverId: string) => {
    let closing = resourcesClosing.get(resource)
    if (!closing) {
      closing = Promise.resolve().then(() => resource.close()).then(() => undefined)
      resourcesClosing.set(resource, closing)
    }
    return closing.catch(error => {
      reportIssue({
        serverId,
        phase: 'close',
        code: 'close_error',
        message: safeErrorMessage(error),
      })
    })
  }
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_MCP_STARTUP_TIMEOUT_MS)
  if (options.signal?.aborted) throw options.signal.reason ?? new Error('MCP startup aborted')
  let connectionClosed = false
  let connectionClosePromise: Promise<void> | undefined

  const close = () => {
    connectionClosePromise ??= (async () => {
      connectionClosed = true
      const resourcesByServer = new Map<string, Array<{ resource: { close(): Promise<void> } }>>()
      for (const { serverId, resource } of resources) {
        const group = resourcesByServer.get(serverId) ?? []
        group.push({ resource })
        resourcesByServer.set(serverId, group)
      }
      await Promise.allSettled([...resourcesByServer].map(async ([serverId, group]) => {
        for (const { resource } of group.reverse()) await closeResource(resource, serverId)
      }))
    })()
    return connectionClosePromise
  }

  const startServer = async (server: McpServerConfig): Promise<{ status: McpServerStatus; client?: McpClientLike; transport?: MCPTransport; tools?: ToolSet; routes?: McpConnection['routes']; issue?: McpIssue }> => {
    const state = serverStateById.get(server.id)!
    const controller = new AbortController()
    const forwardAbort = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', forwardAbort, { once: true })
    let transport: MCPTransport | undefined
    let client: McpClientLike | undefined
    let abandoned = false
    let timedOut = false
    const work = (async () => {
      transport = createTransport(server)
      if (connectionClosed || controller.signal.aborted) {
        await closeResource(transport, server.id)
        throw controller.signal.reason ?? new Error('MCP startup aborted')
      }
      resources.push({ serverId: server.id, resource: transport })
      client = await createClient({ server, transport, signal: controller.signal, timeoutMs })
      if (connectionClosed || controller.signal.aborted || abandoned) {
        await closeResource(client, server.id)
        await closeResource(transport, server.id)
        throw controller.signal.reason ?? new Error('MCP startup aborted')
      }
      resources.push({ serverId: server.id, resource: client })
      const definitions = await listAllTools(client, { signal: controller.signal, timeout: timeoutMs })
      if (controller.signal.aborted || abandoned) throw controller.signal.reason ?? new Error('MCP startup aborted')

      const originalNames = definitions.tools.map(definition => definition.name)
      if (new Set(originalNames).size !== originalNames.length) throw Object.assign(new Error('MCP server returned duplicate tool names'), { code: 'invalid_tools' })
      for (const toolName of originalNames) {
        const namespacedName = `mcp_${server.id}__${toolName}`
        if (!/^[A-Za-z0-9_-]{1,64}$/u.test(namespacedName)) {
          throw Object.assign(new Error(`MCP server returned an unsupported tool name: ${toolName}`), { code: 'invalid_tools' })
        }
      }
      const serverTools = client.toolsFromDefinitions(definitions)
      const resolvedTools: ToolSet = Object.create(null) as ToolSet
      const resolvedRoutes: McpConnection['routes'] = Object.create(null) as McpConnection['routes']
      for (const [toolName, serverTool] of Object.entries(serverTools)) {
        const namespacedName = `mcp_${server.id}__${toolName}`
        if (Object.hasOwn(resolvedTools, namespacedName)) {
          throw Object.assign(new Error(`MCP tool name collision: ${namespacedName}`), { code: 'invalid_tools' })
        }
        resolvedTools[namespacedName] = wrapMcpTool({
          tool: serverTool as never,
          serverId: server.id,
          toolName: namespacedName,
          timeoutMs: Math.max(1, options.toolTimeoutMs ?? 30_000),
          signal: options.signal,
          getUnavailableIssue: () => state.status === 'unavailable' ? state.issue : undefined,
          onIssue: issue => {
            if (issue.code === 'unavailable' || issue.code === 'tool_timeout') {
              state.status = 'unavailable'
              state.issue = issue
            }
            reportIssue(issue)
          },
        })
        resolvedRoutes[namespacedName] = { serverId: server.id, toolName }
      }
      state.status = 'ready'
      state.toolNames = Object.keys(resolvedTools)
      return { status: state, client, transport, tools: resolvedTools, routes: resolvedRoutes }
    })()
    work.catch(() => {})

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        abandoned = true
        controller.abort(new Error(`MCP startup timed out after ${timeoutMs} ms`))
        reject(new Error(`MCP startup timed out after ${timeoutMs} ms`))
      }, timeoutMs)
    })
    let removeAbortListener: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(options.signal?.reason ?? new Error('MCP startup aborted'))
      if (options.signal?.aborted) onAbort()
      else {
        options.signal?.addEventListener('abort', onAbort, { once: true })
        removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort)
      }
    })

    try {
      return await Promise.race([work, timeout, aborted])
    } catch (error) {
      abandoned = true
      controller.abort(error)
      await Promise.allSettled([
        ...(client ? [closeResource(client, server.id)] : []),
        ...(transport ? [closeResource(transport, server.id)] : []),
      ])
      const issue: McpIssue = {
        serverId: server.id,
        phase: client ? 'discovery' : 'connect',
        code: timedOut ? 'startup_timeout' : (error && typeof error === 'object' && 'code' in error && error.code === 'invalid_tools' ? 'invalid_tools' : 'unavailable'),
        message: safeErrorMessage(error),
      }
      state.issue = issue
      reportIssue(issue)
      return { status: state, issue }
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      removeAbortListener?.()
      options.signal?.removeEventListener('abort', forwardAbort)
    }
  }

  const results = await Promise.all(servers.map(startServer))
  if (options.signal?.aborted) {
    await close()
    throw options.signal.reason ?? new Error('MCP startup aborted')
  }

  const publishedNames = new Set<string>()
  for (const result of results) {
    if (result.issue) continue
    const collidingName = Object.keys(result.tools ?? {}).find(name => publishedNames.has(name))
    if (collidingName !== undefined) {
      const issue: McpIssue = {
        serverId: result.status.id,
        phase: 'discovery',
        code: 'invalid_tools',
        message: `MCP tool name collision: ${collidingName}`,
      }
      result.status.status = 'unavailable'
      result.status.issue = issue
      result.status.toolNames = []
      reportIssue(issue)
      await Promise.allSettled([
        ...(result.client ? [closeResource(result.client, result.status.id)] : []),
        ...(result.transport ? [closeResource(result.transport, result.status.id)] : []),
      ])
      continue
    }
    for (const [name, serverTool] of Object.entries(result.tools ?? {})) {
      tools[name] = serverTool
      routes[name] = result.routes![name]!
      names.push(name)
      publishedNames.add(name)
    }
  }

  const failedServers = results.filter(result => result.status.status !== 'ready')
  if (options.failureMode !== 'partial' && failedServers.length > 0) {
    await close()
    const failureDetails = failedServers.map(result => `${result.status.id}: ${result.issue?.message ?? result.status.issue?.message ?? 'unavailable'}`)
    throw new Error(`MCP server startup failed: ${failureDetails.join('; ')}`)
  }

  return { tools, names, routes, servers: serverStates, close }
}

function safeErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
    return 'MCP server executable was not found.'
  }
  const message = error instanceof Error ? error.message : String(error)
  return message
    .replace(/\bBearer\s+[^\s"'<>]+/giu, 'Bearer [REDACTED]')
    .replace(/([?&](?:api[_-]?key|access[_-]?token|authorization|token)=)[^&\s]+/giu, '$1[REDACTED]')
    .replace(/\/(?:Users|private|tmp|var|home|opt|usr)\/[^\s:,;)'"`]+/gu, '[path]')
    .slice(0, 500)
}
