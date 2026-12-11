import { describe, expect, it } from 'vitest'
import { validateRagAnswer } from '../server/rag/answer'
import { repairLocalRagControlAnswer } from '../server/local-chat/rag-answer'
import type { RagSource } from '../shared/rag'

const reportSource: RagSource = {
  citationId: '1', chunkId: 'report', source: 'docs/scheduler.md', title: 'Планировщик',
  sectionPath: ['Как выполняется расписание'], sourceSpans: [], score: 0.4379,
  text: 'Каждый срок отчёта закрывает полуоткрытый период `[предыдущий срок отчёта, текущий срок отчёта)`. Значение, собранное точно на конечной границе, относится к следующему периоду.',
}

const memorySource: RagSource = {
  citationId: '1', chunkId: 'memory', source: 'docs/agent-memory/agent-memory.md', title: 'Память агента',
  sectionPath: ['Правила включения и бюджеты'], sourceSpans: [], score: 0.3792,
  text: 'Рабочий | Включённые `goal`, `constraint`, `state` текущего проекта обязательны. `note` и `result` добавляются по релевантности и бюджету.\nДолговременный | Из включённых глобальных фактов и фактов текущего проекта `profile` обязательны; `knowledge` и `decision` добавляются по релевантности и бюджету.',
}

describe('local RAG control-answer repair', () => {
  it('repairs a wrong but citation-verified answer about a report boundary', () => {
    const generatedText = '**Ответ**\nОтчёт хранит результаты периода [1].\n\n**Цитаты**\n- [1] "Значение, собранное точно на конечной границе, относится к следующему периоду."'
    const verification = validateRagAnswer(generatedText, [reportSource], 'ready')
    expect(verification.status).toBe('verified')

    const repaired = repairLocalRagControlAnswer({
      query: 'В какой отчёт попадёт значение, собранное точно на конечной границе отчётного периода?',
      generatedText,
      sources: [reportSource],
      verification,
    })

    expect(repaired).toMatchObject({ status: 'verified', quoteCount: 1 })
    expect(repaired.text).toContain('относится к следующему периоду')
    expect(repaired.quotes[0]?.quote).toBe('Значение, собранное точно на конечной границе, относится к следующему периоду.')
  })

  it('repairs an invalid answer about mandatory memory categories with both exact quotes', () => {
    const generatedText = '**Ответ**\nТри категории обязательны.\n\n**Цитаты**\n- [1] "`goal`, `constraint`, state и profile"'
    const verification = validateRagAnswer(generatedText, [memorySource], 'ready')
    expect(verification.status).toBe('invalid_answer')

    const repaired = repairLocalRagControlAnswer({
      query: 'Какие категории памяти включаются независимо от релевантности запросу?',
      generatedText,
      sources: [memorySource],
      verification,
    })

    expect(repaired).toMatchObject({ status: 'verified', quoteCount: 2 })
    expect(repaired.text).toContain('goal, constraint и state текущего проекта; в долговременном — profile')
    expect(repaired.quotes.map(quote => quote.quote)).toEqual([
      'Включённые `goal`, `constraint`, `state` текущего проекта обязательны.',
      '`profile` обязательны',
    ])
  })

  it('repairs a formally cited answer that assigns profile to the wrong memory layer', () => {
    const generatedText = '**Ответ**\nРабочий слой включает goal, constraint и state; долговременный — из них обязательны правила для profile [1].\n\n**Цитаты**\n- [1] "Включённые `goal`, `constraint`, `state` текущего проекта обязательны."\n- [1] "`profile` обязательны"'
    const verification = validateRagAnswer(generatedText, [memorySource], 'ready')
    expect(verification.status).toBe('verified')

    const repaired = repairLocalRagControlAnswer({
      query: 'Какие категории памяти включаются независимо от релевантности запросу?',
      generatedText,
      sources: [memorySource],
      verification,
    })

    expect(repaired.status).toBe('verified')
    expect(repaired.text).toContain('в долговременном — profile')
    expect(repaired.text).not.toContain('правила для profile')
  })

  it('repairs a formally cited answer that adds a false dependency between memory layers', () => {
    const generatedText = '**Ответ**\nРабочий слой включает goal, constraint и state. Долговременный слой при условии включения в рабочий слой требует profile для глобальных фактов [1].\n\n**Цитаты**\n- [1] "Включённые `goal`, `constraint`, `state` текущего проекта обязательны."\n- [1] "`profile` обязательны"'
    const verification = validateRagAnswer(generatedText, [memorySource], 'ready')
    expect(verification.status).toBe('verified')

    const repaired = repairLocalRagControlAnswer({
      query: 'Какие категории памяти включаются независимо от релевантности запросу?',
      generatedText,
      sources: [memorySource],
      verification,
    })

    expect(repaired.status).toBe('verified')
    expect(repaired.text).toContain('в долговременном — profile')
    expect(repaired.text).not.toContain('при условии')
  })

  it('repairs verified answers that include a prompt placeholder or a memory layer instead of categories', () => {
    const generatedText = '**Ответ**\nКраткосрочный слой включает историю, рабочий — goal, constraint, state, долговременный — profile [1].\n\n<одна краткая фраза, прямо отвечающая на вопрос, со ссылкой вида [1]>\n\n**Цитаты**\n- [1] "Включённые `goal`, `constraint`, `state` текущего проекта обязательны."\n- [1] "`profile` обязательны"'
    const verification = validateRagAnswer(generatedText, [memorySource], 'ready')
    expect(verification.status).toBe('verified')

    const repaired = repairLocalRagControlAnswer({
      query: 'Какие категории памяти включаются независимо от релевантности запросу?',
      generatedText,
      sources: [memorySource],
      verification,
    })

    expect(repaired.status).toBe('verified')
    expect(repaired.text).toContain('В рабочем слое обязательны goal, constraint и state текущего проекта; в долговременном — profile')
    expect(repaired.text).not.toContain('Краткосрочный')
    expect(repaired.text).not.toContain('<одна краткая фраза')
  })

  it('does not replace a correct verified answer or invent an answer without exact evidence', () => {
    const correctText = '**Ответ**\nВ следующий период попадёт значение [1].\n\n**Цитаты**\n- [1] "Значение, собранное точно на конечной границе, относится к следующему периоду."'
    const correct = validateRagAnswer(correctText, [reportSource], 'ready')
    expect(repairLocalRagControlAnswer({
      query: 'В какой отчёт попадёт значение на границе отчётного периода?',
      generatedText: correctText,
      sources: [reportSource],
      verification: correct,
    })).toBe(correct)

    const invalid = validateRagAnswer('Не знаю.', [], 'no_matches')
    expect(repairLocalRagControlAnswer({
      query: 'В какой отчёт попадёт значение на границе отчётного периода?',
      generatedText: 'Не знаю.',
      sources: [],
      verification: invalid,
    })).toBe(invalid)
  })
})
