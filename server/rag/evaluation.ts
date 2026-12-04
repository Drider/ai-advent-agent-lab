export function rankOfEvidence(rankedChunkIds: string[], evidenceChunkIds: string[]): number | null {
  const expected = new Set(evidenceChunkIds)
  const index = rankedChunkIds.findIndex(id => expected.has(id))
  return index < 0 ? null : index + 1
}

export function assertEvaluationBuild(expected: string, actual: string): void {
  if (actual !== expected) throw new Error(`Comparison used a different RAG build: expected ${expected}, got ${actual}.`)
}

export const evaluationVariants = ['dense', 'hybrid_unfiltered', 'hybrid', 'rewrite'] as const

export function noMatchesCorrect(evidenceChunkIds: string[], rankedChunkIds: string[]): boolean | null {
  return evidenceChunkIds.length === 0 ? rankedChunkIds.length === 0 : null
}

export function resolveEvaluationChatConfig(input: { llmBaseUrl?: string; llmApiKey?: string; llmModel?: string }): { baseURL: string; apiKey: string; model: string } {
  const baseURL = input.llmBaseUrl?.trim()
  const apiKey = input.llmApiKey?.trim()
  if (!baseURL || !apiKey) throw new Error('LLM server configuration is incomplete.')
  const url = new URL(baseURL)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('LLM endpoint must use HTTP or HTTPS.')
  return { baseURL, apiKey, model: input.llmModel?.trim() || 'deepseek/deepseek-v4.1-flash' }
}
