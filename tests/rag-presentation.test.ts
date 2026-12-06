import { describe, expect, it } from 'vitest'
import { parseMarkdown } from 'comark'
import { ragAnswerPresentation, ragCitationPlugin } from '../utils/rag-presentation'
import { validateRagAnswer } from '../server/rag/answer'
import type { RagMessageMetadata, RagSource } from '../shared/rag'
import regressions from './fixtures/rag-answer-regressions.json'

const source: RagSource = {
  citationId: '1', chunkId: 'chunk-a', source: 'docs/guide.md', title: 'Guide',
  sectionPath: ['Setup'], sourceSpans: [], score: 0.9,
  text: 'Install the package.\n\n- [2] is a literal example.\nUse npm install example.',
}
const rag: RagMessageMetadata = {
  mode: 'on', status: 'ready', buildId: 'build-1', durationMs: 1, sources: [source],
  answerCheck: { status: 'verified', quoteCount: 2, notFoundQuoteCount: 0 },
}

describe('RAG answer presentation', () => {
  it('moves server-formatted evidence out of the answer and preserves multiline quotes', () => {
    const result = validateRagAnswer(`ОТВЕТ:\nУстановите пакет [1].\nЦИТАТЫ:\n- [1] ${JSON.stringify(source.text)}\n- [1] "Use npm install example."`, [source], 'ready')
    expect(ragAnswerPresentation(result.text, rag)).toEqual({
      answer: 'Установите пакет [1].',
      quotes: [
        { citationId: '1', quote: source.text },
        { citationId: '1', quote: 'Use npm install example.' },
      ],
    })
  })

  it('shows a repaired answer with evidence under the chunk that actually contains the quote', () => {
    const sources = [source, { ...source, citationId: '2', chunkId: 'chunk-b', text: 'Only the current conversation history.' }]
    const result = validateRagAnswer('История текущего диалога [1][2].\n\n**Цитаты**\n- [1] «Only the current conversation history.»', sources, 'ready')
    const metadata: RagMessageMetadata = { ...rag, sources, answerCheck: result }

    expect(result.status).toBe('verified')
    expect(ragAnswerPresentation(result.text, metadata)).toEqual({
      answer: 'История текущего диалога [2].',
      quotes: [{ citationId: '2', quote: 'Only the current conversation history.' }],
    })
  })

  it.each(regressions)('separates the recorded answer from its evidence: $name', ({ text, sources: evidence, quoteCount, answer }) => {
    const sources = evidence as RagSource[]
    const result = validateRagAnswer(text, sources, 'ready')
    const presentation = ragAnswerPresentation(result.text, { ...rag, sources, answerCheck: result })

    expect(presentation.answer).toContain(answer)
    expect(presentation.answer).not.toContain('**Источники**')
    expect(presentation.answer).not.toContain('**Цитаты**')
    expect(presentation.quotes).toHaveLength(quoteCount)
  })

  it.each([undefined, { mode: 'off' } as const, { ...rag, answerCheck: undefined }])('leaves ordinary and legacy messages intact: %j', (metadata) => {
    const text = '**Ответ**\nТекст\n\n**Источники**\n- пример\n\n**Цитаты**\n- [1] пример'
    expect(ragAnswerPresentation(text, metadata)).toEqual({ answer: text, quotes: [] })
  })

  it('does not hide content if evidence cannot be matched to the saved context', () => {
    const text = '**Ответ**\nТекст [1]\n\n**Источники**\n- [1] Guide\n\n**Цитаты**\n- [1] Fabricated quote'
    expect(ragAnswerPresentation(text, rag)).toEqual({ answer: text, quotes: [] })
  })

  it('does not alter a tool answer that follows a different format', () => {
    expect(ragAnswerPresentation('Выпало 17.', rag)).toEqual({ answer: 'Выпало 17.', quotes: [] })
  })

  it('preserves the full model answer when verification failed even if its layout resembles the server format', () => {
    const text = '**Ответ**\nУстановите пакет [99].\n\n**Источники**\n- [99] Незнакомый источник\n\n**Цитаты**\n- [1] Install the package.'
    const metadata: RagMessageMetadata = { ...rag, answerCheck: { status: 'invalid_answer', reason: 'citation_mismatch', quoteCount: 1, notFoundQuoteCount: 0 } }
    expect(ragAnswerPresentation(text, metadata)).toEqual({ answer: text, quotes: [] })
  })

  it('removes redundant empty evidence labels from a verified refusal', () => {
    const result = validateRagAnswer('', [], 'no_matches')
    const presentation = ragAnswerPresentation(result.text, { ...rag, answerCheck: { status: 'no_answer', quoteCount: 0, notFoundQuoteCount: 0 } })
    expect(presentation.answer).toContain('Уточните вопрос')
    expect(presentation.answer).not.toContain('**Источники')
    expect(presentation.quotes).toEqual([])
  })

  it('renders known citations as bracketed links without altering code or ordinary links', async () => {
    const document = await parseMarkdown('Источник [1]. Неизвестный [99]. Код `[1]`. [1](https://example.com)', { plugins: [ragCitationPlugin(rag, 'message-a')] })
    const nodes = JSON.stringify(document.nodes)
    expect(nodes).toContain('"href":"#rag-message-a-1"')
    expect(nodes).toContain('"aria-label":"Источник [1]"')
    expect(nodes).toContain('["code",{},"[1]"]')
    expect(nodes).toContain('"href":"https://example.com"')
    expect(nodes).not.toContain('#rag-message-a-99')
  })
})
