import { formatCompositionOutcome } from './composition-outcome'
import type { PipelineOutcome } from './composition-pipeline'
import type { McpIssue } from './client'

export interface McpConfirmedToolResult {
  toolCallId: string
  toolName: string
  output: unknown
}

export interface McpTurnEvidence {
  issues: readonly McpIssue[]
  results: readonly McpConfirmedToolResult[]
  compositionOutcome?: PipelineOutcome
}

const MAX_RESULT_BYTES = 4 * 1024

function confirmedOutput(output: unknown): string | undefined {
  if (!output || typeof output !== 'object') return typeof output === 'string' ? output : undefined
  if ('isError' in output && output.isError === true) return undefined
  if ('ok' in output) {
    if (output.ok !== true || !('data' in output)) return undefined
    const data = output.data
    if (data && typeof data === 'object' && 'text' in data && typeof data.text === 'string') return data.text
    return JSON.stringify(data)
  }
  if ('content' in output && Array.isArray(output.content)) {
    const text = output.content
      .filter((part): part is { type: 'text'; text: string } => Boolean(part && typeof part === 'object'
        && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string'))
      .map(part => part.text)
      .join('\n')
    if (text) return text
  }
  return JSON.stringify(output)
}

function limitOutput(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.byteLength <= MAX_RESULT_BYTES) return value
  return `${bytes.subarray(0, MAX_RESULT_BYTES).toString('utf8')}\n[результат усечён до 4 КиБ]`
}

export function formatMcpFailureOutcome(evidence: McpTurnEvidence): string {
  const issues = evidence.issues.filter(issue => issue.phase !== 'close')
  const lines = ['В этом ходе часть MCP-инструментов была недоступна, завершилась ошибкой или вернула неподдерживаемый результат.']
  for (const issue of issues) {
    const label = issue.toolName ? `${issue.serverId} / ${issue.toolName}` : issue.serverId
    const uncertainty = issue.outcomeUnknown ? ' Исход записи не подтверждён.' : ''
    lines.push(`Ошибка ${label} (${issue.code}): ${issue.message}${uncertainty}`)
  }

  for (const result of evidence.results) {
    if (result.toolName === 'run_mcp_pipeline' || result.toolName.startsWith('mcp_composition__')) continue
    const output = confirmedOutput(result.output)
    if (output === undefined) continue
    lines.push('', `${result.toolName}: ${limitOutput(output)}`)
  }

  if (evidence.compositionOutcome) {
    lines.push('', formatCompositionOutcome(evidence.compositionOutcome))
  }
  lines.push('', 'Ответ неполный: неподтверждённые данные и действия не включены.')
  return lines.join('\n')
}
