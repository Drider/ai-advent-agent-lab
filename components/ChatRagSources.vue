<script setup lang="ts">
import { computed } from 'vue'
import type { RagMessageMetadata, RagSource } from '~/shared/rag'
import { ragAnswerPresentation, ragSourceId } from '~/utils/rag-presentation'

const props = defineProps<{ rag?: RagMessageMetadata; answerText?: string; messageId: string }>()
const numberFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 })
const presentation = computed(() => ragAnswerPresentation(props.answerText ?? '', props.rag))
const sources = computed(() => props.rag?.mode === 'on' ? props.rag.sources.map(source => ({
  ...source,
  location: location(source),
  quotes: presentation.value.quotes.filter(quote => quote.citationId === source.citationId),
})) : [])
const comparisonColumns = computed(() => {
  const comparison = props.rag?.mode === 'on' ? props.rag.comparison : undefined
  if (!comparison?.before) return []
  const restored = props.rag?.mode === 'on' && props.rag.queryResolution === 'contextualized'
  return [
    { search: comparison.before, label: restored ? 'До восстановления' : 'Исходный вопрос' },
    { search: comparison.after, label: restored ? 'После восстановления' : 'После переформулировки' },
  ]
})

function location(source: Pick<RagSource, 'sourceSpans'>): string {
  return source.sourceSpans.map((span) => {
    if (span.page !== undefined) return `стр. ${span.page}`
    if (span.lineStart !== undefined) return `строки ${span.lineStart}${span.lineEnd === undefined || span.lineEnd === span.lineStart ? '' : `–${span.lineEnd}`}`
    return undefined
  }).filter((value): value is string => value !== undefined).join(', ')
}
</script>

<template>
  <section class="chat-rag-sources" aria-label="Источники ответа">
    <div class="chat-rag-sources__header">
      <strong>Источники</strong>
      <UBadge v-if="props.rag" color="neutral" variant="subtle">{{ props.rag.mode === 'on' ? 'С RAG' : 'Без RAG' }}</UBadge>
    </div>
    <p v-if="!props.rag" class="chat-rag-sources__empty">Сведения об источниках не сохранены.</p>
    <p v-else-if="props.rag.mode === 'off'" class="chat-rag-sources__empty">Источники не использовались: RAG отключён.</p>
    <template v-else>
      <p v-if="props.rag.queryResolution === 'needs_clarification'" class="chat-rag-sources__empty">Поиск не выполнен: требуется уточнение вопроса. {{ props.rag.clarificationQuestion }}</p>
      <p v-else-if="props.rag.status === 'no_matches'" class="chat-rag-sources__empty">Источники не найдены.</p>
      <p v-else-if="props.rag.answerCheck?.status === 'no_answer'" class="chat-rag-sources__empty">Фрагменты найдены, но не подтвердили ответ.</p>
      <p v-else-if="props.rag.answerCheck?.status === 'invalid_answer'" class="chat-rag-sources__empty">Цитаты не проверены. Показан исходный ответ модели.</p>
      <ol v-if="sources.length" class="chat-rag-sources__list" aria-label="Источники ответа">
        <li v-for="source in sources" :id="ragSourceId(props.messageId, source.citationId)" :key="source.chunkId" tabindex="-1" class="chat-rag-sources__item">
          <div class="chat-rag-sources__source-header">
            <span class="chat-rag-sources__number">[{{ source.citationId }}]</span>
            <p class="chat-rag-sources__title">{{ source.title }}</p>
            <span v-if="presentation.quotes.length" class="chat-rag-sources__status">{{ source.quotes.length ? 'В ответе' : 'Только контекст' }}</span>
          </div>
          <p class="chat-rag-sources__location">
            {{ source.source }}<template v-if="source.sectionPath.length"> · {{ source.sectionPath.join(' / ') }}</template><template v-if="source.location"> · {{ source.location }}</template>
          </p>
          <details v-if="source.quotes.length" class="chat-rag-sources__quotes">
            <summary>Проверенные цитаты: {{ source.quotes.length }}</summary>
            <blockquote v-for="(quote, index) in source.quotes" :key="index" class="chat-rag-sources__quote">{{ quote.quote }}</blockquote>
          </details>
          <details class="chat-rag-sources__excerpt">
            <summary>Полный фрагмент · similarity {{ numberFormatter.format(source.score) }}</summary>
            <pre>{{ source.text }}</pre>
            <p class="chat-rag-sources__location">ID: {{ source.chunkId }}<template v-if="source.retrieval"> · {{ source.retrieval.channels.join(' + ') }}</template></p>
          </details>
        </li>
      </ol>
      <details v-if="props.rag.comparison" class="chat-rag-sources__comparison">
        <summary>{{ props.rag.queryResolution === 'contextualized' ? 'Сравнить поиск до и после восстановления' : 'Сравнить исходный поиск и переформулированный' }}</summary>
        <p v-if="props.rag.comparison.status === 'unavailable'" class="chat-rag-sources__empty">Исходную выдачу получить не удалось.</p>
        <p v-else-if="props.rag.comparison.status === 'unchanged'" class="chat-rag-sources__empty">Поисковый запрос не изменился.</p>
        <div v-else-if="props.rag.comparison.before" class="chat-rag-sources__comparison-grid">
          <div v-for="column in comparisonColumns" :key="column.search.query" class="chat-rag-sources__comparison-column">
            <strong>{{ column.label }}</strong>
            <p class="chat-rag-sources__query">{{ column.search.query }}</p>
            <ol v-if="column.search.sources.length" class="chat-rag-sources__comparison-list">
              <li v-for="(source, index) in column.search.sources" :key="source.chunkId">
                <span>{{ index + 1 }}. {{ source.title }}</span>
                <span class="chat-rag-sources__location">{{ source.source }}<template v-if="source.sectionPath.length"> · {{ source.sectionPath.join(' / ') }}</template></span>
                <span class="chat-rag-sources__location">{{ source.chunkId }} · similarity {{ numberFormatter.format(source.score) }}<template v-if="source.includedInPrompt"> · в контексте ответа</template></span>
                <pre>{{ source.text }}</pre>
              </li>
            </ol>
            <p v-else class="chat-rag-sources__empty">Источники не найдены.</p>
          </div>
        </div>
        <p v-if="props.rag.comparison.status === 'ready'" class="chat-rag-sources__location">
          Для ответа использована {{ props.rag.queryResolution === 'contextualized' ? 'выдача после восстановления' : 'выдача по изменённому запросу' }}.
        </p>
      </details>
      <details class="chat-rag-sources__search">
        <summary>Детали поиска · {{ numberFormatter.format(props.rag.durationMs / 1000) }} с</summary>
        <p class="chat-rag-sources__location">Исходный вопрос: {{ props.rag.originalQuery ?? 'не сохранён' }}</p>
        <p class="chat-rag-sources__location">Поисковый запрос: {{ props.rag.searchQuery ?? props.rag.originalQuery ?? 'не сохранён' }}</p>
        <p v-if="props.rag.queryResolution === 'contextualized'" class="chat-rag-sources__location">Вопрос восстановлен по истории диалога.</p>
        <p v-else-if="props.rag.queryResolution === 'standalone'" class="chat-rag-sources__location">Вопрос понятен без восстановления из истории.</p>
        <p v-else-if="props.rag.queryResolution === 'needs_clarification'" class="chat-rag-sources__location">Для восстановления смысла требуется уточнение.</p>
        <p v-if="props.rag.rewriteFallbackReason" class="chat-rag-sources__location">Автоматическое восстановление вопроса не выполнено.</p>
      </details>
    </template>
  </section>
</template>

<style scoped>
.chat-rag-sources { min-width: 0; margin-top: .85rem; font-size: .78rem; line-height: 1.5; }
.chat-rag-sources__header, .chat-rag-sources__source-header { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem; }
.chat-rag-sources__header { color: #334155; }
.chat-rag-sources__list, .chat-rag-sources__comparison-list { display: grid; margin: .55rem 0 0; border: 1px solid #e2e8f0; border-radius: .55rem; padding: 0; list-style: none; }
.chat-rag-sources__item, .chat-rag-sources__comparison-list li { min-width: 0; padding: .65rem .8rem; scroll-margin-block: 1rem; }
.chat-rag-sources__item:target { background: #f8fafc; outline: 2px solid #94a3b8; outline-offset: -2px; }
.chat-rag-sources__item + .chat-rag-sources__item, .chat-rag-sources__comparison-list li + li { border-top: 1px solid #e2e8f0; }
.chat-rag-sources__number { flex-shrink: 0; border-radius: .3rem; padding: .05rem .3rem; color: #334155; background: #f1f5f9; font-weight: 600; }
.chat-rag-sources__title { flex: 1 1 10rem; min-width: 0; color: #334155; font-weight: 600; }
.chat-rag-sources__status { color: #64748b; font-size: .7rem; }
.chat-rag-sources__title, .chat-rag-sources__location, .chat-rag-sources__query { margin: 0; overflow-wrap: anywhere; }
.chat-rag-sources__location, .chat-rag-sources__empty { color: #64748b; }
.chat-rag-sources__empty { margin: .35rem 0; }
.chat-rag-sources__quote { margin: .6rem 0; border-left: 2px solid #94a3b8; padding: .15rem 0 .15rem .65rem; color: #334155; white-space: pre-wrap; overflow-wrap: anywhere; }
.chat-rag-sources__excerpt, .chat-rag-sources__quotes, .chat-rag-sources__search, .chat-rag-sources__comparison { margin-top: .45rem; }
.chat-rag-sources summary { width: fit-content; color: #475569; cursor: pointer; }
.chat-rag-sources summary:hover { color: #1d4ed8; }
.chat-rag-sources summary:focus-visible { border-radius: .2rem; outline: 2px solid #2563eb; outline-offset: 3px; }
.chat-rag-sources pre { max-height: 12rem; overflow: auto; margin: .35rem 0 0; padding: .6rem; border-radius: .4rem; background: #f8fafc; color: #334155; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.chat-rag-sources__comparison-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .75rem; margin-top: .6rem; }
.chat-rag-sources__comparison-column { min-width: 0; }
.chat-rag-sources__query { margin-top: .3rem; color: #64748b; }
@media (max-width: 640px) { .chat-rag-sources__comparison-grid { grid-template-columns: 1fr; } }
</style>
