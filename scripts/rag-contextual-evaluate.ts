import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { createOpenAI } from '@ai-sdk/openai'
import { resolveRagConfig } from '../server/rag/config.ts'
import { retrieveRagContext, type RagSearchPass } from '../server/rag/retrieval.ts'
import { openRagRepository } from '../server/rag/repository.ts'
import { assertEvaluationBuild, rankOfEvidence, resolveEvaluationChatConfig } from '../server/rag/evaluation.ts'
import { resolveAnswerGroups, assessEvidence, type AnswerGroup, type IndexedChunkRange } from '../server/rag/benchmark.ts'
import type { RagQueryHistory } from '../server/rag/query-history.ts'
import type { RagQueryRewriteResult } from '../server/rag/query-rewrite.ts'

type Scenario = {
  id: string
  expectedResolution: 'standalone' | 'contextualized' | 'needs_clarification'
  history: RagQueryHistory['messages']
  question: string
  goldQuestionId?: number
  trapId?: string
}
type Fixture = { version: 1; buildId: string; positiveFixture: string; trapFixture: string; scenarios: Scenario[] }
type PassScore = {
  rankedIds: string[]
  rankedSources: Array<{ rank: number; chunkId: string; source: string; title: string; sectionPath: string[]; score: number; text: string }>
  evidenceRank: number | null
  evidence: ReturnType<typeof assessEvidence>
  candidateCounts?: RagSearchPass['candidateCounts']
  durationMs: number
  embeddingInputTokens?: number
}
type EvaluationRun = {
  id: string
  question: string
  history: Scenario['history']
  expectedResolution: Scenario['expectedResolution']
  resolution: string
  searchQuery: string
  comparisonStatus: 'ready' | 'unchanged' | 'unavailable' | 'needs_clarification'
  rewriteDurationMs?: number
  rewriteUsage?: RagQueryRewriteResult['usage']
  clarificationQuestion?: string
  resolutionCorrect: boolean
  evidenceChunkIds: string[]
  before?: PassScore
  after: PassScore
}

const validateOnly = process.argv.includes('--validate-only')
const positionalArgs = process.argv.slice(2).filter(argument => argument !== '--validate-only')
const fixturePath = resolve(positionalArgs[0] ?? 'examples/rag-contextual-questions.json')
const outputPath = resolve(positionalArgs[1] ?? 'data/rag/contextual-evaluation.json')
const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as Fixture
const positive = JSON.parse(await readFile(resolve(fixture.positiveFixture), 'utf8')) as { questions: Array<{ id: number; answerGroups: AnswerGroup[] }> }
const traps = JSON.parse(await readFile(resolve(fixture.trapFixture), 'utf8')) as { questions: Array<{ id: string; answerable: false }> }
if (fixture.version !== 1 || fixture.scenarios.length !== 20 || new Set(fixture.scenarios.map(item => item.id)).size !== 20) {
  throw new Error('Contextual evaluation requires 20 uniquely named scenarios.')
}
for (const item of fixture.scenarios) {
  if (!item.id || !item.question.trim() || !Array.isArray(item.history)) throw new Error('Each scenario needs an id, question and history.')
  if (item.goldQuestionId !== undefined && !positive.questions.some(question => question.id === item.goldQuestionId)) throw new Error(`Unknown gold question in ${item.id}.`)
  if (item.trapId !== undefined && !traps.questions.some(question => question.id === item.trapId)) throw new Error(`Unknown trap in ${item.id}.`)
  if (item.expectedResolution === 'needs_clarification' && (item.goldQuestionId !== undefined || item.trapId !== undefined)) throw new Error(`Clarification scenario ${item.id} cannot have answer evidence.`)
}
if (validateOnly) {
  process.stdout.write(`Validated ${fixture.scenarios.length} scenarios and linked gold cases.\n`)
  process.exit(0)
}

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
  ragQueryRewriteEnabled: 'true',
})
const chat = resolveEvaluationChatConfig({ llmBaseUrl: process.env.LLM_BASE_URL, llmApiKey: process.env.LLM_API_KEY, llmModel: process.env.LLM_MODEL_DEFAULT })
const model = createOpenAI({ baseURL: chat.baseURL, apiKey: chat.apiKey }).chat(chat.model)
const repository = openRagRepository(config.databasePath, { readonly: true })
const build = repository.findReadyBuild({ strategy: 'structure', endpoint: config.embedding.endpoint, model: config.embedding.model, inputVersion: 'chunk-text-v1' })
if (!build) throw new Error('No compatible ready RAG index is available.')
assertEvaluationBuild(fixture.buildId, build.buildId)
const chunks = repository.readSearchChunks(build.buildId).map(({ chunk }): IndexedChunkRange => ({ chunkId: chunk.chunkId, source: chunk.source, start: chunk.start, end: chunk.end }))
repository.close()
const db = new Database(config.databasePath, { readonly: true, fileMustExist: true })
const documents = new Map((db.prepare('SELECT DISTINCT d.source, d.canonical_text FROM documents d JOIN chunks c ON c.snapshot_id = d.snapshot_id WHERE c.build_id = ?').all(build.buildId) as Array<{ source: string; canonical_text: string }>).map(row => [row.source, row.canonical_text]))
db.close()
const chunkMap = new Map(chunks.map(chunk => [chunk.chunkId, chunk]))
const goldById = new Map(positive.questions.map(question => [question.id, resolveAnswerGroups(question.answerGroups, documents)]))
const runs: EvaluationRun[] = []

for (const item of fixture.scenarios) {
  const history: RagQueryHistory = { messages: item.history, truncated: false }
  const result = await retrieveRagContext({ query: item.question, history, config, rewriteModel: model })
  assertEvaluationBuild(fixture.buildId, result.build.buildId)
  let before = result.comparison?.before
  if (!before && result.queryResolution !== 'needs_clarification' && result.comparison?.status === 'unchanged') before = result.comparison.after
  const after: RagSearchPass = result.comparison?.after ?? { query: result.searchQuery ?? item.question, rankedChunks: result.rankedChunks, ...(result.candidateCounts ? { candidateCounts: result.candidateCounts } : {}), durationMs: result.durationMs, ...(result.embeddingInputTokens === undefined ? {} : { embeddingInputTokens: result.embeddingInputTokens }) }
  const spans = item.goldQuestionId === undefined ? [] : goldById.get(item.goldQuestionId)!
  const evidenceChunkIds = chunks.filter(chunk => spans.some(group => group.some(span => span.source === chunk.source && chunk.start < span.end && chunk.end > span.start))).map(chunk => chunk.chunkId)
  const score = (pass: RagSearchPass): PassScore => {
    const topFive = pass.rankedChunks.slice(0, 5)
    const ids = topFive.map(row => row.chunk.chunkId)
    return {
      rankedIds: ids,
      rankedSources: topFive.map(({ chunk, score }, index) => ({
        rank: index + 1,
        chunkId: chunk.chunkId,
        source: chunk.source,
        title: chunk.title,
        sectionPath: chunk.sectionPath,
        score,
        text: chunk.text.slice(0, 400),
      })),
      evidenceRank: rankOfEvidence(ids, evidenceChunkIds),
      evidence: assessEvidence(ids, chunkMap, spans),
      ...(pass.candidateCounts ? { candidateCounts: pass.candidateCounts } : {}),
      durationMs: pass.durationMs,
      ...(pass.embeddingInputTokens === undefined ? {} : { embeddingInputTokens: pass.embeddingInputTokens }),
    }
  }
  runs.push({
    id: item.id,
    question: item.question,
    history: item.history,
    expectedResolution: item.expectedResolution,
    resolution: result.queryResolution ?? 'fallback',
    searchQuery: result.searchQuery ?? item.question,
    comparisonStatus: result.queryResolution === 'needs_clarification' ? 'needs_clarification' : result.comparison?.status ?? 'unavailable',
    ...(result.rewrite ? { rewriteDurationMs: result.rewrite.durationMs } : {}),
    ...(result.rewrite?.usage ? { rewriteUsage: result.rewrite.usage } : {}),
    clarificationQuestion: result.clarificationQuestion,
    resolutionCorrect: result.queryResolution === item.expectedResolution,
    evidenceChunkIds,
    ...(before ? { before: score(before) } : {}),
    after: score(after),
  })
  process.stdout.write(`Evaluated ${runs.length}/${fixture.scenarios.length}: ${item.id}\n`)
}

const summarize = (side: 'before' | 'after') => {
  const scored = runs.map(run => run[side]).filter((value): value is NonNullable<typeof value> => value !== undefined)
  const answerable = runs.map(run => run[side]).filter((value, index): value is PassScore => value !== undefined && fixture.scenarios[index]?.goldQuestionId !== undefined)
  const relevantRanks = answerable.map(value => value.evidence.firstRelevantRank).filter((rank): rank is number => rank !== null)
  return {
    comparedScenarios: scored.length,
    answerableScenarios: answerable.length,
    hitAt5: relevantRanks.length,
    mrrAt5: Number((relevantRanks.reduce((sum, rank) => sum + 1 / rank, 0) / Math.max(answerable.length, 1)).toFixed(3)),
    fullGoldCoverage: answerable.filter(value => value.evidence.fullyCovered).length,
    meanRetrievalMs: Math.round(scored.reduce((sum, value) => sum + value.durationMs, 0) / Math.max(scored.length, 1)),
  }
}
const summary = {
  resolutionAccuracy: `${runs.filter(run => run.resolutionCorrect).length}/${runs.length}`,
  before: summarize('before'),
  after: summarize('after'),
}
await mkdir(dirname(outputPath), { recursive: true })
await writeFile(outputPath, `${JSON.stringify({ version: 1, createdAt: new Date().toISOString(), fixturePath, buildId: build.buildId, model: chat.model, config: config.search, summary, runs }, null, 2)}\n`)
process.stdout.write(`Wrote contextual retrieval comparison to ${outputPath}\n`)
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
