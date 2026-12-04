import { expect, it } from 'vitest'
import { assertEvaluationBuild, evaluationVariants, rankOfEvidence, noMatchesCorrect, resolveEvaluationChatConfig } from '../server/rag/evaluation'

it('finds evidence rank and returns null for a miss', () => {
  expect(rankOfEvidence(['a', 'b', 'c'], ['c'])).toBe(3)
  expect(rankOfEvidence(['a', 'b'], ['z'])).toBeNull()
})

it('rejects a changed build during a comparison', () => {
  expect(() => assertEvaluationBuild('build-a', 'build-b')).toThrow('different RAG build')
  expect(() => assertEvaluationBuild('build-a', 'build-a')).not.toThrow()
})

it('compares dense, raw hybrid, filtered hybrid and rewrite', () => {
  expect(evaluationVariants).toEqual(['dense', 'hybrid_unfiltered', 'hybrid', 'rewrite'])
})

it('scores a negative question by whether the final list is empty', () => {
  expect(noMatchesCorrect([], [])).toBe(true)
  expect(noMatchesCorrect([], ['irrelevant'])).toBe(false)
})

it('requires an explicit LLM endpoint and key before evaluation', () => {
  expect(() => resolveEvaluationChatConfig({ llmBaseUrl: '', llmApiKey: 'secret' })).toThrow('incomplete')
  expect(() => resolveEvaluationChatConfig({ llmBaseUrl: 'https://example.test/api/v1', llmApiKey: '' })).toThrow('incomplete')
})
