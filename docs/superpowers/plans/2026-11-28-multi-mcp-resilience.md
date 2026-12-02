# Несколько MCP-серверов: Implementation Plan

> Статус: реализация выполнена в рабочем дереве по запросу пользователя, без SDD-процесса и без коммитов. Внешний opt-in запуск Time MCP и ручной выбор инструментов живой LLM не выполнены: среда не разрешает подключение к PyPI, а mock-модель сама инструменты не выбирает.

**Goal:** Агент использует инструменты трёх MCP-серверов в одном ходе, правильно маршрутизирует вызовы и продолжает независимую работу при отказе одного сервера, явно показывая подтверждённые результаты и ошибки.

**Architecture:** Развить существующий `connectMcpServers`: отдельное соединение и startup deadline для каждого сервера, общий namespaced-каталог и статусы. Чат запрашивает partial-режим, scheduler сохраняет strict. Существующий tool loop выбирает инструменты; composition выполняет свою последовательность. При отказе MCP ответ формируется из проверенных событий выполнения.

**Tech Stack:** Nuxt 4.6.4, TypeScript, AI SDK 7.0.162, `@ai-sdk/mcp` 2.0.104, `@modelcontextprotocol/sdk` 1.32.2, Vitest 5.1.0; внешний `mcp-server-time==2026.11.27` через `uvx`.

**Spec:** [Проект решения](../specs/2026-11-28-multi-mcp-resilience-design.md). Исходные требования — пользовательское задание в разделе «Задача» спецификации. Решения применены в текущей реализации.

## Global Constraints

- Минимум три MCP-сервера чата: `git`, `composition`, `time`; Time — сторонний сервер. Scheduler не входит в эту тройку.
- Сохранить namespace `mcp_<serverId>__<toolName>`, исходные MCP-схемы, привязку `execute` и `toModelOutput` к SDK-клиенту.
- Startup `60_000`, вызов `30_000`, закрытие `5_000` миллисекунд; startup ограничивает один сервер. `failureMode = 'strict'` по умолчанию, чат передаёт `'partial'`.
- `MAX_AGENT_STEPS = 40`, `AGENT_TIMEOUT_MS = 600_000`; ограничения MCP в continuation и активных задачах сохраняются.
- `maxRetries: 0` у MCP-клиента; нет автоматического replay записи, reconnect, HTTP/SSE/OAuth, общего пула или нового workflow engine.
- Один сбой MCP не отключает остальные; отмена хода отменяет всю группу. Неверный JSON и повторный server ID остаются ошибками конфигурации.
- При отказе MCP в фазах connect/discovery/tool произвольный итоговый текст модели не публикуется; текстовые подтверждённые результаты ограничены 4 КиБ на вызов с отметкой усечения. Timeout/обрыв записи означает неизвестный исход. Close-ошибки записываются после ответа только в diagnostics.
- Внешние documents проверяются по точным успешным результатам текущего хода; при ошибке вызванного источника зависимая цепочка останавливается до search. Независимая цепочка по настроенному corpus остаётся доступна даже при отказе другого MCP-сервера.
- Нужны реальные stdio-проверки и ручная проверка выбора инструментов моделью; mock-модель сама по себе не доказывает правильный выбор по естественному запросу.

## Review Focus

1. Поздний клиент после startup timeout и зависшее закрытие не оставляют процессы или незавершённые promises, удерживающие запрос — задача 1 и реальные fixture-тесты задачи 5.
2. Alias конфликтует из-за сочетания server ID и исходного имени либо превышает ограничения LLM API — задача 1; ни один инструмент не перезаписывается.
3. `isError` с неверным аргументом не равен падению всего сервера; запись при timeout могла уже произойти — задача 2.
4. Недоступный/неполный composition не обрывает доступные Git/Time и не становится отсутствующим forced tool — задача 3.
5. Модель после отказа придумывает время, успешную запись или данные для зависимого pipeline; ложный текст не попадает ни в поток, ни в сохранённый ответ — задачи 3–5.

## Файлы и ответственность

| Файл | Изменение |
| --- | --- |
| `server/mcp/client.ts` | Статусы и маршруты, partial/strict, независимые подключения, namespace и lifecycle |
| `server/mcp/stdio-transport.ts` — новый | Адаптер установленного SDK-транспорта с modern discovery, PID и ожиданием выхода |
| `server/mcp/tool-execution.ts` — новый | Обёртка исполнения, timeout, ошибки MCP и сведения о неизвестном исходе |
| `server/mcp/turn-outcome.ts` — новый | Форматирование проверенных результатов и отказов для пользователя |
| `server/mcp/source-documents.ts` — новый | Нормализация фактических документов и проверка происхождения входа pipeline |
| `server/agent/chat-agent.ts` | Partial-подключение, доступность в prompt, composition readiness, общий буфер ответа |
| `server/mcp/composition-pipeline.ts` | Только необходимая проверка внешнего источника перед зависимой цепочкой |
| `tests/mcp-tools.test.ts` | Каталог, маршруты, частичный запуск и закрытие |
| `tests/mcp-tool-execution.test.ts`, `tests/mcp-turn-outcome.test.ts` — новые | Ошибки вызовов и детерминированный ответ |
| `tests/mcp-source-documents.test.ts` — новый | Точное соответствие документов успешным источникам текущего хода |
| `tests/chat-agent.test.ts`, `tests/composition-chat-agent.test.ts`, `tests/composition-pipeline.test.ts` | Регрессии агента, композиции и persistence |
| `tests/fixtures/mcp-server.mjs` — новый | Управляемый stdio-сервер: одноимённые инструменты, задержки, ошибки и остановка |
| `tests/multi-mcp.integration.test.ts` — новый | Реальные процессы, длинный flow и отказ одного из трёх серверов |
| `tests/time-mcp.integration.test.ts` | Зафиксированный внешний пакет и совместимость |
| `README.md`, `.env.example`, `docs/mcp-multi-server.md` — последний новый | Регистрация тройки, запуск и ручная приёмка |

Не создавать UI панели или миграции БД: использовать существующие карточки tool calls, текст сообщения и `RunLogEntry.diagnostics`.

---

### Task 1: Независимые соединения и общий каталог

**Files:** Modify `server/mcp/client.ts`, `tests/mcp-tools.test.ts`; Create `server/mcp/stdio-transport.ts` и lifecycle-часть `tests/fixtures/mcp-server.mjs`.

**Interfaces:**
- Сохранить `connectMcpServers(servers: McpServerConfig[], options?: McpConnectionOptions): Promise<McpConnection>`.
- Определить экспортируемые `McpConnection`, `McpIssue` и новые поля `McpConnectionOptions` точно по спецификации. Сохранить `tools`, `names`, `close`; добавить `routes`, `servers`.
- `McpClientFactory` получает прежние поля; `createTransport` остаётся внедряемым для тестов. Cancellation и владение transport должны работать и при отклонении factory.
- `createStdioTransport(server: McpServerConfig): MCPTransport` — новый factory на основе `StdioClientTransport` из `@modelcontextprotocol/sdk/client/stdio.js`. Выставляет оба флага discovery, передаёт события SDK и ждёт выхода своего процесса в close; предел ожидания обеспечивает вызывающий lifecycle.

- [x] **1. Написать падающие тесты partial/strict и маршрутов.** Для серверов `alpha`, `broken`, `beta` partial возвращает `mcp_alpha__lookup`, `mcp_beta__lookup`, статус `broken=unavailable`; выполнение каждого lookup возвращает свой marker и исходные аргументы. Strict отклоняет подключение и закрывает уже открытые соединения. Проверить, что все три factory начали работу до разрешения первого promise и порядок каталога совпадает с конфигурацией.
- [x] **2. Добавить тесты граничных случаев discovery и alias.** Падение второй страницы не публикует первую; повтор cursor ограничен ошибкой своего сервера; одинаковые исходные имена на разных серверах допустимы, внутри одного — нет. Использовать alias-коллизию `{ id: 'a', tool: 'b__c' }` / `{ id: 'a__b', tool: 'c' }`, имя длиной 65 и имя с недопустимым символом: нет перезаписи или отправки невалидного имени модели. Пустая конфигурация и ready-сервер без tools допустимы.
- [x] **3. Добавить тесты lifecycle с fake timers и deferred promises.** Собственный timeout каждого сервера; abort до запуска/во время discovery; factory разрешается после timeout — поздний клиент закрыт и tools не добавлены; ошибка/зависание одного close не мешает другим; конкурентный `close()` выполняет освобождение ровно один раз. Проверять очищенные timers/listeners. Тест транспорта проверяет `supportsProtocolVersionDiscovery = true`, `waitsForProtocolVersionDiscovery = true` и совместимость modern Time/legacy локального сервера.
- [x] **4. Запустить `npx vitest run tests/mcp-tools.test.ts`.** Новые проверки должны падать на отсутствии partial/statuses и независимого lifecycle; прежние strict-проверки сохраняются.
- [x] **5. Реализовать SDK-адаптер и подключение одного сервера внутри `client.ts`.** Заменить встроенный AI SDK stdio на управляемый `StdioClientTransport` с теми же command/args/stderr и discovery flags. Его close закрывает stdin, применяет SIGTERM/SIGKILL и дополнительно ожидает фактический выход в рамках 5 секунд. Создавать собственный controller/deadline, владеть client/transport до полного discovery, проверять набор до публикации. Применять `Promise.allSettled`, собирать результаты в порядке config, хранить точные routes, в strict закрывать всю группу перед исключением. Контролировать late resolution и общий close promise; не читать приватные поля SDK и не считать один `Promise.race` освобождением ресурсов.
- [x] **6. Повторить тесты задачи.** PASS; существующий scheduler остаётся на default strict. Коммит пропущен по запросу пользователя.

### Task 2: Ошибки и таймауты tools/call

**Files:** Create `server/mcp/tool-execution.ts`, `tests/mcp-tool-execution.test.ts`; Modify `server/mcp/client.ts`; regression `tests/recorded-tools.test.ts`.

**Interfaces:**
- `McpToolExecutionError extends Error` содержит `issue: McpIssue`.
- `wrapMcpTool(input: { tool: Tool; serverId: string; toolName: string; signal?: AbortSignal; timeoutMs: number; getUnavailableIssue: () => McpIssue | undefined; onIssue: (issue: McpIssue) => void }): Tool`.
- `toolName` в issue — alias, `routes[alias].toolName` — исходное имя. Обёртка сохраняет поля SDK-инструмента и передаёт оригинальные `ToolExecutionOptions` с объединённым abortSignal.

- [x] **1. Написать падающие тесты.** Реальный success сохраняется дословно; `isError: true` превращается в `McpToolExecutionError`; следующий model prompt и записанный tool call содержат ошибку. Неверная timezone не блокирует последующий корректный вызов. Transport failure блокирует только инструменты своего сервера.
- [x] **2. Добавить timeout/abort тесты.** Зависший execute, в том числе игнорирующий signal, завершается контролируемой ошибкой за `toolTimeoutMs`; поздний success игнорируется; сигнал пользователя распознаётся как отмена; таймеры очищены. Timeout записи даёт `outcomeUnknown: true`, не вызывает второй execute и не превращается в «файл не создан».
- [x] **3. Запустить `npx vitest run tests/mcp-tool-execution.test.ts tests/recorded-tools.test.ts`.** Новые проверки FAIL до реализации.
- [x] **4. Реализовать обёртку и подключить её перед `recordToolExecution`.** В `createMCPClient` явно задать `maxRetries: 0`. Использовать существующий SDK execute, не переписывать JSON-schema или `toModelOutput`. Отдельно различать application error, transport error и отмену; безопасное сообщение до 500 символов, без содержимого stderr/config/секретов. При timeout с неизвестным исходом запись не повторять.
- [x] **5. Повторить тесты задачи и `tests/mcp-tools.test.ts`.** PASS; существующая запись вызовов сохраняет failures в error, success — в output. Коммит пропущен по запросу пользователя.

### Task 3: Частичная доступность в tool loop и composition

**Files:** Create `server/mcp/source-documents.ts`, `tests/mcp-source-documents.test.ts`; Modify `server/agent/chat-agent.ts`, `server/mcp/composition-pipeline.ts`, `tests/chat-agent.test.ts`, `tests/composition-chat-agent.test.ts`, `tests/composition-pipeline.test.ts`; regression `tests/scheduler-worker.test.ts`.

**Interfaces:**
- `createChatAgent` получает каталог успешно подключённых MCP-инструментов. `streamChatAgent` собирает статусы и ошибки отдельно для ответа и diagnostics.
- `streamChatAgent` вызывает connector с объединённым `abortSignal`, `failureMode: 'partial'`, `onIssue`.
- `getSourceDocuments(input: { toolName: string; toolCallId: string; output: unknown }): CompositionDocument[]` и `areConfirmedSourceDocuments(documents: readonly CompositionDocument[], confirmed: readonly CompositionDocument[]): boolean` — нормализация и точное сравнение `id/title/text` по правилам spec.
- `getCompositionInputMode(question: string): 'corpus' | 'external'` в source-documents: default external; corpus только по явному corpus-запросу без внешних source markers из spec. Режим приложения нельзя переключить модельным аргументом.
- `createCompositionAgentTool` сохраняет модельный input; в серверные options добавляется `validateSourceInput?: (input: { documents?: CompositionDocument[] }) => string | undefined`. Причина отказа превращается в stopped/search/invalid_input до первого MCP-вызова. Callback в чате обязателен и вызывается **всегда**, в том числе при пропущенных documents, до выбора corpus fallback. `requireDocuments` определяется новым режимом; любой уже начатый source call дополнительно запрещает запуск без documents.
- Обновить все существующие mock-коннекторы в затронутых тестах: новое соединение содержит routes и servers. Mock внешнего get_documents должен добавлять и его route/status, а не только функцию в tools.

- [x] **1. Написать падающий тест: Time недоступен, Git готов.** Модель видит Git schema и unavailable status Time, выполняет Git, получает точный ответ на следующем шаге. Без MCP и при недоступности всех MCP локальный `rollDie` работает. В continuation/active task MCP не запускается и tools не выдаются.
- [x] **2. Изменить ожидание существующего теста `reports missing component tools before asking the model to run the pipeline`.** Неполный composition становится недоступным pipeline, а не setup exception чата. Добавить Git/Time рядом: их schemas доступны, forced `toolChoice` к отсутствующему `run_mcp_pipeline` отсутствует. При запросе именно цепочки сформировать `PipelineOutcome.status = 'stopped'`, объясняющий недоступность.
- [x] **3. Добавить проверки зависимостей и нормализации.** Валидные `{documents}`, MCP structuredContent.documents, JSON text и plain text получают точные документы; локальный ok:true даёт data.text или JSON от data, а ok:false/isError:true не дают источник. Пустой вывод не становится источником. Выдуманный/изменённый текст, ID из прошлого хода и отсутствие source result не проходят проверку. При upstream failure внешняя цепочка останавливается до search; независимый инструмент и явный corpus-запрос без source calls работают. Adversarial тесты: после ошибки источника модель (а) передаёт синтетические documents, (б) вообще опускает documents — ни в одном случае файл не появляется. Естественный demo с временем/коммитами и смешанный corpus/source запрос получают mode=external; «найди в корпусе tool…» получает corpus. Начатый source call запрещает отсутствие documents и после первоначального corpus mode.
- [x] **4. Запустить `npx vitest run tests/mcp-source-documents.test.ts tests/chat-agent.test.ts tests/composition-chat-agent.test.ts tests/composition-pipeline.test.ts`.** Новые partial/failure проверки FAIL до изменения поведения.
- [x] **5. Реализовать wiring и проверку источников.** Формировать readiness pipeline по реально обнаруженным компонентам; применять forced pipeline только когда он доступен. Выбирать source mode новым helper, регистрировать tool call и подтверждённый output текущего хода. Callback выполняется до corpus fallback и сверяет каждый переданный документ с источником. Ошибка независимого сервера не мешает внешней композиции по подтверждённому другому источнику; ошибка самого вызванного источника останавливает pipeline. Сохранить лимиты, continuation, invariants и persistence.
- [x] **6. Повторить тесты задачи и `tests/scheduler-worker.test.ts`.** PASS; отказ обязательного scheduler MCP остаётся ошибкой задания, а не результатом пустого набора. Коммит пропущен по запросу пользователя.

### Task 4: Проверенный ответ пользователю при отказе

**Files:** Create `server/mcp/turn-outcome.ts`, `tests/mcp-turn-outcome.test.ts`; Modify `server/agent/chat-agent.ts`, `tests/chat-agent.test.ts`, `tests/composition-chat-agent.test.ts`.

**Interfaces:**
- `McpConfirmedToolResult = { toolCallId: string; toolName: string; output: unknown }`.
- `McpTurnEvidence = { issues: readonly McpIssue[]; results: readonly McpConfirmedToolResult[]; compositionOutcome?: PipelineOutcome }`.
- `formatMcpFailureOutcome(evidence: McpTurnEvidence): string` — только проверенные события; никаких пользовательских данных, извлечённых из свободного текста модели.

- [x] **1. Написать тесты форматтера.** Недоступный Time указан явно; фактический Git-вывод и подтверждённый локальный rollDie сохранены; ошибочный результат не попал в successes; большой текст усечён по 4 КиБ с отметкой; для нетекстового результата указана карточка инструмента; timeout записи содержит «Исход записи не подтверждён». Пустой список successes не порождает данные/пути.
- [x] **2. Написать adversarial stream-тест.** При отказе Time mock-модель пишет `Сейчас 12:34, файл saved.md сохранён`; у Git другой фактический marker. Проверить отсутствие выдуманной фразы в итоговом SSE и сохранённом assistant message, наличие unavailable Time и точного Git-результата. Повторить для отказа после уже выпущенных моделью text chunks, чтобы буфер удерживал текст до исхода.
- [x] **3. Проверить persistence и завершение.** Перечитывание сохранённого чата сохраняет предупреждение; diagnostics содержит serverId/phase/code без command/args/секретов. Composition success/failure форматируется существующим formatter; отменённый flow не объявляется completed и закрывает все MCP. При лимите шагов/таймауте нет неподтверждённых успехов. Close-ошибка после onEnd записывается в diagnostics и не переписывает выданный ответ; close-only issue не включает failure formatter.
- [x] **4. Запустить `npx vitest run tests/mcp-turn-outcome.test.ts tests/chat-agent.test.ts tests/composition-chat-agent.test.ts`.** Новые проверки FAIL до реализации.
- [x] **5. Реализовать форматтер и общий transform MCP-хода.** Tool events идут сразу; текст буферизуется до исхода. Собирать successes из фактических tool-result с известным route или локальным toolName; `ok: false` и `isError: true` исключаются. Pipeline показывать через отдельный compositionOutcome. Issues приходят из connector/wrapper. При connect/discovery/tool issues заменить текст модели на форматтер; при отсутствии таких issues сохранить обычное поведение и composition outcome. Сохранять пользователю тот же текст, что отправлен в поток; не оставлять raw model text в partial snapshots. Cleanup issues добавлять в diagnostics после close.
- [x] **6. Повторить тесты задачи.** PASS. Коммит пропущен по запросу пользователя.

### Task 5: Три процесса, одинаковые имена и длинный flow

**Files:** Create `tests/multi-mcp.integration.test.ts`; Extend `tests/fixtures/mcp-server.mjs`; Modify `tests/time-mcp.integration.test.ts` для pin пакета.

**Interfaces:** fixture CLI — `node tests/fixtures/mcp-server.mjs <mode> <marker> <pid-file>`. Режимы: `ready`, `hang-startup`, `discovery-error`, `tool-error`, `exit-on-call`, `hang-call`, `ignore-shutdown` (игнорирует EOF и SIGTERM, требует SIGKILL). `lookup({ query })` возвращает marker/query/pid; pid-файл живёт только во временном каталоге теста. Stdout содержит только MCP-протокол.

- [x] **1. Добавить обычные offline интеграционные проверки.** Два fixture-процесса с lookup и разными markers доказывают маршрутизацию по двум одинаковым исходным именам. Третий broken/hung: оба доступных реально выполняют tools/call. Поздний startup, падение после первого вызова, abort, обычный close и ignore-shutdown проверять по завершению принадлежащих тесту PID, а не только mock close; SIGKILL должен уложиться в close deadline.
- [x] **2. Добавить opt-in тест `RUN_MULTI_MCP_INTEGRATION=1` с настоящими Git, composition и Time.** Создать временный Git repo с известными коммитами и временный output-dir; использовать пакет Time с pin из spec. Проверить три namespace и успешные вызовы каждого сервера. Внешняя зависимость не должна внезапно скачиваться обычным `npm test`.
- [x] **3. Проверить flow mock-моделью через настоящие процессы.** Поток проходит Time current → Git documents → run_mcp_pipeline; в pipeline реально выполняются search/summarize/save. В prompts следующего шага присутствуют фактические результаты, сохранённый файл содержит исходные данные. Все три подключения закрываются после ответа.
- [x] **4. Проверить отказ на той же тройке.** У Time заменить command на заведомо отсутствующий executable, отдельно сделать это для composition. Для независимого запроса два здоровых сервера выполняют вызовы; deterministic notice указывает отказавший; mock false success не показан. Для flow с обязательным отсутствующим источником dependent pipeline остановлен, файл не объявлен сохранённым. Добавить runtime timeout записи: не утверждать, что файла точно нет.
- [ ] **5. Запустить offline интеграцию и затем opt-in.** Offline suite прошла; внешний opt-in не запущен, так как запрос к `pypi.org` завершился DNS-ошибкой. `npx vitest run tests/mcp-tools.test.ts tests/multi-mcp.integration.test.ts`; затем `RUN_TIME_MCP_INTEGRATION=1 RUN_MULTI_MCP_INTEGRATION=1 npx vitest run tests/time-mcp.integration.test.ts tests/multi-mcp.integration.test.ts`. Ожидание: PASS с реальным списком серверов; при отсутствии uvx/network opt-in должен быть отмечен невыполненным, а не подменён mock-успехом.
- [x] **6. Зафиксировать результат интеграции.** Коммит пропущен по запросу пользователя.

### Task 6: Регистрация и ручная приёмка

**Files:** Modify `README.md`, `.env.example`; Create `docs/mcp-multi-server.md`. Локальный `.env` — только для прогона приложения, не добавлять в git.

- [x] **1. Описать состав тройки и сгенерировать config с абсолютными путями.** Один `MCP_SERVERS_JSON`, а не три перезаписывающих строки; Time `uvx mcp-server-time==2026.11.27 --local-timezone=Europe/Moscow`; собственные scripts и corpus из spec; `<repo>` в copy/paste командах заменить реальным путём. Проверить доступность `node` и `uvx` для процесса Nuxt. Включить команду предварительного прогрева `uvx mcp-server-time==2026.11.27 --help`.
- [x] **2. Добавить инструкцию отказа.** Скопировать конфигурацию, заменить только command одного выбранного сервера на отсутствующий executable, перезапустить Nuxt, выполнить независимые запросы к двум оставшимся. Не советовать останавливать произвольные PID; после опыта вернуть рабочий config. Объяснить timeout холодного запуска, partial/strict и неизвестный исход записи.
- [ ] **3. Зарегистрировать тройку в локальном окружении для приёмки.** Три сервера прописаны в локальном `.env`, другие параметры сохранены. Ручной запрос к живой LLM не отправлялся; Time MCP не удалось прогреть из-за DNS-ошибки PyPI. Сохранить остальные параметры `.env`; запустить приложение и проверить обычный запрос к Time, Git, composition, затем один длинный запрос из spec с уникальным новым именем файла. В истории должны быть реальные tools/call, в файле — реальные источники. Проверить выбор инструментов естественным запросом без указания alias. Тесты с mock-моделью этого пункта не заменяют.
- [ ] **4. Повторить ручной запуск с недоступными Time и composition по очереди.** Оба отказа покрыты офлайн integration tests через реальные stdio-процессы, но отдельный ручной запуск приложения не выполнялся. Чат отвечает, независимые инструменты выполняются, сообщение приложения называет отказавший сервер. Flow с обязательным отсутствующим источником сообщает неполноту; не показывается выдуманное время/сохранение. Восстановить рабочую тройку.
- [ ] **5. Выполнить финальные проверки.** `npm test`, `npm run typecheck` и `npm run build` прошли. Opt-in проверка внешнего Time MCP не выполнена из-за DNS-ошибки PyPI.
- [x] **6. Завершить отчётом о фактически выполненном.** Указать пройденные команды и ручные сценарии, версии серверов, результат отказа, незапущенные проверки и причины. При отсутствии настроенного LLM отметить ручной выбор инструментов как непроверенный. Коммит пропущен по запросу пользователя.

## Критерии готовности

1. Три зарегистрированных сервера, включая сторонний Time, обнаруживаются одновременно; доступные инструменты присутствуют в одном каталоге модели. Три компонента composition по прежнему доступны через общий составной инструмент.
2. Два одноимённых инструмента вызывают правильные соединения с исходными именами и аргументами, без перезаписи или угадывания маршрута.
3. Один пользовательский запрос выполняет длинный flow с передачей реальных результатов между шагами и подтверждённым файлом.
4. Отказ при startup/discovery/tools-call одного сервера не выключает остальные, а пользователь и история содержат конкретное сообщение приложения о сбое.
5. После отказа выдуманная фраза модели не попадает ни в ответ, ни в его сохранённую версию; неподтверждённая запись не объявляется успешной.
6. После завершения, ошибки, отмены и timeout закрыты все принадлежащие ходу процессы и очищены timers/listeners; позднее подключение не протекает.

## Результат

- Задачи 1–4 реализованы и покрыты тестами; офлайн-часть задач 5–6 готова.
- Интеграционные тесты запускают настоящие локальные stdio-процессы, проверяют одинаковые имена инструментов, длинный Time → Git → composition flow и отказы Time/composition.
- Локальный `.env` зарегистрировал `git`, `composition` и сторонний Time MCP `mcp-server-time==2026.11.27`. Файл игнорируется git; секреты не выводились и не менялись.
- `npm test`, `npm run typecheck` и `npm run build` прошли.
- Внешний opt-in Time MCP не запустился: в этой среде DNS не разрешил `pypi.org`. Запрос к живой LLM не отправлялся.
- Коммитов нет, как просил пользователь.
