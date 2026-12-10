# Локальный чат с Ollama — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> Исторический снимок первоначального плана до реализации. Чекбоксы сохранены как в исходном плане и не отражают фактический статус работ. Актуальные инструкции и результаты проверок см. в [`docs/local-chat.md`](../../local-chat.md).

**Goal:** Реализовать отдельный текстовый чат `/local` с установленными моделями Ollama, сохранением диалогов в SQLite, потоковым выводом, отменой и проверяемым поведением при отказах.

**Architecture:** Самостоятельный модуль `server/local-chat`, отдельный namespace `/api/local` и файл `data/local-chat.sqlite`. Native Ollama HTTP API вызывается через отменяемый `fetch`; сервер переводит NDJSON в установленный AI SDK UI Message Stream, Vue использует `useChat`. Существующие облачный агент, его API, SQLite-схема и конфигурация сохраняются.

**Tech Stack:** Установленные Nuxt 4.6.4, Vue, Nuxt UI 4.12.0, TypeScript 5.9.3, AI SDK 7.0.162 / Vue 4.0.162, H3 1.15.11, better-sqlite3 13, Vitest 5; встроенные fetch, Web Streams и AbortController. Новых зависимостей нет.

**Spec:** [Проектирование](../specs/2026-12-10-local-chat-design.md). Пользователь выбрал `/local` и SQLite. Остальные решения — конкретное предложение для реализации; этот документ не запускает реализацию.

## Global Constraints

- Локальный путь: текст, история, селект моделей, отправка/отмена. RAG, tools/MCP, память агента, профили, планировщик, файлы и стоимость в него не подключаются.
- Приватные настройки: `LOCAL_LLM_BASE_URL=http://127.0.0.1:11434`, `LOCAL_LLM_DEFAULT_MODEL=qwen3.5:4b`, `LOCAL_CHAT_DATABASE_PATH=data/local-chat.sqlite`. Только loopback HTTP(S) origin без credentials/query/fragment. Не использовать LLM_API_KEY/облачный fallback.
- Список берётся из `/api/tags`; перед inference проверяются `/api/show`, локальность и completion. Весов при открытии страницы/обновлении селекта не загружать.
- Preload: пустые messages, stream false, keep_alive `5m`, num_ctx `8192`. Generation: stream true, keep_alive `5m`, think false, truncate false, shift false, num_ctx `8192`, num_predict `1024`.
- Служебный timeout `5000` мс; preload `120000` мс; первый содержательный чанк `60000` мс; пауза чанков `30000` мс; total request `600000` мс; подтверждение отмены `5000` мс.
- JSON body ≤ `65536` UTF-8 bytes; текст вопроса ≤ `16384` UTF-8 bytes и непустой после trim. Константы экспортировать из `server/local-chat/config.ts` как `LOCAL_CHAT_LIMITS`.
- Только один активный local request на процесс и БД, включая подготовку. Второй — `409 LOCAL_MODEL_BUSY`, без очереди и новых сообщений. Один процесс приложения; shared/distributed Ollama scheduling вне scope.
- Частичное сохранение раз в `1000` мс при изменении текста; финальное сохранение при всех исходах. Терминальный CAS только из running. EOF без done — ошибка; done_reason length — успешный ограниченный ответ с заметкой.
- Предварительная отмена хранится `30000` мс, максимум `100` намерений. Stop идемпотентен и проверяет session/request ownership. Автоматического retry генерации, продолжения и возобновления потока нет.
- Отдельная SQLite schema v1; существующие `data/chat.sqlite`, schema v23 и `backup:chat` не меняются. Запуск/закрытие БД и recovery по правилам spec.
- Пагинация диалогов: default `50`, max `100`, сортировка `updated_at DESC, id DESC`. Заголовок — первые `60` Unicode-символов первого вопроса, без LLM.
- Изменения числовых значений при live-проверке должны сопровождаться обоснованием и обновлением spec/tests, а не скрытым ослаблением проверок.

## Review Focus

1. Отмена до регистрации request, во время preload и одновременно с done: не возникает поздний model call и не переписывается completed — Tasks 4–5.
2. Реальный Node disconnect в H3 v1 при уже прочитанном POST body: upstream действительно отменяется, нормальное окончание не считается уходом — Tasks 4, 7.
3. Модель исчезла/оказалась remote после обновления селекта, Ollama выключен при открытии истории: нет cloud inference и история остаётся доступной — Tasks 1, 3, 5–6.
4. HTTP 200 с error/повреждённым NDJSON/EOF без done, Unicode разделён между сетевыми чанками: частичный текст сохранён, статус failed, ресурс освобождён — Tasks 1, 5.
5. Reload/перезапуск при частично сохранённом ответе, повтор requestId и ошибка SQLite: нет повторной генерации и ложного подтверждения сохранения — Tasks 2, 5–7.

## Карта модулей

| Файлы | Ответственность |
|---|---|
| `shared/local-chat.ts` | Типы локальных моделей, диалогов, сообщений, request, ошибок и UI data parts |
| `server/local-chat/{config,errors,ollama-client}.ts` | Настройки, границы входов, native API и NDJSON |
| `server/local-chat/{db,repository}.ts` | Отдельная схема v1, история, частичные записи и терминальные переходы |
| `server/local-chat/{request-registry,disconnect}.ts` | Единственный слот, AbortController, ранняя отмена, Node close |
| `server/local-chat/{service,ui-stream}.ts` | Полный request lifecycle и мост в UI Message Stream |
| `server/plugins/local-chat.ts` | Recovery до приёма локальных запросов и shutdown cleanup |
| `server/api/local/**` | Тонкие валидирующие HTTP handlers, без дублирования orchestration |
| `pages/local.vue`, `components/local/LocalChatWorkspace.vue` | Выбор/создание диалогов, селект, сообщения и кнопка отмены |
| `components/ChatSessionList.vue` | Ссылка на локальную страницу |
| `tests/local-*.test.ts`, `tests/fixtures/fake-ollama.mjs` | Детерминированные проверки без облака и больших моделей |
| `docs/local-chat.md`, `README.md`, `.env.example`, `nuxt.config.ts` | Запуск, ограничения, приватная конфигурация и сценарии приёмки |

## Task 1: Контракт и native клиент Ollama

**Files:** Create `shared/local-chat.ts`, `server/local-chat/{config,errors,ollama-client}.ts`, `server/api/local/models.get.ts`; Modify `nuxt.config.ts`, `.env.example`; Test `tests/local-ollama-client.test.ts`.

**Interfaces:**

- Shared: `LocalModel = { id: string; sizeBytes: number }`; `LocalRequestStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'interrupted'`; `LocalPhase = 'checking' | 'loading' | 'generating' | 'stopping'`; `LocalChatError = { code: LocalChatErrorCode; message: string }`, code union содержит коды spec.
- `LocalChatRuntimeConfig` содержит приватные `localLlmBaseUrl`, `localLlmDefaultModel`, `localChatDatabasePath`; `resolveLocalChatConfig(input: LocalChatRuntimeConfig): LocalChatConfig` возвращает `{ baseURL, defaultModelId, databasePath }` и отклоняет нелокальный URL.
- `LocalPromptMessage = { role: 'system' | 'user' | 'assistant'; content: string }`.
- `OllamaChunk = { type: 'delta'; text: string } | { type: 'activity' } | { type: 'done'; limitReached: boolean }`.
- `createOllamaClient(input: { baseURL: string; fetch?: typeof globalThis.fetch }): OllamaClient`; методы `listModels(signal: AbortSignal): Promise<LocalModel[]>`, `assertLocalCompletionModel(modelId: string, signal: AbortSignal): Promise<void>`, `preloadModel(modelId: string, signal: AbortSignal): Promise<void>`, `streamChat(input: { modelId: string; messages: LocalPromptMessage[]; signal: AbortSignal }): AsyncIterable<OllamaChunk>`.
- `GET /api/local/models` → `{ items: LocalModel[]; defaultModelId: string }`; remote-модели исключаются по метаданным, сортировка ID. Ошибки — структура spec с HTTP 503/502/504.
- `toLocalChatError(error: unknown): LocalChatError` в errors.ts нормализует HTTP/native/protocol/timeout/storage ошибки без выдачи произвольного текста провайдера.

- [ ] Написать client tests с injectable fetch: точные URL и native options; удаление remote rows; повторная проверка remote-модели через show; несуществующая/embedding-only модель; отсутствующий сервер; OOM и unsupported обязательные параметры. Валидация URL отклоняет `https://ollama.com`, credentials и query, допускает `127.0.0.1`, `localhost`, `[::1]`.
- [ ] В stream tests проверить текст по двум временно разнесённым чанкам, UTF-8/JSON на границах, несколько строк в одном чанке, финальную строку без newline, error при HTTP 200, malformed JSON, EOF без done и done_reason length. Например: `expect(chunks).toEqual([{type:'delta',text:'Привет'},{type:'done',limitReached:false}])`; при EOF `expect(error.code).toBe('STREAM_INTERRUPTED')`.
- [ ] Выполнить `npx vitest run tests/local-ollama-client.test.ts`; новые сценарии должны упасть из-за отсутствующих модулей/поведения.
- [ ] Реализовать типы, конфигурацию, нормализацию, отменяемый native fetch и parser; reader.cancel/lock cleanup в finally. Проверять signal до и после await, не скрывать ошибку отсутствующим done. Добавить models endpoint и приватные runtime settings.
- [ ] Повторить focused command: PASS. До дальнейшей интеграции выполнить короткую native live-проверку установленной `qwen3.5:4b`: preload, минимум два deltas и корректный done, явно проверить поведение truncate false/shift false на превышенном контексте. Если версия игнорирует обязательные ограничения, зафиксировать блокирующую несовместимость и пересмотреть транспорт/spec; продолжать с молчаливым truncation нельзя.
- [ ] Зафиксировать проверенный инкремент отдельным commit при выполнении плана.

## Task 2: Сохраняемые локальные диалоги и состояния запросов

**Files:** Create `server/local-chat/{db,repository}.ts`; Extend `shared/local-chat.ts`; Test `tests/local-chat-repository.test.ts`, `tests/local-chat-migration.test.ts`.

**Interfaces:**

- `LocalSession = { id; title; modelId; createdAt; updatedAt }`, строки; `LocalMessage = { id; requestId; position: number; role: 'user'|'assistant'; text; status: 'complete'|'partial'|'interrupted'; modelId }`.
- `LocalRequest = { id; sessionId; modelId; status: LocalRequestStatus; error: LocalChatError|null; limitReached: boolean; startedAt; finishedAt: string|null }`; все необозначенные поля строковые.
- `LocalSessionDetail = { session: LocalSession; messages: LocalMessage[]; lastRequest: LocalRequest|null }`; `LocalSessionPage = { items: LocalSession[]; nextCursor: string|null }`.
- `LocalChatSendRequest = { sessionId: string; requestId: string; modelId: string; message: { id: string; text: string } }`.
- `openLocalChatDatabase(path: string): Database.Database`; `createLocalChatRepository(db): LocalChatRepository` с `createSession({modelId}): LocalSession`, `listSessions({limit,cursor?}): LocalSessionPage`, `getSession(id): LocalSessionDetail|null`, `beginRequest(input: LocalChatSendRequest): { request: LocalRequest; assistantMessageId: string }`, `savePartial(requestId,text): void`, `finishRequest({requestId,text,status,error?,limitReached?}): LocalRequest`, `recoverRunningRequests(): number`.
- beginRequest атомарно создаёт user+assistant placeholder, считает hash нормализованного payload, сохраняет выбранную модель и начальный title; duplicate/conflicting ID не создаёт строк. finishRequest сохраняет последний текст и выполняет terminal CAS; поздний вызов возвращает уже сохранённое terminal состояние.

- [ ] Написать tests на schema v1 в temp SQLite: create/reopen/read, стабильные позиции и pagination с одинаковым updatedAt; новый локальный файл не создаёт облачные таблицы и не открывает `data/chat.sqlite`.
- [ ] Написать lifecycle tests: duplicate ID → conflict без новых строк, другой payload → REQUEST_CONFLICT; второй running запрещён БД; partial переживает reopen; stopped/completed race сохраняет первого терминального победителя; recover меняет running → interrupted без запуска модели. Проверить `expect(db.prepare('SELECT count(*) AS n FROM local_requests').get()).toEqual({n:1})` после повторной отправки.
- [ ] Выполнить `npx vitest run tests/local-chat-repository.test.ts tests/local-chat-migration.test.ts` и подтвердить новые падения.
- [ ] Реализовать отдельные migrations/schema, repository, короткие транзакции и закрытие БД. Сетевые вызовы и ожидание генерации не входят в SQLite-транзакции.
- [ ] Повторить тесты: PASS; commit завершённого инкремента.

## Task 3: API истории и каркас отдельной страницы

**Files:** Create `server/api/local/sessions/{index.get,index.post}.ts`, `server/api/local/sessions/[id].get.ts`, `pages/local.vue`; Modify `components/ChatSessionList.vue`; Test `tests/local-chat-sessions-api.test.ts`.

**Interfaces:**

- `GET /api/local/sessions?limit=50&cursor=...` → LocalSessionPage; `POST /api/local/sessions` body `{ modelId: string }` → LocalSession, HTTP 201; `GET /api/local/sessions/:id` → LocalSessionDetail, 404 SESSION_NOT_FOUND при отсутствии.
- Page `/local?session=<id>`: список с «Показать ещё», создание нового диалога, загрузка истории, обратная ссылка. Модель нового диалога выбирается из Task 1. Выбор ещё не отправленного сообщения хранится локально; принятая модель восстанавливается из сессии.

- [ ] Написать API tests: body/limit/cursor validation, create/list/read, неизвестный ID и независимость истории от доступности Ollama. `expect(ollamaFetch).not.toHaveBeenCalled()` для чтения/создания истории.
- [ ] Выполнить `npx vitest run tests/local-chat-sessions-api.test.ts`; подтвердить падения новых сценариев.
- [ ] Реализовать тонкие endpoints и страницу со списком/селектом/историей. Пока генерация не подключена, не показывать действующую кнопку отправки. Отсутствие модели не подменять другой молча. Прямой плохой query ID показывает ошибку.
- [ ] Повторить focused tests; в браузере проверить создание двух диалогов, переключение по query, reload, выключенный Ollama с доступной сохранённой историей. Использовать текущие компоненты/стили, не переносить ChatWorkspace с агентными функциями. Commit.

## Task 4: Единая отмена и ограничение конкуренции

**Files:** Create `server/local-chat/{request-registry,disconnect}.ts`, `server/api/local/sessions/[id]/requests/[requestId]/stop.post.ts`, `server/plugins/local-chat.ts`; Test `tests/local-chat-cancellation.test.ts`, `tests/local-chat-disconnect.integration.test.ts`.

**Interfaces:**

- `LocalRunResult = { request: LocalRequest } | { error: LocalChatError }`; `LocalRunHandle = { signal: AbortSignal; done: Promise<LocalRunResult>; finish(result: LocalRunResult): void }`.
- `createLocalRequestRegistry(): LocalRequestRegistry` с `acquire({sessionId,requestId}): LocalRunHandle`, `cancel({sessionId,requestId,reason}): void`, `abortAll(reason): void`; один singleton используется endpoints/plugin. acquire при pending cancellation бросает `409 REQUEST_CANCELLED` до выдачи handle и резервирования слота, иначе не допускает второго активного запроса; finish освобождает слот и завершает done ровно один раз.
- `bindLocalDisconnect(event: H3Event, abort: (reason: unknown)=>void): ()=>void` в disconnect.ts; возвращаемая функция удаляет listeners. Ориентироваться на установленный H3 v1, не импортировать v2 onDispose.
- `POST /api/local/sessions/:id/requests/:requestId/stop` → сохранённый terminal LocalRequest; если POST ещё не принят — `{ requestId, status: 'cancellation_requested' }`, HTTP 202. Pending intent хранится только для существующей сессии. Late POST при таком intent не делает model call и не записывает новый вопрос. После ожидания 5000 мс — CANCEL_TIMEOUT.
- Plugin синхронно выполняет recover при старте; на close abortAll, ждёт bounded финализацию и закрывает локальную БД. Регистрация единственного registry не должна дублироваться между route imports.

- [ ] Написать tests на cancel-before-acquire, intent expiry/capacity, другой session ID, повтор stop и completed-before-stop, one active across sessions, slot release при failure, shutdown abort. После ранней отмены `expect(modelCalls).toBe(0)`; при втором acquire — LOCAL_MODEL_BUSY.
- [ ] Реальный HTTP test: через установленный H3 Node adapter открыть POST, полностью отправить body, прочитать два stream chunks, разорвать socket; upstream signal aborted, reader закрыт, listeners сняты. Отдельно нормально завершить POST: это не cancellation. Не заменять проверку прямым controller.abort.
- [ ] Выполнить `npx vitest run tests/local-chat-cancellation.test.ts tests/local-chat-disconnect.integration.test.ts`; подтвердить новые падения. Тест использует только loopback и временные данные.
- [ ] Реализовать registry, Node disconnect, stop handler и plugin с ownership/idempotency. Нет бесконечного ожидания stop и нет release до окончания локальной финализации.
- [ ] Повторить тесты: PASS; commit.

## Task 5: Генерация, ранние статусы и частичное сохранение

**Files:** Create `server/local-chat/{service,ui-stream}.ts`, `server/api/local/chat.post.ts`; Test `tests/local-chat-service.test.ts`, `tests/local-chat-stream.test.ts`.

**Interfaces:**

- `runLocalChat(input: { request: LocalChatSendRequest; repository: LocalChatRepository; client: OllamaClient; handle: LocalRunHandle; emit: (event: LocalServiceEvent)=>void }): Promise<LocalRequest>`.
- `LocalServiceEvent = { type:'status'; phase:LocalPhase } | { type:'delta'; text:string } | { type:'error'; error:LocalChatError } | { type:'finished'; request:LocalRequest }`.
- `createLocalChatResponse(input: { request; event: H3Event; repository; client; registry }): Response` в ui-stream.ts — принимает валидированный request, открывает AI SDK stream после успешного admission, до show/preload.
- UI message type `LocalChatUIMessage = UIMessage<{modelId:string;requestId:string;status:LocalRequestStatus;limitReached?:boolean}, { 'local-status':{requestId:string;phase:LocalPhase}; 'local-error':LocalChatError }>` в shared; status/error data parts transient. `start.messageId` совпадает с сохранённым assistant placeholder. Один внешний stream владеет start/text-start/text-delta/text-end/finish; error data сопровождается failed outcome.
- `POST /api/local/chat`: body LocalChatSendRequest, обычная ошибка до принятия; после принятия — UI Message Stream. Слоты/дубли отклоняются до model I/O. Браузер не передаёт исторические сообщения/URL/tools.

- [ ] Service tests фиксируют порядок `acquire → beginRequest → stream checking → show → loading → preload → generating → deltas → final save → finish/release`, отсутствие блокирующего preload до stream. Контекст из БД включает правила пар spec, а не браузерную историю.
- [ ] Fake timers tests: partial flush раз в 1000 мс, точная final flush на done/error/cancel, load/first-content/idle/total deadlines, length notice, empty response. При сохранении в SQLite ошибка должна отменить upstream и показать PERSISTENCE_FAILED, а не completed; зависший running после недоступности БД восстанавливается при перезапуске.
- [ ] Error/cancellation tests: show/preload отказ не запускает генерацию; early stop не сохраняет новый вопрос; stop во время load/перед первым delta/после двух deltas; late delta после stop игнорируется; concurrent requests → ровно один model call; mid-stream error/EOF → failed с точным partial text. Например `expect(detail.messages.at(-1)?.text).toBe('Частичный ответ')` и `expect(detail.lastRequest?.status).toBe('failed')`.
- [ ] Выполнить `npx vitest run tests/local-chat-service.test.ts tests/local-chat-stream.test.ts`; подтвердить падения новых сценариев.
- [ ] Реализовать orchestration, mapper UI chunks и endpoint; параметры/deadlines брать из Task 1. Native upstream не должен дренироваться до конца после disconnect. Финализация выполняется один раз, write errors не превращаются в успешный исход.
- [ ] Повторить focused tests Tasks 1–5: PASS; вручную получить stream через local endpoint и убедиться, что статус loading приходит до окончания preload. Commit.

## Task 6: Рабочий локальный чат и кнопка отправки/отмены

**Files:** Create `components/local/LocalChatWorkspace.vue`; Modify `pages/local.vue`, `shared/local-chat.ts`; Test browser scenarios из Task 7, при выделении чистой логики — только необходимые logic tests.

**Interfaces:**

- Workspace props `{ detail: LocalSessionDetail; models: LocalModel[]; modelLoadError: LocalChatError|null }`; emits `updated`, `leaveRequested`. Отдельный `useChat` по session ID; initial UI messages строятся из сохранённых текстов и model/request metadata.
- DefaultChatTransport отправляет только последний user message как LocalChatSendRequest через prepareSendMessagesRequest; request ID стабилен внутри одной отправки, generate/restore assistant ID соответствует серверному start.
- Собственное `isCancelling` блокирует повторную отправку до stop ACK/error даже после быстрого client abort. Stop API и useChat.stop инициируются независимо; ошибка stop видна, завершение перечитывается из БД. Для running request из другой вкладки stop работает по ID из detail без существующего локального transport.

- [ ] Подключить transport/onData и вывод состояния; сообщения отображаются по мере deltas без дополнительных RAG/invariant transforms. Селект остаётся доступным только в idle и восстанавливает модель активного диалога.
- [ ] Реализовать одну кнопку «Отправить»/«Отменить»/«Отмена…», keyboard и accessible name. В submitted/streaming отправка нового сообщения невозможна, отмена доступна в каждом этапе.
- [ ] Перед сменой диалога/созданием нового/route leave явно отменять текущую работу; transport cleanup при unmount и best-effort pagehide уведомление дополняют серверный disconnect. Поздние callbacks не меняют новый выбранный диалог.
- [ ] Добавить refresh models, remote/пустой/недоступный список и missing saved model. История остаётся читаемой; terminal partial/error/length маркировки переживают reload; нет автоматической генерации при mount.
- [ ] В реальном браузере проверить happy path, минимум два видимых delta до done, cancel during loading/generating, switching, reload, два диалога, вторую вкладку и keyboard. Автоматические frontend tests, зеркалящие template, не создавать. Выполнить `npm run typecheck`; PASS. Commit.

## Task 7: Воспроизводимые отказы и финальная приёмка

**Files:** Create `tests/fixtures/fake-ollama.mjs`, `docs/local-chat.md`; при необходимости дополнить `tests/local-chat-disconnect.integration.test.ts`; Modify `README.md`.

- [ ] Fake Ollama предоставляет tags/show/preload/chat, разнесённые во времени deltas, журнал active/cancelled requests без текста и управляемые режимы: slow-load, slow-generation, missing-model, OOM, error-after-deltas, EOF-without-done, malformed-line, stall. Использовать только локальный endpoint, не реальные облачные ключи.
- [ ] Прогнать браузером новый модуль против fake Ollama: loading виден; Send становится Cancel; отмена прерывает upstream и позволяет следующий запрос; второй tab получает busy; ошибка после deltas оставляет текст и снимает busy; socket disconnect и закрытие вкладки фиксируются fake сервером как отмена. OOM имитировать, не доводить рабочую машину до нехватки памяти.
- [ ] Против настоящего Ollama выполнить cold/warm запросы на `qwen3.5:4b`, cancel генерации и последующий успешный запрос, API refresh моделей. Проверить, что после отмены вычисление прекращается, а веса могут оставаться загруженными; наличие модели в /api/ps само по себе не доказывает продолжающуюся генерацию.
- [ ] Offline smoke: запустить приложение без cloud key и с `SCHEDULER_ENABLED=false`, отключить внешний интернет, открыть /local, прочитать старый диалог и получить новый ответ уже установленной модели. Отключение scheduler относится только к конфигурации проверки, код планировщика не меняется. Проверить, что cloud env не нужны локальному пути.
- [ ] Вернуть обычную конфигурацию приложения и подтвердить один облачный диалог, список прежних диалогов и прежнее поведение /chat. Не смешивать локальные данные с облачными.
- [ ] Выполнить `npx vitest run tests/local-*.test.ts`, затем `npm test`, `npm run typecheck`, `npm run build`; сохранить фактические результаты. Повторять проверки только после новых изменений/ошибок.
- [ ] Написать краткое руководство с новыми env, схемой состояний, политикой конкуренции, хранением/backup-ограничением и таблицей сценарий → ожидаемый исход → результат проверки. Указать, что RAG и агентные функции отложены. Commit проверенного инкремента.

## Контрольные точки

- После Task 1: доказаны обязательные native возможности установленной Ollama; иначе корректируется проектирование, а не обходятся ограничения.
- После Task 3: /local показывает установленные модели и сохранённые отдельные диалоги без обращения к облаку; existing chat доступен.
- После Task 5: полный backend lifecycle пройден детерминированными тестами, включая реальный Node disconnect.
- После Task 7: все критерии spec имеют фактическую проверку; новые local modules и небольшой navigation/config diff готовы к review. Текущий план не предполагает merge/deploy.

## Самопроверка плана

- Критерии 1–3 spec: Tasks 1–3, 6–7; критерии 4–6: Tasks 4–7; критерии 7–9: Tasks 1, 5, 7.
- Контракты shared/client/repository/registry определены до потребителей; один singleton registry и одна локальная DB, единый terminal статус.
- Каждый риск Review Focus имеет тесты в указанной задаче; отказ модели и ошибка транспортного протокола не считаются успешным завершением.
- Вопросов, меняющих объём первой версии, после выбора пользователя и независимой проверки проектирования не осталось. Значения лимитов, отдельный файл БД и native transport отмечены как предложения автора.
