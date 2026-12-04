import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { createOpenAI } from '@ai-sdk/openai'
import { resolveRagConfig } from '../server/rag/config.ts'
import { createEmbeddingClient } from '../server/rag/embeddings.ts'
import { resolveEvaluationChatConfig } from '../server/rag/evaluation.ts'
import { assessEvidence, resolveAnswerGroups, type AnswerGroup, type IndexedChunkRange } from '../server/rag/benchmark.ts'
import { buildRagPromptContext } from '../server/rag/prompt.ts'
import { rewriteRagQuery } from '../server/rag/query-rewrite.ts'
import { retrieveRagContext } from '../server/rag/retrieval.ts'
import type { EmbeddingProfile, Strategy } from '../server/rag/types.ts'

type Fixture = {
  pairId: string
  corpusHash: string
  buildIds: Record<Strategy, string>
  questions: Array<{ id: number; question: string; answerGroups: AnswerGroup[] }>
}
const strategies: Strategy[] = ['fixed', 'structure']
const variants = ['vector', 'vector_filter', 'hybrid', 'rewrite'] as const
type Variant = typeof variants[number]
type Run = {
  id: number
  question: string
  rewrite: Awaited<ReturnType<typeof rewriteRagQuery>>
  results: Array<{
    buildStrategy: Strategy
    variant: Variant
    searchQuery: string
    rankedIds: string[]
    promptSourceIds: string[]
    ranking: ReturnType<typeof assessEvidence>
    prompt: ReturnType<typeof assessEvidence>
    retrievalMs: number
    embeddingDurationMs: number
    durationMs: number
    embeddingInputTokens?: number
  }>
}

const questionsPath = resolve(process.argv[2] ?? 'examples/rag-day21-benchmark.json')
const outputPath = resolve(process.argv[3] ?? 'data/rag-eval/day21-comparison.json')
const fixture = JSON.parse(await readFile(questionsPath, 'utf8')) as Fixture
if (fixture.questions.length !== 10 || new Set(fixture.questions.map(item => item.id)).size !== 10) throw new Error('Day 21 benchmark requires exactly 10 distinct questions.')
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
const model = createOpenAI({ baseURL: chat.baseURL, apiKey: chat.apiKey }).chat(chat.model)
const db = new Database(config.databasePath, { readonly: true, fileMustExist: true })
const documents = new Map((db.prepare('SELECT source, canonical_text AS text FROM documents').all() as Array<{ source: string; text: string }>).map(row => [row.source, row.text]))
const chunkMaps = new Map<Strategy, Map<string, IndexedChunkRange>>()
let embeddingProfile: EmbeddingProfile | undefined
for (const strategy of strategies) {
  const build = db.prepare(`SELECT build_id AS buildId, pair_id AS pairId, corpus_hash AS corpusHash, status, profile_json AS profile
    FROM index_builds WHERE strategy = ? ORDER BY completed_at DESC, created_at DESC, build_id ASC LIMIT 1`).get(strategy) as
    { buildId: string; pairId: string; corpusHash: string; status: string; profile: string } | undefined
  if (!build || build.buildId !== fixture.buildIds[strategy] || build.pairId !== fixture.pairId || build.corpusHash !== fixture.corpusHash || build.status !== 'ready') {
    throw new Error(`Benchmark ${strategy} build does not match the fixed Day 21 pair.`)
  }
  const profile = JSON.parse(build.profile) as EmbeddingProfile
  if (profile.endpoint !== config.embedding.endpoint || profile.model !== config.embedding.model) throw new Error(`Benchmark ${strategy} embedding profile differs from runtime configuration.`)
  if (embeddingProfile && JSON.stringify(embeddingProfile) !== JSON.stringify(profile)) throw new Error('Day 21 builds have different embedding profiles.')
  embeddingProfile = profile
  const rows = db.prepare(`SELECT c.chunk_id AS chunkId, d.source, c.start_offset AS start, c.end_offset AS end
    FROM chunks c JOIN documents d ON d.snapshot_id = c.snapshot_id WHERE c.build_id = ?`).all(build.buildId) as IndexedChunkRange[]
  chunkMaps.set(strategy, new Map(rows.map(row => [row.chunkId, row])))
}
const gold = new Map(fixture.questions.map(item => [item.id, resolveAnswerGroups(item.answerGroups, documents)]))
db.close()
for (const item of fixture.questions) {
  for (const strategy of strategies) {
    const chunks = chunkMaps.get(strategy)!
    if (!assessEvidence([...chunks.keys()], chunks, gold.get(item.id)!).fullyCovered) {
      throw new Error(`Question ${item.id} has no complete answer in the ${strategy} index.`)
    }
  }
}
if (process.argv.includes('--preflight')) {
  process.stdout.write(`Validated ${fixture.questions.length} questions and both Day 21 builds without API calls.\n`)
  process.exit(0)
}

const runs: Run[] = []
await mkdir(dirname(outputPath), { recursive: true })
const cachePath = `${outputPath}.cache.json`
type CachedEmbedding = { query: string; vector: number[]; inputTokens?: number; durationMs: number }
type Cache = { version: 1; pairId: string; profile: EmbeddingProfile; rewrites: Record<string, Run['rewrite']>; embeddings: Record<string, CachedEmbedding> }
const cached = await readFile(cachePath, 'utf8').then(text => JSON.parse(text) as Cache).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return undefined
  throw error
})
if (cached && (cached.version !== 1 || cached.pairId !== fixture.pairId || JSON.stringify(cached.profile) !== JSON.stringify(embeddingProfile))) {
  throw new Error('Existing benchmark cache does not match the Day 21 pair or embedding profile.')
}
const cache: Cache = cached ?? { version: 1, pairId: fixture.pairId, profile: embeddingProfile!, rewrites: {}, embeddings: {} }
const writeCache = () => writeFile(cachePath, `${JSON.stringify(cache)}\n`)
type Saved = { version?: number; status: string; pairId: string; buildIds: Fixture['buildIds']; config: typeof config.search; runs: Run[] }
const saved = await readFile(outputPath, 'utf8').then(text => JSON.parse(text) as Saved).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return undefined
  throw error
})
if (saved?.version === 3) {
  if (saved.pairId !== fixture.pairId || JSON.stringify(saved.buildIds) !== JSON.stringify(fixture.buildIds)
    || JSON.stringify(saved.config) !== JSON.stringify(config.search)
    || saved.runs.some((run, index) => run.id !== fixture.questions[index]?.id || run.question !== fixture.questions[index]?.question)) {
    throw new Error('Existing benchmark checkpoint does not match the current fixture or configuration.')
  }
  runs.push(...saved.runs)
  for (const run of runs) {
    for (const result of run.results) {
      const chunks = chunkMaps.get(result.buildStrategy)!
      result.ranking = assessEvidence(result.rankedIds, chunks, gold.get(run.id)!)
      result.prompt = assessEvidence(result.promptSourceIds, chunks, gold.get(run.id)!)
    }
  }
  if (runs.length > 0) {
    await writeFile(outputPath, `${JSON.stringify({ version: 3, status: 'partial', createdAt: new Date().toISOString(), questionsPath: process.argv[2] ?? 'examples/rag-day21-benchmark.json', pairId: fixture.pairId, buildIds: fixture.buildIds, config: config.search, runs }, null, 2)}\n`)
  }
}
const embeddingClient = createEmbeddingClient(config.embedding)
async function embed(query: string): Promise<CachedEmbedding> {
  if (cache.embeddings[query]) return cache.embeddings[query]
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const started = performance.now()
    try {
      const result = await embeddingClient.embed([query], embeddingProfile!)
      const embedded = { query, vector: result.items[0]!.vector, inputTokens: result.inputTokens, durationMs: Math.round(performance.now() - started) }
      cache.embeddings[query] = embedded
      await writeCache()
      return embedded
    } catch (error) {
      lastError = error
      if (attempt === 0 && error instanceof Error && /HTTP 5\d\d|network error|timeout/iu.test(error.message)) {
        await new Promise(resolve => setTimeout(resolve, 5_000))
        continue
      }
      throw error
    }
  }
  throw lastError
}
for (const item of fixture.questions) {
  if (runs.some(run => run.id === item.id)) continue
  let rewrite = cache.rewrites[item.question]
  if (!rewrite) {
    rewrite = await rewriteRagQuery({ query: item.question, model })
    cache.rewrites[item.question] = rewrite
    await writeCache()
  }
  const originalEmbedding = await embed(item.question)
  const rewrittenEmbedding = rewrite.searchQuery === item.question ? originalEmbedding : await embed(rewrite.searchQuery)
  const results: Run['results'] = []
  for (const buildStrategy of strategies) {
    const chunks = chunkMaps.get(buildStrategy)!
    for (const variant of variants) {
      const queryEmbedding = variant === 'rewrite' ? rewrittenEmbedding : originalEmbedding
      const result = await retrieveRagContext({
        query: item.question,
        config,
        buildStrategy,
        strategy: variant === 'vector' || variant === 'vector_filter' ? 'vector' : 'hybrid',
        applyFilter: variant !== 'vector',
        ...(variant === 'rewrite' ? { searchQueryOverride: rewrite.searchQuery } : {}),
        precomputedEmbedding: queryEmbedding,
        ...(variant === 'rewrite' ? { fallbackEmbedding: originalEmbedding } : {}),
      })
      if (result.build.buildId !== fixture.buildIds[buildStrategy]) throw new Error(`Selected a different ${buildStrategy} build during benchmark.`)
      const rankedIds = result.rankedChunks.map(row => row.chunk.chunkId)
      const promptSourceIds = buildRagPromptContext(result).sources.map(source => source.chunkId)
      results.push({
        buildStrategy,
        variant,
        searchQuery: result.searchQuery ?? item.question,
        rankedIds,
        promptSourceIds,
        ranking: assessEvidence(rankedIds, chunks, gold.get(item.id)!),
        prompt: assessEvidence(promptSourceIds, chunks, gold.get(item.id)!),
        retrievalMs: result.durationMs,
        embeddingDurationMs: queryEmbedding.durationMs + (variant === 'rewrite' && rewrite.searchQuery !== item.question ? originalEmbedding.durationMs : 0),
        durationMs: result.durationMs + queryEmbedding.durationMs
          + (variant === 'rewrite' ? (rewrite.searchQuery !== item.question ? originalEmbedding.durationMs : 0) + rewrite.durationMs : 0),
        ...(result.embeddingInputTokens === undefined ? {} : { embeddingInputTokens: result.embeddingInputTokens }),
      })
    }
  }
  runs.push({ id: item.id, question: item.question, rewrite, results })
  await writeFile(outputPath, `${JSON.stringify({ version: 3, status: 'partial', createdAt: new Date().toISOString(), questionsPath: process.argv[2] ?? 'examples/rag-day21-benchmark.json', pairId: fixture.pairId, buildIds: fixture.buildIds, config: config.search, runs }, null, 2)}\n`)
  process.stdout.write(`Evaluated question ${runs.length}/10\n`)
}

const summary = Object.fromEntries(strategies.flatMap(strategy => variants.map(variant => {
  const rows = runs.map(run => run.results.find(result => result.buildStrategy === strategy && result.variant === variant)!)
  return [`${strategy}/${variant}`, {
    rankingHit: rows.filter(row => row.ranking.firstRelevantRank !== null).length,
    rankingComplete: rows.filter(row => row.ranking.fullyCovered).length,
    promptHit: rows.filter(row => row.prompt.firstRelevantRank !== null).length,
    promptComplete: rows.filter(row => row.prompt.fullyCovered).length,
    promptNoise: rows.reduce((sum, row) => sum + row.prompt.noiseCount, 0),
    promptChunks: rows.reduce((sum, row) => sum + row.promptSourceIds.length, 0),
    promptNoiseChars: rows.reduce((sum, row) => sum + row.prompt.noiseChars, 0),
    promptTotalChars: rows.reduce((sum, row) => sum + row.prompt.totalChars, 0),
    meanDurationMs: Math.round(rows.reduce((sum, row) => sum + row.durationMs, 0) / rows.length),
  }]
})))
await writeFile(outputPath, `${JSON.stringify({ version: 3, status: 'complete', createdAt: new Date().toISOString(), questionsPath: process.argv[2] ?? 'examples/rag-day21-benchmark.json', pairId: fixture.pairId, buildIds: fixture.buildIds, config: config.search, runs, summary }, null, 2)}\n`)
process.stdout.write(`Wrote complete comparison to ${outputPath}\n`)
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
