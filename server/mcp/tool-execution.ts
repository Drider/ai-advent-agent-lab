import type { Tool, ToolExecutionOptions } from 'ai'
import type { McpIssue } from './client'

export class McpToolExecutionError extends Error {
  readonly issue: McpIssue

  constructor(issue: McpIssue) {
    super(issue.message)
    this.name = 'McpToolExecutionError'
    this.issue = issue
  }
}

function errorText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const content = 'content' in value ? value.content : undefined
  if (!Array.isArray(content)) return undefined
  const text = content
    .filter((part): part is { type: 'text'; text: string } => Boolean(part && typeof part === 'object'
      && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string'))
    .map(part => part.text)
    .join('\n')
  return text || undefined
}

function safeMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
    return 'MCP server process exited during the tool call.'
  }
  const value = error instanceof Error ? error.message : String(error)
  return value
    .replace(/\bBearer\s+[^\s"'<>]+/giu, 'Bearer [REDACTED]')
    .replace(/([?&](?:api[_-]?key|access[_-]?token|authorization|token)=)[^&\s]+/giu, '$1[REDACTED]')
    .replace(/\/(?:Users|private|tmp|var|home|opt|usr)\/[^\s:,;)'"`]+/gu, '[path]')
    .slice(0, 500)
}

export function wrapMcpTool<TInput, TOutput, TContext = unknown>(input: {
  tool: Tool<TInput, TOutput, TContext>
  serverId: string
  toolName: string
  signal?: AbortSignal
  timeoutMs: number
  getUnavailableIssue?: () => McpIssue | undefined
  onIssue: (issue: McpIssue) => void
}): Tool<TInput, TOutput, TContext> {
  const originalExecute = input.tool.execute
  if (!originalExecute) return input.tool

  return {
    ...input.tool,
    execute: async (args: TInput, options: ToolExecutionOptions<TContext>) => {
      const unavailable = input.getUnavailableIssue?.()
      if (unavailable) throw new McpToolExecutionError(unavailable)

      const controller = new AbortController()
      const signals = [input.signal, options.abortSignal].filter((signal): signal is AbortSignal => signal !== undefined)
      const abortFrom = (signal: AbortSignal) => controller.abort(signal.reason)
      const listeners = signals.map(signal => {
        const handler = () => abortFrom(signal)
        if (signal.aborted) handler()
        else signal.addEventListener('abort', handler, { once: true })
        return { signal, handler }
      })
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          const error = new Error(`MCP tool timed out after ${input.timeoutMs} ms`)
          controller.abort(error)
          reject(error)
        }, Math.max(1, input.timeoutMs))
      })

      try {
        controller.signal.throwIfAborted()
        const result = await Promise.race([
          Promise.resolve().then(() => originalExecute(args, {
            ...options,
            abortSignal: controller.signal,
          }) as Promise<unknown>),
          timeout,
        ])

        if (result && typeof result === 'object' && 'isError' in result && result.isError === true) {
          const issue: McpIssue = {
            serverId: input.serverId,
            phase: 'tool',
            code: 'tool_error',
            toolName: input.toolName,
            message: safeMessage(errorText(result) ?? 'MCP tool returned an error.'),
          }
          input.onIssue(issue)
          throw new McpToolExecutionError(issue)
        }

        return result as TOutput
      } catch (error) {
        if (error instanceof McpToolExecutionError) throw error
        if (controller.signal.aborted && !timedOut) throw controller.signal.reason ?? error

        const issue: McpIssue = timedOut
          ? {
              serverId: input.serverId,
              phase: 'tool',
              code: 'tool_timeout',
              toolName: input.toolName,
              message: safeMessage(error) || `MCP tool timed out after ${input.timeoutMs} ms.`,
              outcomeUnknown: true,
            }
          : {
              serverId: input.serverId,
              phase: 'tool',
              code: 'unavailable',
              toolName: input.toolName,
              message: safeMessage(error) || 'MCP server became unavailable during a tool call.',
            }
        input.onIssue(issue)
        throw new McpToolExecutionError(issue)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        for (const { signal, handler } of listeners) signal.removeEventListener('abort', handler)
      }
    },
  } as Tool<TInput, TOutput, TContext>
}
