import { describe, expect, it } from 'vitest'
import { formatMcpFailureOutcome } from '../server/mcp/turn-outcome'
import type { McpIssue } from '../server/mcp/client'

const unavailableTime: McpIssue = {
  serverId: 'time',
  phase: 'connect',
  code: 'unavailable',
  message: 'MCP server could not be reached.',
}

describe('formatMcpFailureOutcome', () => {
  it('reports unavailable servers and includes only confirmed tool outputs', () => {
    const output = formatMcpFailureOutcome({
      issues: [unavailableTime],
      results: [
        { toolCallId: 'git-1', toolName: 'mcp_git__git_log', output: { content: [{ type: 'text', text: 'A6f1 add agent' }] } },
        { toolCallId: 'failed-1', toolName: 'mcp_git__git_diff', output: { isError: true, content: [{ type: 'text', text: 'not a confirmed result' }] } },
        { toolCallId: 'write-fail', toolName: 'write_file', output: { ok: false, error: { code: 'IO_ERROR', message: 'Disk failed' } } },
      ],
    })

    expect(output).toContain('time')
    expect(output).toContain('A6f1 add agent')
    expect(output).not.toContain('not a confirmed result')
    expect(output).not.toContain('Disk failed')
  })

  it('limits displayed results and calls out an unknown write outcome', () => {
    const output = formatMcpFailureOutcome({
      issues: [{ ...unavailableTime, code: 'tool_timeout', phase: 'tool', toolName: 'mcp_composition__save_to_file', outcomeUnknown: true }],
      results: [{ toolCallId: 'large', toolName: 'mcp_git__git_diff', output: { content: [{ type: 'text', text: 'x'.repeat(10_000) }] } }],
    })

    expect(output.toLowerCase()).toContain('исход записи не подтверждён')
    expect(Buffer.byteLength(output.split('mcp_git__git_diff: ')[1]!.split('\n')[0]!, 'utf8')).toBeLessThanOrEqual(4 * 1024 + 64)
    expect(output).toContain('результат усечён')
  })

  it('includes a composition outcome and excludes cleanup-only issues from failure reports', () => {
    const output = formatMcpFailureOutcome({
      issues: [{ ...unavailableTime, phase: 'close', code: 'close_error', message: 'cleanup failed' }],
      results: [],
      compositionOutcome: {
        status: 'stopped',
        stoppedAt: 'search',
        reasonCode: 'invalid_input',
        message: 'The source documents were not verified.',
        steps: [],
      },
    })
    expect(output).toContain('search')
    expect(output).not.toContain('cleanup failed')
  })
})
