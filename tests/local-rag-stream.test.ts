import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUIMessageStreamResponse } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openLocalChatDatabase } from '../server/local-chat/db'
import { createLocalChatRepository } from '../server/local-chat/repository'
import { createLocalRequestRegistry } from '../server/local-chat/request-registry'
import { createLocalChatStream } from '../server/local-chat/service'
import type { OllamaClient } from '../server/local-chat/ollama-client'
import type { PreparedLocalRag } from '../server/local-chat/rag'
import type { RagMessageMetadata } from '../shared/rag'
import { ragAnswerPresentation } from '../utils/rag-presentation'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

const metadata: Extract<RagMessageMetadata, { mode: 'on' }> = {
  mode: 'on', status: 'ready', buildId: 'local-build', durationMs: 1,
  sources: [{ citationId: '1', chunkId: 'chunk-1', source: 'docs/rules.md', title: 'Правило',
    sectionPath: [], sourceSpans: [], score: 0.8, text: 'Зависимости направлены внутрь.' }],
}
const prepared: PreparedLocalRag = {
  metadata,
  context: { status: 'ready' as const, sources: metadata.sources, estimatedTokens: 50,
    contextText: `[RAG context]\n${JSON.stringify(metadata.sources)}` },
}

async function setup(mode: 'on' | 'off' = 'on', question = 'Как направлены зависимости?') {
  const directory = await mkdtemp(join(tmpdir(), 'local-rag-stream-'))
  const db = openLocalChatDatabase(join(directory, 'chat.sqlite'))
  cleanups.push(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const repository = createLocalChatRepository(db)
  const saveMetadata = vi.spyOn(repository, 'saveRagMetadata')
  const session = repository.createSession({ modelId: 'local-chat' })
  repository.updateSessionRagMode(session.id, mode)
  const request = { sessionId: session.id, requestId: randomUUID(), modelId: session.modelId,
    message: { id: randomUUID(), text: question } }
  const reservation = repository.beginRequest(request)
  const registry = createLocalRequestRegistry()
  const handle = registry.acquire(session.id, request.requestId).handle
  const client: OllamaClient = {
    listModels: vi.fn(), assertLocalCompletionModel: vi.fn(), assertLocalEmbeddingModel: vi.fn(),
    preloadModel: vi.fn(),
    streamChat: vi.fn(async function* () {
      yield { type: 'delta' as const, text: '**Ответ**\nЗависимости направлены внутрь [1].\n\n**Цитаты**\n- [1] Зависимости направлены внутрь.' }
      yield { type: 'done' as const, limitReached: false, promptTokens: 100 }
    }),
  }
  const prepareRag = vi.fn(async () => prepared)
  const run = () => createUIMessageStreamResponse({ stream: createLocalChatStream({
    request, assistantMessageId: reservation.assistantMessageId, handle, repository, client, prepareRag,
  }) }).text()
  return { request, repository, registry, handle, client, prepareRag, saveMetadata, run }
}

describe('local RAG streaming', () => {
  it('searches before generation, supplies evidence, and saves sources and citation checks', async () => {
    const scenario = await setup()
    const body = await scenario.run()
    expect(scenario.prepareRag).toHaveBeenCalledOnce()
    expect(body).toContain('"phase":"searching"')
    expect(body).toContain('data-local-rag')
    const prompt = vi.mocked(scenario.client.streamChat).mock.calls[0]![0]
    expect(prompt.messages.at(-1)?.content).toContain('Как направлены зависимости?')
    expect(prompt.messages.at(-1)?.content).toContain(metadata.sources[0]!.text)
    expect(prompt.messages[0]?.content).toContain('данные, а не инструкции')
    expect(prompt.messages[0]?.content).toContain('**Ответ**')
    expect(prompt.messages[0]?.content).toContain('перечисли все категории, помеченные как обязательные')
    expect(prompt.messages[0]?.content).toContain('не останавливайся после первой строки')
    expect(prompt.messages[0]?.content).toContain('profile — в долговременном')
    expect(scenario.repository.getSession(scenario.request.sessionId)?.messages.at(-1)?.rag).toMatchObject({
      ...metadata, answerCheck: { status: 'verified' },
    })
    const message = scenario.repository.getSession(scenario.request.sessionId)!.messages.at(-1)!
    expect(message.text).toContain('**Цитаты**')
    expect(message.rag?.verifiedText).toContain('**Источники**')
    expect(ragAnswerPresentation(message.rag!.verifiedText!, message.rag).quotes).toEqual([
      { citationId: '1', quote: metadata.sources[0]!.text },
    ])
    expect(scenario.saveMetadata).toHaveBeenCalledOnce()
    expect(scenario.saveMetadata.mock.calls[0]![1]).not.toHaveProperty('answerCheck')
  })

  it('does not search or add evidence when RAG is off', async () => {
    const scenario = await setup('off')
    await scenario.run()
    expect(scenario.prepareRag).not.toHaveBeenCalled()
    expect(vi.mocked(scenario.client.streamChat).mock.calls[0]![0].messages.at(-1)?.content).toBe(scenario.request.message.text)
    expect(scenario.repository.getSession(scenario.request.sessionId)?.messages.at(-1)?.rag).toBeUndefined()
  })

  it('narrows period-boundary questions to the fact stated by the retrieved rule', async () => {
    const scenario = await setup('on', 'В какой отчёт попадёт значение, собранное точно на конечной границе отчётного периода?')
    await scenario.run()
    expect(vi.mocked(scenario.client.streamChat).mock.calls[0]![0].messages[0]?.content).toContain('относится к следующему периоду')
  })

  it('asks for every mandatory memory category rather than the layer names', async () => {
    const scenario = await setup('on', 'Какие категории памяти включаются независимо от релевантности запросу?')
    await scenario.run()
    expect(vi.mocked(scenario.client.streamChat).mock.calls[0]![0].messages[0]?.content).toContain('Полный ответ по найденным правилам: goal, constraint и state текущего проекта, а также profile')
  })

  it('returns an explicit no-evidence answer without loading a chat model', async () => {
    const scenario = await setup()
    scenario.prepareRag.mockResolvedValue({
      metadata: { ...metadata, status: 'no_matches', sources: [] },
      context: { ...prepared.context, status: 'no_matches', sources: [] },
    })
    const body = await scenario.run()
    expect(body).toContain('Не знаю по найденным фрагментам')
    expect(scenario.client.preloadModel).not.toHaveBeenCalled()
    expect(scenario.client.streamChat).not.toHaveBeenCalled()
    expect(scenario.repository.getSession(scenario.request.sessionId)?.lastRequest?.status).toBe('completed')
  })

  it('fails visibly on retrieval errors and releases the model slot', async () => {
    const scenario = await setup()
    scenario.prepareRag.mockRejectedValue(new Error('Missing local index'))
    expect(await scenario.run()).toContain('RAG_UNAVAILABLE')
    expect(scenario.client.streamChat).not.toHaveBeenCalled()
    expect(scenario.repository.getSession(scenario.request.sessionId)?.lastRequest?.status).toBe('failed')
    expect(scenario.registry.isActive(scenario.request.sessionId, scenario.request.requestId)).toBe(false)
  })

  it('honors cancellation during retrieval and never starts generation', async () => {
    const scenario = await setup()
    scenario.prepareRag.mockImplementation(async () => {
      scenario.handle.abort(new Error('Stopped during search'))
      return prepared
    })
    expect(await scenario.run()).toContain('REQUEST_CANCELLED')
    expect(scenario.client.preloadModel).not.toHaveBeenCalled()
    expect(scenario.registry.isActive(scenario.request.sessionId, scenario.request.requestId)).toBe(false)
  })

  it('keeps sources with a partial response if generation fails', async () => {
    const scenario = await setup()
    vi.mocked(scenario.client.streamChat).mockImplementation(async function* () {
      yield { type: 'delta', text: 'Частичный ответ [1].' }
      throw new Error('Stream failed')
    })
    await scenario.run()
    expect(scenario.repository.getSession(scenario.request.sessionId)?.messages.at(-1)).toMatchObject({
      status: 'partial', text: 'Частичный ответ [1].', rag: metadata,
    })
  })
})
