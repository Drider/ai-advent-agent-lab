import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUIMessageStreamResponse } from 'ai'
import { openLocalChatDatabase } from '../server/local-chat/db'
import { createLocalChatRepository } from '../server/local-chat/repository'
import { createLocalRequestRegistry } from '../server/local-chat/request-registry'
import { createLocalChatStream } from '../server/local-chat/service'
import { prepareLocalContext } from '../server/local-chat/context'
import type { OllamaClient } from '../server/local-chat/ollama-client'
import type { ChatContextStrategy } from '../shared/chat'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

async function setup(strategy: ChatContextStrategy, turns = 8, options: { contextTokens?: number; historyPadding?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'local-context-'))
  const db = openLocalChatDatabase(join(directory, 'chat.sqlite'))
  cleanups.push(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const repository = createLocalChatRepository(db)
  const session = repository.createSession({ modelId: 'local-model' })
  if (options.contextTokens) repository.updateSessionSettings({ id: session.id, contextTokens: options.contextTokens, maxOutputTokens: 512, thinkEnabled: false })
  repository.updateContextStrategy(session.id, { strategy, windowSize: 3, messageThreshold: 12 })
  for (let index = 0; index < turns; index++) {
    const request = { sessionId: session.id, requestId: randomUUID(), modelId: session.modelId,
      message: { id: randomUUID(), text: `Вопрос ${index}${options.historyPadding ?? ''}` } }
    repository.beginRequest(request)
    repository.finishRequest({ requestId: request.requestId, text: `Ответ ${index}${options.historyPadding ?? ''}`, status: 'completed' })
  }
  const request = { sessionId: session.id, requestId: randomUUID(), modelId: session.modelId,
    message: { id: randomUUID(), text: 'Новый вопрос' } }
  const reservation = repository.beginRequest(request)
  const controller = new AbortController()
  const client: OllamaClient = {
    listModels: vi.fn(), assertLocalCompletionModel: vi.fn(), assertLocalEmbeddingModel: vi.fn(), preloadModel: vi.fn(),
    streamChat: vi.fn(async function* () {
      yield { type: 'delta' as const, text: strategy === 'sticky_facts' ? '{"goal":"Сохранить цель"}' : 'Сводка старой истории' }
      yield { type: 'done' as const, limitReached: false, promptTokens: 50 }
    }),
  }
  const prepare = (currentUserText = request.message.text) => prepareLocalContext({
    detail: repository.getSession(session.id)!, request, repository, client,
    signal: controller.signal, systemPrompt: 'Ты полезный ассистент.', currentUserText,
  })
  return { repository, request, reservation, client, controller, prepare }
}

describe('local context preparation', () => {
  it('keeps complete history when off and excludes stale summaries after switching', async () => {
    const scenario = await setup('off')
    const messages = await scenario.prepare()
    expect(messages).toHaveLength(18)
    expect(messages[1]?.content).toBe('Вопрос 0')
    expect(messages.at(-1)?.content).toBe('Новый вопрос')
    expect(scenario.client.streamChat).not.toHaveBeenCalled()
  })

  it('sends only the configured sliding window including the current question', async () => {
    const scenario = await setup('sliding_window')
    expect((await scenario.prepare()).map(message => message.content)).toEqual([
      'Ты полезный ассистент.', 'Вопрос 7', 'Ответ 7', 'Новый вопрос',
    ])
    expect(scenario.repository.getSession(scenario.request.sessionId)?.messages).toHaveLength(18)
    expect(scenario.client.streamChat).not.toHaveBeenCalled()
  })

  it('persists and reuses a summary with the recent tail, without deleting raw history', async () => {
    const scenario = await setup('summary')
    const messages = await scenario.prepare()
    expect(messages[1]?.content).toContain('Сводка старой истории')
    expect(messages.some(message => message.content === 'Вопрос 0')).toBe(false)
    expect(messages.at(-1)?.content).toBe('Новый вопрос')
    expect(scenario.client.streamChat).toHaveBeenCalledOnce()
    const maintenance = vi.mocked(scenario.client.streamChat).mock.calls[0]![0]
    expect(maintenance.modelId).toBe('local-model')
    expect(maintenance.thinkEnabled).toBe(false)
    expect(maintenance.messages.at(-1)?.content).toContain('Вопрос 0')
    expect(scenario.repository.getSession(scenario.request.sessionId)?.contextState.summary?.throughPosition).toBe(5)
    expect(await scenario.prepare()).toEqual(messages)
    expect(scenario.client.streamChat).toHaveBeenCalledOnce()
    expect(scenario.repository.getSession(scenario.request.sessionId)?.messages).toHaveLength(18)
    scenario.repository.finishRequest({ requestId: scenario.request.requestId, text: 'Готово', status: 'completed' })
    scenario.repository.updateContextStrategy(scenario.request.sessionId, { strategy: 'off', windowSize: 3, messageThreshold: 12 })
    expect((await scenario.prepare())[1]?.content).toBe('Вопрос 0')
  })

  it('extracts sticky facts only from users and does not repeat completed updates', async () => {
    const scenario = await setup('sticky_facts', 2)
    const messages = await scenario.prepare()
    expect(messages[1]?.content).toContain('Сохранить цель')
    expect(messages).toHaveLength(5)
    expect(scenario.client.streamChat).toHaveBeenCalledTimes(3)
    for (const [call] of vi.mocked(scenario.client.streamChat).mock.calls) {
      expect(call.messages.at(-1)?.content).not.toContain('Ответ 0')
    }
    expect(await scenario.prepare()).toEqual(messages)
    expect(scenario.client.streamChat).toHaveBeenCalledTimes(3)
  })

  it('batches a large summary prefix without silently dropping old messages', async () => {
    const scenario = await setup('summary', 20, { contextTokens: 4096, historyPadding: 'x'.repeat(300) })
    await scenario.prepare()
    const calls = vi.mocked(scenario.client.streamChat).mock.calls
    expect(calls.length).toBeGreaterThan(1)
    const summarized = calls.flatMap(([call]) => (JSON.parse(call.messages[1]!.content) as { messages: Array<{ content: string }> }).messages)
    const detail = scenario.repository.getSession(scenario.request.sessionId)!
    const checkpoint = detail.contextState.summary!
    expect(checkpoint.throughPosition).toBe(29)
    expect(summarized.map(message => message.content)).toEqual(detail.messages.filter(message => message.position <= checkpoint.throughPosition).map(message => message.text))
    expect(JSON.parse(calls[1]![0].messages[1]!.content).previousSummary).toBe('Сводка старой истории')
  })

  it.each(['empty', 'truncated', 'interrupted'])('keeps the previous checkpoint when a summary is %s', async mode => {
    const scenario = await setup('summary')
    const previousState = { summary: { text: 'Предыдущая сводка', throughPosition: 1 } }
    scenario.repository.saveContextState(scenario.request.sessionId, scenario.request.requestId, previousState)
    vi.mocked(scenario.client.streamChat).mockImplementation(async function* () {
      if (mode !== 'empty') yield { type: 'delta', text: 'Незавершённая сводка' }
      if (mode !== 'interrupted') yield { type: 'done', limitReached: mode === 'truncated', promptTokens: 50 }
    })
    await expect(scenario.prepare()).rejects.toMatchObject({ code: 'COMPACTION_FAILED' })
    expect(scenario.repository.getSession(scenario.request.sessionId)?.contextState).toEqual(previousState)
  })

  it('rejects invalid facts without replacing the saved checkpoint', async () => {
    const scenario = await setup('sticky_facts', 0)
    vi.mocked(scenario.client.streamChat).mockImplementation(async function* () {
      yield { type: 'delta', text: '{"goal":false}' }
      yield { type: 'done', limitReached: false, promptTokens: 50 }
    })
    await expect(scenario.prepare()).rejects.toMatchObject({ code: 'COMPACTION_FAILED' })
    expect(scenario.repository.getSession(scenario.request.sessionId)?.contextState).toEqual({})
  })

  it.each(['off', 'summary', 'sliding_window', 'sticky_facts'] as const)('rejects an oversized current question and RAG before maintenance with %s', async strategy => {
    const scenario = await setup(strategy)
    await expect(scenario.prepare('RAG'.repeat(10_000))).rejects.toMatchObject({ code: 'CONTEXT_LIMIT' })
    expect(scenario.client.streamChat).not.toHaveBeenCalled()
  })

  it('does not save a summary when the maintenance stream is cancelled', async () => {
    const scenario = await setup('summary')
    vi.mocked(scenario.client.streamChat).mockImplementation(async function* () {
      yield { type: 'delta', text: 'Часть сводки' }
      scenario.controller.abort(new Error('Stopped'))
      yield { type: 'done', limitReached: false, promptTokens: 50 }
    })
    await expect(scenario.prepare()).rejects.toThrow()
    expect(scenario.repository.getSession(scenario.request.sessionId)?.contextState).toEqual({})
  })

  it('compresses before the answer stream and reports the phase to the UI', async () => {
    const scenario = await setup('summary')
    const registry = createLocalRequestRegistry()
    const handle = registry.acquire(scenario.request.sessionId, scenario.request.requestId).handle
    const body = await createUIMessageStreamResponse({ stream: createLocalChatStream({
      request: scenario.request, assistantMessageId: scenario.reservation.assistantMessageId,
      handle, repository: scenario.repository, client: scenario.client,
    }) }).text()
    expect(body).toContain('"phase":"compacting"')
    expect(scenario.client.streamChat).toHaveBeenCalledTimes(2)
    expect(vi.mocked(scenario.client.streamChat).mock.calls[1]![0].messages[1]?.content).toContain('Сводка старой истории')
    expect(scenario.repository.getSession(scenario.request.sessionId)?.lastRequest?.status).toBe('completed')
  })
})
