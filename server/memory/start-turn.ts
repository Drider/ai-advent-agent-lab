import type Database from 'better-sqlite3'
import { estimateInputTokens } from '../context-compaction/estimate'
import { ContextLimitError } from '../context-compaction/step-guard'
import { createTurnRepository, TurnRepositoryError } from '../persistence/turn-repository'
import type { ChatRequestBody, ChatUIMessage } from '../../shared/chat'
import { assertMemoryBudgets, createMemorySnapshot } from './context'
import { assertHistoryAvailable } from './clear-repository'
import type { MemorySnapshot } from '../../shared/memory'
import { createUserProfileRepository } from '../persistence/user-profile-repository'
import type { UserProfileSnapshot } from '../../shared/user-profile'
import { createTaskRepository } from '../persistence/task-repository'
import type { TaskSnapshot } from '../../shared/task'
import { startOnboardingIfNeeded } from '../tasks/onboarding'
import type { RagMode } from '../../shared/rag'

function promptOverhead(agentConfig: Record<string, unknown>): number {
  const instructions = agentConfig.instructions
  return typeof instructions === 'string' ? Math.ceil(Buffer.byteLength(instructions, 'utf8') / 2) + 2_000 : 2_000
}

function assertImmediateMemoryWindow(snapshot: MemorySnapshot, request: ChatRequestBody, agentConfig: Record<string, unknown>): void {
  const compaction = agentConfig.contextCompaction
  if (!compaction || typeof compaction !== 'object' || !('contextWindowTokens' in compaction) || typeof compaction.contextWindowTokens !== 'number') return
  const messages = [...snapshot.messages, request.message]
  const estimated = estimateInputTokens(messages, promptOverhead(agentConfig))
  if (estimated > compaction.contextWindowTokens * 0.8) throw new ContextLimitError(estimated, compaction.contextWindowTokens)
}

export function startMemoryAwareTurn(db: Database.Database, input: {
  request: ChatRequestBody
  modelId: string
  agentConfig: Record<string, unknown>
  createAgentConfig?: (profileSnapshot: UserProfileSnapshot, taskSnapshot?: TaskSnapshot, ragMode?: RagMode) => Record<string, unknown>
}): { turnId: string; snapshot: MemorySnapshot; profileSnapshot: UserProfileSnapshot; taskSnapshot?: TaskSnapshot; agentConfig: Record<string, unknown>; ragMode: RagMode } {
  const transaction = db.transaction(() => {
    assertHistoryAvailable(db, input.request.sessionId)
    const profileSnapshot = createUserProfileRepository(db).getForTurn(input.request.sessionId)
    if (input.request.kind === 'message') {
      startOnboardingIfNeeded(db, input.request.sessionId, profileSnapshot.name)
    }
    const taskSnapshot = createTaskRepository(db).getSnapshot(input.request.sessionId) ?? undefined
    const turns = createTurnRepository(db)
    let ragMode: RagMode
    if (input.request.kind === 'message') {
      ragMode = turns.getSessionRagMode(input.request.sessionId)
    } else {
      const sourceRag = turns.getRagState(input.request.sessionId, input.request.sourceTurnId)
      if (!sourceRag) throw new TurnRepositoryError('TURN_NOT_FOUND', `source turn ${input.request.sourceTurnId} was not found`)
      const continuation = turns.assessContinuation(input.request.sourceTurnId)
      if (continuation === 'not_available') throw new TurnRepositoryError('CONTINUATION_NOT_AVAILABLE', `turn ${input.request.sourceTurnId} is not available for continuation`)
      if (continuation === 'needs_review') throw new TurnRepositoryError('CONTINUATION_NEEDS_REVIEW', `turn ${input.request.sourceTurnId} has an unconfirmed tool result`)
      if (sourceRag.mode === 'on' && !sourceRag.snapshot) {
        throw new TurnRepositoryError('RAG_CONTEXT_NOT_READY', 'RAG context for this turn was not saved; send the question again to search the current index.')
      }
      ragMode = sourceRag.mode
    }
    const agentConfig = input.createAgentConfig?.(profileSnapshot, taskSnapshot, ragMode) ?? input.agentConfig
    const snapshot = createMemorySnapshot(db, input.request.sessionId, input.request.message)
    assertMemoryBudgets(snapshot)
    assertImmediateMemoryWindow(snapshot, input.request, agentConfig)
    if (input.request.kind === 'message') {
      const started = turns.beginUserTurn({
        sessionId: input.request.sessionId,
        requestId: input.request.requestId,
        modelId: input.modelId,
        message: input.request.message as ChatUIMessage,
        agentConfig,
      })
      return { turnId: started.turnId, snapshot, profileSnapshot, taskSnapshot, agentConfig, ragMode }
    }
    const started = turns.beginContinuation({
      sessionId: input.request.sessionId,
      requestId: input.request.requestId,
      sourceTurnId: input.request.sourceTurnId,
      modelId: input.modelId,
      message: input.request.message as ChatUIMessage,
      agentConfig,
    })
    return { turnId: started.turnId, snapshot, profileSnapshot, taskSnapshot, agentConfig, ragMode }
  })
  return transaction.immediate()
}

