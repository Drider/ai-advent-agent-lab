import { describe, expect, it } from 'vitest'
import { buildAnchoredLexicalQuery, buildLexicalQuery, containsAnchor, exactAnchors, fuseCandidates, filterCandidates } from '../server/rag/hybrid'

const chunk = (id: string, text: string) => ({ chunkId: id, contentHash: id, text })

describe('hybrid retrieval', () => {
  it('fuses ranks from both channels and filters by similarity', () => {
    const a = chunk('a', 'general cron documentation')
    const b = chunk('b', 'cron must contain five fields')
    const ranked = fuseCandidates(
      [{ chunk: a, score: 0.9 }, { chunk: b, score: 0.8 }],
      [{ chunk: b, bm25Score: -4 }],
      40,
    )
    expect(ranked[0]?.chunk.chunkId).toBe('b')
    expect(filterCandidates(ranked, 0.35, 5).map(item => item.chunk.chunkId)).toEqual(['b', 'a'])
  })

  it('quotes user tokens so FTS operators are treated as words', () => {
    expect(buildLexicalQuery('sumUsage OR 1.0.0')).toBe('"sumUsage" OR "OR" OR "1" OR "0" OR "0"')
  })

  it('uses exact phrases as lexical alternatives', () => {
    expect(buildAnchoredLexicalQuery(['cron must contain five fields', 'sumUsage'])).toBe('"cron must contain five fields" OR "sumUsage"')
  })

  it('recognizes a hyphenated service name as an exact identifier', () => {
    expect(exactAnchors('Какая версия объявлена у composition-mcp?')).toEqual(['composition-mcp'])
  })

  it('bounds a long lexical query', () => {
    expect(buildLexicalQuery('word '.repeat(1000))?.split(' OR ')).toHaveLength(32)
  })

  it('does not use a technical identifier as a hard retrieval gate', () => {
    const ranked = fuseCandidates([{ chunk: chunk('x', 'TOO_LARGE_EXTRA'), score: 0.9 }], [], 40)
    expect(containsAnchor('TOO_LARGE_EXTRA', 'TOO_LARGE')).toBe(false)
    expect(filterCandidates(ranked, 0.35, 5).map(item => item.chunk.chunkId)).toEqual(['x'])
  })

  it('does not treat a longer version as the requested version', () => {
    const ranked = fuseCandidates([{ chunk: chunk('x', 'version 1.0.0.1'), score: 0.9 }], [], 40)
    expect(containsAnchor('version 1.0.0.1', '1.0.0')).toBe(false)
    expect(filterCandidates(ranked, 0.35, 5).map(item => item.chunk.chunkId)).toEqual(['x'])
  })

  it('accepts a version followed by sentence punctuation', () => {
    expect(containsAnchor('Current version is 1.0.0.', '1.0.0')).toBe(true)
  })
})
