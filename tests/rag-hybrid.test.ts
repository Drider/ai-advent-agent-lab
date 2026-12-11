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

  it('rescues a strong lexical answer below the cosine threshold for the local retriever', () => {
    const cases = [
      {
        id: 'report-boundary',
        query: 'В какой отчёт попадёт значение, собранное точно на конечной границе отчётного периода?',
        text: 'Каждый срок отчёта закрывает полуоткрытый период. Значение, собранное точно на конечной границе, относится к следующему периоду.',
        score: 0.4379,
      },
      {
        id: 'required-memory-categories',
        query: 'Какие категории памяти включаются независимо от релевантности запросу?',
        text: 'Перед ходом агент создаёт неизменяемый снимок памяти по независимым правилам. Включённые goal, constraint, state текущего проекта обязательны. profile обязательны; knowledge и decision добавляются по релевантности и бюджету.',
        score: 0.3792,
      },
    ]

    for (const item of cases) {
      const source = chunk(item.id, item.text)
      const ranked = fuseCandidates([], [{ chunk: source, bm25Score: -10, score: item.score }], 40)

      expect(filterCandidates(ranked, 0.55, 5).map(candidate => candidate.chunk.chunkId)).toEqual([])
      const rescued = filterCandidates(ranked, 0.55, 5, { query: item.query, allowLexicalFallback: true })
      expect(rescued.map(candidate => candidate.chunk.chunkId)).toEqual([item.id])
      expect(rescued[0]?.acceptedBy).toBe('lexical')
    }
  })

  it('does not rescue topical lexical hits that lack enough answer terms', () => {
    const cases = [
      {
        query: 'Сколько дней хранится долговременная память до автоматического удаления?',
        candidate: chunk('memory-settings', 'Приложение не сохраняет факты автоматически. Выберите слой и область действия. Глобальная долговременная память доступна между проектами.'),
        score: 0.4124,
      },
      {
        query: 'Сколько повторных попыток делает безопасное продолжение хода, если неизвестен результат инструмента?',
        candidate: chunk('context-limit', 'Перед запуском агента сервер проверяет бюджет контекста и завершает ход с причиной context_limit. Внутри хода проверяется результат инструмента.'),
        score: 0.3916,
      },
    ]

    for (const item of cases) {
      const ranked = fuseCandidates([], [{ chunk: item.candidate, bm25Score: -10, score: item.score }], 40)
      expect(filterCandidates(ranked, 0.55, 5, { query: item.query, allowLexicalFallback: true })).toEqual([])
    }
  })

  it('accepts a version followed by sentence punctuation', () => {
    expect(containsAnchor('Current version is 1.0.0.', '1.0.0')).toBe(true)
  })
})
