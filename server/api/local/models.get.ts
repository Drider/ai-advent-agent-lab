import { defineEventHandler } from 'h3'
import { LOCAL_CHAT_LIMITS, resolveLocalChatConfig, type LocalChatRuntimeConfig } from '../../local-chat/config'
import { LocalChatServiceError } from '../../local-chat/errors'
import { writeLocalChatError } from '../../local-chat/http'
import { createOllamaClient } from '../../local-chat/ollama-client'

export default defineEventHandler(async (event) => {
  try {
    const config = resolveLocalChatConfig(useRuntimeConfig(event) as LocalChatRuntimeConfig)
    const client = createOllamaClient({ baseURL: config.baseURL })
    const models = await client.listModels(AbortSignal.timeout(LOCAL_CHAT_LIMITS.serviceTimeoutMs))
    const selectedDefault = models.find(model => model.id === config.defaultModelId)
      ?? models.find(model => model.id === 'qwen3.5:4b')
      ?? models[0]
    return {
      items: models,
      defaultModelId: selectedDefault?.id ?? config.defaultModelId,
    }
  } catch (error) {
    if (error instanceof LocalChatServiceError) return writeLocalChatError(event, error)
    const setupError = error instanceof Error ? error : new Error(String(error))
    console.error('[local-chat] model list configuration failed', setupError.message)
    return writeLocalChatError(event, new LocalChatServiceError('OLLAMA_UNAVAILABLE', 'Local chat is not configured.', 503))
  }
})
