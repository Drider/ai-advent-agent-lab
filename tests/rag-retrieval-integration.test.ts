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
  const vector = [1, 0]
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: vector }] }), { status: 200 })))
  const result = await retrieveRagContext({
    query: 'Where is "cron must contain five fields"?',
    config: resolveRagConfig({ ragDatabasePath: path, ragEmbeddingBaseUrl: fixtureProfile.endpoint, ragEmbeddingModel: fixtureProfile.model, ragEmbeddingApiKey: 'test' }),
  })
  expect(result.queryVersion).toBe('hybrid-v1')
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
  expect(inputs).toEqual(['sumUsage inputTokens missing'])
})

it('does not spend a rewrite call when the index is missing', async () => {
  const generate = vi.fn(() => { throw new Error('unexpected rewrite') })
  const model = new MockLanguageModelV3({ doGenerate: generate })
  await expect(retrieveRagContext({ query: 'question', config: resolveRagConfig({ ragDatabasePath: '/private/tmp/no-such-rag-index.sqlite' }), rewriteModel: model })).rejects.toThrow('RAG database does not exist')
  expect(generate).not.toHaveBeenCalled()
})
