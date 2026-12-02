import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Chunk, ComparisonReport, SourceGroup, Strategy } from './types.ts'

const GROUPS: SourceGroup[] = ['docs', 'book', 'code']

function fencedBlock(value: string): string {
  const runs = value.match(/`{3,}/gu) ?? []
  const longest = runs.reduce((maximum, run) => Math.max(maximum, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${value.trimEnd()}\n${fence}`
}

export async function writeAnalysisArtifacts(
  directory: string,
  report: ComparisonReport,
  chunks: Record<Strategy, Chunk[]>,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const reportJson = JSON.stringify(report, null, 2) + '\n'
  const lines = ['# Сравнение нарезки RAG', '', `Пара эксперимента: \`${report.pairId}\``, `Корпус: \`${report.corpusHash}\``, '',
    `Документация: ${report.corpus.docsProseChars} символов текста; минимум ${report.corpus.documentationMinimum}.`,
    `Книга: ${report.corpus.pages} страниц, ${report.corpus.pdfChars} извлечённых символов; пустые страницы: ${report.corpus.emptyPages.length ? report.corpus.emptyPages.join(', ') : 'нет'}.`,
    `Файлы кода: ${report.corpus.codeChars} символов.`, '',
    `Эмбеддинги: ${report.embeddingStatus === 'ready' ? 'готовы' : report.embeddingStatus === 'failed' ? 'ошибка' : 'не создавались'}${report.embeddingCacheHits === undefined ? '' : `; cache hits ${report.embeddingCacheHits}; новых входов ${report.embeddedInputs ?? 0}`}${report.inputTokens === undefined ? '' : `; токены API ${report.inputTokens}`}.`, '',
    '| Стратегия | Источники | Чанки | Мин. | Медиана | Среднее | p95 | Макс. | Forced split |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|']
  for (const strategy of ['fixed', 'structure'] as const) {
    for (const group of GROUPS) {
      const value = report.strategies[strategy].groups[group]
      lines.push(`| ${strategy} | ${group} | ${value.sizes.count} | ${value.sizes.min ?? '—'} | ${value.sizes.median ?? '—'} | ${value.sizes.mean?.toFixed(1) ?? '—'} | ${value.sizes.p95 ?? '—'} | ${value.sizes.max ?? '—'} | ${value.boundaryCounts.forced_split_chunks ?? 0} |`)
    }
  }
  lines.push('', '## Структурные разрывы', '',
    '| Стратегия | Источник | Вид | Метод обнаружения | Проверено чанков | Затронуто | Частично оценено | Не оценено | Границ разрыва |',
    '|---|---|---|---|---:|---:|---:|---:|---:|')
  const metricNames = ['sentence', 'function', 'table', 'list', 'code_block', 'heading_without_body', 'body_without_heading', 'code_without_signature', 'table_without_header'] as const
  for (const strategy of ['fixed', 'structure'] as const) {
    for (const group of GROUPS) {
      const groupReport = report.strategies[strategy].groups[group]
      const groupChunkIds = new Set(chunks[strategy].filter(chunk => chunk.group === group).map(chunk => chunk.chunkId))
      for (const metric of metricNames) {
        const counts = groupReport.issues[metric]
        const methods = [...new Set(report.issues
          .filter(issue => issue.kind === metric && groupChunkIds.has(issue.chunkId))
          .map(issue => issue.method))]
        lines.push(`| ${strategy} | ${group} | ${metric} | ${methods.join(', ') || '—'} | ${counts.evaluatedChunks} | ${counts.affectedChunks} | ${counts.partialChunks} | ${counts.notEvaluatedChunks} | ${groupReport.boundaryCounts[metric] ?? 0} |`)
      }
    }
  }
  lines.push('', 'Число затронутых чанков и число разорванных границ показывают разные вещи. У разных метрик знаменатель различается; `не оценено` означает, что парсер не может подтвердить отсутствие разрыва.', '',
    `Пробельных символов вне непустых чанков: fixed ${report.skippedWhitespaceChars.fixed}, structure ${report.skippedWhitespaceChars.structure}.`, '',
    '## Примеры обнаруженных проблем', '')
  if (!report.examples.length) lines.push('Проблемные чанки автоматически не обнаружены. Проверьте раздел `review-sample.md`: отсутствие флага не доказывает смысловую полноту.')
  for (const example of report.examples.slice(0, 40)) {
    lines.push(`### ${example.strategy} / ${example.issue.kind}: ${example.title}`, '', `Источник: \`${example.source}\`; чанк: \`${example.issue.chunkId}\`; метод: ${example.issue.method}.`, '',
      'До фрагмента:', '', fencedBlock(example.before || '(начало источника)'), '', 'Фрагмент чанка:', '', fencedBlock(example.text), '', 'После фрагмента:', '', fencedBlock(example.after || '(конец источника)'), '')
  }
  await Promise.all([
    writeFile(join(directory, 'comparison.json'), reportJson, { encoding: 'utf8', mode: 0o600 }),
    writeFile(join(directory, 'comparison.md'), lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 }),
    ...(['fixed', 'structure'] as const).map(strategy => writeFile(
      join(directory, `${strategy}.chunks.jsonl`),
      chunks[strategy].map(chunk => JSON.stringify({
        ...chunk,
        qualityFlags: [...new Set(report.issues.filter(issue => issue.chunkId === chunk.chunkId).map(issue => issue.kind))],
        qualityIssues: report.issues.filter(issue => issue.chunkId === chunk.chunkId),
      })).join('\n') + (chunks[strategy].length ? '\n' : ''),
      { encoding: 'utf8', mode: 0o600 },
    )),
    writeFile(join(directory, 'review-sample.md'), reviewSample(report, chunks), { encoding: 'utf8', mode: 0o600 }),
  ])
}

function reviewSample(report: ComparisonReport, chunks: Record<Strategy, Chunk[]>): string {
  const lines = ['# Ручная проверка примеров', '', 'Выборка стабильна для одного и того же набора чанков. Прочитайте каждый фрагмент отдельно; отметьте «подтверждено» или «ложная тревога» и укажите причину.', '']
  for (const strategy of ['fixed', 'structure'] as const) {
    for (const group of GROUPS) {
      lines.push(`## ${strategy} / ${group}`, '')
      const ids = report.reviewSampleIds[strategy][group] ?? []
      for (const id of ids) {
        const chunk = chunks[strategy].find(item => item.chunkId === id)
        if (!chunk) continue
        const documentChunks = chunks[strategy].filter(item => item.snapshotId === chunk.snapshotId).sort((a, b) => a.start - b.start)
        const index = documentChunks.findIndex(item => item.chunkId === chunk.chunkId)
        const previous = documentChunks[index - 1]
        const next = documentChunks[index + 1]
        const issues = report.issues.filter(issue => issue.chunkId === chunk.chunkId)
        const reasons = [...new Set(issues.map(issue => `${issue.kind} (${issue.method})`))]
        const before = previous?.text.slice(-120).trim() || '(начало источника)'
        const after = next?.text.slice(0, 120).trim() || '(конец источника)'
        lines.push(`### ${chunk.title}`, '', `Чанк: \`${id}\``, `Источник: \`${chunk.source}\``, `Раздел: ${chunk.sectionPath.join(' / ') || 'без заголовка'}`, `Диапазон документа: ${chunk.start}-${chunk.end}`, `Страницы/строки: ${chunk.sourceSpans.map(span => span.page !== undefined ? `стр. ${span.page}` : `стр. ${span.lineStart}-${span.lineEnd}`).join(', ') || 'неизвестны'}`, `Размер: ${chunk.charCount} символов`, `Причина выборки: ${reasons.length ? reasons.join(', ') : 'первые пять чанков группы и стратегии'}`, '', 'Перед чанком:', '', fencedBlock(before), '', 'Чанк:', '', fencedBlock(chunk.text), '', 'После чанка:', '', fencedBlock(after), '', 'Результат проверки: ____________________', '')
      }
    }
  }
  return lines.join('\n')
}
