import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveLocalChatConfig, resolveLocalRagConfig } from '../server/local-chat/config'
import { prepareLocalRagContext } from '../server/local-chat/rag'
import { createRagFixture, fixtureProfile } from './rag-fixture'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

async function setup(options: { vector?: number[]; remote?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'local-rag-preparation-'))
  directories.push(directory)
  const path = join(directory, 'index.sqlite')
  createRagFixture(path)
  const config = resolveLocalRagConfig({ localRagDatabasePath: path, localRagEmbeddingModel: 'fixture-embedding' }, resolveLocalChatConfig({}))
  const db = new Database(path)
  const profile = { ...fixtureProfile, endpoint: config.embedding.endpoint }
  db.prepare('UPDATE index_builds SET profile_json = ?').run(JSON.stringify(profile))
  db.prepare('UPDATE embeddings SET endpoint = ?').run(profile.endpoint)
  db.close()
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const pathname = new URL(String(url)).pathname
    expect(init?.redirect).toBe('error')
    if (pathname === '/api/tags') return Response.json({ models: [{ name: 'fixture-embedding', size: 1 }] })
    if (pathname === '/api/show') return Response.json({ capabilities: ['embedding'], ...(options.remote ? { remote_host: 'https://remote.example' } : {}) })
    if (pathname === '/v1/embeddings') {
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer ollama' })
      return Response.json({ data: [{ index: 0, embedding: options.vector ?? [1, 0] }] })
    }
    throw new Error(`Unexpected request: ${pathname}`)
  })
  const input = { config, fetch: fetcher, query: 'sumUsage', contextTokens: 8192, maxOutputTokens: 1024, signal: new AbortController().signal }
  return { input, fetcher }
}

describe('local RAG preparation', () => {
  it('uses the installed embedding model and returns only the supplied prompt sources', async () => {
    const { input, fetcher } = await setup()
    const result = await prepareLocalRagContext(input)
    expect(result.context.sources[0]?.chunkId).toBe('usage-chunk')
    expect(result.metadata.sources).toEqual(result.context.sources)
    expect(result.metadata.rewriteApplied).toBe(false)
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual(['127.0.0.1', '127.0.0.1', '127.0.0.1'])
  })

  it('keeps an empty search distinct from a context budget error', async () => {
    const { input } = await setup({ vector: [-1, 0] })
    expect((await prepareLocalRagContext(input)).metadata).toMatchObject({ status: 'no_matches', sources: [] })
    expect((await prepareLocalRagContext({ ...input, contextTokens: 1024, maxOutputTokens: 1023 })).metadata)
      .toMatchObject({ status: 'no_matches', sources: [] })
    const matching = await setup()
    await expect(prepareLocalRagContext({ ...matching.input, contextTokens: 1024, maxOutputTokens: 1000 }))
      .rejects.toMatchObject({ code: 'CONTEXT_LIMIT' })
  })

  it('rejects cloud-backed models before sending a question for embedding', async () => {
    const { input, fetcher } = await setup({ remote: true })
    await expect(prepareLocalRagContext(input)).rejects.toMatchObject({ code: 'MODEL_NOT_LOCAL' })
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/api/tags', '/api/show'])
  })
})
