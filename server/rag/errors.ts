export function ragPreparationErrorMessage(error: unknown): string {
  if (error instanceof Error && /rag:migrate/u.test(error.message)) return error.message
  if (error instanceof Error && /RAG-контекст|готового RAG-индекса|RAG embedding configuration/iu.test(error.message)) return error.message
  return 'Не удалось подготовить контекст RAG. Проверьте индекс и настройки поисковых провайдеров.'
}
