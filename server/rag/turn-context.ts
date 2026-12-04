import type { ChatRequestBody } from '../../shared/chat'
import type { RagMessageMetadata, RagMode } from '../../shared/rag'
import type { createTurnRepository } from '../persistence/turn-repository'
import { createRagContextMessage, buildRagPromptContext } from './prompt.ts'
import { retrieveRagContext } from './retrieval.ts'
import type { ResolvedRagConfig } from './config.ts'
import type { RagTurnSnapshot } from './types.ts'

export type PreparedRagTurn = { snapshot: RagTurnSnapshot; message?: ReturnType<typeof createRagContextMessage>; metadata: RagMessageMetadata }

function messageText(message: ChatRequestBody['message']): string {
  return message.parts
    .filter((part): part is Extract<ChatRequestBody['message']['parts'][number], { type: 'text' }> => part.type === 'text')
    .map(part => part.text)
    .join('')
}

function metadataFromSnapshot(snapshot: RagTurnSnapshot): RagMessageMetadata {
  if (snapshot.mode === 'off') return { mode: 'off' }
  return {
    mode: 'on',
    status: snapshot.context.status,
    buildId: snapshot.buildId,
    sources: snapshot.context.sources,
    durationMs: snapshot.durationMs,
    ...(snapshot.embeddingInputTokens === undefined ? {} : { embeddingInputTokens: snapshot.embeddingInputTokens }),
    ...(snapshot.version === 2 ? {
      originalQuery: snapshot.query,
      searchQuery: snapshot.searchQuery,
      rewriteApplied: snapshot.rewrite?.applied ?? false,
      ...(snapshot.rewrite?.fallbackReason ? { rewriteFallbackReason: snapshot.rewrite.fallbackReason } : {}),
      ...(snapshot.rewrite?.usage ? { rewriteUsage: snapshot.rewrite.usage } : {}),
      candidateCounts: snapshot.candidateCounts,
    } : {}),
  }
}

export async function prepareTurnRagContext(input: {
  request: ChatRequestBody
  turnId: string
  mode: RagMode
  turns: ReturnType<typeof createTurnRepository>
  config?: ResolvedRagConfig
  abortSignal?: AbortSignal
  rewriteModel?: import('ai').LanguageModel
}): Promise<PreparedRagTurn> {
  if (input.request.kind === 'continue') {
    const existing = input.turns.getRagState(input.request.sessionId, input.turnId)
    if (!existing || existing.mode !== input.mode) {
      throw new Error('RAG context for the interrupted turn is not available.')
    }
    const snapshot = existing.snapshot ?? (input.mode === 'off' ? { version: 1 as const, mode: 'off' as const } : null)
    if (!snapshot || snapshot.mode !== input.mode) throw new Error('RAG context for the interrupted turn is not available.')
    if (!existing.snapshot) input.turns.saveRagSnapshot(input.turnId, snapshot)
    return {
      snapshot,
      ...(snapshot.mode === 'on'
        ? { message: createRagContextMessage(input.turnId, snapshot.context) }
        : {}),
      metadata: metadataFromSnapshot(snapshot),
    }
  }

  if (input.mode === 'off') {
    const snapshot: RagTurnSnapshot = { version: 1, mode: 'off' }
    input.turns.saveRagSnapshot(input.turnId, snapshot)
    return { snapshot, metadata: { mode: 'off' } }
  }

  if (!input.config) throw new Error('RAG embedding configuration is unavailable.')
  const result = await retrieveRagContext({
    query: messageText(input.request.message),
    config: input.config,
    abortSignal: input.abortSignal,
    rewriteModel: input.rewriteModel,
  })
  if (!input.turns.isTurnRunning(input.turnId)) throw new Error('The turn was stopped while searching the RAG index.')
  const context = buildRagPromptContext(result, 6_000)
  const snapshot: RagTurnSnapshot = {
    version: 2,
    mode: 'on',
    query: result.query,
    searchQuery: result.searchQuery ?? result.query,
    ...(result.rewrite ? { rewrite: result.rewrite } : {}),
    candidateCounts: result.candidateCounts ?? { vector: 0, lexical: 0, fused: 0, filtered: result.rankedChunks.length },
    buildId: result.build.buildId,
    profile: result.build.profile,
    search: {
      ...input.config.search,
      queryVersion: 'hybrid-v2',
      maxEstimatedContextTokens: 6_000,
    },
    context,
    durationMs: result.durationMs,
    ...(result.embeddingInputTokens === undefined ? {} : { embeddingInputTokens: result.embeddingInputTokens }),
  }
  input.turns.saveRagSnapshot(input.turnId, snapshot)
  return {
    snapshot,
    message: createRagContextMessage(input.turnId, context),
    metadata: metadataFromSnapshot(snapshot),
  }
}
