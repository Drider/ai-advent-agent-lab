import type { LocalChatError, LocalChatErrorCode } from '../../shared/local-chat'

export class LocalChatServiceError extends Error {
  readonly code: LocalChatErrorCode
  readonly statusCode: number
  readonly detail?: string

  constructor(code: LocalChatErrorCode, message: string, statusCode: number, detail?: string) {
    super(message)
    this.name = 'LocalChatServiceError'
    this.code = code
    this.statusCode = statusCode
    this.detail = detail
  }
}

const userMessages: Record<LocalChatErrorCode, string> = {
  COMPACTION_FAILED: 'Не удалось сжать контекст локальной моделью. История сохранена. Повторите запрос или выберите другую стратегию сжатия.',
  RAG_UNAVAILABLE: 'Не удалось выполнить локальный поиск. Проверьте RAG-индекс и установленную embedding-модель в Ollama.',
  OLLAMA_UNAVAILABLE: 'Ollama сейчас недоступна. Убедитесь, что приложение Ollama запущено, и повторите запрос.',
  MODEL_NOT_FOUND: 'Эта модель не установлена в Ollama. Обновите список моделей или выберите другую.',
  MODEL_NOT_LOCAL: 'В локальном чате можно использовать только модель, установленную на этом компьютере.',
  MODEL_UNSUPPORTED: 'Эта модель не поддерживает текстовую генерацию в Ollama.',
  MODEL_LOAD_FAILED: 'Не удалось загрузить модель. Проверьте свободную память и настройки Ollama.',
  MODEL_OUT_OF_MEMORY: 'Для загрузки модели не хватило памяти. Выберите модель меньшего размера.',
  GENERATION_FAILED: 'Ollama остановила генерацию с ошибкой. Попробуйте ещё раз.',
  STREAM_INTERRUPTED: 'Поток ответа оборвался до завершения генерации. Частичный ответ сохранён.',
  EMPTY_RESPONSE: 'Модель завершила генерацию, не создав текстовый ответ.',
  CONTEXT_LIMIT: 'Запрос не помещается в контекст модели. Измените стратегию сжатия, увеличьте контекст или уменьшите ограничение ответа в настройках.',
  LOCAL_MODEL_BUSY: 'Локальная модель уже обрабатывает запрос в другом диалоге. Повторите после завершения.',
  REQUEST_CONFLICT: 'Этот запрос уже принят с другими данными. Обновите страницу и повторите отправку.',
  REQUEST_CANCELLED: 'Запрос отменён до начала генерации.',
  REQUEST_TIMEOUT: 'Запрос превысил допустимое время ожидания. Частичный ответ сохранён.',
  SERVER_RESTART: 'Сервер перезапустился во время генерации. Частичный ответ сохранён.',
  CANCEL_TIMEOUT: 'Ollama ещё завершает отменённый запрос. Обновите историю перед новой отправкой.',
  PERSISTENCE_FAILED: 'Не удалось сохранить ответ в локальной базе данных.',
  INVALID_REQUEST: 'Запрос содержит неверные данные.',
  SESSION_NOT_FOUND: 'Локальный диалог не найден.',
}

export function localChatError(code: LocalChatErrorCode): LocalChatError {
  return { code, message: userMessages[code] }
}

export function isOutOfMemoryMessage(message: string): boolean {
  return /(?:out of memory|(?:not enough|insufficient|low) (?:system )?memory|(?:failed|unable|cannot|can't) to allocate|memory allocation|requires more system memory|too large for system memory)/iu.test(message)
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '')
}

export function toLocalChatServiceError(error: unknown): LocalChatServiceError {
  if (error instanceof LocalChatServiceError) return error

  const record = typeof error === 'object' && error !== null ? error as Record<string, unknown> : undefined
  const status = typeof record?.statusCode === 'number' ? record.statusCode
    : typeof record?.status === 'number' ? record.status
      : undefined
  const code = typeof record?.code === 'string' ? record.code : ''
  const message = getErrorMessage(error)

  if (code === 'SESSION_NOT_FOUND') return new LocalChatServiceError('SESSION_NOT_FOUND', userMessages.SESSION_NOT_FOUND, 404)
  if (code === 'REQUEST_CONFLICT') return new LocalChatServiceError('REQUEST_CONFLICT', userMessages.REQUEST_CONFLICT, 409)
  if (code === 'LOCAL_MODEL_BUSY') return new LocalChatServiceError('LOCAL_MODEL_BUSY', userMessages.LOCAL_MODEL_BUSY, 409)
  if (code === 'REQUEST_CANCELLED') return new LocalChatServiceError('REQUEST_CANCELLED', userMessages.REQUEST_CANCELLED, 409)
  if (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_')) {
    return new LocalChatServiceError('PERSISTENCE_FAILED', userMessages.PERSISTENCE_FAILED, 503)
  }

  if (record?.name === 'TimeoutError' || code === 'LOCAL_REQUEST_TIMEOUT') {
    return new LocalChatServiceError('REQUEST_TIMEOUT', userMessages.REQUEST_TIMEOUT, 504)
  }
  if (status === 404 || /model .+ not found|model not found/iu.test(message)) {
    return new LocalChatServiceError('MODEL_NOT_FOUND', userMessages.MODEL_NOT_FOUND, 404, message)
  }
  if (status === 400 && /(?:context|prompt is too long|input length|num_ctx)/iu.test(message)) {
    return new LocalChatServiceError('CONTEXT_LIMIT', userMessages.CONTEXT_LIMIT, 422, message)
  }
  if (isOutOfMemoryMessage(message)) {
    return new LocalChatServiceError('MODEL_OUT_OF_MEMORY', userMessages.MODEL_OUT_OF_MEMORY, 503, message)
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
    return new LocalChatServiceError('OLLAMA_UNAVAILABLE', userMessages.OLLAMA_UNAVAILABLE, 503, message)
  }
  if (typeof status === 'number' && status >= 500) {
    return new LocalChatServiceError('GENERATION_FAILED', userMessages.GENERATION_FAILED, 502, message)
  }
  return new LocalChatServiceError('GENERATION_FAILED', userMessages.GENERATION_FAILED, 502, message)
}
