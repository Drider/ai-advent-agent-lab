import { setTimeout as delay } from 'node:timers/promises'
import { codePointCount, sha256 } from './snapshot.ts'
import type { EmbedBatchResult, EmbeddingConfig, EmbeddingProfile } from './types.ts'

const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1'
const DEFAULT_MODEL = 'qwen/qwen3-embedding-8b'

export type EmbeddingClient = {
  probe(): Promise<EmbeddingProfile>
  embed(texts: string[], profile: EmbeddingProfile, options?: { abortSignal?: AbortSignal }): Promise<EmbedBatchResult>
}

type RawResult = { items: number[][]; inputTokens?: number }

function parseRetryAfter(response: Response): number | undefined {
  const value = response.headers.get('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.min(60_000, milliseconds) : undefined
}

function validateVector(vector: unknown, dimensions?: number): number[] {
  if (!Array.isArray(vector) || vector.length === 0 || (dimensions !== undefined && vector.length !== dimensions)) {
    throw new Error('Embedding API returned an invalid vector dimension.')
  }
  const values = vector.map(value => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Embedding API returned a non-finite vector value.')
    return value
  })
  const norm = values.reduce((sum, value) => sum + value * value, 0)
  if (norm === 0) throw new Error('Embedding API returned a zero vector.')
  return values
}

export function embeddingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig {
  const endpoint = (env.RAG_EMBEDDING_BASE_URL?.trim() || DEFAULT_ENDPOINT).replace(/\/+$/u, '')
  const parsed = new URL(endpoint)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Embedding endpoint must use HTTP or HTTPS.')
  const apiKey = env.RAG_EMBEDDING_API_KEY?.trim() || env.LLM_API_KEY?.trim() || ''
  const batchSize = env.RAG_EMBEDDING_BATCH_SIZE ? Number(env.RAG_EMBEDDING_BATCH_SIZE) : 8
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 8) throw new Error('RAG_EMBEDDING_BATCH_SIZE must be an integer from 1 to 8.')
  return {
    endpoint,
    model: env.RAG_EMBEDDING_MODEL?.trim() || DEFAULT_MODEL,
    apiKey,
    batchSize,
    timeoutMs: 60_000,
  }
}

export function createEmbeddingClient(config: EmbeddingConfig, fetchImpl: typeof fetch = fetch): EmbeddingClient {
  const endpoint = config.endpoint.replace(/\/+$/u, '')
  const parsedEndpoint = new URL(endpoint)
  if (parsedEndpoint.protocol !== 'https:' && parsedEndpoint.protocol !== 'http:') throw new Error('Embedding endpoint must use HTTP or HTTPS.')
  const url = `${endpoint}/embeddings`

  async function request(texts: string[], dimensions?: number, abortSignal?: AbortSignal): Promise<RawResult> {
    if (!config.apiKey) throw new Error('Set RAG_EMBEDDING_API_KEY or LLM_API_KEY before requesting embeddings.')
    if (texts.length === 0 || texts.length > config.batchSize) throw new Error(`Embedding request must contain 1-${config.batchSize} inputs.`)
    if (texts.some(text => !text.trim())) throw new Error('Embedding inputs must not be empty.')
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('Embedding request aborted.')
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(new Error('Embedding request timed out.')), config.timeoutMs)
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: config.model, input: texts, encoding_format: 'float' }),
          signal: abortSignal ? AbortSignal.any([controller.signal, abortSignal]) : controller.signal,
        })
        if (!response.ok) {
          if (response.status === 408 || response.status === 429 || response.status >= 500) {
            lastError = new Error(`Embedding API returned HTTP ${response.status}.`)
            if (attempt < 2) {
              await waitBeforeRetry(parseRetryAfter(response) ?? (attempt + 1) * 1000, abortSignal)
            }
            continue
          }
          throw new Error(`Embedding API returned HTTP ${response.status}. Check provider, model, and API key.`)
        }
        let body: unknown
        try {
          body = await response.json()
        } catch {
          throw new Error('Embedding API returned invalid JSON.')
        }
        if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) {
          throw new Error('Embedding API response does not contain a data array.')
        }
        const ordered: Array<number[] | undefined> = Array.from({ length: texts.length })
        for (const item of body.data) {
          if (!item || typeof item !== 'object' || !('index' in item) || !('embedding' in item)) {
            throw new Error('Embedding API returned an incomplete data item.')
          }
          const index = item.index
          if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= texts.length || ordered[index]) {
            throw new Error('Embedding API returned duplicate or out-of-range item indexes.')
          }
          ordered[index] = validateVector(item.embedding, dimensions)
        }
        if (ordered.some(item => item === undefined)) throw new Error('Embedding API omitted one or more requested inputs.')
        const usage = 'usage' in body && body.usage && typeof body.usage === 'object' && 'prompt_tokens' in body.usage
          ? body.usage.prompt_tokens : undefined
        return {
          items: ordered as number[][],
          ...(typeof usage === 'number' && Number.isFinite(usage) ? { inputTokens: usage } : {}),
        }
      } catch (error) {
        if (abortSignal?.aborted) throw abortSignal.reason ?? error
        if (error instanceof Error && !controller.signal.aborted && !/fetch|network|socket|timed out/iu.test(error.message)) throw error
        lastError = new Error('Embedding request failed due to a network error or timeout.')
        if (attempt < 2) await waitBeforeRetry((attempt + 1) * 1000, abortSignal)
      } finally {
        clearTimeout(timeout)
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Embedding request failed after three attempts.')
  }

  return {
    async probe() {
      const inputs = ['Короткий пример документа.', 'Короткий пример поискового запроса.']
      const results: number[][] = []
      for (let offset = 0; offset < inputs.length; offset += config.batchSize) {
        const batch = inputs.slice(offset, offset + config.batchSize)
        const result = await request(batch, results[0]?.length)
        results.push(...result.items)
      }
      const dimensions = results[0]?.length ?? 0
      if (!dimensions || results.some(vector => vector.length !== dimensions)) throw new Error('Embedding model returned inconsistent dimensions during probe.')
      return { endpoint: config.endpoint, model: config.model, dimensions, inputVersion: 'chunk-text-v1' }
    },
    async embed(texts, profile, options) {
      if (profile.endpoint !== config.endpoint || profile.model !== config.model || profile.inputVersion !== 'chunk-text-v1') {
        throw new Error('Embedding profile does not match the configured endpoint and model.')
      }
      const result = await request(texts, profile.dimensions, options?.abortSignal)
      return {
        items: result.items.map((vector, index) => ({ inputHash: embeddingInputHash(texts[index]!), vector })),
        ...(result.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }),
      }
    },
  }
}

function waitBeforeRetry(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return delay(milliseconds)
  const activeSignal = signal
  if (activeSignal.aborted) return Promise.reject(activeSignal.reason ?? new Error('Embedding request aborted.'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      activeSignal.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    function onAbort() {
      clearTimeout(timer)
      activeSignal.removeEventListener('abort', onAbort)
      reject(activeSignal.reason ?? new Error('Embedding request aborted.'))
    }
    activeSignal.addEventListener('abort', onAbort, { once: true })
  })
}

export function embeddingInputHash(text: string): string {
  if (!text.trim()) throw new Error('Embedding input must not be empty.')
  return sha256(`chunk-text-v1\n${codePointCount(text)}\n${text}`)
}

export function embeddingProfileId(profile: EmbeddingProfile): string {
  return sha256(JSON.stringify([profile.endpoint, profile.model, profile.dimensions, profile.inputVersion]))
}
