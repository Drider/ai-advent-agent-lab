import { MockLanguageModelV3 } from 'ai/test'
import { expect, it } from 'vitest'
import { rewriteRagQuery } from '../server/rag/query-rewrite'

const model = (text: string) => new MockLanguageModelV3({ doGenerate: [{ content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 4, text: 4, reasoning: undefined } }, warnings: [] }] })

it('uses a concise rewrite when exact identifiers remain', async () => {
  const result = await rewriteRagQuery({ query: 'Please explain `sumUsage` when inputTokens is missing', model: model('sumUsage inputTokens missing') })
  expect(result.searchQuery).toBe('sumUsage inputTokens missing')
  expect(result.applied).toBe(true)
})

it('falls back to the original question when an identifier changes', async () => {
  const query = 'What does `sumUsage` return?'
  expect((await rewriteRagQuery({ query, model: model('sumTokens return value') })).searchQuery).toBe(query)
})

it('does not accept a rewrite that extends a version number', async () => {
  const query = 'What changed in version 1.0.0?'
  expect((await rewriteRagQuery({ query, model: model('version 1.0.0.1 changes') })).searchQuery).toBe(query)
})

it('falls back promptly when a model ignores the timeout signal', async () => {
  const slow = new MockLanguageModelV3({ doGenerate: () => new Promise(() => {}) })
  const result = await rewriteRagQuery({ query: 'question', model: slow, timeoutMs: 10 })
  expect(result).toMatchObject({ searchQuery: 'question', fallbackReason: 'timeout' })
})
