import { describe, expect, it } from 'vitest'
import { validateRagAnswer, validateRagAnswerHybrid } from '../server/rag/answer'
import type { RagSource } from '../shared/rag'
import regressions from './fixtures/rag-answer-regressions.json'

const sources: RagSource[] = [{
  citationId: '1', chunkId: 'chunk-a', source: 'docs/guide.md', title: 'Guide',
  sectionPath: ['Setup'], sourceSpans: [], score: 0.9, text: 'Install the package with npm install example.',
}]

describe('RAG answer citations', () => {
  it('uses extracted quotes only when the parser cannot find evidence', async () => {
    const text = 'Установите пакет [1]. Доказательство: Install the package with npm install example. (источник [1])'
    const result = await validateRagAnswerHybrid(text, sources, 'ready', async () => JSON.stringify({
      answer: 'Установите пакет [1].',
      quotes: [{ citationId: '1', quote: 'Install the package with npm install example.' }],
    }))
    expect(result).toMatchObject({ status: 'verified', quoteCount: 1, notFoundQuoteCount: 0 })
    expect(result.quotes[0]?.quote).toBe(sources[0]!.text)
  })

  it('does not ask the extractor when code already verified the quote', async () => {
    let called = false
    const result = await validateRagAnswerHybrid('Установите пакет [1].\n\n- [1] "Install the package"', sources, 'ready', async () => {
      called = true
      return '{}'
    })
    expect(result.status).toBe('verified')
    expect(called).toBe(false)
  })

  it('rejects invented or modified extracted evidence', async () => {
    const text = 'Установите пакет [1]. Доказательство: Install the package with npm install example. (источник [1])'
    const result = await validateRagAnswerHybrid(text, sources, 'ready', async () => JSON.stringify({
      answer: 'Установите пакет [1].',
      quotes: [{ citationId: '1', quote: 'Install a different package.' }],
    }))
    expect(result).toMatchObject({ status: 'invalid_answer', reason: 'missing_evidence', text })
  })

  it('does not silently drop a claim from the answer during extraction', async () => {
    const text = 'Скачайте архив [1]. Установите пакет [1]. Доказательство: Install the package with npm install example. (источник [1])'
    const result = await validateRagAnswerHybrid(text, sources, 'ready', async () => JSON.stringify({
      answer: 'Установите пакет [1].',
      quotes: [{ citationId: '1', quote: sources[0]!.text }],
    }))
    expect(result).toMatchObject({ status: 'invalid_answer', reason: 'missing_evidence', text })
  })

  it('does not accept an extracted quote that exists in the answer but not the cited chunk', async () => {
    const text = 'Установите пакет [1]. Доказательство: Install another package. (источник [1])'
    const result = await validateRagAnswerHybrid(text, sources, 'ready', async () => JSON.stringify({
      answer: 'Установите пакет [1].',
      quotes: [{ citationId: '1', quote: 'Install another package.' }],
    }))
    expect(result).toMatchObject({ status: 'invalid_answer', reason: 'missing_evidence', text })
  })

  it('keeps the original diagnostic when extraction fails', async () => {
    const text = 'Установите пакет [1]. Доказательство: Install the package with npm install example. (источник [1])'
    const result = await validateRagAnswerHybrid(text, sources, 'ready', async () => { throw new Error('offline') })
    expect(result).toMatchObject({ status: 'invalid_answer', reason: 'missing_evidence', text })
  })

  it('resolves exact quoted evidence to server-owned source details', () => {
    expect(validateRagAnswer('ОТВЕТ:\nУстановите пакет командой [1].\n\nЦИТАТЫ:\n- [1] "Install the package with npm install example."', sources, 'ready')).toMatchObject({
      status: 'verified',
      text: expect.stringContaining('chunk_id: chunk-a'),
    })
  })

  it('accepts an answer on the same line as the answer label', () => {
    expect(validateRagAnswer('ОТВЕТ: Установите пакет командой [1].\n\nЦИТАТЫ:\n- [1] "Install the package with npm install example."', sources, 'ready')).toMatchObject({
      status: 'verified',
      quoteCount: 1,
      notFoundQuoteCount: 0,
    })
  })

  it('keeps multiple exact quotes from one chunk with one source entry', () => {
    const result = validateRagAnswer('ОТВЕТ:\nУстановите пакет командой [1].\n\nЦИТАТЫ:\n- [1] "Install the package"\n- [1] "npm install example."', sources, 'ready')

    expect(result.status).toBe('verified')
    expect(result.quoteCount).toBe(2)
    expect(result.quotes.map(item => item.quote)).toEqual(['Install the package', 'npm install example.'])
    expect(result.usedSources.map(source => source.chunkId)).toEqual(['chunk-a'])
    expect(result.text.match(/chunk_id: chunk-a/gu)).toHaveLength(1)
  })

  it('flags a fabricated quote even when another quote from the same chunk is exact', () => {
    expect(validateRagAnswer('ОТВЕТ:\nУстановите пакет командой [1].\n\nЦИТАТЫ:\n- [1] "Install the package"\n- [1] "Use a different package."', sources, 'ready')).toMatchObject({
      status: 'invalid_answer',
      usedSources: [],
      quoteCount: 2,
      notFoundQuoteCount: 1,
    })
  })

  it('flags a paraphrased quote while preserving the original answer', () => {
    const text = 'ОТВЕТ:\nУстановите пакет командой [1].\n\nЦИТАТЫ:\n- [1] "Run npm install example."'
    expect(validateRagAnswer(text, sources, 'ready')).toMatchObject({
      status: 'invalid_answer',
      quoteCount: 1,
      notFoundQuoteCount: 1,
      text,
    })
  })

  it('repairs a quote attributed to another chunk of the same document and updates answer citations', () => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b', text: 'Only the current conversation history.' }]
    const result = validateRagAnswer('История текущего диалога [1][2].\n\n**Цитаты**\n- [1] «Only the current conversation history.»', context, 'ready')

    expect(result).toMatchObject({ status: 'verified', quoteCount: 1, notFoundQuoteCount: 0 })
    expect(result.quotes).toMatchObject([{ citationId: '2', chunkId: 'chunk-b', quote: 'Only the current conversation history.' }])
    expect(result.usedSources.map(source => source.citationId)).toEqual(['2'])
    expect(result.text).toContain('История текущего диалога [2].')
    expect(result.text).not.toContain('[1]')
    expect(validateRagAnswer(result.text, context, 'ready').text).toBe(result.text)
  })

  it('does not guess between two chunks containing the same quote', () => {
    const context = [sources[0]!, ...['2', '3'].map(citationId => ({ ...sources[0]!, citationId, chunkId: `chunk-${citationId}`, text: 'Only the current conversation history.' }))]
    const text = 'История текущего диалога [1].\n\nЦИТАТЫ:\n- [1] «Only the current conversation history.»'
    expect(validateRagAnswer(text, context, 'ready')).toMatchObject({ status: 'invalid_answer', reason: 'quote_not_found', notFoundQuoteCount: 1, text })
  })

  it('keeps a correct citation even when another chunk contains the same quote', () => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b' }]
    const result = validateRagAnswer('Установите пакет [1].\n\nЦИТАТЫ:\n- [1] "Install the package"', context, 'ready')
    expect(result.status).toBe('verified')
    expect(result.quotes[0]?.citationId).toBe('1')
  })

  it.each([false, true])('does not reassign an identifier whose quotes belong to different chunks (reversed=%s)', (reversed) => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b', text: 'Only the current conversation history.' }]
    const quotes = ['- [1] "Install the package"', '- [1] "Only the current conversation history."']
    const text = `Установите пакет; используется история текущего диалога [1].\n\nЦИТАТЫ:\n${(reversed ? quotes.reverse() : quotes).join('\n')}`
    expect(validateRagAnswer(text, context, 'ready')).toMatchObject({ status: 'invalid_answer', reason: 'citation_mismatch', text })
  })

  it('does not reassign a quote to a different document', () => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b', source: 'docs/other.md', text: 'Only the current conversation history.' }]
    const text = 'История текущего диалога [1].\n\nЦИТАТЫ:\n- [1] "Only the current conversation history."'
    expect(validateRagAnswer(text, context, 'ready')).toMatchObject({ status: 'invalid_answer', reason: 'quote_not_found', notFoundQuoteCount: 1, text })
  })

  it('reassigns swapped identifiers in one pass', () => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b', text: 'Only the current conversation history.' }]
    const result = validateRagAnswer('Установка [2]. История [1].\n\nЦИТАТЫ:\n- [2] "Install the package"\n- [1] "Only the current conversation history."', context, 'ready')
    expect(result.status).toBe('verified')
    expect(result.text).toContain('Установка [1]. История [2].')
    expect(result.quotes.map(quote => quote.citationId)).toEqual(['1', '2'])
  })

  it.each(['`[1]`', '```text\n[1]\n```', '~~~text\n[1]\n~~~', '    [1]', '[1](https://example.com)'])('does not rewrite a literal identifier in %j', (literal) => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b', text: 'Only the current conversation history.' }]
    const text = `${literal}\n\nИстория текущего диалога [1].\n\nЦИТАТЫ:\n- [1] "Only the current conversation history."`
    expect(validateRagAnswer(text, context, 'ready')).toMatchObject({ status: 'invalid_answer', reason: 'citation_mismatch', text })
  })

  it('does not collapse repeated literal identifiers when repairing another citation', () => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b', text: 'Context strategies.' }, { ...sources[0]!, citationId: '3', chunkId: 'chunk-c', text: 'Only the current conversation history.' }]
    const result = validateRagAnswer('Пример `[1][1]`. Установка [1]. История [2][3].\n\nЦИТАТЫ:\n- [1] "Install the package"\n- [2] "Only the current conversation history."', context, 'ready')
    expect(result.status).toBe('verified')
    expect(result.text).toContain('Пример `[1][1]`. Установка [1]. История [3].')
  })

  it('returns an empty-source refusal when retrieval is below the threshold', () => {
    expect(validateRagAnswer('invented answer', [], 'no_matches')).toMatchObject({
      status: 'no_answer', usedSources: [], quotes: [], text: expect.stringContaining('**Источники:** нет'),
    })
  })

  it('adds an unambiguous citation when the only retrieved source supplies the exact quote', () => {
    const result = validateRagAnswer('ОТВЕТ:\nУстановите пакет.\n\nЦИТАТЫ:\n- [1] "Install the package with npm install example."', sources, 'ready')
    expect(result).toMatchObject({ status: 'verified', quoteCount: 1 })
    expect(result.text).toContain('Установите пакет. [1]')
  })

  it('keeps an uncited answer invalid when several sources could support it', () => {
    const context = [sources[0]!, { ...sources[0]!, citationId: '2', chunkId: 'chunk-b', text: 'Install the package.' }]
    expect(validateRagAnswer('ОТВЕТ:\nУстановите пакет.\n\nЦИТАТЫ:\n- [1] "Install the package with npm install example."', context, 'ready')).toMatchObject({ status: 'invalid_answer' })
  })

  it.each(regressions)('preserves the recorded correct answer: $name', ({ text, sources: evidence, quoteCount, answer }) => {
    const result = validateRagAnswer(text, evidence as RagSource[], 'ready')
    expect(result).toMatchObject({ status: 'verified', quoteCount, notFoundQuoteCount: 0 })
    expect(result.text).toContain(answer)
    expect(result.quotes).toHaveLength(quoteCount)
    expect(result.text).not.toContain('Не знаю')
  })

  it.each(['ЦИТАТЫ:', '**Цитаты**', '**Цитаты:**', '## Цитаты', '### Цитаты:', '__Цитаты__', 'Quotes:', ''])('accepts exact plain quotes under %j', (heading) => {
    const result = validateRagAnswer(`Установите пакет [1].\n\n${heading}\n- [1] Install the package with npm install example.`, sources, 'ready')
    expect(result).toMatchObject({ status: 'verified', quoteCount: 1, notFoundQuoteCount: 0 })
    expect(result.quotes[0]?.quote).toBe('Install the package with npm install example.')
  })

  it.each([
    '- [1] "Install the package with npm install example."',
    '- [1] «Install the package with npm install example.»',
    '- [1] “Install the package with npm install example.”',
    '> [1] Install the package with npm install example.',
    '> Install the package with npm install example. [1]',
    '1. [1] Install the package with npm install example.',
    '«Install the package with npm install example.» [1]',
  ])('resolves different quote wrappers: %s', (evidence) => {
    const result = validateRagAnswer(`Установите пакет [1].\n\n${evidence}`, sources, 'ready')
    expect(result).toMatchObject({ status: 'verified', quoteCount: 1, notFoundQuoteCount: 0 })
    expect(result.quotes[0]?.quote).toBe('Install the package with npm install example.')
  })

  it('can validate its own rendered output without duplicating sections or losing multiline quotes', () => {
    const multiline = [{ ...sources[0]!, text: 'Install the package.\n\n- [2] is a literal example.\nUse npm install example.' }]
    const first = validateRagAnswer(`ОТВЕТ: Установите пакет [1].\nЦИТАТЫ:\n- [1] ${JSON.stringify(multiline[0]!.text)}`, multiline, 'ready')
    const second = validateRagAnswer(first.text, multiline, 'ready')
    expect(second.status).toBe('verified')
    expect(second.text).toBe(first.text)
    expect(second.quotes[0]?.quote).toBe(multiline[0]!.text)
  })

  it.each([
    '- [1] `Install the package with npm install example.`',
    '- [1] ``Install the package with npm install example.``',
    '- [1] «`Install the package with npm install example.`»',
    '- [1] `«Install the package with npm install example.»`',
    'Цитата [1] `Install the package with npm install example.`',
    '`Install the package with npm install example.` [1]',
    '> `Install the package with npm install example.` [1]',
    '- [1] ```text\nInstall the package with npm install example.\n```',
    '- [1]\n```text\nInstall the package with npm install example.\n```',
    '[1]\n~~~text\nInstall the package with npm install example.\n~~~',
    '- [1] ~~~text\nInstall the package with npm install example.\n~~~',
  ])('verifies exact evidence inside Markdown code wrappers: %s', (evidence) => {
    const result = validateRagAnswer(`Установите пакет [1].\n\n**Цитаты**\n${evidence}`, sources, 'ready')
    expect(result).toMatchObject({ status: 'verified', quoteCount: 1, notFoundQuoteCount: 0 })
    expect(result.quotes[0]?.quote).toBe('Install the package with npm install example.')
  })

  it('preserves literal backticks inside a quote with longer code delimiters', () => {
    const context = [{ ...sources[0]!, text: 'const value = `example`;' }]
    const result = validateRagAnswer('Используется шаблонная строка [1].\n\nЦИТАТЫ:\n- [1] ``const value = `example`;``', context, 'ready')
    expect(result.status).toBe('verified')
    expect(result.quotes[0]?.quote).toBe('const value = `example`;')
  })

  it('keeps multiline fenced evidence together when it contains a literal citation list', () => {
    const context = [{ ...sources[0]!, text: 'Install the package.\n- [2] is a literal example.\nUse npm install example.' }]
    const result = validateRagAnswer('Установите пакет [1].\n\nЦИТАТЫ:\n- [1] ```text\nInstall the package.\n- [2] is a literal example.\nUse npm install example.\n```', context, 'ready')
    expect(result).toMatchObject({ status: 'verified', quoteCount: 1, notFoundQuoteCount: 0 })
    expect(result.quotes[0]?.quote).toBe('Install the package.\n- [2] is a literal example.\nUse npm install example.')
    expect(validateRagAnswer(result.text, context, 'ready').text).toBe(result.text)
  })

  it.each([
    { sourceText: 'if (ready) {\n  run()\n}', quote: 'if (ready) {\n    run()\n}' },
    { sourceText: 'value\nother', quote: '> value\nother' },
  ])('does not change code whitespace or punctuation to match the source: $quote', ({ sourceText, quote }) => {
    const context = [{ ...sources[0]!, text: sourceText }]
    const text = `Вызывается run [1].\n\nЦИТАТЫ:\n- [1] \`\`\`ts\n${quote}\n\`\`\``
    expect(validateRagAnswer(text, context, 'ready')).toMatchObject({
      status: 'invalid_answer', reason: 'quote_not_found', text,
    })
  })

  it('preserves the source indentation through verification and presentation formatting', () => {
    const context = [{ ...sources[0]!, text: 'if (ready) {\n  run()\n}' }]
    const result = validateRagAnswer('Вызывается run [1].\n\nЦИТАТЫ:\n- [1] ```ts\nif (ready) {\n  run()\n}\n```', context, 'ready')
    expect(result.status).toBe('verified')
    expect(result.quotes[0]?.quote).toBe('if (ready) {\n  run()\n}')
    expect(validateRagAnswer(result.text, context, 'ready').text).toBe(result.text)
  })

  it('keeps backticks that are part of the verbatim source', () => {
    const context = [{ ...sources[0]!, text: 'Return `undefined`.' }]
    const result = validateRagAnswer('Поле неизвестно [1].\n\nЦИТАТЫ:\n- [1] `undefined`', context, 'ready')
    expect(result.status).toBe('verified')
    expect(result.quotes[0]?.quote).toBe('`undefined`')
  })

  it.each([
    '`Install a fabricated package.`',
    '`Install  the package with npm install example.`',
    '`Install the package with npm install example.``',
    '```text\nInstall a fabricated package.\n```',
  ])('does not accept inexact evidence by stripping code wrappers: %s', (quote) => {
    const text = `Установите пакет [1].\n\nЦИТАТЫ:\n- [1] ${quote}`
    expect(validateRagAnswer(text, sources, 'ready')).toMatchObject({
      status: 'invalid_answer', reason: 'quote_not_found', text,
    })
  })

  it.each([
    '- [1] Install a fabricated package.',
    '> Install a fabricated package. [1]',
    '- [999] Install the package with npm install example.',
    '- [1] Install the package\n- [1] Install a fabricated package.',
  ])('flags fabricated evidence without blocking the answer: %s', (evidence) => {
    const text = `Установите пакет [1].\n\n**Цитаты**\n${evidence}`
    expect(validateRagAnswer(text, sources, 'ready')).toMatchObject({
      status: 'invalid_answer', usedSources: [], quotes: [], notFoundQuoteCount: 1, text,
    })
  })

  it('preserves the answer when evidence cannot be parsed', () => {
    expect(validateRagAnswer('Установите пакет [1].', sources, 'ready')).toMatchObject({
      status: 'invalid_answer', reason: 'missing_evidence', text: 'Установите пакет [1].',
    })
  })

  it('keeps an explicit model refusal when relevant chunks do not contain the requested fact', () => {
    expect(validateRagAnswer('Не знаю. В найденных фрагментах нет номера версии. Уточните версию.', sources, 'ready')).toMatchObject({
      status: 'no_answer', reason: 'model_refusal', usedSources: [], quotes: [],
    })
  })

  it('does not classify an empty model response as a low-relevance refusal', () => {
    expect(validateRagAnswer('', sources, 'ready')).toMatchObject({ status: 'invalid_answer', reason: 'empty_response' })
  })

  it('preserves the answer if a parser exception occurs while reading saved evidence', () => {
    const brokenSource = [{ ...sources[0]!, text: null as unknown as string }]
    const text = 'Установите пакет [1].\n\nЦИТАТЫ:\n- [1] "Install the package with npm install example."'
    expect(validateRagAnswer(text, brokenSource, 'ready')).toMatchObject({
      status: 'invalid_answer', reason: 'parser_error', text, usedSources: [], quotes: [],
    })
  })
})
