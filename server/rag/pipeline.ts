import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { chunkDocument, DEFAULT_CHUNKING_CONFIG } from './chunking.ts'
import { compareChunkings } from './comparison.ts'
import { loadCorpusManifest, readCorpus } from './corpus.ts'
import { createEmbeddingClient, embeddingConfigFromEnv, embeddingInputHash } from './embeddings.ts'
import { openRagRepository } from './repository.ts'
import { writeAnalysisArtifacts } from './report.ts'
import type { Chunk, IndexOptions, IndexResult, Strategy } from './types.ts'

export type AnalysisOptions = Pick<IndexOptions, 'manifestPath' | 'rootDir' | 'outputDir' | 'minimumDocsProseChars'>
export type AnalysisResult = {
  pairId: string
  reportDirectory: string
  reportPath: string
  report: ReturnType<typeof compareChunkings>['report']
}

async function loadInputs(options: AnalysisOptions) {
  const manifest = await loadCorpusManifest(options.manifestPath)
  return readCorpus(manifest, options.rootDir, { minimumDocsProseChars: options.minimumDocsProseChars })
}

export async function analyzeCorpus(options: AnalysisOptions): Promise<AnalysisResult> {
  const corpus = await loadInputs(options)
  const chunks: Record<Strategy, Chunk[]> = {
    fixed: corpus.documents.flatMap(document => chunkDocument(document, 'fixed')),
    structure: corpus.documents.flatMap(document => chunkDocument(document, 'structure')),
  }
  const pairId = randomUUID()
  const comparison = compareChunkings(corpus.documents, chunks, {
    pairId,
    corpusHash: corpus.corpusHash,
    corpus: corpus.statistics,
  })
  const reportDirectory = join(options.outputDir, 'reports', pairId)
  await writeAnalysisArtifacts(reportDirectory, comparison.report, chunks)
  return { pairId, reportDirectory, reportPath: join(reportDirectory, 'comparison.md'), report: comparison.report }
}

export async function runIndexing(options: IndexOptions): Promise<IndexResult> {
  const corpus = await loadInputs(options)
  const configured = embeddingConfigFromEnv()
  const embeddingConfig = {
    ...configured,
    ...(options.endpoint ? { endpoint: options.endpoint.replace(/\/+$/u, '') } : {}),
    ...(options.model ? { model: options.model } : {}),
  }
  const client = createEmbeddingClient(embeddingConfig)
  const repository = openRagRepository(join(options.outputDir, 'index.sqlite'))
  let pairId = ''
  let reportDirectory = ''
  try {
    const profile = repository.findProfile(embeddingConfig.endpoint, embeddingConfig.model) ?? await client.probe()
    const chunks: Record<Strategy, Chunk[]> = {
      fixed: corpus.documents.flatMap(document => chunkDocument(document, 'fixed')),
      structure: corpus.documents.flatMap(document => chunkDocument(document, 'structure')),
    }
    const comparison = compareChunkings(corpus.documents, chunks, {
      pairId: '',
      corpusHash: corpus.corpusHash,
      corpus: corpus.statistics,
    })
    const pair = repository.createPair({
      corpusHash: corpus.corpusHash,
      config: {
        chunking: DEFAULT_CHUNKING_CONFIG,
        parserVersions: [...new Set(corpus.documents.map(document => document.parserVersion))],
        normalizerVersions: [...new Set(corpus.documents.map(document => document.normalizerVersion))],
      },
      profile,
    })
    pairId = pair.pairId
    comparison.report.pairId = pairId
    reportDirectory = join(options.outputDir, 'reports', pairId)

    try {
      for (const document of corpus.documents) repository.saveDocument(document)
      for (const strategy of ['fixed', 'structure'] as const) {
        repository.saveChunks(pair.buildIds[strategy], chunks[strategy], comparison.issuesByStrategy[strategy])
      }

      const inputs = new Map<string, string>()
      for (const chunk of [...chunks.fixed, ...chunks.structure]) {
        const hash = embeddingInputHash(chunk.text)
        const previous = inputs.get(hash)
        if (previous !== undefined && previous !== chunk.text) throw new Error('Embedding input hash collision detected.')
        inputs.set(hash, chunk.text)
      }

      const vectors = new Map<string, number[]>()
      const missing: Array<{ hash: string; text: string }> = []
      let cacheHits = 0
      for (const [hash, text] of inputs) {
        const cached = repository.getCached(profile, hash)
        if (cached) {
          cacheHits += 1
          vectors.set(hash, cached)
        } else missing.push({ hash, text })
      }

      let inputTokens = 0
      let receivedTokenUsage = false
      for (let offset = 0; offset < missing.length; offset += embeddingConfig.batchSize) {
        const batch = missing.slice(offset, offset + embeddingConfig.batchSize)
        process.stdout.write(`Embedding ${Math.min(offset + batch.length, missing.length)}/${missing.length} unique inputs…\n`)
        const result = await client.embed(batch.map(item => item.text), profile)
        if (result.items.length !== batch.length || result.items.some((item, index) => item.inputHash !== batch[index]!.hash)) {
          throw new Error('Embedding API response could not be matched to the requested input batch.')
        }
        repository.putCached(profile, result)
        result.items.forEach((item, index) => vectors.set(batch[index]!.hash, item.vector))
        if (result.inputTokens !== undefined) {
          inputTokens += result.inputTokens
          receivedTokenUsage = true
        }
      }

      for (const strategy of ['fixed', 'structure'] as const) {
        for (const chunk of chunks[strategy]) {
          const hash = embeddingInputHash(chunk.text)
          if (!vectors.has(hash)) throw new Error(`Embedding was not produced for chunk ${chunk.chunkId}.`)
          repository.attachEmbedding(pair.buildIds[strategy], chunk.chunkId, profile, hash)
        }
      }

      comparison.report.embeddingStatus = 'ready'
      comparison.report.embeddingCacheHits = cacheHits
      comparison.report.embeddedInputs = missing.length
      if (receivedTokenUsage) comparison.report.inputTokens = inputTokens
      await writeAnalysisArtifacts(reportDirectory, comparison.report, chunks)
      repository.markPairReady(pairId)
      return {
        pairId,
        buildIds: pair.buildIds,
        status: 'ready',
        cacheHits,
        embeddedInputs: missing.length,
        ...(receivedTokenUsage ? { inputTokens } : {}),
        reportDirectory,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unknown indexing failure.'
      repository.markPairFailed(pairId, reason)
      comparison.report.embeddingStatus = 'failed'
      await writeAnalysisArtifacts(reportDirectory, comparison.report, chunks).catch(() => undefined)
      throw new Error(`Indexing failed for pair ${pairId}: ${reason}. Partial results are recorded in ${reportDirectory}.`)
    }
  } finally {
    repository.close()
  }
}
