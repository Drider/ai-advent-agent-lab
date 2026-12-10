<script setup lang="ts">
import { computed } from 'vue'
import type { LocalChatError, LocalChatUIMessage } from '~/shared/local-chat'

const props = defineProps<{ message: LocalChatUIMessage }>()

const text = computed(() => props.message.parts
  .filter((part): part is Extract<LocalChatUIMessage['parts'][number], { type: 'text' }> => part.type === 'text')
  .map(part => part.text)
  .join(''))
const errors = computed(() => props.message.parts
  .filter((part): part is Extract<LocalChatUIMessage['parts'][number], { type: 'data-local-error' }> => part.type === 'data-local-error')
  .map(part => part.data as LocalChatError))
const limitReached = computed(() => props.message.parts.some(part => part.type === 'data-local-limit'))
</script>

<template>
  <article class="local-message" :class="`local-message--${props.message.role}`">
    <p class="local-message__role">{{ props.message.role === 'user' ? 'Вы' : 'Локальная модель' }}</p>
    <p v-if="text" class="local-message__text">{{ text }}</p>
    <p v-if="limitReached" class="local-message__limit" role="status">Достигнут лимит длины ответа модели.</p>
    <p v-for="(error, index) in errors" :key="`${error.code}-${index}`" class="local-message__error" role="status">
      {{ error.message }}
    </p>
  </article>
</template>

<style scoped>
.local-message {
  width: fit-content;
  max-width: min(52rem, 92%);
  border: 1px solid #e2e8f0;
  border-radius: 0.75rem;
  padding: 0.75rem 1rem;
  background: #fff;
}
.local-message--user { margin-left: auto; background: #f8fafc; }
.local-message__role { margin: 0 0 0.4rem; color: #64748b; font-size: 0.75rem; font-weight: 600; }
.local-message__text { margin: 0; color: #172033; line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap; }
.local-message__limit { margin: 0.4rem 0 0; color: #64748b; font-size: 0.75rem; }
.local-message__error { margin: 0.35rem 0 0; color: #9a3412; font-size: 0.875rem; line-height: 1.45; }
</style>
