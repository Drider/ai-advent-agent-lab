<script setup lang="ts">
import { DefaultChatTransport } from 'ai'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useChat } from '@ai-sdk/vue'
import type { LocalChatError, LocalChatUIMessage, LocalModel, LocalSessionDetail, LocalPhase } from '~/shared/local-chat'
import type { RagMode } from '~/shared/rag'
import LocalChatMessage from '~/components/local/LocalChatMessage.vue'
import LocalRagToggle from '~/components/local/LocalRagToggle.vue'
import LocalContextSettingsModal from '~/components/local/LocalContextSettingsModal.vue'
import type { ChatContextStrategySettings } from '~/shared/chat'

const props = defineProps<{
  session: LocalSessionDetail
  models: LocalModel[]
  modelId: string
  modelError?: string | null
  modelLoading?: boolean
}>()

const emit = defineEmits<{
  'update:modelId': [value: string]
  updated: []
  busyChange: [busy: boolean]
}>()

const draft = shallowRef('')
const phase = shallowRef<LocalPhase | null>(null)
const ragMode = shallowRef(props.session.session.ragMode)
const savingRag = shallowRef(false)
const localError = shallowRef<LocalChatError | null>(null)
const cancelError = shallowRef<string | null>(null)
const isCancelling = shallowRef(false)
const activeRequestId = shallowRef<string | null>(null)
const messagesElement = ref<HTMLElement | null>(null)
const followLatestMessage = shallowRef(true)
const contextTokensDraft = ref(String(props.session.session.contextTokens))
const maxOutputTokensDraft = ref(String(props.session.session.maxOutputTokens))
const thinkEnabledDraft = ref(props.session.session.thinkEnabled)
const savingSettings = shallowRef(false)
const settingsError = shallowRef<string | null>(null)
const settingsSaved = shallowRef(false)
const contextSettingsOpen = shallowRef(false)
const savingContextSettings = shallowRef(false)
const contextStrategy = shallowRef(props.session.session.contextStrategy)
const contextStrategyLabel = computed(() => {
  switch (contextStrategy.value.strategy) {
    case 'summary': return `Summary · порог ${contextStrategy.value.messageThreshold} сообщений`
    case 'sliding_window': return `Sliding Window · ${contextStrategy.value.windowSize} сообщений`
    case 'sticky_facts': return `Sticky Facts · ${contextStrategy.value.windowSize} сообщений`
    case 'off': return 'Без сжатия'
  }
})
let localErrorIsPersisted = false
let pendingSend: { text: string; baselineIds: Set<string> } | null = null

watch(() => props.session.session, (session) => {
  ragMode.value = session.ragMode
  contextTokensDraft.value = String(session.contextTokens)
  maxOutputTokensDraft.value = String(session.maxOutputTokens)
  thinkEnabledDraft.value = session.thinkEnabled
  contextStrategy.value = session.contextStrategy
}, { immediate: true })

function toUIMessage(message: LocalSessionDetail['messages'][number]): LocalChatUIMessage {
  const parts: LocalChatUIMessage['parts'] = []
  if (message.text) parts.push({ type: 'text', text: message.text })
  if (message.error) parts.push({ type: 'data-local-error', data: message.error })
  if (message.limitReached) parts.push({ type: 'data-local-limit', data: { reached: true } })
  if (message.rag) parts.push({ type: 'data-local-rag', data: message.rag })
  return { id: message.id, role: message.role, parts }
}

const transport = new DefaultChatTransport<LocalChatUIMessage>({
  api: '/api/local/chat',
  prepareSendMessagesRequest: ({ messages }) => {
    const message = messages.at(-1)
    if (!message || message.role !== 'user') throw new Error('В сообщении нет пользовательского текста.')
    const text = message.parts
      .filter((part): part is Extract<LocalChatUIMessage['parts'][number], { type: 'text' }> => part.type === 'text')
      .map(part => part.text)
      .join('')
    if (!activeRequestId.value) throw new Error('Не удалось создать ID локального запроса.')
    return {
      body: {
        sessionId: props.session.session.id,
        requestId: activeRequestId.value,
        modelId: props.modelId,
        message: { id: message.id, text },
      },
    }
  },
})

const { messages, status, error, sendMessage, stop, clearError } = useChat<LocalChatUIMessage>({
  id: props.session.session.id,
  messages: props.session.messages.map(toUIMessage),
  transport,
  onData: (part) => {
    if (part.type === 'data-local-status') phase.value = part.data.phase
    if (part.type === 'data-local-error') {
      localError.value = part.data
      localErrorIsPersisted = true
    }
  },
  onError: (caughtError) => {
    if (!localError.value) localError.value = { code: 'GENERATION_FAILED', message: getErrorMessage(caughtError) }
    const body = typeof caughtError === 'object' && caughtError !== null && 'responseBody' in caughtError
      ? (caughtError as { responseBody?: unknown }).responseBody
      : undefined
    if (typeof body === 'string' && pendingSend) {
      try {
        const code = (JSON.parse(body) as { error?: { code?: unknown } }).error?.code
        if (['LOCAL_MODEL_BUSY', 'INVALID_REQUEST', 'SESSION_NOT_FOUND', 'REQUEST_CONFLICT'].includes(String(code))) {
          messages.value = messages.value.filter(message => pendingSend!.baselineIds.has(message.id))
          draft.value = pendingSend.text
        }
        activeRequestId.value = null
        phase.value = null
        pendingSend = null
        emit('updated')
      } catch { /* the response may contain a plain-text transport error */ }
    }
  },
  onFinish: () => {
    phase.value = null
    activeRequestId.value = null
    pendingSend = null
    emit('busyChange', false)
    emit('updated')
  },
})

let remoteRefreshTimer: ReturnType<typeof setInterval> | undefined
watch(() => props.session.lastRequest?.status === 'running' && status.value !== 'submitted' && status.value !== 'streaming', shouldRefresh => {
  if (remoteRefreshTimer) clearInterval(remoteRefreshTimer)
  remoteRefreshTimer = undefined
  if (shouldRefresh) remoteRefreshTimer = setInterval(() => emit('updated'), 1_500)
}, { immediate: true })

const latestText = computed(() => messages.value.at(-1)?.parts
  .filter((part): part is Extract<LocalChatUIMessage['parts'][number], { type: 'text' }> => part.type === 'text')
  .map(part => part.text)
  .join('') ?? '')
watch([() => messages.value.length, latestText], async () => {
  if (!followLatestMessage.value) return
  await nextTick()
  const element = messagesElement.value
  if (element) element.scrollTop = element.scrollHeight
}, { flush: 'post' })

const isBusy = computed(() => isCancelling.value
  || status.value === 'submitted'
  || status.value === 'streaming'
  || props.session.lastRequest?.status === 'running')
const parsedContextTokens = computed(() => contextTokensDraft.value.trim() ? Number(contextTokensDraft.value) : Number.NaN)
const parsedMaxOutputTokens = computed(() => maxOutputTokensDraft.value.trim() ? Number(maxOutputTokensDraft.value) : Number.NaN)
const settingsAreValid = computed(() => Number.isSafeInteger(parsedContextTokens.value)
  && parsedContextTokens.value >= 1_024
  && parsedContextTokens.value <= 131_072
  && Number.isSafeInteger(parsedMaxOutputTokens.value)
  && parsedMaxOutputTokens.value >= 1
  && parsedMaxOutputTokens.value <= 8_192
  && parsedMaxOutputTokens.value < parsedContextTokens.value)
const settingsAreDirty = computed(() => parsedContextTokens.value !== props.session.session.contextTokens
  || parsedMaxOutputTokens.value !== props.session.session.maxOutputTokens
  || thinkEnabledDraft.value !== props.session.session.thinkEnabled)
const settingsSummary = computed(() => `Контекст: ${new Intl.NumberFormat('ru-RU').format(props.session.session.contextTokens)} токенов · Ответ: до ${new Intl.NumberFormat('ru-RU').format(props.session.session.maxOutputTokens)} токенов · Размышления: ${props.session.session.thinkEnabled ? 'вкл.' : 'выкл.'}`)
const lastPromptTokensLabel = computed(() => {
  const promptTokens = props.session.lastRequest?.promptTokens
  return typeof promptTokens === 'number' ? new Intl.NumberFormat('ru-RU').format(promptTokens) : null
})
const phaseLabel = computed(() => {
  if (isCancelling.value || phase.value === 'stopping') return 'Останавливаю генерацию…'
  if (phase.value === 'checking') return 'Проверяю модель…'
  if (phase.value === 'searching') return 'Ищу фрагменты в документах…'
  if (phase.value === 'loading') return 'Загружаю модель в память…'
  if (phase.value === 'compacting') return 'Сжимаю контекст локальной моделью…'
  if (phase.value === 'thinking') return 'Модель размышляет…'
  if (phase.value === 'generating') return 'Генерирую ответ…'
  if (props.session.lastRequest?.status === 'running') return 'Запрос выполняется; его можно остановить.'
  if (status.value === 'submitted') return 'Подключаюсь к локальной модели…'
  return ''
})

watch([isBusy, savingRag, savingSettings, savingContextSettings], ([busy, rag, settings, context]) => emit('busyChange', busy || rag || settings || context), { immediate: true })
watch(() => props.session, (session) => {
  if (!isBusy.value) {
    messages.value = session.messages.map(toUIMessage)
    if (localErrorIsPersisted && session.lastRequest?.error) localError.value = null
    localErrorIsPersisted = false
  }
}, { deep: false })

function clearSettingsFeedback(): void {
  settingsError.value = null
  settingsSaved.value = false
}

async function saveSettings(): Promise<void> {
  if (isBusy.value || savingSettings.value || savingContextSettings.value || !settingsAreValid.value || !settingsAreDirty.value) return
  savingSettings.value = true
  clearSettingsFeedback()
  try {
    await $fetch(`/api/local/sessions/${props.session.session.id}/settings`, {
      method: 'PATCH',
      body: {
        contextTokens: parsedContextTokens.value,
        maxOutputTokens: parsedMaxOutputTokens.value,
        thinkEnabled: thinkEnabledDraft.value,
      },
    })
    settingsSaved.value = true
    emit('updated')
  } catch (caughtError) {
    settingsError.value = getErrorMessage(caughtError)
  } finally {
    savingSettings.value = false
  }
}

function getErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'data' in error) {
    const data = (error as { data?: { error?: { message?: unknown } } }).data
    if (typeof data?.error?.message === 'string') return data.error.message
  }
  if (typeof error === 'object' && error !== null && 'responseBody' in error) {
    const body = (error as { responseBody?: unknown }).responseBody
    if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body) as { error?: { message?: unknown } }
        if (typeof parsed.error?.message === 'string') return parsed.error.message
      } catch { /* use the generic error message below */ }
    }
  }
  return error instanceof Error ? error.message : 'Не удалось остановить запрос.'
}

async function cancelRequest(): Promise<void> {
  const requestId = activeRequestId.value
    ?? (props.session.lastRequest?.status === 'running' ? props.session.lastRequest.id : null)
  if (!requestId || isCancelling.value) return

  isCancelling.value = true
  cancelError.value = null
  try {
    await $fetch(`/api/local/sessions/${props.session.session.id}/stop`, {
      method: 'POST',
      body: { requestId },
    })
  } catch (caughtError) {
    cancelError.value = getErrorMessage(caughtError)
  } finally {
    if (status.value === 'submitted' || status.value === 'streaming') await stop()
    isCancelling.value = false
    emit('updated')
  }
}

async function submit(): Promise<void> {
  const text = draft.value
  if (!text.trim() || isBusy.value || savingRag.value || savingSettings.value || savingContextSettings.value || !props.modelId) return
  activeRequestId.value = crypto.randomUUID()
  const messageId = crypto.randomUUID()
  pendingSend = { text, baselineIds: new Set(messages.value.map(message => message.id)) }
  localError.value = null
  localErrorIsPersisted = false
  cancelError.value = null
  clearError()
  draft.value = ''
  try {
    await sendMessage({ id: messageId, role: 'user', parts: [{ type: 'text', text }] })
  } catch (caughtError) {
    localError.value = { code: 'GENERATION_FAILED', message: getErrorMessage(caughtError) }
    if (pendingSend) draft.value = pendingSend.text
    pendingSend = null
    emit('updated')
  } finally {
    activeRequestId.value = null
  }
}

function ragModeSaved(mode: RagMode): void {
  ragMode.value = mode
}

function contextStrategySaved(settings: ChatContextStrategySettings): void {
  contextStrategy.value = settings
  emit('updated')
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey) return
  event.preventDefault()
  if (!isBusy.value) void submit()
}

function trackMessageScroll(): void {
  const element = messagesElement.value
  if (element) followLatestMessage.value = element.scrollHeight - element.scrollTop - element.clientHeight < 100
}

function notifyDisconnect(): void {
  const requestId = activeRequestId.value
    ?? (props.session.lastRequest?.status === 'running' ? props.session.lastRequest.id : null)
  if (!requestId || typeof navigator === 'undefined' || !navigator.sendBeacon) return
  const body = new Blob([JSON.stringify({ requestId })], { type: 'application/json' })
  navigator.sendBeacon(`/api/local/sessions/${props.session.session.id}/stop`, body)
}

onBeforeUnmount(() => {
  if (remoteRefreshTimer) clearInterval(remoteRefreshTimer)
  notifyDisconnect()
  if (status.value === 'submitted' || status.value === 'streaming') void stop()
})

onMounted(async () => {
  await nextTick()
  if (messagesElement.value) messagesElement.value.scrollTop = messagesElement.value.scrollHeight
})

defineExpose({ cancelRequest })
</script>

<template>
  <main class="local-workspace">
    <header class="local-workspace__header">
      <div class="local-workspace__title">
        <p>Локальный чат</p>
        <h1>{{ props.session.session.title }}</h1>
      </div>
      <label class="local-workspace__model">
        <span>Модель Ollama</span>
        <select
          :value="props.modelId"
          :disabled="isBusy || savingRag || savingSettings || savingContextSettings || props.modelLoading || props.models.length === 0"
          aria-label="Выбрать установленную локальную модель"
          @change="emit('update:modelId', ($event.target as HTMLSelectElement).value)"
        >
          <option value="" disabled>Выберите модель</option>
          <option v-for="model in props.models" :key="model.id" :value="model.id">
            {{ model.id }}
          </option>
        </select>
        <span class="local-workspace__settings-summary">{{ settingsSummary }}</span>
      </label>
    </header>

    <div class="local-workspace__context-settings">
      <UButton color="neutral" variant="outline" size="sm" icon="i-lucide-shrink" :disabled="isBusy || savingSettings || savingRag || savingContextSettings" @click="contextSettingsOpen = true">
        Сжатие контекста
      </UButton>
      <span>{{ contextStrategyLabel }}</span>
    </div>
    <LocalContextSettingsModal
      v-model:open="contextSettingsOpen"
      :session-id="props.session.session.id"
      :settings="contextStrategy"
      @saved="contextStrategySaved"
      @busy-change="savingContextSettings = $event"
    />

    <details class="local-workspace__settings">
      <summary>Настройки модели</summary>
      <div class="local-workspace__settings-fields">
        <label>
          <span>Размер контекста, токенов</span>
          <input
            v-model="contextTokensDraft"
            type="text"
            inputmode="numeric"
            pattern="[0-9]*"
            :disabled="isBusy || savingSettings || savingContextSettings"
            @input="clearSettingsFeedback"
          >
          <small>От 1 024 до 131 072. Больше контекста требует больше памяти.</small>
        </label>
        <label>
          <span>Ограничение ответа, токенов</span>
          <input
            v-model="maxOutputTokensDraft"
            type="text"
            inputmode="numeric"
            pattern="[0-9]*"
            :disabled="isBusy || savingSettings || savingContextSettings"
            @input="clearSettingsFeedback"
          >
          <small>От 1 до 8 192, значение должно быть меньше размера контекста.</small>
        </label>
        <label class="local-workspace__thinking-setting">
          <input
            v-model="thinkEnabledDraft"
            type="checkbox"
            :disabled="isBusy || savingSettings || savingContextSettings"
            @change="clearSettingsFeedback"
          >
          <span>
            <strong>Включить режим размышлений</strong>
            <small>Работает для моделей, которые поддерживают размышления. В интерфейсе виден только статус; содержимое размышлений не сохраняется.</small>
          </span>
        </label>
        <div class="local-workspace__settings-footer">
          <p v-if="settingsError" class="local-workspace__settings-error" role="alert">{{ settingsError }}</p>
          <p v-else-if="settingsSaved" class="local-workspace__settings-success" role="status">Настройки сохранены.</p>
          <p v-else-if="!settingsAreValid" class="local-workspace__settings-error" role="alert">Проверьте диапазоны значений.</p>
          <span v-else class="local-workspace__settings-hint">Настройки сохраняются для этого диалога.</span>
          <button type="button" class="local-workspace__save-settings" :disabled="isBusy || savingSettings || savingContextSettings || !settingsAreValid || !settingsAreDirty" @click="saveSettings">
            {{ savingSettings ? 'Сохраняю…' : 'Сохранить настройки' }}
          </button>
        </div>
      </div>
    </details>
    <p v-if="lastPromptTokensLabel !== null" class="local-workspace__context-usage" role="status">
      В последнем запросе использовано {{ lastPromptTokensLabel }} токенов контекста (по данным Ollama).
    </p>
    <details v-if="contextStrategy.strategy === 'summary' && props.session.contextState.summary" class="local-workspace__context-memory">
      <summary>Сводка сжатого контекста</summary>
      <p>{{ props.session.contextState.summary.text }}</p>
    </details>
    <details v-if="contextStrategy.strategy === 'sticky_facts' && props.session.contextState.facts" class="local-workspace__context-memory">
      <summary>Ключевые факты</summary>
      <dl>
        <template v-for="(value, key) in props.session.contextState.facts.values" :key="key">
          <dt>{{ key }}</dt><dd>{{ value }}</dd>
        </template>
      </dl>
    </details>

    <p v-if="props.modelError" class="local-workspace__notice" role="alert">{{ props.modelError }}</p>
    <p v-else-if="props.models.length && !props.models.some(model => model.id === props.modelId)" class="local-workspace__notice" role="status">
      Модель этого диалога сейчас не установлена. Выберите другую, чтобы продолжить.
    </p>
    <p v-if="phaseLabel" class="local-workspace__phase" role="status" aria-live="polite">{{ phaseLabel }}</p>
    <p v-if="localError" class="local-workspace__error" role="alert">{{ localError.message }}</p>
    <p v-if="cancelError" class="local-workspace__error" role="alert">{{ cancelError }}</p>
    <p v-if="error && !localError" class="local-workspace__error" role="alert">{{ error.message }}</p>

    <section ref="messagesElement" class="local-workspace__messages" aria-label="Сообщения локального диалога" @scroll="trackMessageScroll">
      <div v-if="messages.length === 0" class="local-workspace__empty">
        <h2>Начните локальный диалог</h2>
        <p>Запрос останется на этом компьютере и будет обработан выбранной моделью Ollama.</p>
      </div>
      <LocalChatMessage v-for="message in messages" :key="message.id" :message="message" />
    </section>

    <form class="local-workspace__composer" @submit.prevent="isBusy ? cancelRequest() : submit()">
      <LocalRagToggle
        :session-id="props.session.session.id"
        :mode="ragMode"
        :disabled="isBusy || savingSettings || savingContextSettings"
        @saved="ragModeSaved"
        @busy-change="savingRag = $event"
      />
      <label class="local-workspace__input-label" for="local-chat-message">Сообщение</label>
      <textarea
        id="local-chat-message"
        v-model="draft"
        rows="3"
        maxlength="16384"
        :disabled="isBusy || savingRag || savingSettings || savingContextSettings || !props.modelId || props.models.length === 0"
        placeholder="Напишите сообщение…"
        @keydown="handleKeydown"
      />
      <div class="local-workspace__composer-footer">
        <span>Enter — отправить, Shift+Enter — новая строка</span>
        <button v-if="isBusy" type="button" class="local-workspace__cancel" :disabled="isCancelling" @click="cancelRequest">
          {{ isCancelling ? 'Отмена…' : 'Отменить' }}
        </button>
        <button v-else type="submit" class="local-workspace__send" :disabled="savingRag || savingSettings || savingContextSettings || !draft.trim() || !props.modelId || props.models.length === 0">
          Отправить
        </button>
      </div>
    </form>
  </main>
</template>

<style scoped>
.local-workspace { display: flex; min-width: 0; min-height: 100dvh; flex: 1; flex-direction: column; background: #fff; }
.local-workspace__header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; border-bottom: 1px solid #e2e8f0; padding: 1rem 1.5rem; }
.local-workspace__title p, .local-workspace__title h1 { margin: 0; }
.local-workspace__title p { color: #64748b; font-size: 0.8rem; }
.local-workspace__title h1 { color: #172033; font-size: 1.05rem; font-weight: 650; }
.local-workspace__model { display: grid; min-width: min(17rem, 50%); gap: 0.3rem; color: #475569; font-size: 0.75rem; }
.local-workspace__model select, .local-workspace__composer textarea { border: 1px solid #cbd5e1; border-radius: 0.5rem; background: white; color: #172033; font: inherit; }
.local-workspace__model select { min-width: 0; padding: 0.55rem 0.65rem; }
.local-workspace__settings-summary { color: #64748b; font-size: 0.7rem; line-height: 1.4; }
.local-workspace__context-usage { margin: 0; border-bottom: 1px solid #e2e8f0; padding: 0.55rem 1.5rem; color: #64748b; font-size: 0.75rem; }
.local-workspace__context-settings { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; border-bottom: 1px solid #e2e8f0; padding: 0.65rem 1.5rem; color: #64748b; font-size: 0.75rem; }
.local-workspace__context-memory { border-bottom: 1px solid #e2e8f0; padding: 0.65rem 1.5rem; color: #475569; font-size: 0.8rem; }
.local-workspace__context-memory summary { cursor: pointer; font-weight: 600; }
.local-workspace__context-memory p, .local-workspace__context-memory dl { max-height: 12rem; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; }
.local-workspace__context-memory dt { font-weight: 600; }
.local-workspace__context-memory dd { margin: 0 0 0.5rem; }
.local-workspace__settings { border-bottom: 1px solid #e2e8f0; padding: 0.65rem 1.5rem; color: #334155; }
.local-workspace__settings summary { width: fit-content; color: #334155; font-size: 0.8rem; font-weight: 600; cursor: pointer; }
.local-workspace__settings-fields { display: grid; max-width: 58rem; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; padding: 1rem 0 0.35rem; }
.local-workspace__settings-fields > label { display: grid; align-content: start; gap: 0.35rem; color: #475569; font-size: 0.75rem; }
.local-workspace__settings-fields input[type="text"] { width: 100%; min-height: 2.4rem; border: 1px solid #cbd5e1; border-radius: 0.45rem; padding: 0.45rem 0.6rem; color: #172033; font: inherit; }
.local-workspace__settings-fields small { color: #64748b; font-size: 0.7rem; line-height: 1.4; }
.local-workspace__thinking-setting { display: flex !important; grid-column: 1 / -1; align-items: flex-start; gap: 0.6rem !important; }
.local-workspace__thinking-setting input { margin-top: 0.15rem; accent-color: #1e293b; }
.local-workspace__thinking-setting span { display: grid; gap: 0.2rem; }
.local-workspace__thinking-setting strong { color: #334155; font-size: 0.75rem; }
.local-workspace__settings-footer { display: flex; grid-column: 1 / -1; align-items: center; justify-content: space-between; gap: 0.75rem; }
.local-workspace__settings-footer p { margin: 0; font-size: 0.75rem; }
.local-workspace__settings-hint { color: #64748b; font-size: 0.75rem; }
.local-workspace__settings-error { color: #991b1b; }
.local-workspace__settings-success { color: #166534; }
.local-workspace__save-settings { min-height: 2.35rem; border: 0; border-radius: 0.45rem; padding: 0.45rem 0.8rem; background: #334155; color: #fff; font: inherit; font-size: 0.75rem; font-weight: 600; cursor: pointer; }
.local-workspace__save-settings:disabled { cursor: not-allowed; opacity: 0.55; }
.local-workspace__notice, .local-workspace__phase, .local-workspace__error { margin: 0; border-bottom: 1px solid #e2e8f0; padding: 0.65rem 1.5rem; font-size: 0.875rem; line-height: 1.45; }
.local-workspace__notice { color: #9a3412; background: #fff7ed; }
.local-workspace__phase { color: #334155; background: #f8fafc; }
.local-workspace__error { color: #991b1b; background: #fef2f2; }
.local-workspace__messages { display: flex; min-height: 0; flex: 1; flex-direction: column; align-items: flex-start; gap: 0.85rem; overflow-y: auto; padding: 1.5rem max(1.25rem, calc((100% - 58rem) / 2)); }
.local-workspace__empty { width: 100%; margin: auto; color: #64748b; text-align: center; }
.local-workspace__empty h2 { margin: 0 0 0.5rem; color: #334155; font-size: 1rem; }
.local-workspace__empty p { margin: 0; line-height: 1.5; }
.local-workspace__composer { display: grid; gap: 0.5rem; border-top: 1px solid #e2e8f0; padding: 1rem max(1.25rem, calc((100% - 58rem) / 2)); }
.local-workspace__input-label { position: absolute; width: 1px; height: 1px; clip: rect(0, 0, 0, 0); overflow: hidden; }
.local-workspace__composer textarea { width: 100%; min-height: 4.5rem; max-height: 14rem; resize: vertical; padding: 0.75rem; line-height: 1.5; }
.local-workspace__composer-footer { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; color: #64748b; font-size: 0.75rem; }
.local-workspace__send, .local-workspace__cancel { min-height: 2.4rem; border: 0; border-radius: 0.45rem; padding: 0.5rem 0.9rem; color: white; font: inherit; font-size: 0.8rem; font-weight: 600; cursor: pointer; }
.local-workspace__send { background: #1e293b; }
.local-workspace__cancel { background: #9f1239; }
.local-workspace__send:disabled, .local-workspace__cancel:disabled { cursor: not-allowed; opacity: 0.55; }
@media (max-width: 600px) {
  .local-workspace__header { align-items: flex-start; flex-direction: column; padding: 0.9rem 1rem; }
  .local-workspace__model { width: 100%; }
  .local-workspace__settings { padding-right: 1rem; padding-left: 1rem; }
  .local-workspace__context-usage { padding-right: 1rem; padding-left: 1rem; }
  .local-workspace__settings-fields { grid-template-columns: minmax(0, 1fr); }
  .local-workspace__thinking-setting, .local-workspace__settings-footer { grid-column: auto; }
  .local-workspace__settings-footer { align-items: flex-start; flex-direction: column; }
  .local-workspace__messages, .local-workspace__composer { padding-right: 1rem; padding-left: 1rem; }
  .local-workspace__composer-footer { align-items: flex-end; }
  .local-workspace__composer-footer span { max-width: 11rem; }
}
</style>
