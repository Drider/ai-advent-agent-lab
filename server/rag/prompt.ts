import type { UIMessage } from 'ai'
import type { RagPromptContext } from './types.ts'
import type { RagRetrievalResult } from './retrieval.ts'

function estimatedTokens(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / 2)
}

function contextMessageText(context: Pick<RagPromptContext, 'status' | 'sources' | 'queryInstruction'>): string {
  return `[RAG context]\n${JSON.stringify({ status: context.status, sources: context.sources, ...(context.queryInstruction ? { queryInstruction: context.queryInstruction } : {}) })}`
}

export function buildRagPromptContext(result: RagRetrievalResult, maxEstimatedTokens = 6_000): RagPromptContext {
  if (!Number.isSafeInteger(maxEstimatedTokens) || maxEstimatedTokens < 1) throw new Error('RAG context token budget must be positive.')
  if (result.rankedChunks.length === 0) {
    const empty = {
      status: 'no_matches' as const,
      sources: [],
      ...(result.clarificationQuestion ? { queryInstruction: `Поисковый запрос неоднозначен. Не отвечай по общим знаниям; задай пользователю этот уточняющий вопрос: ${result.clarificationQuestion}` } : {}),
    }
    return { ...empty, contextText: contextMessageText(empty), estimatedTokens: estimatedTokens({ role: 'user', parts: [{ type: 'text', text: contextMessageText(empty) }] }) }
  }

  const sources: RagPromptContext['sources'] = []
  for (const [index, ranked] of result.rankedChunks.entries()) {
    const candidate = {
      citationId: String(sources.length + 1),
      chunkId: ranked.chunk.chunkId,
      source: ranked.chunk.source,
      title: ranked.chunk.title,
      sectionPath: ranked.chunk.sectionPath,
      sourceSpans: ranked.chunk.sourceSpans,
      score: ranked.score,
      ...(ranked.retrieval ? { retrieval: ranked.retrieval } : {}),
      text: ranked.chunk.text,
    }
    const nextSources = [...sources, candidate]
    const text = contextMessageText({ status: 'ready', sources: nextSources })
    const tokenEstimate = estimatedTokens({ role: 'user', parts: [{ type: 'text', text }] })
    if (tokenEstimate <= maxEstimatedTokens) {
      sources.push(candidate)
      continue
    }
    if (index === 0) throw new Error('На RAG-контекст не хватает бюджета даже для самого релевантного фрагмента.')
  }

  const context = { status: 'ready' as const, sources }
  const contextText = contextMessageText(context)
  return {
    ...context,
    contextText,
    estimatedTokens: estimatedTokens({ role: 'user', parts: [{ type: 'text', text: contextText }] }),
  }
}

export function createRagContextMessage(turnId: string, context: RagPromptContext): UIMessage {
  return {
    id: `rag-context-${turnId}`,
    role: 'user',
    parts: [{ type: 'text', text: context.contextText }],
  }
}
