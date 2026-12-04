import { describe, expect, it } from 'vitest'
import { buildAnchoredLexicalQuery, buildLexicalQuery, containsAnchor, exactAnchors, fuseCandidates, filterCandidates } from '../server/rag/hybrid'

const chunk = (id: string, text: string) => ({ chunkId: id, contentHash: id, text })

describe('hybrid retrieval', () => {
  it('fuses ranks from both channels and keeps lexical exact hits below the cosine threshold', () => {
    const a = chunk('a', 'general cron documentation')
    const b = chunk('b', 'cron must contain five fields')
    const ranked = fuseCandidates(
      [{ chunk: a, score: 0.9 }, { chunk: b, score: 0.1 }],
      [{ chunk: b, bm25Score: -4 }],
      40,
    )
    expect(ranked[0]?.chunk.chunkId).toBe('b')
    expect(filterCandidates(ranked, 0.35, exactAnchors('Where is "cron must contain five fields"?'), 5)
      .map(item => item.chunk.chunkId)).toEqual(['b'])
  })

  it('quotes user tokens so FTS operators are treated as words', () => {
    expect(buildLexicalQuery('sumUsage OR 1.0.0')).toBe('"sumUsage" OR "OR" OR "1" OR "0" OR "0"')
  })

  it('uses a phrase for a quoted error and requires every exact anchor', () => {
    expect(buildAnchoredLexicalQuery(['cron must contain five fields', 'sumUsage'])).toBe('"cron must contain five fields" AND "sumUsage"')
  })

  it('recognizes a hyphenated service name as an exact identifier', () => {
    expect(exactAnchors('Какая версия объявлена у composition-mcp?')).toEqual(['composition-mcp'])
  })

  it('bounds a long lexical query', () => {
    expect(buildLexicalQuery('word '.repeat(1000))?.split(' OR ')).toHaveLength(32)
  })

  it('rejects a near miss for a technical identifier', () => {
    const ranked = fuseCandidates([{ chunk: chunk('x', 'TOO_LARGE_EXTRA'), score: 0.9 }], [], 40)
    expect(filterCandidates(ranked, 0.35, exactAnchors('What causes `TOO_LARGE`?'), 5)).toEqual([])
  })

  it('does not treat a longer version as the requested version', () => {
    const ranked = fuseCandidates([{ chunk: chunk('x', 'version 1.0.0.1'), score: 0.9 }], [], 40)
    expect(filterCandidates(ranked, 0.35, exactAnchors('version 1.0.0?'), 5)).toEqual([])
  })

  it('accepts a version followed by sentence punctuation', () => {
    expect(containsAnchor('Current version is 1.0.0.', '1.0.0')).toBe(true)
  })
})
