import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateHybridCloudAnswer } from '../server/hybrid/cloud'

const config = {
  llmBaseUrl: 'https://polza.ai/api/v1',
  llmApiKey: 'test-key',
  llmLogLevel: 'off',
  public: { chatDefaultModel: 'deepseek/deepseek-v4.1-flash' },
}
const request = {
  config,
  modelId: 'deepseek/deepseek-v4.1-flash',
  payload: { system: 'Be concise.', prompt: 'Compare two numbers.' },
  signal: new AbortController().signal,
}

function stubCompletion(input: { text: string; finishReason: string }) {
  let requestBody: Record<string, unknown> | undefined
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return new Response(JSON.stringify({
      id: 'test-completion',
      object: 'chat.completion',
      created: 1,
      model: request.modelId,
      choices: [{ index: 0, message: { role: 'assistant', content: input.text }, finish_reason: input.finishReason }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    }), { headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, get requestBody() { return requestBody } }
}

afterEach(() => vi.unstubAllGlobals())

describe('hybrid cloud generation', () => {
  it('uses the Polza reasoning alias without setting an output-token ceiling', async () => {
    const stub = stubCompletion({ text: '4', finishReason: 'stop' })

    await expect(generateHybridCloudAnswer(request)).resolves.toEqual({
      text: '4', modelId: request.modelId,
    })
    expect(stub.requestBody).not.toHaveProperty('max_tokens')
    expect(stub.requestBody).not.toHaveProperty('reasoning_effort')
    expect(stub.requestBody?.model).toBe(`${request.modelId}@reasoning_effort=low`)
    expect(stub.fetchMock).toHaveBeenCalledOnce()
  })

  it('rejects truncated or empty provider responses so the caller can keep the local answer', async () => {
    for (const response of [
      { text: 'A partial answer', finishReason: 'length' },
      { text: '  ', finishReason: 'stop' },
    ]) {
      stubCompletion(response)
      await expect(generateHybridCloudAnswer(request)).rejects.toThrow()
      vi.unstubAllGlobals()
    }
  })
})
