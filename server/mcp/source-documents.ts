import { z } from 'zod'
import type { CompositionDocument } from './composition-pipeline'

const sourceDocumentSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  text: z.string().min(1),
})
const sourceDocumentsSchema = z.array(sourceDocumentSchema).min(1).max(500)

export interface SourceDocumentAdapterInput {
  toolName: string
  toolCallId: string
  output: unknown
}

/**
 * Converts a server or tool-specific MCP result into text documents for the
 * composition pipeline. Return false from supports when another adapter
 * should handle the result; unsupported result types should return [].
 */
export interface SourceDocumentAdapter {
  id: string
  supports(input: SourceDocumentAdapterInput): boolean
  toDocuments(input: SourceDocumentAdapterInput): CompositionDocument[]
}

function parseDocuments(value: unknown): CompositionDocument[] | undefined {
  const result = sourceDocumentsSchema.safeParse(value)
  if (!result.success || new Set(result.data.map(document => document.id)).size !== result.data.length) return undefined
  return result.data
}

function docsField(value: unknown): CompositionDocument[] | undefined {
  if (!value || typeof value !== 'object' || !('documents' in value)) return undefined
  return parseDocuments(value.documents)
}

function textBlocks(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('content' in value) || !Array.isArray(value.content)) return undefined
  const text: string[] = []
  for (const part of value.content) {
    if (!part || typeof part !== 'object' || !('type' in part)) return undefined
    if (part.type === 'text' && 'text' in part && typeof part.text === 'string') {
      text.push(part.text)
      continue
    }
    if (part.type === 'resource' && 'resource' in part && part.resource && typeof part.resource === 'object'
      && 'text' in part.resource && typeof part.resource.text === 'string') {
      const uri = 'uri' in part.resource && typeof part.resource.uri === 'string' ? ` (${part.resource.uri})` : ''
      text.push(`Embedded resource${uri}:\n${part.resource.text}`)
      continue
    }
    return undefined
  }
  const joined = text.join('\n')
  return joined.trim() ? joined : undefined
}

function wrapText(toolName: string, toolCallId: string, text: string | undefined): CompositionDocument[] {
  return text?.trim()
    ? [{ id: toolCallId, title: toolName, text }]
    : []
}

export function getSourceDocuments(input: {
  toolName: string
  toolCallId: string
  output: unknown
}, adapters: readonly SourceDocumentAdapter[] = []): CompositionDocument[] {
  const { toolName, toolCallId, output } = input
  if (output && typeof output === 'object' && 'isError' in output && output.isError === true) return []
  if (output && typeof output === 'object' && 'ok' in output && output.ok !== true) return []

  for (const adapter of adapters) {
    if (adapter.supports(input)) {
      const documents = adapter.toDocuments(input)
      return parseDocuments(documents) ?? []
    }
  }

  if (typeof output === 'string') return wrapText(toolName, toolCallId, output)
  if (!output || typeof output !== 'object') return wrapText(toolName, toolCallId, JSON.stringify(output))
  if ('ok' in output) {
    if (!('data' in output)) return []
    const data = output.data
    const documents = docsField(data)
    if (documents) return documents
    if (data && typeof data === 'object' && 'text' in data && typeof data.text === 'string') {
      return wrapText(toolName, toolCallId, data.text)
    }
    return wrapText(toolName, toolCallId, JSON.stringify(data))
  }

  const structuredDocuments = 'structuredContent' in output
    ? docsField(output.structuredContent)
    : undefined
  if (structuredDocuments) return structuredDocuments
  if ('structuredContent' in output && output.structuredContent !== undefined) {
    return wrapText(toolName, toolCallId, JSON.stringify(output.structuredContent))
  }

  const text = textBlocks(output)
  if ('content' in output && Array.isArray(output.content) && !text) return []
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown
      const documents = docsField(parsed)
      if (documents) return documents
    } catch {
      // A text result is a source document even when its contents are not JSON.
    }
    return wrapText(toolName, toolCallId, text)
  }

  const documents = docsField(output)
  if (documents) return documents
  return wrapText(toolName, toolCallId, JSON.stringify(output))
}

export function areConfirmedSourceDocuments(
  documents: readonly CompositionDocument[],
  confirmed: readonly CompositionDocument[],
): boolean {
  if (documents.length === 0) return false
  const key = (document: CompositionDocument) => JSON.stringify([document.id, document.title, document.text])
  const confirmedKeys = new Set(confirmed.map(key))
  return documents.every(document => confirmedKeys.has(key(document)))
}

export function combineSourceDocuments(
  sources: readonly { toolCallId: string; documents: readonly CompositionDocument[] }[],
): CompositionDocument[] {
  const occurrences = new Map<string, number>()
  for (const source of sources) {
    for (const document of source.documents) occurrences.set(document.id, (occurrences.get(document.id) ?? 0) + 1)
  }

  const usedIds = new Set<string>()
  return sources.flatMap(source => source.documents.map((document) => {
    let id = document.id
    if ((occurrences.get(document.id) ?? 0) > 1) {
      id = `${source.toolCallId}:${document.id}`
    }
    let suffix = 1
    while (usedIds.has(id)) id = `${source.toolCallId}:${document.id}:${suffix++}`
    usedIds.add(id)
    return id === document.id ? document : { ...document, id }
  }))
}

export function hasUnsupportedSourceContent(output: unknown): boolean {
  if (!output || typeof output !== 'object' || !('content' in output) || !Array.isArray(output.content)) return false
  if ('isError' in output && output.isError === true) return false
  return output.content.some((part) => {
    if (!part || typeof part !== 'object' || !('type' in part)) return true
    if (part.type === 'text' && 'text' in part && typeof part.text === 'string') return false
    return !(part.type === 'resource' && 'resource' in part && part.resource && typeof part.resource === 'object'
      && 'text' in part.resource && typeof part.resource.text === 'string')
  })
}

export function getCompositionInputMode(question: string): 'corpus' | 'external' {
  const externalSource = /(?:\bmcp_[a-z0-9_]+__|\b(?:git|time|read_file|read_pdf|search_text|find_files|git_log|git_status|git_diff)\b|\bcommits?\b|коммит[а-яё]*|текущ(?:ее|ий)\s+время|\b(?:another|previous|other)\s+tool\b|(?:результат[а-яё]*|ответ[а-яё]*|данн[а-яё]*|вывод[а-яё]*)\s+(?:этих\s+)?инструмент[а-яё]*|из\s+(?:другого\s+|предыдущего\s+)?инструмент[а-яё]*)/iu.test(question)
  if (externalSource) return 'external'
  return /\bcorpus\b|корпус[а-яё]*/iu.test(question) ? 'corpus' : 'external'
}
