import { mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUIMessageStreamResponse } from 'ai'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { openLocalChatDatabase } from '../server/local-chat/db'
import { createOllamaClient } from '../server/local-chat/ollama-client'
import { createLocalChatRepository } from '../server/local-chat/repository'
import { createLocalRequestRegistry } from '../server/local-chat/request-registry'
import { createLocalChatStream } from '../server/local-chat/service'
import type { LocalChatSendRequest } from '../shared/local-chat'

const temporaryDirectories: string[] = []
const databases: Database.Database[] = []

async function createDatabasePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'local-chat-failures-'))
  temporaryDirectories.push(directory)
  return join(directory, 'local-chat.sqlite')
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function createOllamaFetch(mode: 'missing-model' | 'out-of-memory' | 'error-after-delta'): typeof fetch {
  const encoder = new TextEncoder()

  return async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/tags') {
      if (mode === 'missing-model') return jsonResponse({ models: [] })
      return jsonResponse({ models: [{ name: 'qwen3.5:4b', size: 1, capabilities: ['completion'] }] })
    }
    if (url.pathname === '/api/show') {
      return jsonResponse({ capabilities: ['completion'], model_info: {} })
    }
    if (url.pathname === '/api/chat') {
      const requestBody = JSON.parse(String(init?.body)) as { stream?: boolean }
      if (!requestBody.stream && mode === 'out-of-memory') {
        return jsonResponse({ error: 'model requires more system memory (9 GiB) than is available (4 GiB)' }, 500)
      }
      if (!requestBody.stream) return jsonResponse({ done: true })

      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ message: { role: 'assistant', content: 'Частичный ответ' } })}\n`))
          if (mode === 'error-after-delta') {
            controller.enqueue(encoder.encode(`${JSON.stringify({ error: 'runner crashed during generation' })}\n`))
          } else {
            controller.enqueue(encoder.encode(`${JSON.stringify({ done: true, prompt_eval_count: 7 })}\n`))
          }
          controller.close()
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } })
    }
    return jsonResponse({ error: 'unexpected request' }, 404)
  }
}

async function createFailureResponse(mode: 'missing-model' | 'out-of-memory' | 'error-after-delta'): Promise<{
  db: Database.Database
  request: LocalChatSendRequest
  repository: ReturnType<typeof createLocalChatRepository>
  response: Response
  registry: ReturnType<typeof createLocalRequestRegistry>
}> {
  const db = openLocalChatDatabase(await createDatabasePath())
  databases.push(db)
  const repository = createLocalChatRepository(db)
  const session = repository.createSession({ modelId: 'qwen3.5:4b' })
  const request: LocalChatSendRequest = {
    sessionId: session.id,
    requestId: randomUUID(),
    modelId: 'qwen3.5:4b',
    message: { id: randomUUID(), text: 'Расскажи короткую историю.' },
  }
  const reservation = repository.beginRequest(request)
  const registry = createLocalRequestRegistry()
  const handle = registry.acquire(request.sessionId, request.requestId).handle
  const stream = createLocalChatStream({
    request,
    assistantMessageId: reservation.assistantMessageId,
    handle,
    repository,
    client: createOllamaClient({ baseURL: 'http://127.0.0.1:11434', fetch: createOllamaFetch(mode) }),
  })

  return { db, request, repository, response: createUIMessageStreamResponse({ stream }), registry }
}

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('local Ollama failure reporting', () => {
  it('reports an uninstalled model and closes the failed request', async () => {
    const scenario = await createFailureResponse('missing-model')
    const body = await scenario.response.text()

    expect(body).toContain('Эта модель не установлена в Ollama')
    expect(body).toContain('MODEL_NOT_FOUND')
    expect(scenario.repository.getSession(scenario.request.sessionId)?.lastRequest).toMatchObject({
      status: 'failed',
      error: { code: 'MODEL_NOT_FOUND' },
    })
    expect(scenario.registry.isActive(scenario.request.sessionId, scenario.request.requestId)).toBe(false)
  })

  it('reports insufficient memory when Ollama cannot load the model', async () => {
    const scenario = await createFailureResponse('out-of-memory')
    const body = await scenario.response.text()

    expect(body).toContain('Для загрузки модели не хватило памяти')
    expect(body).toContain('MODEL_OUT_OF_MEMORY')
    expect(scenario.repository.getSession(scenario.request.sessionId)?.lastRequest).toMatchObject({
      status: 'failed',
      error: { code: 'MODEL_OUT_OF_MEMORY' },
    })
    expect(scenario.registry.isActive(scenario.request.sessionId, scenario.request.requestId)).toBe(false)
  })

  it('keeps streamed text and reports a generation failure instead of hanging', async () => {
    const scenario = await createFailureResponse('error-after-delta')
    const body = await scenario.response.text()
    const detail = scenario.repository.getSession(scenario.request.sessionId)

    expect(body).toContain('Частичный ответ')
    expect(body).toContain('Ollama остановила генерацию с ошибкой')
    expect(body).toContain('GENERATION_FAILED')
    expect(detail?.lastRequest).toMatchObject({ status: 'failed', error: { code: 'GENERATION_FAILED' } })
    expect(detail?.messages.at(-1)).toMatchObject({ text: 'Частичный ответ', status: 'partial' })
    expect(scenario.registry.isActive(scenario.request.sessionId, scenario.request.requestId)).toBe(false)
  })
})
