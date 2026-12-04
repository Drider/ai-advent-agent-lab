import { expect, it } from 'vitest'
import { prepareTurnRagContext } from '../server/rag/turn-context'
import type { RagTurnSnapshot } from '../server/rag/types'
import type { ChatRequestBody } from '../shared/chat'
import type { createTurnRepository } from '../server/persistence/turn-repository'

it('reuses a v1 snapshot without another search', async () => {
  const context = { status: 'no_matches' as const, sources: [], contextText: '[RAG context] old', estimatedTokens: 10 }
  const snapshot: RagTurnSnapshot = { version: 1, mode: 'on', query: 'old', buildId: 'old-build', profile: { endpoint: 'https://example.com', model: 'test', dimensions: 2, inputVersion: 'chunk-text-v1' }, search: { topK: 5, minScore: 0.35, queryVersion: 'plain-v1', maxEstimatedContextTokens: 6000 }, context, durationMs: 1 }
  const turns = { getRagState: () => ({ mode: 'on', snapshot }), saveRagSnapshot: () => { throw new Error('unexpected save') } } as unknown as ReturnType<typeof createTurnRepository>
  const request = { kind: 'continue', sessionId: 'session' } as ChatRequestBody
  const result = await prepareTurnRagContext({ request, turnId: 'turn', mode: 'on', turns })
  expect(result.message?.parts).toEqual([{ type: 'text', text: context.contextText }])
  expect(result.metadata).toMatchObject({ mode: 'on', buildId: 'old-build' })
})
