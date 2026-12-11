import { LOCAL_CHAT_LIMITS } from './config'
import { isOutOfMemoryMessage, LocalChatServiceError } from './errors'
import type { LocalModel, LocalPromptMessage, OllamaChunk } from '../../shared/local-chat'

interface OllamaModelRow {
  name?: unknown
  model?: unknown
  size?: unknown
  remote_host?: unknown
  remote_model?: unknown
  capabilities?: unknown
  details?: { context_length?: unknown } | null
}

interface OllamaShowResponse {
  capabilities?: unknown
  remote_host?: unknown
  remote_model?: unknown
  model_info?: Record<string, unknown> | null
}

interface OllamaStreamRow {
  error?: unknown
  done?: unknown
  done_reason?: unknown
  prompt_eval_count?: unknown
  message?: { content?: unknown; thinking?: unknown } | null
}

function isRemote(row: Pick<OllamaModelRow, 'remote_host' | 'remote_model'>): boolean {
  return (typeof row.remote_host === 'string' && row.remote_host.length > 0)
    || (typeof row.remote_model === 'string' && row.remote_model.length > 0)
}

function getCapabilities(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((capability): capability is string => typeof capability === 'string') : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function contextWindowFromModelInfo(modelInfo: Record<string, unknown> | null | undefined): number | undefined {
  if (!modelInfo) return undefined
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith('.context_length') && typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      return value
    }
  }
  return undefined
}

function combineSignal(signal: AbortSignal, timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException('Ollama request timed out.', 'TimeoutError')), timeoutMs)
  const combined = AbortSignal.any([signal, controller.signal])
  return { signal: combined, clear: () => clearTimeout(timer) }
}

async function readError(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown }
    return typeof body.error === 'string' ? body.error : `Ollama returned HTTP ${response.status}.`
  } catch {
    return `Ollama returned HTTP ${response.status}.`
  }
}

export interface OllamaClient {
  listModels(signal: AbortSignal): Promise<LocalModel[]>
  assertLocalCompletionModel(modelId: string, signal: AbortSignal): Promise<LocalModel>
  assertLocalEmbeddingModel(modelId: string, signal: AbortSignal): Promise<LocalModel>
  preloadModel(modelId: string, contextTokens: number, signal: AbortSignal): Promise<void>
  streamChat(input: {
    modelId: string
    messages: LocalPromptMessage[]
    contextTokens: number
    maxOutputTokens: number
    thinkEnabled: boolean
    signal: AbortSignal
  }): AsyncIterable<OllamaChunk>
}

export function createOllamaClient(input: { baseURL: string; fetch?: typeof globalThis.fetch }): OllamaClient {
  const fetcher = input.fetch ?? globalThis.fetch
  const baseURL = input.baseURL.replace(/\/+$/u, '')

  async function requestJSON<T>(path: string, options: { signal: AbortSignal; timeoutMs?: number; body?: unknown }): Promise<T> {
    if (options.signal.aborted) throw options.signal.reason ?? new DOMException('Request aborted.', 'AbortError')
    const timeout = combineSignal(options.signal, options.timeoutMs ?? LOCAL_CHAT_LIMITS.serviceTimeoutMs)
    try {
      const response = await fetcher(`${baseURL}${path}`, {
        redirect: 'error',
        method: options.body === undefined ? 'GET' : 'POST',
        signal: timeout.signal,
        headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      })
      if (!response.ok) {
        const detail = await readError(response)
        throw new LocalChatServiceError(
          response.status === 404 ? 'MODEL_NOT_FOUND' : 'OLLAMA_UNAVAILABLE',
          response.status === 404 ? 'The requested model is not installed.' : 'Ollama request failed.',
          response.status === 404 ? 404 : response.status >= 500 ? 503 : 502,
          `HTTP ${response.status}: ${detail}`,
        )
      }
      return await response.json() as T
    } catch (error) {
      if (error instanceof LocalChatServiceError) throw error
      if (timeout.signal.aborted && !options.signal.aborted) {
        throw new LocalChatServiceError('REQUEST_TIMEOUT', 'Ollama did not respond before the request timeout.', 504)
      }
      if (options.signal.aborted) throw options.signal.reason ?? error
      throw new LocalChatServiceError('OLLAMA_UNAVAILABLE', 'Ollama is unavailable.', 503, error instanceof Error ? error.message : String(error))
    } finally {
      timeout.clear()
    }
  }

  async function listModels(signal: AbortSignal): Promise<LocalModel[]> {
    const response = await requestJSON<{ models?: unknown }>('/api/tags', { signal })
    if (!Array.isArray(response.models)) throw new LocalChatServiceError('GENERATION_FAILED', 'Ollama returned an invalid model list.', 502)
    return response.models.flatMap((raw): LocalModel[] => {
      if (!isRecord(raw)) return []
      const row = raw as OllamaModelRow
      if (isRemote(row)) return []
      const id = typeof row.name === 'string' ? row.name : typeof row.model === 'string' ? row.model : ''
      if (!/^[\p{L}\p{N}][\p{L}\p{N}._:/+-]{0,255}$/u.test(id)) return []
      return [{
        id,
        sizeBytes: typeof row.size === 'number' && Number.isSafeInteger(row.size) && row.size >= 0 ? row.size : 0,
        capabilities: getCapabilities(row.capabilities),
        ...(typeof row.details?.context_length === 'number' ? { contextWindowTokens: row.details.context_length } : {}),
      }]
    }).sort((a, b) => a.id.localeCompare(b.id))
  }

  async function assertLocalModel(modelId: string, signal: AbortSignal, capability: 'completion' | 'embedding'): Promise<LocalModel> {
    if (modelId.length > LOCAL_CHAT_LIMITS.modelIdCharacters || !modelId.trim() || /[\u0000-\u001f\u007f]/u.test(modelId)) {
      throw new LocalChatServiceError('INVALID_REQUEST', 'The model ID is invalid.', 400)
    }

    const installed = await listModels(signal)
    const localModel = installed.find(model => model.id === modelId)
    if (!localModel) throw new LocalChatServiceError('MODEL_NOT_FOUND', 'The requested model is not installed locally.', 404)

    const result = await requestJSON<OllamaShowResponse>('/api/show', {
      signal,
      body: { model: modelId },
    })
    if ((typeof result.remote_host === 'string' && result.remote_host)
      || (typeof result.remote_model === 'string' && result.remote_model)) {
      throw new LocalChatServiceError('MODEL_NOT_LOCAL', 'The requested model is served remotely.', 422)
    }

    const capabilities = getCapabilities(result.capabilities)
    if (!capabilities.includes(capability)) {
      throw new LocalChatServiceError('MODEL_UNSUPPORTED', `The requested model does not support ${capability}.`, 422)
    }

    return {
      ...localModel,
      capabilities,
      ...(contextWindowFromModelInfo(result.model_info) === undefined
        ? {}
        : { contextWindowTokens: contextWindowFromModelInfo(result.model_info) }),
    }
  }

  async function preloadModel(modelId: string, contextTokens: number, signal: AbortSignal): Promise<void> {
    try {
      await requestJSON('/api/chat', {
        signal,
        timeoutMs: LOCAL_CHAT_LIMITS.preloadTimeoutMs,
        body: {
          model: modelId,
          messages: [],
          stream: false,
          keep_alive: LOCAL_CHAT_LIMITS.modelKeepAlive,
          options: { num_ctx: contextTokens },
        },
      })
    } catch (error) {
      if (signal.aborted || error instanceof LocalChatServiceError && error.code === 'MODEL_NOT_FOUND') throw error
      const detail = error instanceof LocalChatServiceError ? error.detail ?? error.message : error instanceof Error ? error.message : String(error)
      if (isOutOfMemoryMessage(detail)) {
        throw new LocalChatServiceError('MODEL_OUT_OF_MEMORY', 'Ollama could not allocate enough memory to load the model.', 503, detail)
      }
      if (error instanceof LocalChatServiceError && error.code === 'REQUEST_TIMEOUT') throw error
      if (error instanceof LocalChatServiceError && error.code === 'OLLAMA_UNAVAILABLE' && !/^HTTP \d{3}:/u.test(detail)) throw error
      throw new LocalChatServiceError('MODEL_LOAD_FAILED', 'Ollama could not load the requested model.', 503, detail)
    }
  }

  async function* streamChat(input: {
    modelId: string
    messages: LocalPromptMessage[]
    contextTokens: number
    maxOutputTokens: number
    thinkEnabled: boolean
    signal: AbortSignal
  }): AsyncIterable<OllamaChunk> {
    if (input.signal.aborted) throw input.signal.reason ?? new DOMException('Request aborted.', 'AbortError')
    let response: Response
    try {
      response = await fetcher(`${baseURL}/api/chat`, {
        redirect: 'error',
        method: 'POST',
        signal: input.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: input.modelId,
          messages: input.messages,
          stream: true,
          keep_alive: LOCAL_CHAT_LIMITS.modelKeepAlive,
          think: input.thinkEnabled,
          truncate: false,
          shift: false,
          options: { num_ctx: input.contextTokens, num_predict: input.maxOutputTokens },
        }),
      })
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason ?? error
      throw new LocalChatServiceError('OLLAMA_UNAVAILABLE', 'Ollama could not open the generation stream.', 503, error instanceof Error ? error.message : String(error))
    }

    if (!response.ok) {
      const detail = await readError(response)
      if (response.status === 404) throw new LocalChatServiceError('MODEL_NOT_FOUND', 'The requested model is not installed.', 404, detail)
      if (/context|prompt is too long|num_ctx/iu.test(detail)) throw new LocalChatServiceError('CONTEXT_LIMIT', 'The prompt exceeded the model context window.', 422, detail)
      if (isOutOfMemoryMessage(detail)) {
        throw new LocalChatServiceError('MODEL_OUT_OF_MEMORY', 'Ollama could not allocate enough memory.', 503, detail)
      }
      throw new LocalChatServiceError('GENERATION_FAILED', 'Ollama rejected the generation request.', response.status >= 500 ? 502 : 422, detail)
    }
    if (!response.body) throw new LocalChatServiceError('STREAM_INTERRUPTED', 'Ollama returned an empty stream.', 502)

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffered = ''
    let sawDone = false

    const parseLine = (line: string): OllamaChunk[] => {
      const trimmed = line.trim()
      if (!trimmed) return []
      let raw: unknown
      try {
        raw = JSON.parse(trimmed)
      } catch {
        throw new LocalChatServiceError('STREAM_INTERRUPTED', 'Ollama returned malformed streaming data.', 502)
      }
      if (!isRecord(raw)) throw new LocalChatServiceError('STREAM_INTERRUPTED', 'Ollama returned an invalid streaming item.', 502)
      const item = raw as OllamaStreamRow
      if (typeof item.error === 'string') {
        const detail = item.error
        if (isOutOfMemoryMessage(detail)) {
          throw new LocalChatServiceError('MODEL_OUT_OF_MEMORY', 'Ollama ran out of memory during generation.', 503, detail)
        }
        if (/context|prompt is too long|num_ctx/iu.test(detail)) throw new LocalChatServiceError('CONTEXT_LIMIT', 'The prompt exceeded the model context window.', 422, detail)
        throw new LocalChatServiceError('GENERATION_FAILED', 'Ollama failed during generation.', 502, detail)
      }
      const chunks: OllamaChunk[] = []
      if (item.message && typeof item.message.content === 'string' && item.message.content.length > 0) {
        chunks.push({ type: 'delta', text: item.message.content })
      }
      if (item.message && typeof item.message.thinking === 'string' && item.message.thinking.length > 0) {
        chunks.push({ type: 'activity' })
      }
      if (item.done === true) {
        sawDone = true
        chunks.push({
          type: 'done',
          limitReached: item.done_reason === 'length',
          promptTokens: typeof item.prompt_eval_count === 'number'
            && Number.isSafeInteger(item.prompt_eval_count)
            && item.prompt_eval_count >= 0
            ? item.prompt_eval_count
            : null,
        })
      }
      return chunks
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (input.signal.aborted) throw input.signal.reason ?? new DOMException('Request aborted.', 'AbortError')
        if (done) break
        buffered += decoder.decode(value, { stream: true })
        let newline = buffered.indexOf('\n')
        while (newline !== -1) {
          const line = buffered.slice(0, newline)
          buffered = buffered.slice(newline + 1)
          for (const chunk of parseLine(line)) yield chunk
          newline = buffered.indexOf('\n')
        }
      }
      buffered += decoder.decode()
      if (buffered.trim()) {
        for (const chunk of parseLine(buffered)) yield chunk
      }
      if (!sawDone) throw new LocalChatServiceError('STREAM_INTERRUPTED', 'Ollama closed the stream before completion.', 502)
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason ?? error
      if (error instanceof LocalChatServiceError) throw error
      throw new LocalChatServiceError('STREAM_INTERRUPTED', 'Ollama interrupted the response stream.', 502, error instanceof Error ? error.message : String(error))
    } finally {
      if (!sawDone) {
        try { await reader.cancel(input.signal.reason) } catch { /* the upstream may already be closed */ }
      }
      try { reader.releaseLock() } catch { /* a pending read can still own the stream */ }
    }
  }

  return {
    listModels,
    assertLocalCompletionModel: (modelId, signal) => assertLocalModel(modelId, signal, 'completion'),
    assertLocalEmbeddingModel: (modelId, signal) => assertLocalModel(modelId, signal, 'embedding'),
    preloadModel,
    streamChat,
  }
}
