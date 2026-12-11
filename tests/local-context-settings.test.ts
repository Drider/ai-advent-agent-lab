import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { openLocalChatDatabase } from '../server/local-chat/db'
import { createLocalChatRepository } from '../server/local-chat/repository'
import { DEFAULT_CONTEXT_STRATEGY_SETTINGS } from '../shared/chat'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'local-context-settings-'))
  const path = join(directory, 'chat.sqlite')
  let db: Database.Database = openLocalChatDatabase(path)
  cleanups.push(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  return {
    repository: createLocalChatRepository(db),
    reopen() { db.close(); db = openLocalChatDatabase(path); return createLocalChatRepository(db) },
  }
}

describe('local context strategy persistence', () => {
  it('uses the cloud defaults and persists settings independently per session', async () => {
    const scenario = await setup()
    const first = scenario.repository.createSession({ modelId: 'local' })
    const second = scenario.repository.createSession({ modelId: 'local' })
    expect(first.contextStrategy).toEqual(DEFAULT_CONTEXT_STRATEGY_SETTINGS)
    const settings = { strategy: 'sliding_window' as const, windowSize: 5, messageThreshold: 24 }
    scenario.repository.updateContextStrategy(first.id, settings)
    const restored = scenario.reopen()
    expect(restored.getSession(first.id)?.session.contextStrategy).toEqual(settings)
    expect(restored.getSession(second.id)?.session.contextStrategy).toEqual(DEFAULT_CONTEXT_STRATEGY_SETTINGS)
  })

  it('rejects invalid settings, missing sessions and updates during generation', async () => {
    const { repository } = await setup()
    const session = repository.createSession({ modelId: 'local' })
    expect(() => repository.updateContextStrategy(session.id, { ...DEFAULT_CONTEXT_STRATEGY_SETTINGS, windowSize: 0 })).toThrow()
    expect(() => repository.updateContextStrategy('missing', DEFAULT_CONTEXT_STRATEGY_SETTINGS)).toThrow(/not found/)
    repository.beginRequest({ sessionId: session.id, requestId: randomUUID(), modelId: 'local', message: { id: randomUUID(), text: 'Привет' } })
    expect(() => repository.updateContextStrategy(session.id, DEFAULT_CONTEXT_STRATEGY_SETTINGS)).toThrow(/during a request/)
  })
})
