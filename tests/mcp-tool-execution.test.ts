import { describe, expect, it, vi } from 'vitest'
import { tool } from 'ai'
import { z } from 'zod'
import { McpToolExecutionError, wrapMcpTool } from '../server/mcp/tool-execution'
import type { McpIssue } from '../server/mcp/client'

const baseIssue: McpIssue = {
  serverId: 'alpha',
  phase: 'tool',
  code: 'unavailable',
  message: 'The server could not be reached.',
}

describe('wrapMcpTool', () => {
  it('returns confirmed output and forwards the abort signal and tool call id', async () => {
    let receivedSignal: AbortSignal | undefined
    const original = tool({
      inputSchema: z.object({ query: z.string() }),
      execute: async (_input, options) => {
        receivedSignal = options?.abortSignal
        return { content: [{ type: 'text' as const, text: 'confirmed' }] }
      },
    })
    const onIssue = vi.fn()
    const wrapped = wrapMcpTool({ tool: original, serverId: 'alpha', toolName: 'lookup', timeoutMs: 100, onIssue })
    const controller = new AbortController()
    const output = await wrapped.execute!({ query: 'value' }, {
      toolCallId: 'call-1',
      messages: [],
      abortSignal: controller.signal,
    } as never)

    expect(output).toEqual({ content: [{ type: 'text', text: 'confirmed' }] })
    expect(receivedSignal?.aborted).toBe(false)
    expect(onIssue).not.toHaveBeenCalled()
  })

  it('turns MCP isError results into tool failures without marking the server unavailable', async () => {
    const original = tool({ inputSchema: z.object({}), execute: async () => ({
      isError: true,
      content: [{ type: 'text' as const, text: 'Invalid timezone.' }],
    }) })
    const onIssue = vi.fn()
    const wrapped = wrapMcpTool({ tool: original, serverId: 'alpha', toolName: 'lookup', timeoutMs: 100, onIssue })

    await expect(wrapped.execute!({}, { toolCallId: 'call-2', messages: [] } as never))
      .rejects.toMatchObject({ name: 'McpToolExecutionError', issue: { code: 'tool_error', message: 'Invalid timezone.' } })
    expect(onIssue).toHaveBeenCalledWith(expect.objectContaining({ code: 'tool_error' }))
  })

  it('bounds a hanging tool call and reports that a timed-out operation may have completed', async () => {
    const original = tool({ inputSchema: z.object({}), execute: async () => await new Promise(() => {}) })
    const onIssue = vi.fn()
    const wrapped = wrapMcpTool({ tool: original, serverId: 'alpha', toolName: 'save', timeoutMs: 5, onIssue })

    await expect(wrapped.execute!({}, { toolCallId: 'call-3', messages: [] } as never))
      .rejects.toBeInstanceOf(McpToolExecutionError)
    expect(onIssue).toHaveBeenCalledWith(expect.objectContaining({
      code: 'tool_timeout',
      outcomeUnknown: true,
    }))
  })

  it('stops later calls once the owning server is known to be unavailable', async () => {
    const execute = vi.fn(async () => 'should not run')
    const original = tool({ inputSchema: z.object({}), execute })
    const wrapped = wrapMcpTool({
      tool: original,
      serverId: 'alpha',
      toolName: 'lookup',
      timeoutMs: 100,
      getUnavailableIssue: () => baseIssue,
      onIssue: vi.fn(),
    })

    await expect(wrapped.execute!({}, { toolCallId: 'call-4', messages: [] } as never))
      .rejects.toMatchObject({ issue: baseIssue })
    expect(execute).not.toHaveBeenCalled()
  })
})
