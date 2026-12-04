import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createOpenAI } from '@ai-sdk/openai'
import { resolveRagConfig } from '../server/rag/config.ts'
import { retrieveRagContext } from '../server/rag/retrieval.ts'
import { buildRagPromptContext } from '../server/rag/prompt.ts'
import { assertEvaluationBuild, evaluationVariants, noMatchesCorrect, rankOfEvidence, resolveEvaluationChatConfig } from '../server/rag/evaluation.ts'

const questionsPath = resolve(process.argv[2] ?? 'examples/rag-retrieval-questions.json')
const outputPath = resolve(process.argv[3] ?? 'data/rag/evaluation/latest.json')
const fixture = JSON.parse(await readFile(questionsPath, 'utf8')) as { buildId: string; questions: Array<{ question: string; evidence: string[] }> }
const questions = fixture.questions
if (!fixture.buildId || !Array.isArray(questions)) throw new Error('Evaluation fixture requires a buildId and questions array.')
const config = resolveRagConfig({
  ragDatabasePath: process.env.RAG_DATABASE_PATH,
  ragEmbeddingBaseUrl: process.env.RAG_EMBEDDING_BASE_URL,
  ragEmbeddingModel: process.env.RAG_EMBEDDING_MODEL,
  ragEmbeddingApiKey: process.env.RAG_EMBEDDING_API_KEY,
  llmApiKey: process.env.LLM_API_KEY,
  ragVectorTopK: process.env.RAG_VECTOR_TOP_K,
  ragLexicalTopK: process.env.RAG_LEXICAL_TOP_K,
  ragCandidateTopK: process.env.RAG_CANDIDATE_TOP_K,
  ragFinalTopK: process.env.RAG_FINAL_TOP_K,
  ragMinSimilarity: process.env.RAG_MIN_SIMILARITY,
})
const chat = resolveEvaluationChatConfig({ llmBaseUrl: process.env.LLM_BASE_URL, llmApiKey: process.env.LLM_API_KEY, llmModel: process.env.LLM_MODEL_DEFAULT })
const provider = createOpenAI({ baseURL: chat.baseURL, apiKey: chat.apiKey })
const model = provider.chat(chat.model)
const baselineConfig = { ...config, search: { ...config.search, finalTopK: 5, minSimilarity: 0.35 } }

const runs = []
for (const item of questions) {
  const variants = []
  for (const variant of evaluationVariants) {
    const result = await retrieveRagContext({
      query: item.question,
      config: variant === 'dense' ? baselineConfig : config,
      ...(variant === 'dense' ? { strategy: 'vector' as const } : {}),
      ...(variant === 'hybrid_unfiltered' ? { applyFilter: false } : {}),
      ...(variant === 'rewrite' ? { rewriteModel: model } : {}),
    })
    assertEvaluationBuild(fixture.buildId, result.build.buildId)
    const context = buildRagPromptContext(result)
    const rankedIds = result.rankedChunks.map(row => row.chunk.chunkId)
    variants.push({
      variant,
      buildId: result.build.buildId,
      searchQuery: result.searchQuery ?? item.question,
      rewrite: result.rewrite,
      candidateCounts: result.candidateCounts,
      rankedIds,
      evidenceRank: rankOfEvidence(rankedIds, item.evidence),
      noMatchesCorrect: noMatchesCorrect(item.evidence, rankedIds),
      promptEvidenceRank: rankOfEvidence(context.sources.map(source => source.chunkId), item.evidence),
      promptSourceIds: context.sources.map(source => source.chunkId),
      durationMs: result.durationMs,
      embeddingInputTokens: result.embeddingInputTokens,
    })
  }
  runs.push({ question: item.question, evidence: item.evidence, variants })
}
await mkdir(dirname(outputPath), { recursive: true })
await writeFile(outputPath, `${JSON.stringify({ createdAt: new Date().toISOString(), questionsPath, config: config.search, runs }, null, 2)}\n`)
process.stdout.write(`Wrote ${runs.length} question comparisons to ${outputPath}\n`)
