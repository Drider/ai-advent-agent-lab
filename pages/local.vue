<script setup lang="ts">
import { onMounted, shallowRef, watch } from 'vue'
import type { LocalModel, LocalSession, LocalSessionDetail, LocalSessionPage } from '~/shared/local-chat'
import LocalChatWorkspace from '~/components/local/LocalChatWorkspace.vue'

const route = useRoute()
const router = useRouter()
const models = shallowRef<LocalModel[]>([])
const sessions = shallowRef<LocalSession[]>([])
const sessionDetail = shallowRef<LocalSessionDetail | null>(null)
const defaultModelId = shallowRef('')
const selectedModelId = shallowRef('')
const nextCursor = shallowRef<string | null>(null)
const modelError = shallowRef<string | null>(null)
const sessionsError = shallowRef<string | null>(null)
const pageError = shallowRef<string | null>(null)
const loadingModels = shallowRef(false)
const loadingSessions = shallowRef(false)
const loadingDetail = shallowRef(false)
const creatingSession = shallowRef(false)
const workspaceBusy = shallowRef(false)
const workspace = shallowRef<{ cancelRequest: () => Promise<void> } | null>(null)

const requestedSessionId = () => typeof route.query.session === 'string' ? route.query.session : ''

async function loadModels(): Promise<void> {
  loadingModels.value = true
  try {
    const result = await $fetch<{ items: LocalModel[]; defaultModelId: string }>('/api/local/models')
    models.value = result.items
    defaultModelId.value = result.defaultModelId
    modelError.value = result.items.length ? null : 'В Ollama пока нет установленных моделей. Установите текстовую модель и обновите список.'
  } catch (error) {
    modelError.value = errorMessage(error, 'Не удалось получить список моделей Ollama.')
  } finally {
    loadingModels.value = false
  }
}

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'object' && error !== null && 'data' in error) {
    const data = (error as { data?: { error?: { message?: unknown } } }).data
    if (typeof data?.error?.message === 'string') return data.error.message
  }
  return error instanceof Error ? error.message : fallback
}

async function loadSessions(append = false): Promise<void> {
  loadingSessions.value = true
  sessionsError.value = null
  try {
    const query = append && nextCursor.value ? { cursor: nextCursor.value } : undefined
    const result = await $fetch<LocalSessionPage>('/api/local/sessions', { query })
    sessions.value = append ? [...sessions.value, ...result.items] : result.items
    nextCursor.value = result.nextCursor
  } catch (error) {
    sessionsError.value = errorMessage(error, 'Не удалось загрузить список локальных диалогов.')
  } finally {
    loadingSessions.value = false
  }
}

async function loadSession(id: string): Promise<void> {
  if (!id) {
    sessionDetail.value = null
    loadingDetail.value = false
    return
  }
  loadingDetail.value = true
  pageError.value = null
  try {
    const detail = await $fetch<LocalSessionDetail>(`/api/local/sessions/${id}`)
    if (requestedSessionId() !== id) return
    sessionDetail.value = detail
    selectedModelId.value = detail.session.modelId
  } catch (error) {
    if (requestedSessionId() !== id) return
    sessionDetail.value = null
    pageError.value = errorMessage(error, 'Локальный диалог не найден.')
  } finally {
    if (requestedSessionId() === id) loadingDetail.value = false
  }
}

async function openSession(id: string): Promise<void> {
  if (id === requestedSessionId()) return
  if (workspaceBusy.value) await workspace.value?.cancelRequest()
  await router.push({ path: '/local', query: { session: id } })
}

async function createSession(): Promise<void> {
  if (workspaceBusy.value) await workspace.value?.cancelRequest()
  const modelId = selectedModelId.value || defaultModelId.value || models.value[0]?.id
  if (!modelId) {
    pageError.value = 'Сначала запустите Ollama и установите локальную модель.'
    return
  }
  creatingSession.value = true
  pageError.value = null
  try {
    const created = await $fetch<LocalSession>('/api/local/sessions', { method: 'POST', body: { modelId } })
    sessions.value = [created, ...sessions.value.filter(session => session.id !== created.id)]
    await router.push({ path: '/local', query: { session: created.id } })
  } catch (error) {
    pageError.value = errorMessage(error, 'Не удалось создать локальный диалог.')
  } finally {
    creatingSession.value = false
  }
}

async function refreshSession(): Promise<void> {
  await Promise.all([loadSessions(), requestedSessionId() ? loadSession(requestedSessionId()) : Promise.resolve()])
}

async function refreshModels(): Promise<void> {
  await loadModels()
  if (!selectedModelId.value && models.value.length) selectedModelId.value = defaultModelId.value || models.value[0]!.id
}

async function openCloudChat(): Promise<void> {
  if (workspaceBusy.value) await workspace.value?.cancelRequest()
  await router.push('/')
}

watch(() => route.query.session, (id) => {
  void loadSession(typeof id === 'string' ? id : '')
})

onMounted(async () => {
  await Promise.all([loadModels(), loadSessions()])
  const id = requestedSessionId()
  if (id) {
    await loadSession(id)
    return
  }
  if (sessions.value[0]) {
    await router.replace({ path: '/local', query: { session: sessions.value[0].id } })
    return
  }
  if (models.value.length) await createSession()
})
</script>

<template>
  <div class="local-chat-shell">
    <aside class="local-chat-sidebar" aria-label="Локальные диалоги">
      <header class="local-chat-sidebar__header">
        <div>
          <p>AI Advent Agent Lab</p>
          <h1>Локальные диалоги</h1>
        </div>
        <button type="button" class="local-chat-sidebar__icon-button" :disabled="creatingSession || workspaceBusy || !models.length" aria-label="Создать локальный диалог" title="Создать локальный диалог" @click="createSession">
          <UIcon name="i-lucide-square-pen" aria-hidden="true" />
        </button>
      </header>

      <button type="button" class="local-chat-sidebar__cloud" @click="openCloudChat">
        <UIcon name="i-lucide-cloud" aria-hidden="true" />
        Облачный чат
      </button>
      <NuxtLink class="local-chat-sidebar__cloud" to="/hybrid">
        <UIcon name="i-lucide-git-branch" aria-hidden="true" />
        Гибридный чат
      </NuxtLink>

      <div class="local-chat-sidebar__actions">
        <button type="button" :disabled="loadingModels" @click="refreshModels">
          {{ loadingModels ? 'Обновляю модели…' : 'Обновить модели' }}
        </button>
        <button type="button" :disabled="loadingSessions" @click="refreshSession">
          {{ loadingSessions ? 'Обновляю…' : 'Обновить историю' }}
        </button>
      </div>

      <p v-if="modelError" class="local-chat-sidebar__error" role="status">{{ modelError }}</p>
      <p v-if="sessionsError" class="local-chat-sidebar__error" role="alert">{{ sessionsError }}</p>
      <p v-if="pageError && sessionDetail" class="local-chat-sidebar__error" role="alert">{{ pageError }}</p>
      <nav class="local-chat-sidebar__list" aria-label="История локальных диалогов">
        <button
          v-for="item in sessions"
          :key="item.id"
          type="button"
          class="local-chat-sidebar__session"
          :class="{ 'local-chat-sidebar__session--active': item.id === requestedSessionId() }"
          :disabled="workspaceBusy && item.id !== requestedSessionId()"
          @click="openSession(item.id)"
        >
          <span>{{ item.title }}</span>
          <small>{{ item.modelId }}</small>
        </button>
        <p v-if="!loadingSessions && sessions.length === 0" class="local-chat-sidebar__empty">
          Диалогов пока нет.
        </p>
        <button v-if="nextCursor" type="button" class="local-chat-sidebar__more" :disabled="loadingSessions" @click="loadSessions(true)">
          Загрузить ещё
        </button>
      </nav>
      <button type="button" class="local-chat-sidebar__new" :disabled="creatingSession || workspaceBusy || !models.length" @click="createSession">
        Новый локальный диалог
      </button>
    </aside>

    <LocalChatWorkspace
      v-if="sessionDetail"
      ref="workspace"
      :key="sessionDetail.session.id"
      v-model:model-id="selectedModelId"
      :session="sessionDetail"
      :models="models"
      :model-error="modelError"
      :model-loading="loadingModels"
      @updated="refreshSession"
      @busy-change="workspaceBusy = $event"
    />
    <main v-else class="local-chat-state" role="status" aria-live="polite">
      <template v-if="loadingDetail || loadingSessions">
        <UIcon name="i-lucide-loader-circle" class="local-chat-state__spinner" aria-hidden="true" />
        <p>Загружаю локальные диалоги…</p>
      </template>
      <template v-else-if="pageError">
        <h2>Не удалось открыть диалог</h2>
        <p>{{ pageError }}</p>
        <button type="button" @click="loadSession(requestedSessionId())">Повторить</button>
      </template>
      <template v-else-if="models.length === 0">
        <h2>Локальная модель пока недоступна</h2>
        <p>{{ modelError || 'Запустите Ollama и установите модель, затем обновите список.' }}</p>
        <button type="button" :disabled="loadingModels" @click="refreshModels">Проверить ещё раз</button>
      </template>
      <template v-else>
        <p>{{ pageError || 'Выберите диалог или создайте новый.' }}</p>
      </template>
    </main>
  </div>
</template>

<style scoped>
.local-chat-shell { position: fixed; inset: 0; display: flex; min-width: 320px; min-height: 0; overflow: hidden; background: #fff; }
.local-chat-sidebar { display: flex; width: 19rem; flex: 0 0 19rem; min-height: 0; flex-direction: column; gap: 0.75rem; overflow-y: auto; border-right: 1px solid #e2e8f0; padding: 1rem 0.75rem; background: #f8fafc; }
.local-chat-sidebar__header { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.5rem; border-bottom: 1px solid #e2e8f0; padding: 0 0.25rem 0.85rem; }
.local-chat-sidebar__header p, .local-chat-sidebar__header h1 { margin: 0; }
.local-chat-sidebar__header p { color: #64748b; font-size: 0.72rem; }
.local-chat-sidebar__header h1 { margin-top: 0.15rem; color: #172033; font-size: 1rem; }
.local-chat-sidebar button { font: inherit; }
.local-chat-sidebar__icon-button { display: grid; width: 2.25rem; height: 2.25rem; flex: 0 0 auto; place-items: center; border: 1px solid #cbd5e1; border-radius: 0.5rem; background: #fff; color: #334155; cursor: pointer; }
.local-chat-sidebar__cloud, .local-chat-sidebar__new { display: flex; min-height: 2.4rem; align-items: center; justify-content: center; gap: 0.5rem; border: 1px solid #cbd5e1; border-radius: 0.5rem; background: white; color: #334155; cursor: pointer; font-size: 0.8rem !important; font-weight: 600 !important; }
.local-chat-sidebar__cloud { justify-content: flex-start; padding: 0.5rem 0.7rem; }
.local-chat-sidebar__new { margin-top: auto; }
.local-chat-sidebar__actions { display: flex; flex-wrap: wrap; gap: 0.35rem; }
.local-chat-sidebar__actions button, .local-chat-sidebar__more { border: 0; padding: 0.35rem 0.2rem; background: transparent; color: #475569; cursor: pointer; font-size: 0.72rem !important; text-align: left; }
.local-chat-sidebar__actions button:disabled, .local-chat-sidebar__more:disabled, .local-chat-sidebar__new:disabled, .local-chat-sidebar__icon-button:disabled { cursor: not-allowed; opacity: 0.55; }
.local-chat-sidebar__error { margin: 0; color: #9a3412; font-size: 0.75rem; line-height: 1.4; }
.local-chat-sidebar__list { display: grid; align-content: start; gap: 0.25rem; overflow-y: auto; }
.local-chat-sidebar__session { display: grid; min-width: 0; gap: 0.3rem; border: 1px solid transparent; border-radius: 0.55rem; padding: 0.65rem; background: transparent; color: #334155; cursor: pointer; text-align: left; }
.local-chat-sidebar__session:hover:not(:disabled), .local-chat-sidebar__session--active { border-color: #e2e8f0; background: #fff; }
.local-chat-sidebar__session:disabled { cursor: not-allowed; opacity: 0.6; }
.local-chat-sidebar__session span, .local-chat-sidebar__session small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.local-chat-sidebar__session span { font-size: 0.8rem; }
.local-chat-sidebar__session small, .local-chat-sidebar__empty { margin: 0; color: #64748b; font-size: 0.7rem; }
.local-chat-sidebar__empty { padding: 0.5rem; }
.local-chat-state { display: grid; min-width: 0; flex: 1; align-content: center; justify-items: center; gap: 0.75rem; padding: 2rem; color: #475569; text-align: center; }
.local-chat-state h2, .local-chat-state p { margin: 0; }
.local-chat-state h2 { color: #1e293b; font-size: 1.1rem; }
.local-chat-state p { max-width: 32rem; line-height: 1.5; }
.local-chat-state button { border: 1px solid #cbd5e1; border-radius: 0.45rem; padding: 0.55rem 0.8rem; background: #fff; color: #334155; cursor: pointer; }
.local-chat-state__spinner { width: 1.7rem; height: 1.7rem; animation: local-spin 900ms linear infinite; }
@keyframes local-spin { to { transform: rotate(360deg); } }
@media (max-width: 700px) {
  .local-chat-shell { flex-direction: column; }
  .local-chat-sidebar { width: 100%; max-height: 40dvh; flex: 0 0 auto; border-right: 0; border-bottom: 1px solid #e2e8f0; }
  .local-chat-sidebar__new { margin-top: 0; }
  .local-chat-state { min-height: 45dvh; }
}
</style>
