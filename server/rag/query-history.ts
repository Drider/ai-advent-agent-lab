import type { ChatUIMessage } from '../../shared/chat'
import type { ContextCheckpoint, StoredContextMessage } from '../context-compaction/types'

export type RagQueryHistory = {
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string }>
  summary?: { checkpointId: string; text: string }
  truncated: boolean
}

const MAX_HISTORY_MESSAGES = 12
const MAX_HISTORY_TOKENS = 3_000
const MAX_SUMMARY_TOKENS = 1_000

function messageText(message: ChatUIMessage): string {
  return message.parts
    .filter((part): part is Extract<ChatUIMessage['parts'][number], { type: 'text' }> => part.type === 'text')
    .map(part => part.text)
    .join('')
    .trim()
}

function estimateTokens(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / 2)
}

export function buildRagQueryHistory(input: {
  messages: StoredContextMessage[]
  currentMessageId: string
  checkpoint: ContextCheckpoint | null
}): RagQueryHistory {
  const candidates = input.messages
    .filter(({ message, status, position }) => status === 'complete'
      && message.id !== input.currentMessageId
      && position > (input.checkpoint?.throughMessagePosition ?? -1)
      && (message.role === 'user' || message.role === 'assistant'))
    .map(({ message }) => ({ id: message.id, role: message.role as 'user' | 'assistant', text: messageText(message) }))
    .filter(message => message.text.length > 0)
  const recent = candidates.slice(-MAX_HISTORY_MESSAGES)
  const summaryText = input.checkpoint?.summary.trim()
  const summary = summaryText && estimateTokens({ role: 'assistant', text: summaryText }) <= MAX_SUMMARY_TOKENS
    ? { checkpointId: input.checkpoint!.id, text: summaryText }
    : undefined
  let usedTokens = summary ? estimateTokens({ role: 'assistant', text: summary.text }) : 0
  const selected: typeof recent = []
  let truncated = candidates.length > recent.length || Boolean(input.checkpoint && !summary)

  for (const message of [...recent].reverse()) {
    const tokens = estimateTokens(message)
    if (usedTokens + tokens > MAX_HISTORY_TOKENS) {
      truncated = true
      break
    }
    selected.unshift(message)
    usedTokens += tokens
  }

  return { messages: selected, ...(summary ? { summary } : {}), truncated }
}
