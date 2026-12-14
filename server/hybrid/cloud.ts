import { createOpenAI } from '@ai-sdk/openai'
import { generateText } from 'ai'
import type { ChatRuntimeConfig } from '../utils/chat-request'
import { resolveChatConfig } from '../utils/chat-request'
import type { HybridCloudPayload } from './approval-registry'

export async function generateHybridCloudAnswer(input: {
  config: ChatRuntimeConfig
  modelId: string
  payload: HybridCloudPayload
  signal: AbortSignal
}): Promise<{ text: string; modelId: string }> {
  const config = resolveChatConfig(input.config, input.modelId)
  const provider = createOpenAI({ baseURL: config.baseURL, apiKey: config.apiKey })
  const hostname = new URL(config.baseURL).hostname.toLowerCase()
  const isPolza = hostname === 'polza.ai' || hostname.endsWith('.polza.ai')
  const modelId = isPolza && config.modelId.startsWith('deepseek/')
    ? `${config.modelId}@reasoning_effort=low`
    : config.modelId
  const result = await generateText({
    model: provider.chat(modelId),
    system: input.payload.system,
    prompt: input.payload.prompt,
    maxRetries: 0,
    timeout: 45_000,
    abortSignal: input.signal,
  })

  if (result.finishReason === 'length') {
    throw new Error('The cloud model reached its output-token limit before completing the answer.')
  }
  if (!result.text.trim()) {
    throw new Error('The cloud model returned no text answer.')
  }

  return { text: result.text, modelId: config.modelId }
}
