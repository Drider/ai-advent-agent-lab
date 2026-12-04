<script setup lang="ts">
import type { RagMessageMetadata } from '~/shared/rag'

const props = defineProps<{ rag: RagMessageMetadata }>()
const numberFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 })

function location(source: Extract<RagMessageMetadata, { mode: 'on' }>['sources'][number]): string {
  return source.sourceSpans.map((span) => {
    if (span.page !== undefined) return `стр. ${span.page}`
    if (span.lineStart !== undefined) return `строки ${span.lineStart}${span.lineEnd === undefined || span.lineEnd === span.lineStart ? '' : `–${span.lineEnd}`}`
    return undefined
  }).filter((value): value is string => value !== undefined).join(', ')
}
</script>

<template>
  <div class="chat-rag-sources">
    <UBadge color="neutral" variant="subtle">{{ props.rag.mode === 'on' ? 'С RAG' : 'Без RAG' }}</UBadge>
    <template v-if="props.rag.mode === 'on'">
      <p v-if="props.rag.searchQuery && props.rag.searchQuery !== props.rag.originalQuery" class="chat-rag-sources__location">Поисковый запрос: {{ props.rag.searchQuery }}</p>
      <p v-if="props.rag.rewriteFallbackReason" class="chat-rag-sources__location">Поиск по исходному вопросу</p>
      <p v-if="props.rag.status === 'no_matches'" class="chat-rag-sources__empty" role="status">Релевантные фрагменты в корпусе не найдены.</p>
      <details v-else class="chat-rag-sources__details">
        <summary>Переданный контекст · {{ props.rag.sources.length }} фрагм. · поиск {{ numberFormatter.format(props.rag.durationMs / 1000) }} с</summary>
        <ol>
          <li v-for="source in props.rag.sources" :key="source.chunkId">
            <p class="chat-rag-sources__title">[{{ source.citationId }}] {{ source.title }}</p>
            <p class="chat-rag-sources__location">
              {{ source.source }}<template v-if="source.sectionPath.length"> · {{ source.sectionPath.join(' / ') }}</template><template v-if="location(source)"> · {{ location(source) }}</template>
              · similarity {{ numberFormatter.format(source.score) }}
              <template v-if="source.retrieval"> · {{ source.retrieval.channels.join(' + ') }}<template v-if="source.retrieval.acceptedBy === 'exact_match'"> · точное совпадение</template></template>
            </p>
            <details class="chat-rag-sources__excerpt">
              <summary>Показать переданный фрагмент</summary>
              <pre>{{ source.text }}</pre>
            </details>
          </li>
        </ol>
      </details>
    </template>
  </div>
</template>

<style scoped>
.chat-rag-sources { display: flex; flex-wrap: wrap; align-items: flex-start; gap: .45rem; margin-top: .55rem; font-size: .78rem; }
.chat-rag-sources__details { flex: 1 1 16rem; }
.chat-rag-sources__details summary, .chat-rag-sources__excerpt summary { color: #475569; cursor: pointer; }
.chat-rag-sources__details ol { display: grid; gap: .65rem; margin: .55rem 0 0; padding-left: 1.4rem; }
.chat-rag-sources__title, .chat-rag-sources__location { margin: 0; overflow-wrap: anywhere; }
.chat-rag-sources__title { font-weight: 600; }
.chat-rag-sources__location, .chat-rag-sources__empty { color: #64748b; }
.chat-rag-sources__excerpt { margin-top: .35rem; }
.chat-rag-sources__excerpt pre { max-height: 16rem; overflow: auto; margin: .4rem 0 0; padding: .65rem; border-radius: .4rem; background: #f8fafc; color: #334155; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
