import { expect, it } from 'vitest'
import { resolveRagConfig } from '../server/rag/config'

it('resolves and validates top-K values and similarity threshold', () => {
  const config = resolveRagConfig({ ragVectorTopK: '12', ragLexicalTopK: '8', ragCandidateTopK: '20', ragFinalTopK: '4', ragMinSimilarity: '0.5', ragQueryRewriteEnabled: 'false' })
  expect(config.search).toEqual({ vectorTopK: 12, lexicalTopK: 8, candidateTopK: 20, finalTopK: 4, minSimilarity: 0.5, rewriteEnabled: false })
  expect(() => resolveRagConfig({ ragFinalTopK: '0' })).toThrow()
  expect(() => resolveRagConfig({ ragMinSimilarity: 'NaN' })).toThrow()
})
