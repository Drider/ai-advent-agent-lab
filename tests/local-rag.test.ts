import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveLocalChatConfig, resolveLocalRagConfig } from '../server/local-chat/config'
import { openLocalChatDatabase } from '../server/local-chat/db'
import { createLocalChatRepository } from '../server/local-chat/repository'
import type { RagMessageMetadata } from '../shared/rag'

const directories: string[] = []
const databases: Database.Database[] = []

async function databasePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'local-rag-'))
  directories.push(directory)
  return join(directory, 'chat.sqlite')
}

function open(path: string) {
  const db = openLocalChatDatabase(path)
  databases.push(db)
  return { db, repository: createLocalChatRepository(db) }
}

const rag: RagMessageMetadata = {
  mode: 'on', status: 'ready', buildId: 'local-build', durationMs: 12,
  sources: [{ citationId: '1', chunkId: 'chunk-1', source: 'docs/example.md', title: 'Документ',
    sectionPath: ['Правило'], sourceSpans: [{ start: 0, end: 35, lineStart: 1, lineEnd: 2 }],
    score: 0.8, text: 'Зависимости направлены внутрь.' }],
}

afterEach(async () => {
  for (const db of databases.splice(0)) if (db.open) db.close()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('local RAG persistence', () => {
  it('defaults to off and restores the mode and sources of a partial response', async () => {
    const path = await databasePath()
    const { db, repository } = open(path)
    const session = repository.createSession({ modelId: 'qwen3.5:4b' })
    expect(session.ragMode).toBe('off')
    repository.updateSessionRagMode(session.id, 'on')
    const input = { sessionId: session.id, requestId: randomUUID(), modelId: session.modelId,
      message: { id: randomUUID(), text: 'Как направлены зависимости?' } }
    repository.beginRequest(input)
    repository.saveRagMetadata(input.requestId, rag)
    repository.savePartial(input.requestId, 'Зависимости направлены внутрь [1].')
    repository.finishRequest({ requestId: input.requestId, text: 'Зависимости направлены внутрь [1].', status: 'stopped' })
    db.close()

    const restored = open(path).repository.getSession(session.id)
    expect(restored?.session.ragMode).toBe('on')
    expect(restored?.messages.at(-1)).toMatchObject({ status: 'partial', rag })
    expect(restored?.messages[0]?.rag).toBeUndefined()
  })

  it('prevents mode changes during a request and keeps model settings independent', async () => {
    const { repository } = open(await databasePath())
    const session = repository.createSession({ modelId: 'qwen3.5:4b' })
    repository.updateSessionRagMode(session.id, 'on')
    repository.updateSessionSettings({ id: session.id, contextTokens: 4096, maxOutputTokens: 512, thinkEnabled: false })
    expect(repository.getSession(session.id)?.session.ragMode).toBe('on')
    repository.beginRequest({ sessionId: session.id, requestId: randomUUID(), modelId: session.modelId,
      message: { id: randomUUID(), text: 'Вопрос' } })
    expect(() => repository.updateSessionRagMode(session.id, 'off')).toThrow(/during a request/)
  })

  it('commits verified presentation with its final response and rolls both back on failure', async () => {
    const { db, repository } = open(await databasePath())
    const session = repository.createSession({ modelId: 'qwen3.5:4b' })
    const input = { sessionId: session.id, requestId: randomUUID(), modelId: session.modelId,
      message: { id: randomUUID(), text: 'Вопрос' } }
    repository.beginRequest(input)
    repository.saveRagMetadata(input.requestId, rag)
    repository.savePartial(input.requestId, 'Часть ответа')
    const verified = { ...rag, verifiedText: '**Ответ**\nПолный ответ',
      answerCheck: { status: 'verified' as const, quoteCount: 1, notFoundQuoteCount: 0 } }
    db.exec(`CREATE TRIGGER fail_finish BEFORE UPDATE ON local_requests
      WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'finish failed'); END;`)
    expect(() => repository.finishRequest({ requestId: input.requestId, text: 'Полный ответ', status: 'completed', rag: verified })).toThrow('finish failed')
    expect(repository.getSession(session.id)?.messages.at(-1)).toMatchObject({ text: 'Часть ответа', rag })
    db.exec('DROP TRIGGER fail_finish')
    repository.finishRequest({ requestId: input.requestId, text: 'Полный ответ', status: 'completed', rag: verified })
    expect(repository.getSession(session.id)?.messages.at(-1)).toMatchObject({ text: 'Полный ответ', rag: verified })
  })

  it('upgrades a v3 database without losing its session', async () => {
    const path = await databasePath()
    const db = new Database(path)
    db.exec(`
      CREATE TABLE local_sessions (id TEXT PRIMARY KEY, title TEXT, model_id TEXT,
        context_tokens INTEGER, max_output_tokens INTEGER, think_enabled INTEGER, created_at TEXT, updated_at TEXT);
      CREATE TABLE local_messages (id TEXT, session_id TEXT, position INTEGER);
      CREATE TABLE local_requests (id TEXT, session_id TEXT, started_at TEXT);
      INSERT INTO local_sessions VALUES ('legacy', 'Старый диалог', 'qwen3.5:4b', 8192, 1024, 0, '2026-12-10', '2026-12-10');
      PRAGMA user_version = 3;
    `)
    db.close()
    const upgraded = open(path)
    expect(upgraded.db.pragma('user_version', { simple: true })).toBe(5)
    expect(upgraded.repository.getSession('legacy')?.session).toMatchObject({ title: 'Старый диалог', ragMode: 'off',
      contextStrategy: { strategy: 'summary', windowSize: 10, messageThreshold: 20 } })
  })
})

describe('local RAG configuration', () => {
  const localChat = resolveLocalChatConfig({})

  it('uses the local model and index without cloud keys or rewrite', () => {
    expect(resolveLocalRagConfig({}, localChat)).toMatchObject({
      embedding: { endpoint: 'http://127.0.0.1:11434/v1', model: 'qwen3-embedding:0.6b', apiKey: 'ollama' },
      search: { rewriteEnabled: false },
    })
    expect(resolveLocalRagConfig({}, localChat).databasePath).toMatch(/data\/rag-local\/index.sqlite$/)
  })

  it('accepts a numeric production runtime override for similarity', () => {
    expect(resolveLocalRagConfig({ localRagMinSimilarity: 0.85 }, localChat).search.minSimilarity).toBe(0.85)
  })

  it.each(['https://api.example.com/v1', 'http://localhost:11434/v1?redirect=x',
    'http://user:password@localhost:11434/v1', 'http://localhost:11434/other', 'http://localhost:11434/v1#x'])('rejects unsafe embedding endpoint %s', (endpoint) => {
    expect(() => resolveLocalRagConfig({ localRagEmbeddingBaseUrl: endpoint }, localChat)).toThrow(/loopback/)
  })
})
