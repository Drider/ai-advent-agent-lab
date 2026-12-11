import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { createApp, createRouter, toWebHandler } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openLocalChatDatabase } from '../server/local-chat/db'
import { createLocalChatRepository } from '../server/local-chat/repository'

const database = vi.hoisted((): { db?: Database.Database } => ({}))
vi.mock('../server/local-chat/db', async importOriginal => ({
  ...await importOriginal<typeof import('../server/local-chat/db')>(),
  getLocalChatDatabase: () => database.db,
}))
import updateStrategy from '../server/api/local/sessions/[id]/context-strategy.patch'

let directory: string
let repository: ReturnType<typeof createLocalChatRepository>
let sessionId: string
let send: (id: string, body: string) => Promise<Response>
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'local-context-api-'))
  database.db = openLocalChatDatabase(join(directory, 'chat.sqlite'))
  repository = createLocalChatRepository(database.db)
  sessionId = repository.createSession({ modelId: 'local' }).id
  vi.stubGlobal('useRuntimeConfig', () => ({}))
  const router = createRouter().patch('/sessions/:id/context-strategy', updateStrategy)
  const handler = toWebHandler(createApp().use(router.handler))
  send = (id, body) => handler(new Request(`http://local.test/sessions/${id}/context-strategy`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body,
  }))
})
afterEach(async () => {
  database.db?.close()
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true })
})
const settings = { strategy: 'sliding_window', windowSize: 4, messageThreshold: 20 }

describe('local context settings API', () => {
  it('saves valid settings and returns the updated local session', async () => {
    const response = await send(sessionId, JSON.stringify(settings))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ id: sessionId, contextStrategy: settings })
    expect(repository.getSession(sessionId)?.session.contextStrategy).toEqual(settings)
  })

  it.each([
    'null', '[]', '{', JSON.stringify({ ...settings, strategy: 'unknown' }),
    JSON.stringify({ ...settings, windowSize: 0 }), JSON.stringify({ ...settings, windowSize: 1.5 }),
    JSON.stringify({ ...settings, windowSize: 10001 }), JSON.stringify({ ...settings, messageThreshold: 11 }),
  ])('rejects invalid input %s without changing settings', async (body) => {
    const response = await send(sessionId, body)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(repository.getSession(sessionId)?.session.contextStrategy.strategy).toBe('summary')
  })

  it('rejects oversized bodies, unknown sessions and updates during generation', async () => {
    expect((await send(sessionId, ' '.repeat(1025))).status).toBe(413)
    expect((await send('missing', JSON.stringify(settings))).status).toBe(404)
    repository.beginRequest({ sessionId, requestId: randomUUID(), modelId: 'local', message: { id: randomUUID(), text: 'Привет' } })
    expect((await send(sessionId, JSON.stringify(settings))).status).toBe(409)
  })
})
