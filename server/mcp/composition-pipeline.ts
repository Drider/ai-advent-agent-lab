import { randomUUID } from 'node:crypto'
import { tool, type Tool, type ToolSet } from 'ai'
import { z } from 'zod'

export const COMPOSITION_TOOL_NAMES = [
  'mcp_composition__search',
  'mcp_composition__summarize',
  'mcp_composition__save_to_file',
] as const

export type CompositionStepName = 'search' | 'summarize' | 'save_to_file'
export type CompositionStep = {
  name: CompositionStepName
  status: 'completed' | 'failed' | 'skipped'
  message?: string
}

export type PipelineOutcome =
  | {
      status: 'success'
      fileName: string
      bytesWritten: number
      summary: string
      sourceIds: string[]
      steps: CompositionStep[]
    }
  | {
      status: 'stopped'
      stoppedAt: CompositionStepName
      reasonCode: 'mcp_error' | 'invalid_output' | 'invalid_input' | 'no_matches' | 'empty_summary' | 'cancelled'
      message: string
      steps: CompositionStep[]
    }

type PipelineStopReason = Extract<PipelineOutcome, { status: 'stopped' }>['reasonCode']

const documentSchema = z.object({ id: z.string().min(1), title: z.string().min(1), text: z.string().min(1) })
export type CompositionDocument = z.infer<typeof documentSchema>
const sourceDocumentsSchema = z.array(documentSchema).max(500)
const searchResultSchema = z.object({
  matches: z.array(documentSchema).max(500),
})
const summaryResultSchema = z.object({
  summary: z.string().max(16 * 1024),
  sourceIds: z.array(z.string().min(1)).min(1).max(500),
})
const saveResultSchema = z.object({ fileName: z.string().min(1), bytesWritten: z.number().int().positive() })

function textContent(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  if ('content' in value && Array.isArray(value.content)) {
    return value.content
      .filter((part): part is { type: 'text'; text: string } => Boolean(part && typeof part === 'object'
        && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string'))
      .map(part => part.text)
      .join('\n') || undefined
  }
  if ('type' in value && value.type === 'content' && 'value' in value) return textContent({ content: value.value })
  return undefined
}

function decodeMcpResult(value: unknown): unknown {
  if (value && typeof value === 'object' && 'isError' in value && value.isError === true) {
    throw Object.assign(new Error(textContent(value) || 'MCP tool returned an error'), { code: 'MCP_ERROR' })
  }
  const text = typeof value === 'string' ? value : textContent(value)
  if (text === undefined) throw Object.assign(new Error('MCP tool returned no text content'), { code: 'INVALID_OUTPUT' })
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw Object.assign(new Error('MCP tool returned invalid JSON'), { code: 'INVALID_OUTPUT' })
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 500)
}

function stopped(
  steps: CompositionStep[],
  stoppedAt: CompositionStepName,
  reasonCode: PipelineStopReason,
  message: string,
): PipelineOutcome {
  for (const step of steps) {
    if (step.status === 'skipped') step.message = `Not run because ${stoppedAt} stopped the pipeline.`
  }
  return { status: 'stopped', stoppedAt, reasonCode, message, steps }
}

async function invokeTool(
  tools: ToolSet,
  name: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const candidate = tools[name] as Tool<unknown, unknown> | undefined
  if (!candidate?.execute) throw Object.assign(new Error(`required MCP tool is unavailable: ${name}`), { code: 'INVALID_OUTPUT' })
  if (signal?.aborted) throw Object.assign(new Error('Pipeline was cancelled'), { code: 'CANCELLED' })
  const result = await candidate.execute(input, { toolCallId: randomUUID(), messages: [], abortSignal: signal } as never)
  if (signal?.aborted) throw Object.assign(new Error('Pipeline was cancelled'), { code: 'CANCELLED' })
  return decodeMcpResult(result)
}

export async function runCompositionPipeline(input: {
  query?: string
  documents?: CompositionDocument[]
  fileName: string
  tools: ToolSet
  signal?: AbortSignal
}): Promise<PipelineOutcome> {
  const steps: CompositionStep[] = [
    { name: 'search', status: 'skipped' },
    { name: 'summarize', status: 'skipped' },
    { name: 'save_to_file', status: 'skipped' },
  ]

  const query = input.query?.trim() ?? ''
  if (query.length > 200 || (!query && input.documents === undefined)) {
    return stopped(steps, 'search', 'invalid_input', 'Provide a search query of at most 200 characters or source documents.')
  }
  let sourceDocuments: CompositionDocument[] | undefined
  if (input.documents !== undefined) {
    const parsed = sourceDocumentsSchema.safeParse(input.documents)
    if (!parsed.success || Buffer.byteLength(JSON.stringify(input.documents), 'utf8') > 1024 * 1024
      || parsed.data.some(document => !document.id.trim() || !document.title.trim() || !document.text.trim()
        || Buffer.byteLength(document.text, 'utf8') > 16 * 1024)
      || new Set(parsed.data.map(document => document.id)).size !== parsed.data.length) {
      return stopped(steps, 'search', 'invalid_input', 'Source documents must have unique non-empty IDs, titles, and text within the size limits.')
    }
    sourceDocuments = parsed.data
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.md$/u.test(input.fileName)) {
    return stopped(steps, 'save_to_file', 'invalid_input', 'File name must be a simple Markdown name such as summary.md.')
  }

  try {
    const search = await invokeTool(input.tools, COMPOSITION_TOOL_NAMES[0], {
      ...(query ? { query } : {}),
      ...(sourceDocuments === undefined ? {} : { documents: sourceDocuments }),
    }, input.signal)
    const parsedSearch = searchResultSchema.safeParse(search)
    if (!parsedSearch.success) {
      steps[0] = { name: 'search', status: 'failed', message: 'Search returned data with an unexpected shape.' }
      return stopped(steps, 'search', 'invalid_output', 'Search returned invalid data.')
    }
    steps[0] = { name: 'search', status: 'completed', message: `Found ${parsedSearch.data.matches.length} matching documents.` }
    if (parsedSearch.data.matches.length === 0) {
      return stopped(steps, 'search', 'no_matches', query
        ? `No documents matched query: ${query}`
        : 'No source documents were provided.')
    }

    const summary = await invokeTool(input.tools, COMPOSITION_TOOL_NAMES[1], { matches: parsedSearch.data.matches }, input.signal)
    const parsedSummary = summaryResultSchema.safeParse(summary)
    if (!parsedSummary.success) {
      steps[1] = { name: 'summarize', status: 'failed', message: 'Summary returned data with an unexpected shape.' }
      return stopped(steps, 'summarize', 'invalid_output', 'Summarize returned invalid data.')
    }
    const allowedIds = new Set(parsedSearch.data.matches.map(match => match.id))
    if (!parsedSummary.data.summary.trim()) {
      steps[1] = { name: 'summarize', status: 'failed', message: 'Summary was empty.' }
      return stopped(steps, 'summarize', 'empty_summary', 'Summarize returned an empty summary.')
    }
    if (parsedSummary.data.sourceIds.some(id => !allowedIds.has(id))) {
      steps[1] = { name: 'summarize', status: 'failed', message: 'Summary referenced a document outside the search results.' }
      return stopped(steps, 'summarize', 'invalid_output', 'Summarize referenced a document outside the search results.')
    }
    steps[1] = { name: 'summarize', status: 'completed', message: `Prepared a summary from ${parsedSummary.data.sourceIds.length} source documents.` }

    const saved = await invokeTool(input.tools, COMPOSITION_TOOL_NAMES[2], {
      fileName: input.fileName,
      summary: parsedSummary.data.summary,
      sourceIds: parsedSummary.data.sourceIds,
    }, input.signal)
    const parsedSave = saveResultSchema.safeParse(saved)
    if (!parsedSave.success || parsedSave.data.fileName !== input.fileName) {
      steps[2] = { name: 'save_to_file', status: 'failed', message: 'Save tool did not confirm the requested file.' }
      return stopped(steps, 'save_to_file', 'invalid_output', 'Save did not confirm the requested file.')
    }
    steps[2] = { name: 'save_to_file', status: 'completed', message: `Saved ${parsedSave.data.fileName} (${parsedSave.data.bytesWritten} bytes).` }
    return {
      status: 'success',
      fileName: parsedSave.data.fileName,
      bytesWritten: parsedSave.data.bytesWritten,
      summary: parsedSummary.data.summary,
      sourceIds: parsedSummary.data.sourceIds,
      steps,
    }
  } catch (error) {
    const failedStep = steps.find(step => step.status === 'skipped')
    const stoppedAt = failedStep?.name ?? 'search'
    const reasonCode = input.signal?.aborted || (error && typeof error === 'object' && 'code' in error && error.code === 'CANCELLED')
      ? 'cancelled'
      : error && typeof error === 'object' && 'code' in error && error.code === 'INVALID_OUTPUT'
        ? 'invalid_output'
        : 'mcp_error'
    const message = errorMessage(error)
    const index = steps.findIndex(step => step.name === stoppedAt)
    if (index >= 0) steps[index] = { name: stoppedAt, status: 'failed', message }
    return stopped(steps, stoppedAt, reasonCode, message)
  }
}

export function createCompositionAgentTool(input: {
  tools: ToolSet
  signal?: AbortSignal
  requireDocuments?: boolean
  resolveDocuments?: () => CompositionDocument[] | undefined
  validateSourceInput?: (input: { documents?: CompositionDocument[] }) => string | undefined
  onOutcome?: (outcome: PipelineOutcome) => void
}) {
  let called = false
  return tool({
    description: 'Run search, summarize, and save in order. When another tool was called earlier in this turn, its successful results are supplied automatically; do not copy or recreate them. Use query to filter those results. When searching the configured corpus, provide a query.',
    inputSchema: z.object({
      query: z.string().optional().describe('Optional text to filter successful tool results; required when using the configured corpus'),
      fileName: z.string().describe('New Markdown filename, for example mcp-summary.md'),
    }),
    execute: async ({ query, fileName }) => {
      if (called) {
        return {
          status: 'stopped',
          stoppedAt: 'search',
          reasonCode: 'invalid_input',
          message: 'Only one pipeline execution is allowed per chat turn.',
          steps: [
            { name: 'search', status: 'skipped', message: 'Not run because the turn already ran the pipeline.' },
            { name: 'summarize', status: 'skipped', message: 'Not run because the turn already ran the pipeline.' },
            { name: 'save_to_file', status: 'skipped', message: 'Not run because the turn already ran the pipeline.' },
          ],
        } satisfies PipelineOutcome
      }
      called = true
      const documents = input.resolveDocuments?.()
      const sourceIssue = input.validateSourceInput?.({ documents })
      if (sourceIssue) {
        const outcome = stopped([
          { name: 'search', status: 'failed', message: 'The requested source documents were not verified.' },
          { name: 'summarize', status: 'skipped' },
          { name: 'save_to_file', status: 'skipped' },
        ], 'search', 'invalid_input', sourceIssue)
        input.onOutcome?.(outcome)
        return outcome
      }
      if (input.requireDocuments && documents === undefined) {
        const outcome = stopped([
          { name: 'search', status: 'failed', message: 'The requested source tool did not provide documents.' },
          { name: 'summarize', status: 'skipped' },
          { name: 'save_to_file', status: 'skipped' },
        ], 'search', 'invalid_input', 'Source documents from the requested tool are required.')
        input.onOutcome?.(outcome)
        return outcome
      }
      const outcome = await runCompositionPipeline({ query, documents, fileName, tools: input.tools, signal: input.signal })
      input.onOutcome?.(outcome)
      return outcome
    },
  })
}
