<script setup lang="ts">
import { shallowRef } from 'vue'
import type { LocalSession } from '~/shared/local-chat'
import type { RagMode } from '~/shared/rag'

const props = defineProps<{ sessionId: string; mode: RagMode; disabled: boolean }>()
const emit = defineEmits<{ saved: [mode: RagMode]; busyChange: [busy: boolean] }>()
const saving = shallowRef(false)
const error = shallowRef<string | null>(null)

async function changeMode(event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement
  const mode = select.value as RagMode
  select.value = props.mode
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
    <label>
      <span>Поиск по документам</span>
      <select :value="props.mode" :disabled="props.disabled || saving" @change="changeMode">
        <option value="off">Без RAG</option>
        <option value="on">С RAG</option>
      </select>
    </label>
    <span v-if="saving" role="status">Сохраняю режим…</span>
    <span v-else-if="!error">{{ props.mode === 'on' ? 'Ответы по документам с указанием источников.' : 'Обычный диалог с локальной моделью.' }}</span>
    <p v-if="error" class="local-rag-toggle__error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.local-rag-toggle { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem; color: #475569; font-size: .75rem; }
.local-rag-toggle label { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.local-rag-toggle select { min-height: 2.4rem; border: 1px solid #cbd5e1; border-radius: .45rem; padding: .4rem .6rem; background: #fff; color: #172033; font: inherit; }
.local-rag-toggle select:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.local-rag-toggle select:disabled { cursor: not-allowed; opacity: .6; }
.local-rag-toggle__error { margin: 0; color: #991b1b; }
</style>
