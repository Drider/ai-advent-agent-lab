<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { LocalModel } from '~/shared/local-chat'
import { detectPotentialPrivateData } from '~/shared/hybrid'

type HistoryMessage = { role: 'user' | 'assistant'; content: string; privateContext?: boolean }
type HybridMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  model?: string
  localText?: string
  status?: string
  reasons?: string[]
  sourceCheck?: { passed: boolean; reason?: string }
  check?: { passed: boolean; reasons: string[] }
  privateContext?: boolean
}
type Disclosure = { system: string; prompt: string }
type Approval = { id: string; messageId: string; disclosure: Disclosure; reason: string; localModelId: string; cloudModelId: string }
type HybridResult = {
  status: string
  answer?: string
  localText?: string
  localModelId?: string
  cloudModelId?: string
  privateContext?: boolean
  reasons?: string[]
  reasonText?: string
  privacyReasonText?: string
  cloudError?: string
  approvalId?: string
  disclosure?: Disclosure
  sourceCheck?: { passed: boolean; reason?: string }
  cloudCheck?: { passed: boolean; reasons: string[] }
}

const config = useRuntimeConfig()
const models = ref<LocalModel[]>([])
const localModelId = ref('')
const cloudModelId = ref(String(config.public.chatDefaultModel ?? ''))
const draft = ref('')
const messages = ref<HybridMessage[]>([])
const loadingModels = ref(true)
const loadingError = ref('')
const error = ref('')
const phase = ref('')
const privateContext = ref(false)
const useRag = ref(false)
const approval = ref<Approval | null>(null)
const activeController = ref<AbortController | null>(null)
const approving = ref(false)
const transcript = ref<HTMLElement | null>(null)

const busy = computed(() => Boolean(activeController.value) || approving.value)
const selectedModelMissing = computed(() => Boolean(localModelId.value) && !models.value.some(model => model.id === localModelId.value))

async function loadModels(): Promise<void> {
  loadingModels.value = true
  loadingError.value = ''
  try {
    const result = await $fetch<{ items: LocalModel[]; defaultModelId: string }>('/api/local/models')
    models.value = result.items
    if (!localModelId.value || !result.items.some(model => model.id === localModelId.value)) {
      localModelId.value = result.defaultModelId
    }
    if (!result.items.length) loadingError.value = 'В Ollama не найдена локальная модель.'
  } catch (caught) {
    loadingError.value = getError(caught, 'Не удалось получить модели Ollama.')
  } finally {
    loadingModels.value = false
  }
}

function getError(caught: unknown, fallback: string): string {
  if (typeof caught === 'object' && caught !== null && 'data' in caught) {
    const data = (caught as { data?: { error?: { message?: unknown } } }).data
    if (typeof data?.error?.message === 'string') return data.error.message
    if (typeof (data as { message?: unknown } | undefined)?.message === 'string') return String((data as { message: string }).message)
  }
  return caught instanceof Error ? caught.message : fallback
}

function scrollToLatest(): void {
  requestAnimationFrame(() => {
    const element = transcript.value
    if (element) element.scrollTop = element.scrollHeight
  })
}

async function submit(): Promise<void> {
  const text = draft.value.trim()
  if (!text || busy.value || !localModelId.value || selectedModelMissing.value) return
  const requestId = crypto.randomUUID()
  const history: HistoryMessage[] = messages.value.map(({ role, content, privateContext: wasPrivate }) => ({ role, content, ...(wasPrivate ? { privateContext: true } : {}) }))
  const currentIsPrivate = privateContext.value || useRag.value || history.some(item => item.privateContext)
    || detectPotentialPrivateData([text, ...history.map(item => item.content)].join('\n'))
  const userMessage: HybridMessage = { id: requestId, role: 'user', content: text, privateContext: currentIsPrivate }
  messages.value.push(userMessage)
  draft.value = ''
  error.value = ''
  approval.value = null
  activeController.value = new AbortController()
  phase.value = 'Сначала отвечаю локальной моделью…'
  scrollToLatest()
  try {
    const result = await $fetch<HybridResult>('/api/hybrid/chat', {
      method: 'POST',
      signal: activeController.value.signal,
      body: {
        requestId,
        message: text,
        history,
        localModelId: localModelId.value,
        cloudModelId: cloudModelId.value,
        privateContext: privateContext.value,
        rag: useRag.value,
      },
    })
    const reasons = result.reasons ?? []
    const requestIsPrivate = currentIsPrivate || result.privateContext === true
    userMessage.privateContext = requestIsPrivate
    const assistant: HybridMessage = {
      id: `${requestId}-assistant`,
      role: 'assistant',
      content: String(result.answer ?? result.localText ?? 'Модель не вернула текст ответа.'),
      model: result.status === 'cloud' ? String(result.cloudModelId) : String(result.localModelId ?? localModelId.value),
      localText: result.status === 'cloud' ? String(result.localText ?? '') : undefined,
      status: String(result.status),
      reasons,
      sourceCheck: result.sourceCheck,
      check: result.cloudCheck,
      privateContext: requestIsPrivate,
    }
    messages.value.push(assistant)
    if (result.status === 'approval-required' && typeof result.approvalId === 'string' && result.disclosure) {
      approval.value = {
        id: result.approvalId,
        messageId: assistant.id,
        disclosure: result.disclosure as Disclosure,
        reason: [result.reasonText, result.privacyReasonText].filter(Boolean).join(' '),
        localModelId: String(result.localModelId ?? localModelId.value),
        cloudModelId: String(result.cloudModelId ?? cloudModelId.value),
      }
    }
    if (result.cloudError) error.value = String(result.cloudError)
  } catch (caught) {
    if (!(caught instanceof Error && caught.name === 'AbortError')) {
      messages.value.pop()
      draft.value = text
      error.value = getError(caught, 'Не удалось выполнить гибридный запрос.')
    }
  } finally {
    activeController.value = null
    phase.value = ''
    scrollToLatest()
  }
}

function cancel(): void {
  activeController.value?.abort()
  if (approval.value) keepLocal()
  phase.value = ''
}

async function sendToCloud(): Promise<void> {
  const pending = approval.value
  if (!pending || approving.value) return
  approving.value = true
  activeController.value = new AbortController()
  error.value = ''
  phase.value = 'Отправляю согласованные данные облачной модели…'
  try {
    const result = await $fetch<{ answer: string; cloudModelId: string; sourceCheck?: { passed: boolean; reason?: string }; cloudCheck?: { passed: boolean; reasons: string[] } }>('/api/hybrid/approve', {
      method: 'POST',
      signal: activeController.value.signal,
      body: { approvalId: pending.id },
    })
    const assistant = messages.value.find(item => item.id === pending.messageId)
    if (assistant) {
      assistant.localText = assistant.content
      assistant.content = result.answer
      assistant.model = result.cloudModelId
      assistant.status = 'cloud-after-consent'
      assistant.sourceCheck = result.sourceCheck
      assistant.check = result.cloudCheck
    }
    approval.value = null
  } catch (caught) {
    if (!(caught instanceof Error && caught.name === 'AbortError')) {
      error.value = getError(caught, 'Не удалось получить ответ облачной модели. Локальный ответ остаётся в диалоге.')
    }
    keepLocal()
  } finally {
    activeController.value = null
    approving.value = false
    phase.value = ''
    scrollToLatest()
  }
}

function keepLocal(): void {
  const assistant = approval.value && messages.value.find(item => item.id === approval.value?.messageId)
  if (assistant) assistant.status = 'local-only'
  approval.value = null
}

function clearConversation(): void {
  if (busy.value) return
  messages.value = []
  draft.value = ''
  error.value = ''
  approval.value = null
}

function reasonLabel(reason: string): string {
  const labels: Record<string, string> = {
    local_error: 'локальная модель не завершила ответ',
    context_limit: 'контекст превышает окно локальной модели',
    truncated: 'ответ остановился на лимите длины',
    empty_response: 'получен пустой ответ',
    invalid_format: 'не соблюдён запрошенный формат',
    invalid_citations: 'цитаты не прошли проверку по источникам',
    complex_task: 'запрос требует более строгой проверки',
    long_context: 'история диалога длиннее локального контекста',
  }
  return labels[reason] ?? reason
}

onMounted(() => { void loadModels() })
onBeforeUnmount(() => { activeController.value?.abort() })
</script>

<template>
  <main class="hybrid-app-shell chat-app-shell">
    <aside class="hybrid-sidebar" aria-label="Настройки гибридного чата">
      <header class="hybrid-sidebar__header">
        <div>
          <p>AI Advent Agent Lab</p>
          <h1>Гибридный чат</h1>
        </div>
      </header>

      <nav class="hybrid-sidebar__nav" aria-label="Режимы чата">
        <NuxtLink class="hybrid-sidebar__link" to="/local">Локальный чат</NuxtLink>
        <NuxtLink class="hybrid-sidebar__link" to="/">Облачный чат</NuxtLink>
        <NuxtLink class="hybrid-sidebar__link hybrid-sidebar__link--active" to="/hybrid" aria-current="page">Гибридный чат</NuxtLink>
      </nav>

      <section class="hybrid-sidebar__settings" aria-labelledby="hybrid-settings-title">
        <h2 id="hybrid-settings-title">Настройки</h2>
        <label class="hybrid-setting">
          <span>Локальная модель</span>
          <select v-model="localModelId" :disabled="busy || loadingModels || !models.length">
            <option v-for="model in models" :key="model.id" :value="model.id">{{ model.id }}</option>
          </select>
        </label>
        <label class="hybrid-setting">
          <span>Облачная модель</span>
          <input v-model="cloudModelId" :disabled="busy" autocomplete="off" placeholder="Модель по умолчанию">
        </label>
        <label class="hybrid-check">
          <input v-model="privateContext" type="checkbox" :disabled="busy">
          <span>Считать запрос приватным</span>
        </label>
        <label class="hybrid-check">
          <input v-model="useRag" type="checkbox" :disabled="busy">
          <span>Искать по локальным документам (RAG)</span>
        </label>
        <p v-if="loadingModels" class="hybrid-sidebar__hint">Загружаю список локальных моделей…</p>
        <p v-if="loadingError" class="hybrid-sidebar__error" role="alert">{{ loadingError }} <button type="button" @click="loadModels">Обновить</button></p>
        <p v-if="selectedModelMissing" class="hybrid-sidebar__error" role="alert">Выбранной модели нет в Ollama. Выберите установленную модель.</p>
        <p class="hybrid-sidebar__hint">Приватный режим, RAG, приватная история и найденные email, телефоны или секреты запрещают автоматическую отправку в облако. Для передачи потребуется согласие.</p>
      </section>

      <button type="button" class="hybrid-sidebar__new" :disabled="busy || !messages.length" @click="clearConversation">Новый диалог</button>
    </aside>

    <section class="hybrid-workspace chat-workspace" aria-label="Переписка">
      <header class="chat-header hybrid-workspace__header">
        <div class="chat-header__copy">
          <p class="chat-eyebrow">Локальная модель с облачной проверкой по необходимости</p>
          <h2>Чем помочь?</h2>
        </div>
      </header>

      <section ref="transcript" class="hybrid-transcript chat-messages" aria-label="Сообщения">
        <div v-if="!messages.length" class="chat-empty-state hybrid-empty">
          <div class="chat-empty-state__mark"><UIcon name="i-lucide-git-branch" aria-hidden="true" /></div>
          <h2>Локально сначала, облако по необходимости</h2>
          <p>Каждый запрос сначала обрабатывает локальная модель. Если ответ не проходит проверку, приложение объяснит причину и спросит разрешение перед отправкой в облако.</p>
        </div>
        <article v-for="message in messages" :key="message.id" class="hybrid-message" :class="`hybrid-message--${message.role}`">
          <p class="hybrid-message__role">{{ message.role === 'user' ? 'Вы' : 'Ассистент' }}<span v-if="message.model"> · {{ message.model }}</span></p>
          <p class="hybrid-message__text">{{ message.content }}</p>
          <details v-if="message.localText" class="hybrid-local-alternative">
            <summary>Локальный вариант ответа</summary>
            <p>{{ message.localText }}</p>
          </details>
          <p v-if="message.status === 'local'" class="hybrid-badge">Ответ принят после локальной проверки</p>
          <p v-if="message.status === 'cloud' || message.status === 'cloud-after-consent'" class="hybrid-badge hybrid-badge--cloud">Ответ получен в облаке</p>
          <p v-if="message.reasons?.length" class="hybrid-route-reason">{{ message.status === 'cloud' ? 'Переход в облако:' : 'Причина проверки:' }} {{ message.reasons.map(reasonLabel).join('; ') }}</p>
          <p v-if="message.check && !message.check.passed" class="hybrid-warning" role="status">Облачный ответ не прошёл проверку: {{ message.check.reasons.map(reasonLabel).join('; ') }}</p>
          <p v-if="message.sourceCheck && !message.sourceCheck.passed && message.status !== 'cloud' && message.status !== 'cloud-after-consent'" class="hybrid-warning" role="status">Локальные цитаты не прошли проверку. {{ message.sourceCheck.reason }}</p>
          <p v-if="message.status === 'local-only'" class="hybrid-warning" role="status">Облачный этап не выполнен. Ответ или причина ошибки остались локальными.</p>
        </article>

        <section v-if="approval" class="hybrid-approval" aria-labelledby="hybrid-approval-title">
          <h2 id="hybrid-approval-title">Разрешить одну отправку в облако?</h2>
          <p>Локальный этап: {{ approval.reason }}</p>
          <p>Перед отправкой проверьте точное содержимое. Оно включает системную инструкцию, историю разговора, вопрос и, если включён RAG, найденные фрагменты документов.</p>
          <details class="hybrid-disclosure">
            <summary>Показать данные, которые будут отправлены</summary>
            <h3>Системная инструкция</h3>
            <pre>{{ approval.disclosure.system }}</pre>
            <h3>История и текущий запрос</h3>
            <pre>{{ approval.disclosure.prompt }}</pre>
          </details>
          <p class="hybrid-approval__target">Модель: {{ approval.cloudModelId || 'настроенная по умолчанию' }}. Согласие действует только для этой попытки.</p>
          <div class="hybrid-actions">
            <button type="button" class="hybrid-button hybrid-button--primary" :disabled="approving" @click="sendToCloud">{{ approving ? 'Отправляю…' : 'Да, отправить один раз' }}</button>
            <button type="button" class="hybrid-button" :disabled="approving" @click="keepLocal">Оставить локально</button>
          </div>
        </section>
      </section>

      <p v-if="phase" class="hybrid-phase" role="status" aria-live="polite">{{ phase }}</p>
      <p v-if="error" class="hybrid-error" role="alert">{{ error }}</p>
      <form class="hybrid-composer chat-composer" @submit.prevent="submit">
        <textarea v-model="draft" aria-label="Сообщение" rows="3" :disabled="busy || !localModelId" placeholder="Напишите сообщение…" @keydown.enter.exact.prevent="submit" />
        <div class="hybrid-composer__footer chat-composer__footer">
          <span>История хранится в памяти страницы</span>
          <button v-if="busy" type="button" class="hybrid-button" @click="cancel">Остановить</button>
          <button v-else type="submit" class="hybrid-button hybrid-button--primary" :disabled="!draft.trim() || !localModelId || loadingModels">Отправить</button>
        </div>
      </form>
      <div class="hybrid-workspace__bottom-space" aria-hidden="true" />
    </section>
  </main>
</template>

<style scoped>
.hybrid-app-shell { position: fixed; inset: 0; color: #172033; }
.hybrid-sidebar { display: flex; width: 19rem; flex: 0 0 19rem; min-height: 0; flex-direction: column; gap: .75rem; overflow-y: auto; border-right: 1px solid #e2e8f0; padding: 1rem .75rem; background: #f8fafc; }
.hybrid-sidebar__header { border-bottom: 1px solid #e2e8f0; padding: 0 .25rem .85rem; }
.hybrid-sidebar__header p, .hybrid-sidebar__header h1 { margin: 0; }
.hybrid-sidebar__header p { color: #64748b; font-size: .72rem; }
.hybrid-sidebar__header h1 { margin-top: .15rem; color: #172033; font-size: 1rem; }
.hybrid-sidebar__nav { display: grid; gap: .35rem; }
.hybrid-sidebar__link, .hybrid-sidebar__new { display: flex; min-height: 2.4rem; align-items: center; gap: .5rem; border: 1px solid #cbd5e1; border-radius: .5rem; padding: .5rem .7rem; background: white; color: #334155; font-size: .8rem; font-weight: 600; text-decoration: none; }
.hybrid-sidebar__link--active { border-color: #cbd5e1; background: #e2e8f0; color: #1e293b; }
.hybrid-sidebar__settings { display: grid; gap: .7rem; border-top: 1px solid #e2e8f0; padding: .85rem .25rem 0; }
.hybrid-sidebar__settings h2 { margin: 0; color: #334155; font-size: .8rem; font-weight: 650; }
.hybrid-setting { display: grid; min-width: 0; gap: .35rem; color: #475569; font-size: .75rem; font-weight: 600; }
.hybrid-setting select, .hybrid-setting input:not([type=checkbox]) { width: 100%; min-width: 0; min-height: 2.35rem; padding: .45rem .55rem; border: 1px solid #cbd5e1; border-radius: .5rem; background: white; color: #172033; font: inherit; font-weight: 400; }
.hybrid-check { display: flex; align-items: flex-start; gap: .5rem; color: #475569; font-size: .75rem; line-height: 1.4; }
.hybrid-check input { flex: 0 0 auto; margin: .1rem 0 0; accent-color: #4f46e5; }
.hybrid-sidebar__hint { margin: 0; color: #64748b; font-size: .7rem; line-height: 1.45; }
.hybrid-sidebar__error { margin: 0; color: #9a3412; font-size: .74rem; line-height: 1.4; }
.hybrid-sidebar__error button { border: 0; padding: 0; background: transparent; color: #4338ca; cursor: pointer; font: inherit; text-decoration: underline; }
.hybrid-sidebar__new { justify-content: center; margin-top: auto; cursor: pointer; font: inherit; font-size: .8rem; }
.hybrid-sidebar__link:hover, .hybrid-sidebar__new:hover:not(:disabled) { background: #f1f5f9; }
.hybrid-sidebar__new:disabled { cursor: not-allowed; opacity: .55; }
.hybrid-workspace { position: relative; }
.hybrid-workspace__header { justify-content: flex-start; }
.hybrid-workspace__header h2 { margin: 0; color: #111827; font-size: 1.1rem; font-weight: 600; }
.hybrid-workspace__bottom-space { height: .75rem; flex: 0 0 auto; }
.hybrid-transcript { display: flex; min-height: 0; flex: 1; flex-direction: column; gap: 1.15rem; overflow-y: auto; overscroll-behavior: contain; }
.hybrid-empty { min-height: 0; }
.hybrid-empty :deep(svg) { width: 1.35rem; height: 1.35rem; }
.hybrid-empty h2 { margin: 0; font-size: 1.15rem; }
.hybrid-empty p { max-width: 30rem; }
.hybrid-message { width: 100%; padding: .25rem 0; }
.hybrid-message--user { width: auto; max-width: min(88%, 52rem); align-self: flex-end; border-radius: .9rem; padding: .7rem 1rem; background: #f1f5f9; }
.hybrid-message--assistant { align-self: stretch; }
.hybrid-message__role { margin: 0 0 .35rem; color: #64748b; font-size: .7rem; font-weight: 600; }
.hybrid-message__text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: .91rem; line-height: 1.55; }
.hybrid-badge { margin: .65rem 0 0; color: #26734d; font-size: .75rem; }
.hybrid-badge--cloud { color: #5b52b8; }
.hybrid-warning { margin: .65rem 0 0; color: #97520c; font-size: .8rem; }
.hybrid-route-reason { margin: .65rem 0 0; color: #6b5c24; font-size: .75rem; }
.hybrid-local-alternative { margin-top: .65rem; color: #59667b; font-size: .8rem; }
.hybrid-local-alternative p { white-space: pre-wrap; }
.hybrid-approval { width: min(100%, 58rem); align-self: center; padding: 1rem; border: 1px solid #edc977; border-radius: .8rem; background: #fffaf0; }
.hybrid-approval h2 { margin: 0 0 .45rem; font-size: 1rem; }
.hybrid-approval > p { margin: .35rem 0; color: #5d4a2d; font-size: .83rem; line-height: 1.5; }
.hybrid-disclosure { margin-top: .75rem; padding: .7rem; border: 1px solid #ead9b5; border-radius: .55rem; background: white; }
.hybrid-disclosure summary { cursor: pointer; font-size: .82rem; font-weight: 650; }
.hybrid-disclosure h3 { margin: .75rem 0 .3rem; font-size: .75rem; }
.hybrid-disclosure pre { max-height: 15rem; overflow: auto; margin: 0; padding: .65rem; border-radius: .4rem; background: #f5f6f8; white-space: pre-wrap; overflow-wrap: anywhere; font: .75rem/1.45 ui-monospace, monospace; }
.hybrid-approval__target { font-weight: 600; }
.hybrid-actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .8rem; }
.hybrid-button { min-height: 2.4rem; padding: .45rem .8rem; border: 1px solid #cbd3df; border-radius: .5rem; background: white; color: #34425b; cursor: pointer; font-size: .82rem; font-weight: 650; }
.hybrid-button:disabled { cursor: not-allowed; opacity: .55; }
.hybrid-button--primary { border-color: #4f46e5; background: #4f46e5; color: white; }
.hybrid-phase, .hybrid-error { width: min(100%, 58rem); align-self: center; margin: .35rem auto; font-size: .8rem; }
.hybrid-phase { color: #59667b; }
.hybrid-error { color: #b42318; }
.hybrid-composer { flex-shrink: 0; padding: .55rem .65rem 0; }
.hybrid-composer textarea { display: block; min-height: 4.5rem; resize: vertical; border: 0; outline: 0; padding: .5rem .35rem; background: transparent; font: inherit; }
.hybrid-composer__footer { padding: 0 0 .65rem .35rem; }
@media (max-width: 700px) {
  .hybrid-app-shell { flex-direction: column; }
  .hybrid-sidebar { width: 100%; max-height: 40dvh; flex: 0 0 auto; border-right: 0; border-bottom: 1px solid #e2e8f0; padding: .75rem; }
  .hybrid-sidebar__new { margin-top: 0; }
  .hybrid-workspace { width: 100%; height: auto; min-height: 0; flex: 1 1 auto; padding-right: .75rem; padding-left: .75rem; }
  .hybrid-workspace__header { min-height: 3.5rem; }
  .hybrid-workspace__header .chat-eyebrow { display: none; }
  .hybrid-message--user { max-width: 100%; }
}
</style>
