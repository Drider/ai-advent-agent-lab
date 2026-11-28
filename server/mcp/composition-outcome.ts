import type { PipelineOutcome } from './composition-pipeline'

export function formatCompositionOutcome(outcome: PipelineOutcome): string {
  if (outcome.status === 'success') {
    return [
      `Цепочка завершена. Файл ${outcome.fileName} сохранён (${outcome.bytesWritten} байт).`,
      `Источники: ${outcome.sourceIds.join(', ')}.`,
      '',
      outcome.summary,
    ].join('\n')
  }

  return `Цепочка остановилась на шаге «${outcome.stoppedAt}» (${outcome.reasonCode}): ${outcome.message}`
}
