<script setup lang="ts">
import { computed } from 'vue'
import type { RagMessageMetadata, RagSource } from '~/shared/rag'
import { ragAnswerPresentation, ragSourceId } from '~/utils/rag-presentation'

const props = defineProps<{ rag: RagMessageMetadata; answerText?: string; messageId: string }>()
const numberFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 })
const presentation = computed(() => ragAnswerPresentation(props.answerText ?? '', props.rag))
const sources = computed(() => props.rag.mode === 'on' ? props.rag.sources.map(source => ({
  ...source,
  location: location(source),
  quotes: presentation.value.quotes.filter(quote => quote.citationId === source.citationId),
})) : [])

function location(source: RagSource): string {
  return source.sourceSpans.map((span) => {
    if (span.page !== undefined) return `стр. ${span.page}`
    if (span.lineStart !== undefined) return `строки ${span.lineStart}${span.lineEnd === undefined || span.lineEnd === span.lineStart ? '' : `–${span.lineEnd}`}`
    return undefined
  }).filter((value): value is string => value !== undefined).join(', ')
}
</script>

<template>
  <div class="chat-rag-sources">
    <div class="chat-rag-sources__header">
      <UBadge color="neutral" variant="subtle">{{ props.rag.mode === 'on' ? 'С RAG' : 'Без RAG' }}</UBadge>
    </div>
    <template v-if="props.rag.mode === 'on'">
      <p v-if="props.rag.status === 'no_matches'" class="chat-rag-sources__empty" role="status">Релевантные фрагменты в корпусе не найдены.</p>
      <p v-else-if="props.rag.answerCheck?.status === 'no_answer'" class="chat-rag-sources__empty">Найденные фрагменты не подтвердили ответ.</p>
      <p v-else-if="props.rag.answerCheck?.status === 'invalid_answer'" class="chat-rag-sources__empty">Цитаты не проверены. Показан исходный ответ модели.</p>
      <details v-if="sources.length" class="chat-rag-sources__details">
        <summary class="chat-rag-sources__heading">Источники: {{ sources.length }} <span class="chat-rag-sources__count">· Цитаты: {{ presentation.quotes.length }}</span></summary>
        <ol class="chat-rag-sources__list" aria-label="Источники ответа и переданный контекст">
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
              <summary>Цитаты: {{ source.quotes.length }}</summary>
              <blockquote v-for="(quote, index) in source.quotes" :key="index" class="chat-rag-sources__quote">{{ quote.quote }}</blockquote>
            </details>
            <details class="chat-rag-sources__excerpt">
              <summary>Полный фрагмент</summary>
              <pre>{{ source.text }}</pre>
              <p class="chat-rag-sources__location">ID: {{ source.chunkId }} · similarity {{ numberFormatter.format(source.score) }}<template v-if="source.retrieval"> · {{ source.retrieval.channels.join(' + ') }}</template></p>
            </details>
          </li>
        </ol>
      </details>
      <details class="chat-rag-sources__search">
        <summary>Детали поиска · {{ numberFormatter.format(props.rag.durationMs / 1000) }} с</summary>
        <p v-if="props.rag.searchQuery && props.rag.searchQuery !== props.rag.originalQuery" class="chat-rag-sources__location">Поисковый запрос: {{ props.rag.searchQuery }}</p>
        <p v-else class="chat-rag-sources__location">Поиск по исходному вопросу</p>
        <p v-if="props.rag.rewriteFallbackReason" class="chat-rag-sources__location">Уточнение поискового запроса недоступно; использован исходный вопрос.</p>
      </details>
    </template>
  </div>
</template>

<style scoped>
.chat-rag-sources { min-width: 0; margin-top: .85rem; font-size: .78rem; line-height: 1.5; }
.chat-rag-sources__header, .chat-rag-sources__source-header { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem; }
.chat-rag-sources__details { margin-top: .5rem; }
.chat-rag-sources__heading { color: #334155; font: inherit; font-weight: 600; }
.chat-rag-sources__count { color: #64748b; font-weight: 400; }
.chat-rag-sources__list { display: grid; margin: .6rem 0 0; border: 1px solid #e2e8f0; border-radius: .55rem; padding: 0; list-style: none; }
.chat-rag-sources__item { min-width: 0; padding: .7rem .8rem; scroll-margin-block: 1rem; }
.chat-rag-sources__item:target { background: #f8fafc; outline: 2px solid #94a3b8; outline-offset: -2px; }
.chat-rag-sources__item + .chat-rag-sources__item { border-top: 1px solid #e2e8f0; }
.chat-rag-sources__number { flex-shrink: 0; border-radius: .3rem; padding: .05rem .3rem; color: #334155; background: #f1f5f9; font-weight: 600; }
.chat-rag-sources__title { flex: 1 1 10rem; min-width: 0; color: #334155; font-weight: 600; }
.chat-rag-sources__status { color: #64748b; font-size: .7rem; }
.chat-rag-sources__title, .chat-rag-sources__location { margin: 0; overflow-wrap: anywhere; }
.chat-rag-sources__source-header + .chat-rag-sources__location { margin-top: .25rem; font-size: .72rem; }
.chat-rag-sources__location, .chat-rag-sources__empty { color: #64748b; }
.chat-rag-sources__quote { margin: .6rem 0; border-left: 2px solid #94a3b8; padding: .15rem 0 .15rem .65rem; color: #334155; white-space: pre-wrap; overflow-wrap: anywhere; }
.chat-rag-sources__excerpt, .chat-rag-sources__quotes { margin-top: .45rem; }
.chat-rag-sources summary { width: fit-content; color: #475569; cursor: pointer; }
.chat-rag-sources summary:hover { color: #1d4ed8; }
.chat-rag-sources summary:focus-visible { border-radius: .2rem; outline: 2px solid #2563eb; outline-offset: 3px; }
.chat-rag-sources__excerpt pre { max-height: 16rem; overflow: auto; margin: .4rem 0 0; padding: .65rem; border-radius: .4rem; background: #f8fafc; color: #334155; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.chat-rag-sources__search { margin-top: .5rem; font-size: .72rem; }
.chat-rag-sources__search .chat-rag-sources__location { margin-top: .35rem; }
</style>
