import { generateText, type LanguageModel } from 'ai'
import { containsAnchor, exactAnchors } from './hybrid.ts'

export type RagQueryRewriteResult = {
  originalQuery: string
  searchQuery: string
  applied: boolean
  durationMs: number
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
  fallbackReason?: string
}

export async function rewriteRagQuery(input: { query: string; model: LanguageModel; abortSignal?: AbortSignal; timeoutMs?: number }): Promise<RagQueryRewriteResult> {
  const started = performance.now()
  const deadline = AbortSignal.timeout(input.timeoutMs ?? 5_000)
  const signal = input.abortSignal ? AbortSignal.any([input.abortSignal, deadline]) : deadline
  const fallback = (reason: string, usage?: RagQueryRewriteResult['usage']): RagQueryRewriteResult => ({
    originalQuery: input.query, searchQuery: input.query, applied: false,
    durationMs: Math.round(performance.now() - started), fallbackReason: reason,
    ...(usage ? { usage } : {}),
  })
  try {
    const request = generateText({
      model: input.model,
      prompt: `Rewrite the user's question as one concise search query in the question's language. Preserve meaning, negation, exact function names, error codes, quoted text and version numbers. Return only the query; do not answer.\n\nQuestion:\n${input.query}`,
      maxOutputTokens: 256,
      maxRetries: 0,
      abortSignal: signal,
    })
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new Error('RAG rewrite aborted.'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    const result = await Promise.race([request, aborted]).finally(() => {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    })
    if (input.abortSignal?.aborted) throw input.abortSignal.reason ?? new Error('RAG rewrite aborted.')
    const searchQuery = result.text.trim()
    const usage = result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, totalTokens: result.usage.totalTokens } : undefined
    if (!searchQuery || searchQuery.length > 512) return fallback(searchQuery ? 'too_long' : 'empty', usage)
    if (exactAnchors(input.query).some(anchor => !containsAnchor(searchQuery, anchor))) return fallback('anchors_changed', usage)
    return { originalQuery: input.query, searchQuery, applied: searchQuery !== input.query, durationMs: Math.round(performance.now() - started), ...(usage ? { usage } : {}) }
  } catch (error) {
    if (input.abortSignal?.aborted) throw error
    return fallback(signal.aborted ? 'timeout' : 'provider_error')
  }
}
