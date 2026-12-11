<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { validateContextStrategySettings, type ChatContextStrategySettings } from '~/shared/chat'
import type { LocalSession } from '~/shared/local-chat'

const open = defineModel<boolean>('open', { required: true })
const props = defineProps<{ sessionId: string; settings: ChatContextStrategySettings }>()
const emit = defineEmits<{
  saved: [settings: ChatContextStrategySettings]
  busyChange: [busy: boolean]
}>()

const draft = ref<ChatContextStrategySettings>({ ...props.settings })
const saving = shallowRef(false)
const error = shallowRef<string | null>(null)
const validSettings = computed(() => {
  const settings = { ...draft.value }
  if (settings.strategy !== 'summary') settings.messageThreshold = props.settings.messageThreshold
  if (settings.strategy !== 'sliding_window' && settings.strategy !== 'sticky_facts') settings.windowSize = props.settings.windowSize
  try { return validateContextStrategySettings(settings) } catch { return null }
})
const description = computed(() => {
  switch (draft.value.strategy) {
    case 'summary': return 'Модель создаёт сводку старой истории и получает её вместе с хвостом диалога: не менее 10 последних сообщений. Сжатие запускается по порогу сообщений или при заполнении 70% контекста.'
    case 'sliding_window': return 'В запрос попадают только последние N сообщений, включая текущий вопрос. Более ранняя история остаётся в диалоге, но модель её не видит.'
    case 'sticky_facts': return 'Модель сохраняет ключевые факты из сообщений пользователя и получает их вместе с последними N сообщениями. Факты обновляются перед ответом.'
    case 'off': return 'Модель получает всю доступную историю. При переполнении контекста запрос остановится с понятной ошибкой.'
  }
})

watch(open, (isOpen) => {
  if (!isOpen) return
  draft.value = { ...props.settings }
  error.value = null
})

async function save(): Promise<void> {
  if (saving.value || !validSettings.value) return
  saving.value = true
  emit('busyChange', true)
  error.value = null
  try {
    const session = await $fetch<LocalSession>(`/api/local/sessions/${props.sessionId}/context-strategy`, {
      method: 'PATCH', body: validSettings.value,
    })
    emit('saved', session.contextStrategy)
    open.value = false
  } catch (caughtError) {
    const data = (caughtError as { data?: { error?: { message?: unknown } } } | null)?.data
    error.value = typeof data?.error?.message === 'string' ? data.error.message : 'Не удалось сохранить настройки сжатия. Попробуйте ещё раз.'
  } finally {
    saving.value = false
    emit('busyChange', false)
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Сжатие контекста"
    description="Настройки для этого локального диалога"
    :dismissible="!saving"
    :close="!saving"
    :ui="{ content: 'max-w-lg', footer: 'justify-end' }"
  >
    <template #close="{ ui }">
      <UButton color="neutral" variant="ghost" icon="i-lucide-x" :class="ui.close()" aria-label="Закрыть настройки сжатия" :disabled="saving" />
    </template>
    <template #body>
      <form id="local-context-settings" class="context-settings" @submit.prevent="save">
        <label class="context-settings__field">
          <span>Стратегия сжатия</span>
          <select v-model="draft.strategy" :disabled="saving" aria-describedby="local-context-strategy-description">
            <option value="summary">Summary — сводка истории</option>
            <option value="sliding_window">Sliding Window — последние сообщения</option>
            <option value="sticky_facts">Sticky Facts — ключевые факты</option>
            <option value="off">Без сжатия</option>
          </select>
        </label>
        <p id="local-context-strategy-description" class="context-settings__hint">{{ description }}</p>

        <label v-if="draft.strategy === 'summary'" class="context-settings__field">
          <span id="local-summary-threshold-label">Порог сжатия, сообщений</span>
          <input v-model.number="draft.messageThreshold" type="number" min="12" max="10000" step="1" required :disabled="saving" aria-labelledby="local-summary-threshold-label" aria-describedby="local-summary-threshold-hint">
          <small id="local-summary-threshold-hint">От 12 до 10 000. Считаются сообщения пользователя и модели. Не менее 10 последних сообщений сохраняются без сжатия; хвост начинается с вопроса пользователя.</small>
        </label>
        <label v-else-if="draft.strategy === 'sliding_window' || draft.strategy === 'sticky_facts'" class="context-settings__field">
          <span id="local-context-window-label">Последних сообщений в контексте</span>
          <input v-model.number="draft.windowSize" type="number" min="1" max="10000" step="1" required :disabled="saving" aria-labelledby="local-context-window-label" aria-describedby="local-context-window-hint">
          <small id="local-context-window-hint">От 1 до 10 000, включая текущий вопрос. Считаются сообщения пользователя и модели.</small>
        </label>

        <p class="context-settings__notice">Сводку и факты создаёт выбранная модель Ollama на этом компьютере. Это может увеличить время ответа. Полная история сообщений сохраняется.</p>
        <p v-if="!validSettings" class="context-settings__error" role="alert">Введите целое число в указанном диапазоне.</p>
        <p v-if="error" class="context-settings__error" role="alert">{{ error }}</p>
      </form>
    </template>
    <template #footer>
      <UButton color="neutral" variant="outline" :disabled="saving" @click="open = false">Отмена</UButton>
      <UButton color="neutral" type="submit" form="local-context-settings" :loading="saving" :disabled="saving || !validSettings">Сохранить</UButton>
    </template>
  </UModal>
</template>

<style scoped>
.context-settings { display: grid; gap: 1rem; }
.context-settings__field { display: grid; gap: 0.4rem; color: #334155; font-size: 0.85rem; font-weight: 600; }
.context-settings__field select, .context-settings__field input { width: 100%; min-height: 2.5rem; border: 1px solid #cbd5e1; border-radius: 0.5rem; padding: 0.5rem 0.65rem; background: #fff; color: #172033; font: inherit; font-weight: 400; }
.context-settings__field select:focus-visible, .context-settings__field input:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.context-settings__hint, .context-settings__notice, .context-settings__field small { margin: 0; color: #64748b; font-size: 0.8rem; font-weight: 400; line-height: 1.5; }
.context-settings__notice { border-top: 1px solid #e2e8f0; padding-top: 1rem; }
.context-settings__error { margin: 0; color: #991b1b; font-size: 0.8rem; }
</style>
