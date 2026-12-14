import { defineEventHandler, getRequestWebStream, setResponseStatus } from 'h3'
import type { ChatRuntimeConfig } from '../../utils/chat-request'
import { consumeHybridApproval } from '../../hybrid/approval-registry'
import { generateHybridCloudAnswer } from '../../hybrid/cloud'
import { validateRagAnswer } from '../../rag/answer'
import { checkHybridLocalAnswer } from '../../hybrid/policy'

export default defineEventHandler(async (event) => {
  const stream = getRequestWebStream(event)
  if (!stream) {
    setResponseStatus(event, 400)
    return { error: { message: 'Не передан ID подтверждения.' } }
  }
  let payload: unknown
  try {
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 4_096) throw new Error('request too large')
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks.map(part => Buffer.from(part)))))
  } catch {
    setResponseStatus(event, 400)
    return { error: { message: 'Некорректный запрос подтверждения.' } }
  }
  const approvalId = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>).approvalId
    : undefined
  if (typeof approvalId !== 'string' || !/^[0-9a-f-]{36}$/iu.test(approvalId)) {
    setResponseStatus(event, 400)
    return { error: { message: 'Некорректный ID подтверждения.' } }
  }
  const approval = consumeHybridApproval(approvalId)
  if (!approval) {
    setResponseStatus(event, 410)
    return { error: { message: 'Подтверждение истекло или уже использовано. Отправьте запрос ещё раз.' } }
  }
  try {
    const result = await generateHybridCloudAnswer({
      config: useRuntimeConfig(event) as ChatRuntimeConfig,
      modelId: approval.modelId,
      payload: approval.payload,
      signal: event.web?.request?.signal ?? AbortSignal.timeout(600_000),
    })
    const verification = approval.sources.length
      ? validateRagAnswer(result.text, approval.sources, 'ready')
      : undefined
    const cloudCheck = checkHybridLocalAnswer({ text: result.text, requestText: approval.requestText, limitReached: false, sources: approval.sources })
    return {
      status: 'cloud',
      answer: result.text,
      cloudModelId: result.modelId,
      reasons: approval.reason,
      cloudCheck,
      ...(verification ? { sourceCheck: { passed: verification.status === 'verified', ...(verification.status === 'verified' ? {} : { reason: verification.reason }) } } : {}),
    }
  } catch {
    setResponseStatus(event, 503)
    return { error: { message: 'Облачный ответ не был завершён. Локальный результат сохранён.' } }
  }
})
