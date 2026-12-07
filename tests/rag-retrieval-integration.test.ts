import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MockLanguageModelV3 } from 'ai/test'
import { resolveRagConfig } from '../server/rag/config'
import { retrieveRagContext } from '../server/rag/retrieval'
import { createRagFixture, fixtureProfile } from './rag-fixture'

let temporary: string | undefined
afterEach(async () => { vi.unstubAllGlobals(); if (temporary) await rm(temporary, { recursive: true, force: true }) })

it('combines lexical and vector candidates and keeps an exact error', async () => {
  temporary = await mkdtemp(join(tmpdir(), 'rag-retrieve-'))
  const path = join(temporary, 'index.sqlite')
  createRagFixture(path)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.8, 0.6] }] }), { status: 200 })))
  const result = await retrieveRagContext({
    query: 'Where is "cron must contain five fields"?',
    config: resolveRagConfig({ ragDatabasePath: path, ragEmbeddingBaseUrl: fixtureProfile.endpoint, ragEmbeddingModel: fixtureProfile.model, ragEmbeddingApiKey: 'test' }),
  })
  expect(result.queryVersion).toBe('hybrid-v2')
  expect(result.rankedChunks.some(item => item.chunk.text.includes('cron must contain five fields'))).toBe(true)
  expect(result.rankedChunks.find(item => item.chunk.text.includes('cron must contain five fields'))?.retrieval?.channels).toContain('lexical')
  expect(result.candidateCounts?.lexical).toBeGreaterThan(0)
})

it('embeds the rewritten query while preserving the original question', async () => {
  temporary = await mkdtemp(join(tmpdir(), 'rag-rewrite-search-'))
  const path = join(temporary, 'index.sqlite')
  createRagFixture(path)
  const vector = [1, 0]
  const inputs: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    inputs.push(JSON.parse(String(init.body)).input[0])
    return new Response(JSON.stringify({ data: [{ index: 0, embedding: vector }] }), { status: 200 })
  }))
  const model = new MockLanguageModelV3({ doGenerate: [{ content: [{ type: 'text', text: 'sumUsage inputTokens missing' }], finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 4, text: 4, reasoning: undefined } }, warnings: [] }] })
  const original = 'Please explain `sumUsage` when inputTokens is missing'
  const result = await retrieveRagContext({ query: original, config: resolveRagConfig({ ragDatabasePath: path, ragEmbeddingBaseUrl: fixtureProfile.endpoint, ragEmbeddingModel: fixtureProfile.model, ragEmbeddingApiKey: 'test' }), rewriteModel: model })
  expect(result.query).toBe(original)
  expect(result.searchQuery).toBe('sumUsage inputTokens missing')
  expect(inputs).toEqual(['sumUsage inputTokens missing', original])
})

it('allows a vector-only baseline without the similarity filter', async () => {
  temporary = await mkdtemp(join(tmpdir(), 'rag-vector-baseline-'))
  const path = join(temporary, 'index.sqlite')
  createRagFixture(path)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), { status: 200 })))
  const config = resolveRagConfig({ ragDatabasePath: path, ragEmbeddingBaseUrl: fixtureProfile.endpoint, ragEmbeddingModel: fixtureProfile.model, ragEmbeddingApiKey: 'test', ragFinalTopK: '2', ragMinSimilarity: '0.5' })
  const raw = await retrieveRagContext({ query: 'example', config, strategy: 'vector', applyFilter: false })
  const filtered = await retrieveRagContext({ query: 'example', config, strategy: 'vector' })
  expect(raw.rankedChunks.map(row => row.chunk.chunkId)).toEqual(['usage-chunk', 'error-chunk'])
  expect(filtered.rankedChunks.map(row => row.chunk.chunkId)).toEqual(['usage-chunk'])
})

it('reuses matching precomputed embeddings for both independent searches', async () => {
  temporary = await mkdtemp(join(tmpdir(), 'rag-precomputed-'))
  const path = join(temporary, 'index.sqlite')
  createRagFixture(path)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const config = resolveRagConfig({ ragDatabasePath: path, ragEmbeddingBaseUrl: fixtureProfile.endpoint, ragEmbeddingModel: fixtureProfile.model, ragEmbeddingApiKey: 'test' })
  const result = await retrieveRagContext({ query: 'original', config, strategy: 'vector', searchQueryOverride: 'rewritten', precomputedEmbedding: { query: 'rewritten', vector: [1, 0] }, fallbackEmbedding: { query: 'original', vector: [0, 1] } })
  expect(result.searchQuery).toBe('rewritten')
  expect(result.rankedChunks[0]?.chunk.chunkId).toBe('usage-chunk')
  expect(result.comparison?.status).toBe('ready')
  expect(result.comparison?.before?.rankedChunks[0]?.chunk.chunkId).toBe('error-chunk')
  expect(fetch).not.toHaveBeenCalled()
  await expect(retrieveRagContext({ query: 'original', config, strategy: 'vector', precomputedEmbedding: { query: 'different', vector: [1, 0] } })).rejects.toThrow('does not match')
})

it('filters hybrid results using the restored query instead of the original embedding', async () => {
  temporary = await mkdtemp(join(tmpdir(), 'rag-contextual-scores-'))
  const path = join(temporary, 'index.sqlite')
  createRagFixture(path)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const config = resolveRagConfig({ ragDatabasePath: path, ragEmbeddingBaseUrl: fixtureProfile.endpoint, ragEmbeddingModel: fixtureProfile.model, ragEmbeddingApiKey: 'test', ragMinSimilarity: '0.55' })
  const result = await retrieveRagContext({
    query: 'How does it work?',
    config,
    searchQueryOverride: 'sumUsage inputTokens missing',
    precomputedEmbedding: { query: 'sumUsage inputTokens missing', vector: [1, 0] },
    fallbackEmbedding: { query: 'How does it work?', vector: [0, 1] },
  })
  expect(result.rankedChunks.map(row => row.chunk.chunkId)).toEqual(['usage-chunk'])
  expect(result.rankedChunks[0]?.score).toBe(1)
  expect(result.comparison?.before?.rankedChunks.map(row => row.chunk.chunkId)).toEqual(['error-chunk'])
  expect(fetch).not.toHaveBeenCalled()
})

it('does not spend a rewrite call when the index is missing', async () => {
  const generate = vi.fn(() => { throw new Error('unexpected rewrite') })
  const model = new MockLanguageModelV3({ doGenerate: generate })
  await expect(retrieveRagContext({ query: 'question', config: resolveRagConfig({ ragDatabasePath: '/private/tmp/no-such-rag-index.sqlite' }), rewriteModel: model })).rejects.toThrow('RAG database does not exist')
  expect(generate).not.toHaveBeenCalled()
})
