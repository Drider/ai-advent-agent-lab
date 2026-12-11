<script setup lang="ts">
import { shallowRef } from 'vue'
import type { LocalSession } from '~/shared/local-chat'
import type { RagMode } from '~/shared/rag'

const props = defineProps<{ sessionId: string; mode: RagMode; disabled: boolean }>()
const emit = defineEmits<{ saved: [mode: RagMode]; busyChange: [busy: boolean] }>()
const saving = shallowRef(false)
const error = shallowRef<string | null>(null)

async function changeMode(mode: RagMode): Promise<void> {
  if (props.disabled || saving.value || mode === props.mode) return
  saving.value = true
  error.value = null
  emit('busyChange', true)
  try {
    const session = await $fetch<LocalSession>(`/api/local/sessions/${props.sessionId}/rag-mode`, {
      method: 'PATCH', body: { mode },
    })
    emit('saved', session.ragMode)
  } catch {
    error.value = 'Не удалось сохранить режим поиска. Повторите переключение.'
  } finally {
    saving.value = false
    emit('busyChange', false)
  }
}
</script>

<template>
  <div class="local-rag-toggle">
    <div class="local-rag-toggle__group" role="group" aria-label="Режим работы с документами">
      <span class="local-rag-toggle__label">Режим агента</span>
      <button type="button" :aria-pressed="props.mode === 'off'" :disabled="props.disabled || saving" @click="changeMode('off')">Без RAG</button>
      <button type="button" :aria-pressed="props.mode === 'on'" :disabled="props.disabled || saving" @click="changeMode('on')">С RAG</button>
      <span class="local-rag-toggle__hint">Локальный корпус</span>
      <span v-if="saving" class="local-rag-toggle__state" role="status">Сохраняем…</span>
    </div>
    <p v-if="error" class="local-rag-toggle__error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.local-rag-toggle__group { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; color: #64748b; font-size: .75rem; }
.local-rag-toggle__label { color: #475569; font-weight: 600; }
.local-rag-toggle button { border: 1px solid #cbd5e1; border-radius: 999px; padding: .25rem .65rem; color: #475569; background: white; font: inherit; cursor: pointer; }
.local-rag-toggle button[aria-pressed="true"] { border-color: #334155; color: white; background: #334155; }
.local-rag-toggle button:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.local-rag-toggle button:disabled { cursor: not-allowed; opacity: .6; }
.local-rag-toggle__hint { margin-left: .15rem; }
.local-rag-toggle__state { color: #475569; }
.local-rag-toggle__error { margin: .25rem 0 0; color: #b91c1c; font-size: .78rem; }
</style>
