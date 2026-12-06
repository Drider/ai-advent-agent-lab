import type { ComarkPlugin, ElementNode } from 'comark'
import { visit } from 'comark/utils'
import type { RagMessageMetadata } from '../shared/rag'

export type RagDisplayQuote = { citationId: string; quote: string }

export function ragSourceId(messageId: string, citationId: string): string {
  return `rag-${messageId}-${citationId}`
}

export function ragCitationPlugin(rag: RagMessageMetadata | undefined, messageId: string): ComarkPlugin {
  const citationIds = new Set(rag?.mode === 'on' ? rag.sources.map(source => source.citationId) : [])
  return {
    name: 'rag-citations',
    post({ tree }) {
      visit(tree, node => Array.isArray(node) && node[0] === 'span' && node.length === 3 && citationIds.has(String(node[2])), (node) => {
        const element = node as ElementNode
        const citationId = String(element[2])
        element[0] = 'a'
        element[1] = { href: `#${ragSourceId(messageId, citationId)}`, class: 'rag-citation', 'aria-label': `Источник [${citationId}]` }
        element[2] = `[${citationId}]`
      })
    },
  }
}

// Read the server's saved presentation format; ordinary model text stays intact.
export function ragAnswerPresentation(text: string, rag?: RagMessageMetadata): { answer: string; quotes: RagDisplayQuote[] } {
  const fallback = { answer: text, quotes: [] }
  if (rag?.mode !== 'on' || !rag.answerCheck) return fallback
  if (rag.answerCheck.status === 'no_answer') {
    return { answer: text.replace(/\n\n\*\*Источники:\*\* нет\.\n\n\*\*Цитаты:\*\* нет\.$/u, ''), quotes: [] }
  }
  if (rag.answerCheck.status !== 'verified') return fallback

  const sections = text.match(/^\*\*Ответ\*\*\n([\s\S]*?)\n\n\*\*Источники\*\*\n[\s\S]*?\n\n\*\*Цитаты\*\*\n([\s\S]*)$/u)
  if (!sections) return fallback
  const quotes: RagDisplayQuote[] = []
  for (const line of sections[2]!.split('\n')) {
    const match = line.match(/^- \[(\d+)\] (.*)$/u)
    if (match) quotes.push({ citationId: match[1]!, quote: match[2]! })
    else if (line.startsWith('  ') && quotes.length) quotes[quotes.length - 1]!.quote += `\n${line.slice(2)}`
    else return fallback
  }
  if (!quotes.length || quotes.some(({ citationId, quote }) => !quote || !rag.sources.some(source => source.citationId === citationId && source.text.includes(quote)))) return fallback
  return { answer: sections[1]!, quotes }
}
