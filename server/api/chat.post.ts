import { randomInt } from 'node:crypto'
import { createOpenAI } from '@ai-sdk/openai'
import { createError, defineEventHandler, readRawBody } from 'h3'
import type { ChatRuntimeConfig } from '../utils/chat-request'
import { parseChatPayload, resolveChatConfig } from '../utils/chat-request'
import { getAgentConfig, streamChatAgent } from '../agent/chat-agent'
import { createDiceTool, createListSavedRollsTool } from '../tools/dice'
import { createForgetMemoryTool, createSaveMemoryTool } from '../tools/memory'
import { createModelConfigurationTools } from '../tools/model-configurations'
import { createUserProfileTools } from '../tools/user-profiles'
import { createTaskTools } from '../tools/tasks'
import { getChatDatabase } from '../persistence/db'
import { createDiceRollRepository } from '../persistence/dice-roll-repository'
import { createSessionRepository } from '../persistence/session-repository'
import { createTurnRepository, TurnRepositoryError } from '../persistence/turn-repository'
import { createCompactionRepository } from '../context-compaction/repository'
import { prepareSessionContext } from '../context-compaction/prepare'
import { classifyAgentStopReason } from '../utils/agent-stop-reason'
import { validateModelId, type ChatUIMessage } from '../../shared/chat'
import { startMemoryAwareTurn } from '../memory/start-turn'
import { toMemoryHttpError } from '../memory/api-errors'
import type { MemorySnapshot } from '../../shared/memory'
import { estimateInputTokens } from '../context-compaction/estimate'
import { createMemoryUsageRepository } from '../memory/usage-repository'
import { ContextLimitError } from '../context-compaction/step-guard'
import { createInvariantRepository } from '../persistence/invariant-repository'
import { parseMcpServers } from '../mcp/client'
import { MCP_SOURCE_DOCUMENT_ADAPTERS } from '../mcp/source-document-adapters'
import { createSchedulerTools } from '../tools/scheduler'
import { resolveRagConfig, type RagRuntimeConfig } from '../rag/config'
import { prepareTurnRagContext } from '../rag/turn-context'
import { ragPreparationErrorMessage } from '../rag/errors'
import type { RagMode } from '../../shared/rag'
import type { PreparedRagTurn } from '../rag/turn-context'
import { buildRagQueryHistory } from '../rag/query-history'

function getSafeRequestError(error: unknown): string {
  return error instanceof Error ? error.message : 'Invalid chat request'
}

export default defineEventHandler(async (event) => {
  const rawBody = await readRawBody(event, 'utf8')
  const runtimeConfig = useRuntimeConfig(event) as ChatRuntimeConfig & RagRuntimeConfig & { mcpServers?: string; llmJudgeModel?: string }

  let request
  try {
    if (rawBody === undefined) {
      throw new Error('request body must be valid JSON')
    }
    request = await parseChatPayload(rawBody)
  } catch (error) {
    throw createError({
      statusCode: 400,
      statusMessage: getSafeRequestError(error),
    })
  }

  let chatConfig: ReturnType<typeof resolveChatConfig>
  try {
    chatConfig = resolveChatConfig(runtimeConfig, request.model)
  } catch {
    throw createError({
      statusCode: 500,
      statusMessage: 'LLM server configuration is incomplete.',
    })
  }

  let mcpServers
  try {
    mcpServers = parseMcpServers(runtimeConfig.mcpServers)
  } catch {
    throw createError({
      statusCode: 500,
      statusMessage: 'MCP server configuration is invalid.',
    })
  }

  const db = getChatDatabase()
  const invariants = createInvariantRepository(db).list()
  const provider = createOpenAI({
    baseURL: chatConfig.baseURL,
    apiKey: chatConfig.apiKey,
  })
  const turns = createTurnRepository(db)
  const sessions = createSessionRepository(getChatDatabase())
  const session = await sessions.getSession(request.sessionId)
  if (!session) {
    throw createError({ statusCode: 404, statusMessage: 'Session not found' })
  }
  const contextStrategy = request.contextStrategy ?? session.contextStrategy
  const legacyCompaction = request.compaction ?? { enabled: true, messageThreshold: contextStrategy.messageThreshold }
  const compactionSettings = {
    ...legacyCompaction,
    enabled: contextStrategy.strategy === 'summary' && legacyCompaction.enabled,
    messageThreshold: contextStrategy.messageThreshold,
  }
  const model = provider.chat(chatConfig.modelId)
  let turnId: string
  let memorySnapshot: MemorySnapshot
  let profileSnapshot
  let taskSnapshot
  let agentConfig: Record<string, unknown>
  let ragMode: RagMode = session.ragMode
  try {
    const started = startMemoryAwareTurn(db, {
      request,
      modelId: chatConfig.modelId,
      agentConfig: getAgentConfig(compactionSettings, contextStrategy, undefined, request.kind === 'continue', undefined, invariants, session.ragMode),
      createAgentConfig: (profile, task, mode) => getAgentConfig(compactionSettings, contextStrategy, profile, request.kind === 'continue', task, invariants, mode),
    })
    turnId = started.turnId
    memorySnapshot = started.snapshot
    profileSnapshot = started.profileSnapshot
    taskSnapshot = started.taskSnapshot
    agentConfig = started.agentConfig
    ragMode = started.ragMode
  } catch (error) {
    if (error instanceof TurnRepositoryError && error.code === 'TURN_ALREADY_EXISTS') {
      throw createError({ statusCode: 409, statusMessage: error.message })
    }
    if (error instanceof TurnRepositoryError && error.code === 'TURN_NOT_FOUND') {
      throw createError({ statusCode: 404, statusMessage: error.message })
    }
    if (error instanceof TurnRepositoryError && error.code === 'CONTINUATION_NOT_AVAILABLE') {
      throw createError({ statusCode: 409, statusMessage: error.message })
    }
    if (error instanceof TurnRepositoryError && error.code === 'CONTINUATION_NEEDS_REVIEW') {
      throw createError({ statusCode: 409, statusMessage: error.message })
    }
    if (error instanceof TurnRepositoryError && error.code === 'RAG_CONTEXT_NOT_READY') {
      throw createError({ statusCode: 409, statusMessage: error.message })
    }
    if (error instanceof Error && 'code' in error && (error as { code?: unknown }).code === 'MEMORY_BUDGET_EXCEEDED') {
      throw toMemoryHttpError(error)
    }
    if (error instanceof ContextLimitError) {
      throw createError({ statusCode: 422, statusMessage: error.message })
    }
    throw error
  }

  let preparedContext
  let preparedRagContext: PreparedRagTurn
  let promptOverheadTokens = 2_000
  const abortSignal = event.web?.request?.signal
  try {
    const ragConfig = request.kind === 'message' && ragMode === 'on' ? resolveRagConfig(runtimeConfig) : undefined
    const compactionRepository = ragConfig?.search.rewriteEnabled ? createCompactionRepository(db) : undefined
    const checkpoint = compactionRepository?.latestCheckpoint(request.sessionId) ?? null
    const ragHistory = compactionRepository
      ? buildRagQueryHistory({
          messages: await compactionRepository.loadRecentMessages(request.sessionId, {
            afterPosition: checkpoint?.throughMessagePosition ?? -1,
            excludeMessageId: request.message.id,
            limit: 13,
          }),
          currentMessageId: request.message.id,
          checkpoint,
        })
      : undefined
    preparedRagContext = await prepareTurnRagContext({
      request,
      turnId,
      mode: ragMode,
      turns,
      ...(ragConfig ? { config: ragConfig } : {}),
      abortSignal,
      ...(request.kind === 'message' && ragMode === 'on' ? { rewriteModel: model } : {}),
      ...(ragHistory ? { history: ragHistory } : {}),
    })
    if (abortSignal?.aborted || !turns.isTurnRunning(turnId)) {
      turns.markStopped(turnId)
      throw abortSignal?.reason ?? new Error('Turn was stopped before model processing began.')
    }
    const instructions = agentConfig.instructions
    promptOverheadTokens = typeof instructions === 'string'
      ? Math.ceil(Buffer.byteLength(instructions, 'utf8') / 2) + 2_000
      : 2_000
    if (preparedRagContext.metadata.mode === 'on' && preparedRagContext.metadata.queryResolution === 'needs_clarification') {
      promptOverheadTokens += 256
    } else if (preparedRagContext.metadata.mode === 'on' && preparedRagContext.metadata.queryResolution === 'contextualized') {
      promptOverheadTokens += Math.ceil(Buffer.byteLength(preparedRagContext.metadata.searchQuery ?? '', 'utf8') / 2) + 128
    }
    preparedContext = await prepareSessionContext({
      db,
      sessionId: request.sessionId,
      turnId,
      model,
      modelId: chatConfig.modelId,
      settings: compactionSettings,
      contextStrategy,
      memorySnapshot,
      pricing: request.pricing,
      promptOverheadTokens,
      abortSignal,
      ragContext: preparedRagContext.message,
    })
    if (abortSignal?.aborted || !turns.isTurnRunning(turnId)) {
      turns.markStopped(turnId)
      throw abortSignal?.reason ?? new Error('Turn was stopped before model processing began.')
    }
  } catch (error) {
    if (abortSignal?.aborted) turns.markStopped(turnId)
    else turns.markFailed(turnId, classifyAgentStopReason(error))
    if (error instanceof ContextLimitError) {
      throw createError({ statusCode: 422, statusMessage: error.message })
    }
    if (ragMode === 'on') {
      throw createError({
        statusCode: abortSignal?.aborted ? 499 : 503,
        statusMessage: abortSignal?.aborted
          ? 'Поиск по RAG отменён.'
          : ragPreparationErrorMessage(error),
        cause: error,
      })
    }
    throw error
  }

  try {
    const memoryIds = new Set(memorySnapshot.messages.map(message => message.id))
    const shortTermMessages = preparedContext.modelMessages.filter(message => !memoryIds.has(message.id) && message.id !== preparedRagContext.message?.id)
    const shortTermBytes = shortTermMessages.reduce((total, message) => total + Buffer.byteLength(JSON.stringify({ role: message.role, parts: message.parts }), 'utf8'), 0)
    createMemoryUsageRepository(db).recordPrepared({
      turnId,
      snapshot: memorySnapshot,
      requireTurn: true,
      shortTerm: {
        count: shortTermMessages.length,
        bytes: shortTermBytes,
        estimatedTokens: estimateInputTokens(shortTermMessages, 0),
      },
    })
  } catch (error) {
    console.error('[chat] failed to record memory usage', error)
  }

  const diceRepository = createDiceRollRepository(db)
  // Read the log id after the turn is reserved. A concurrent history clear
  // cannot rotate it while the running turn blocks that operation.
  const runId = (db.prepare('SELECT run_log_id FROM sessions WHERE id = ?').get(request.sessionId) as { run_log_id: string }).run_log_id
  try {
    return await streamChatAgent({
      model,
      ragQuoteModel: provider.chat(validateModelId(runtimeConfig.llmJudgeModel?.trim() || chatConfig.modelId)),
      modelId: chatConfig.modelId,
      messages: preparedContext.modelMessages,
      originalMessages: preparedContext.originalMessages,
      contextWindowTokens: compactionSettings.contextWindowTokens,
      promptOverheadTokens,
      abortSignal,
      runId,
      logLevel: chatConfig.logLevel,
      sensitiveValues: [...new Set([chatConfig.apiKey, runtimeConfig.ragEmbeddingApiKey?.trim() || ''])],
      pricing: request.pricing,
      sessionId: request.sessionId,
      turnId,
      memoryMetadata: memorySnapshot.transientMemory,
      profileSnapshot,
      turnRepository: turns,
      ragMetadata: preparedRagContext.metadata,
      ragMode,
      disableMutatingTools: request.kind === 'continue',
      disableTools: preparedRagContext.metadata.mode === 'on' && preparedRagContext.metadata.queryResolution === 'needs_clarification',
      saveMemoryTool: createSaveMemoryTool({ db, sessionId: request.sessionId, projectId: session.projectId }),
      forgetMemoryTool: createForgetMemoryTool({ db, sessionId: request.sessionId, projectId: session.projectId }),
      modelConfigurationTools: createModelConfigurationTools({ db }),
      userProfileTools: createUserProfileTools({ db, sessionId: request.sessionId, turnId }),
      task: taskSnapshot,
      taskTools: createTaskTools({ db, sessionId: request.sessionId, turnId }),
      schedulerTools: createSchedulerTools({ db, sessionId: request.sessionId }),
      invariants,
      mcpServers,
      sourceDocumentAdapters: MCP_SOURCE_DOCUMENT_ADAPTERS,
    },
    createDiceTool(randomInt, { repository: diceRepository }),
    createListSavedRollsTool({ repository: diceRepository }),
    )
  } catch (error) {
    console.error('[chat] provider stream failed')
    const isCompositionConfigurationError = typeof error === 'object' && error !== null
      && 'code' in error && error.code === 'COMPOSITION_MCP_CONFIGURATION'
    throw createError({
      statusCode: isCompositionConfigurationError ? 500 : 502,
      statusMessage: isCompositionConfigurationError && error instanceof Error
        ? error.message
        : 'Не удалось получить ответ модели. Проверьте настройки сервера и повторите запрос.',
      cause: error,
    })
  }
})
