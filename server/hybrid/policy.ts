import type { RagSource } from '../../shared/rag'
import { detectPotentialPrivateData } from '../../shared/hybrid'
import { validateRagAnswer } from '../rag/answer'

export type HybridFailureReason = 'local_error' | 'context_limit' | 'truncated' | 'empty_response' | 'invalid_format' | 'invalid_citations' | 'complex_task' | 'long_context'

export interface HybridCheck {
  passed: boolean
  reasons: HybridFailureReason[]
  detail?: string
}

export function isComplexHybridTask(text: string): boolean {
  const normalized = text.toLocaleLowerCase()
  if (text.length >= 1_200) return true

  if (/```|\b(?:refactor|debug|architect|analy[sz]e|implement|migrate|review)\b|(?:составь план|проанализируй|спроектируй|реализуй|отлад|рефактор|мигрируй|проверь код)/iu.test(normalized)) {
    return true
  }

  const asksToCompare = /(?<![\p{L}\p{N}_])(?:compare|сравни)(?![\p{L}\p{N}_])/iu.test(normalized)
  return asksToCompare && text.length >= 120
}

export function isLongHybridContext(message: string, history: Array<{ content: string }>): boolean {
  return history.length >= 12 || message.length + history.reduce((size, item) => size + item.content.length, 0) >= 20_000
}

export function checkHybridLocalAnswer(input: {
  text: string
  requestText: string
  limitReached: boolean
  sources?: RagSource[]
}): HybridCheck {
  const reasons: HybridFailureReason[] = []
  if (!input.text.trim()) reasons.push('empty_response')
  if (input.limitReached) reasons.push('truncated')

  if (input.sources?.length) {
    const verification = validateRagAnswer(input.text, input.sources, 'ready')
    if (verification.status !== 'verified') reasons.push('invalid_citations')
    if (reasons.length) return { passed: false, reasons, ...(verification.status === 'verified' ? {} : { detail: verification.reason }) }
  }

  if (/\b(?:json only|valid json|return json|только (?:валидный )?json|верни (?:только )?(?:валидный )?json|формат json)\b/iu.test(input.requestText)) {
    try { JSON.parse(input.text) } catch { reasons.push('invalid_format') }
  }

  return { passed: reasons.length === 0, reasons }
}

export function hybridFailureMessage(reason: HybridFailureReason): string {
  switch (reason) {
    case 'local_error': return 'Локальная модель не смогла завершить ответ.'
    case 'context_limit': return 'Запрос не поместился в контекст локальной модели.'
    case 'truncated': return 'Локальная модель остановилась на лимите ответа.'
    case 'empty_response': return 'Локальная модель вернула пустой ответ.'
    case 'invalid_format': return 'Локальный ответ не соответствует запрошенному формату.'
    case 'invalid_citations': return 'Цитаты локального ответа не прошли проверку по источникам.'
    case 'complex_task': return 'Для сложного запроса включён более строгий облачный этап.'
    case 'long_context': return 'Длинная история лучше подходит для расширенного облачного контекста.'
  }
}
