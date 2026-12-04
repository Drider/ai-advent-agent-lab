import { describe, expect, it } from 'vitest'
import { assessEvidence, resolveAnswerGroups } from '../server/rag/benchmark'

describe('RAG benchmark evidence', () => {
  it('uses the same source spans for different chunkings and counts only unrelated chunks as noise', () => {
    const groups = resolveAnswerGroups([{ source: 'doc', quotes: ['answer spans both'] }], new Map([['doc', 'before answer spans both after']]))
    const fixed = new Map([
      ['a', { chunkId: 'a', source: 'doc', start: 0, end: 15 }],
      ['b', { chunkId: 'b', source: 'doc', start: 15, end: 30 }],
      ['noise', { chunkId: 'noise', source: 'other', start: 0, end: 20 }],
    ])
    expect(assessEvidence(['a', 'noise'], fixed, groups)).toEqual({ firstRelevantRank: 1, fullyCovered: false, relatedCount: 1, noiseCount: 1, noiseChars: 20, totalChars: 35 })
    expect(assessEvidence(['noise', 'a', 'b'], fixed, groups)).toEqual({ firstRelevantRank: 2, fullyCovered: true, relatedCount: 2, noiseCount: 1, noiseChars: 20, totalChars: 50 })
    const structure = new Map([['whole', { chunkId: 'whole', source: 'doc', start: 0, end: 30 }]])
    expect(assessEvidence(['whole'], structure, groups).fullyCovered).toBe(true)
  })

  it('accepts either source with a complete answer and rejects ambiguous quotes', () => {
    const documents = new Map([['docs', 'answer in docs'], ['code', 'answer in code']])
    const groups = resolveAnswerGroups([{ source: 'docs', quotes: ['answer in docs'] }, { source: 'code', quotes: ['answer in code'] }], documents)
    const chunks = new Map([['code', { chunkId: 'code', source: 'code', start: 0, end: 14 }]])
    expect(assessEvidence(['code'], chunks, groups).fullyCovered).toBe(true)
    expect(() => resolveAnswerGroups([{ source: 'docs', quotes: ['answer'] }], new Map([['docs', 'answer answer']]))).toThrow('exactly once')
  })
})
