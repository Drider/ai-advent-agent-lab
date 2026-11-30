import { describe, expect, it } from 'vitest'
import { areConfirmedSourceDocuments, combineSourceDocuments, getCompositionInputMode, getSourceDocuments, hasUnsupportedSourceContent } from '../server/mcp/source-documents'

describe('MCP source documents', () => {
  it('normalizes text outputs and preserves structured documents exactly', () => {
    expect(getSourceDocuments({ toolName: 'mcp_time__now', toolCallId: 'time-1', output: {
      content: [{ type: 'text', text: '16:45 Europe/Moscow' }],
    } })).toEqual([{ id: 'time-1', title: 'mcp_time__now', text: '16:45 Europe/Moscow' }])

    const documents = [{ id: 'commit-1', title: 'Commit', text: 'A6f1: add the agent' }]
    expect(getSourceDocuments({ toolName: 'mcp_git__git_log', toolCallId: 'git-1', output: {
      structuredContent: { documents },
      content: [{ type: 'text', text: JSON.stringify({ documents }) }],
    } })).toEqual(documents)
  })

  it('normalizes successful local results and refuses failed or empty results', () => {
    expect(getSourceDocuments({ toolName: 'read_file', toolCallId: 'read-1', output: {
      ok: true,
      data: { path: 'notes.txt', text: 'Exact file text' },
    } })).toEqual([{ id: 'read-1', title: 'read_file', text: 'Exact file text' }])
    expect(getSourceDocuments({ toolName: 'read_file', toolCallId: 'read-2', output: {
      ok: false, error: { code: 'NOT_FOUND', message: 'missing' },
    } })).toEqual([])
    expect(getSourceDocuments({ toolName: 'mcp_git__git_log', toolCallId: 'git-2', output: {
      isError: true, content: [{ type: 'text', text: 'failed' }],
    } })).toEqual([])
    expect(getSourceDocuments({ toolName: 'mcp_git__git_log', toolCallId: 'git-3', output: { content: [] } })).toEqual([])
  })

  it('allows a tool-specific adapter for unsupported MCP content and reports unhandled blocks', () => {
    const input = {
      toolName: 'mcp_image__inspect',
      toolCallId: 'image-1',
      output: { content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }] },
    }

    expect(getSourceDocuments(input)).toEqual([])
    expect(hasUnsupportedSourceContent(input.output)).toBe(true)
    expect(getSourceDocuments(input, [{
      id: 'image-inspection',
      supports: ({ toolName }) => toolName === 'mcp_image__inspect',
      toDocuments: () => [{ id: 'image-description', title: 'Image description', text: 'A blue circle.' }],
    }])).toEqual([{ id: 'image-description', title: 'Image description', text: 'A blue circle.' }])
  })

  it('makes duplicate document IDs unique when combining multiple source calls', () => {
    expect(combineSourceDocuments([
      { toolCallId: 'git-call', documents: [{ id: 'result-1', title: 'Git', text: 'Commit details' }] },
      { toolCallId: 'search-call', documents: [{ id: 'result-1', title: 'Search', text: 'Search details' }] },
    ])).toEqual([
      { id: 'git-call:result-1', title: 'Git', text: 'Commit details' },
      { id: 'search-call:result-1', title: 'Search', text: 'Search details' },
    ])
  })

  it('accepts only exact non-empty source documents from this turn', () => {
    const confirmed = [
      { id: 'time-1', title: 'mcp_time__now', text: '16:45' },
      { id: 'git-1', title: 'mcp_git__git_log', text: 'A6f1' },
    ]
    expect(areConfirmedSourceDocuments([...confirmed].reverse(), confirmed)).toBe(true)
    expect(areConfirmedSourceDocuments([confirmed[1]!], confirmed)).toBe(true)
    expect(areConfirmedSourceDocuments([{ ...confirmed[0]!, text: '12:34' }], confirmed)).toBe(false)
    expect(areConfirmedSourceDocuments([], confirmed)).toBe(false)
  })

  it.each([
    ['Найди в корпусе факты о MCP и сохрани сводку', 'corpus'],
    ['Получи время и коммиты, передай фактические ответы этих инструментов в сводку', 'external'],
    ['Возьми корпус и git_log, добавь к сводке полученные коммиты', 'external'],
    ['Составь сводку', 'external'],
  ] as const)('selects %s as an %s input request', (question, expected) => {
    expect(getCompositionInputMode(question)).toBe(expected)
  })
})
