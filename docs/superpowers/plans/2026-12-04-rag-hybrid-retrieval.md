# Улучшение RAG: hybrid search, фильтр релевантности и query rewrite

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Реализация в текущем чате; делегирование при исполнении — только по отдельному указанию пользователя.

**Goal:** Добавить к существующему RAG лексический поиск, объединение выдачи, отдельный этап отбора с настраиваемыми K и порогом и LLM query rewrite; измерить вклад каждого изменения.

**Architecture:** Сохранить SQLite и текущие embeddings. Искать кандидатов через cosine и FTS5/BM25, объединять через RRF, затем применять heuristic-фильтр и ограничивать финальный контекст. Перед поиском выбранная chat-модель переписывает вопрос; исходный вопрос и точные идентификаторы сохраняются.

**Tech Stack:** Текущие Nuxt/TypeScript, `better-sqlite3`, `ai` и Vitest. Новые сервисы и npm-зависимости для первой версии не требуются.

**Spec:** Требования пользователя зафиксированы в разделе «Объём задания». Действующие контракты: [RAG chat design](../specs/2026-12-02-rag-chat-design.md), [RAG indexing design](../specs/2026-12-01-rag-indexing-design.md). Новые параметры и алгоритмы ниже — предложения автора плана; реализация ещё не выполнена.

## Глобальные ограничения

- Сохранить режимы `off/on`, профиль совместимости embeddings и выбор одной готовой `structure`-сборки на запрос.
- Сохранять исходные тексты, ссылки и целые чанки; не переиндексировать документы и не пересчитывать их embeddings при вопросе.
- Продолжение прерванного хода использует сохранённый контекст, без повторного rewrite/поиска.
- Читать старые снимки v1 и сообщения; новые данные сохранять как v2. Схема RAG SQLite и версия снимка хода — независимые версии.
- Ключи и параметры провайдеров остаются на сервере. Usage rewrite учитывать отдельно от embeddings и основной генерации.

## Основные риски для проверки

1. Лексический кандидат с точным кодом ошибки имеет низкую cosine similarity: сохранить его, но отличать `TOO_LARGE` от `TOO_LARGE_EXTRA` — задачи 2–3.
2. Rewrite удаляет или изменяет функцию, код ошибки, версию или отрицание: отклонить такой результат, если нарушена проверяемая точная часть; смысл проверять на размеченных вопросах — задачи 4 и 6.
3. Новый FTS смешивает разные сборки или теряет старые строки: миграция/backfill и поиск строго по выбранному build — задача 2.
4. Нужный фрагмент найден, но отброшен бюджетом: считать retrieval и доставку evidence в prompt раздельно — задачи 1, 5–6.
5. Ошибка/таймаут rewrite и продолжение старого хода: fallback допустим для rewrite, отмена пользователем прекращает весь запрос; continuation не вызывает провайдеров — задачи 4–5.

## Объём задания

| Требование | Решение первой версии | Проверка |
| --- | --- | --- |
| Второй этап после поиска | Явный heuristic-фильтр после объединения кандидатов | Списки до/после и причины исключения |
| Порог релевантности | Настраиваемый `minSimilarity` и правило точного совпадения технических идентификаторов | Калибровка на положительных и отрицательных вопросах |
| Top-K до/после | По 20 на канал, до 40 объединённых кандидатов, до 5 после фильтра | Фактические размеры на каждой стадии |
| Лексический поиск | FTS5 по тексту чанков, ранжирование BM25 | Функции, коды ошибок, версии |
| Единая выдача | RRF с дедупликацией | Один чанк не повторяется в prompt |
| Query rewrite | Один короткий вызов выбранной chat-модели до поиска | Исходный/поисковый запрос, fallback, usage |
| Сравнение original/rewrite | Один индекс и одинаковые параметры; две отдельные выдачи в evaluation | Ранги, evidence, метрики и задержка |

## Фаза 0. Исследование документации и текущего решения — выполнена

- [x] Прочитаны RAG-модули, индексатор, интеграция чата, типы, UI источников и отчёты.
- [x] Проверена локальная SQLite только на чтение; получена документация FTS5 и RRF.
- [x] Найдены реальные примеры корпуса и существующие patterns для LLM-вызова, abort и snapshots.

### Как работает RAG сейчас

`chat.post → prepareTurnRagContext → retrieveRagContext → embedding исходного вопроса → cosine по всем чанкам → порог → дедупликация → top-5 → buildRagPromptContext → агент`.

| Область | Подтверждённое состояние | Что доработать |
| --- | --- | --- |
| Retrieval | [retrieval.ts:6–49](../../../server/rag/retrieval.ts): `topK=5`, `minScore=0.35`, фильтр уже встроен в cosine ranking | Разделить получение кандидатов и второй этап; сохранить исходный ranking как baseline |
| Конфигурация | [config.ts:4–29](../../../server/rag/config.ts): только БД и embedding provider; параметры повторены в [turn-context.ts:75–79](../../../server/rag/turn-context.ts) | Один источник фактических настроек для поиска и snapshot |
| Лексика | [repository.ts:19–93](../../../server/rag/repository.ts): schema v1, FTS отсутствует | Миграция v1→v2 и полнотекстовый индекс |
| Объединение | Только `rankedChunks: {chunk, score}[]` | Сохранять provenance и раздельные оценки каналов |
| Rewrite | `queryVersion: 'plain-v1'`, embedding точного текста текущего вопроса | Добавить самостоятельную LLM-стадию |
| Контекст | [prompt.ts:13–48](../../../server/rag/prompt.ts): 6000 оценочных токенов, целые чанки, последующие не поместившиеся пропускаются | Видеть, какие кандидаты вошли в prompt, а какие исключены бюджетом |
| Continuation | [turn-context.ts:38–52](../../../server/rag/turn-context.ts): повторное использование immutable snapshot | Расширить данные без повторного поиска и поломки v1 |
| Источники | [shared/rag.ts](../../../shared/rag.ts), [ChatRagSources.vue:28](../../../components/ChatRagSources.vue): `score` подписан `similarity` | Не подменять cosine значением BM25/RRF |
| Проверки | Прямых тестов retrieval/prompt/snapshots и RAG evaluation runner не обнаружено | Добавить небольшие детерминированные тесты и воспроизводимый эксперимент |

Локальная БД: schema `1`, готовая `structure`-сборка `3780cacf-499a-4bb0-869d-1f94ad9d0fad`, 690 чанков. Профиль: `https://polza.ai/api/v1`, `qwen/qwen3-embedding-8b`, 4096 измерений. Значение endpoint по умолчанию в коде — OpenRouter; эксперимент должен использовать совместимый профиль, а не случайный default.

Исторический [отчёт](../../rag-evaluation/rag-evaluation-report.md) содержит 9/10 правильных ответов с RAG и 4/10 без RAG. Повторный поиск нашёл evidence в top-5 для всех десяти вопросов. Для SRP нужный чанк занял место 4, но не вошёл в исторический бюджет **4000** токенов. Текущий код использует **6000**; старые 9/10 не являются измерением новой конфигурации. В [rag-chat.md](../../rag-chat.md) также осталось устаревшее утверждение, что сравнение off/on ещё не проводилось.

### Проверенные существующие API и patterns

- `openRagRepository(path, { readonly?: boolean })`, `findReadyBuild({ strategy, endpoint, model, inputVersion })`, `readSearchChunks(buildId)` — [repository.ts:160,312,326](../../../server/rag/repository.ts).
- `saveChunks(buildId, chunks, issues)` уже транзакционен; `markPairReady(pairId)` публикует обе стратегии атомарно — [repository.ts:259,371](../../../server/rag/repository.ts).
- `rankRagChunks(queryVector, chunks, { topK, minScore })` — [retrieval.ts:20](../../../server/rag/retrieval.ts). Сохранить поведение для baseline.
- `buildRagPromptContext(result, maxEstimatedTokens)` — [prompt.ts:13](../../../server/rag/prompt.ts).
- `generateText({ model, prompt, maxOutputTokens, abortSignal })` и mock модели — [facts.ts:32–60](../../../server/context-compaction/facts.ts), [sticky-facts.test.ts:13–54](../../../tests/sticky-facts.test.ts). Pattern сохранения usage при ошибке — [summarizer.ts:52–95](../../../server/context-compaction/summarizer.ts).
- Выбранный `LanguageModel` уже создаётся до подготовки RAG — [chat.post.ts:77–94](../../../server/api/chat.post.ts).

Документация для новых механизмов: [SQLite FTS5](https://www.sqlite.org/fts5.html), разделы 3, 4.3.1, 4.4.3 и 5.1.1; [RRF, Cormack et al.](https://cormack.uwaterloo.ca/cormacksigir09-rrf.pdf). У FTS5 лучшее BM25-значение меньше; его нельзя сравнивать с cosine. External-content FTS требует синхронизации и отдельного backfill; обычный `COUNT(*)` такой таблицы не доказывает наличие поисковых записей.

Параметры LLM-вызова дополнительно сверены с [AI SDK 7 settings](https://github.com/vercel/ai/blob/ai%407.0.0/content/docs/03-ai-sdk-core/25-settings.mdx) и типами установленного `ai@7.0.162`. Context7 предоставил документацию ближайшей индексированной версии `7.0.0`, поэтому точные параметры при исполнении сверять также с установленным пакетом.

### Ограничение локальной проверки

Установленный Node `v24.22.3` не загрузил native binding `better-sqlite3`: `ERR_DLOPEN_FAILED`, несовпадение macOS Team ID подписи. Read-only SQL выполнен через другой SQLite runtime. Его работа и наличие `SQLITE_ENABLE_FTS5` в файлах зависимости не доказывают работоспособность Node runtime. До реализации проверить/восстановить native dependency штатным способом проекта и выполнить отдельную FTS smoke-проверку именно через `better-sqlite3`. В рамках анализа зависимости не переустанавливались, API и тесты не запускались.

## Предлагаемое решение

### Почему этот вариант

FTS5 + RRF + heuristic-фильтр использует текущую БД и не добавляет внешних сервисов. Cross-encoder/reranker улучшает смысловую оценку, но требует отдельной модели и измерения её задержки. LLM relevance judge можно добавить позже, если калибровка покажет, что выбранная эвристика не отделяет отрицательные вопросы от положительных; в первую версию входит один дополнительный LLM-вызов — rewrite.

### Порядок стадий

```text
Исходный вопрос
  → извлечение точных технических токенов/фраз
  → LLM rewrite с проверкой сохранения этих значений; при сбое — исходный вопрос
  → vector top-20 + lexical top-20 по тому же поисковому запросу
  → RRF + дедупликация → максимум 40 кандидатов
  → фильтр релевантности → top-5
  → существующий бюджет 6000 → фактически переданные источники
  → ответ агента на исходный вопрос
```

Для production выполняется один поиск по принятому rewrite либо fallback-запросу. Двойной поиск original/rewrite выполняется в evaluation; не удваивать embedding-вызовы каждого пользовательского хода ради сравнения.

### Параметры

| Поле `RagSearchOptions` | Стартовое значение | Назначение |
| --- | --- | --- |
| `vectorTopK` | 20 | Кандидаты векторного канала до второго этапа |
| `lexicalTopK` | 20 | Кандидаты BM25 |
| `candidateTopK` | 40 | Предел объединённого пула до фильтра |
| `finalTopK` | 5 | Предел результатов после фильтра |
| `minSimilarity` | 0.35 | Стартовый cosine-порог, подлежит калибровке |
| `maxEstimatedContextTokens` | 6000 | Единый бюджет prompt и snapshot |
| `rewriteEnabled` | true | Переписывание новых RAG-вопросов |

В `nuxt.config.ts` и `.env.example` добавить `RAG_VECTOR_TOP_K`, `RAG_LEXICAL_TOP_K`, `RAG_CANDIDATE_TOP_K`, `RAG_FINAL_TOP_K`, `RAG_MIN_SIMILARITY`, `RAG_QUERY_REWRITE_ENABLED`. Бюджет оставить общей серверной константой 6000. Проверять положительные целые K, `finalTopK ≤ candidateTopK ≤ vectorTopK + lexicalTopK`, конечный cosine-порог в `[-1,1]`, явные boolean-значения. Для CLI использовать тот же resolver.

RRF: `fusionScore(d) = Σ 1 / (60 + rank_channel(d))`, ранги с 1, вклад отсутствующего канала — 0. При равенстве — `chunkId`. `fusionScore` определяет порядок, не вероятность релевантности. Не складывать напрямую BM25 и cosine. Поиск кандидатов не применяет финальный similarity-порог.

### Правило фильтра первой версии

Для обычного смыслового вопроса оставить кандидата при `vectorScore >= minSimilarity`. Для вопроса с точной технической сущностью дополнительно использовать совпадение полного токена/фразы в тексте: имя функции, код ошибки, версия, строка в кавычках/backticks. Извлекать такие якоря детерминированно; обычные русские слова якорями не становятся.

Точное совпадение всех технических якорей позволяет сохранить кандидат ниже cosine-порога. При наличии якорей кандидат с их неполным/отсутствующим совпадением исключается, даже при высокой cosine: `1.0.0` не заменяется `1.0.1`, `sumUsage` — `summarizeTokenUsage`. Сначала проверить точные ограничения, затем объяснить принятие как `exact_match` или `similarity`. Для вопросов с несколькими сущностями, ответы на которые разбросаны по разным чанкам, это консервативное ограничение; multi-hop retrieval в эту итерацию не входит.

Имена и коды сравнивать с учётом регистра, версии и фразы — с сохранением значимых символов; whitespace в фразах нормализовать. Не использовать голый `includes` без границ токена. Общий FTS-поиск остаётся нечувствительным к регистру, точную проверку выполняет второй этап. Хранить причины `below_similarity`, `missing_exact_anchor`, `duplicate`, `final_top_k`, `context_budget` на соответствующих стадиях. Если ни один кандидат не прошёл, вернуть `no_matches`, не дополняя список отброшенными.

Это объяснимая эвристика, а не гарантия смысловой релевантности. Вопрос о неизвестном факте может иметь высокий cosine к тематически близкому тексту; качество отсечения нужно измерить, а не объявить обеспеченным одним порогом.

## Карта изменений

| Файл | Ответственность |
| --- | --- |
| `server/rag/config.ts`, `nuxt.config.ts`, `.env.example` | Единые настройки и валидация |
| `server/rag/repository.ts`, `scripts/rag-index.ts`, `package.json` | Миграция FTS, lexical API, команда `rag:migrate` |
| `server/rag/retrieval.ts` | Стадии поиска и сохранённый baseline |
| Новый `server/rag/hybrid.ts` | RRF, точные якоря и relevance-фильтр как чистые функции |
| Новый `server/rag/query-rewrite.ts` | Ограниченный LLM-вызов и fallback |
| `server/rag/types.ts`, `shared/rag.ts`, `server/rag/turn-context.ts` | Результаты стадий, snapshot v2 и metadata |
| `server/rag/prompt.ts` | Диагностика отбора по бюджету, cosine в источниках |
| `server/api/chat.post.ts`, `server/agent/chat-agent.ts` | Передача модели, ошибки, отдельный usage и диагностика |
| `components/ChatRagSources.vue` | Исходный/поисковый запрос и раздельные метрики в существующем раскрытии источников |
| Новые `scripts/rag-evaluate.ts`, `server/rag/evaluation.ts`, `examples/rag-retrieval-questions.json` | Воспроизводимый запуск, чистые расчёты метрик и размеченный набор |
| Новые `tests/rag-*.test.ts` | Тесты соответствующих новых алгоритмов и контрактов |
| `docs/rag-chat.md`, `docs/rag-indexing/rag-indexing.md`, новый `docs/rag-day23/rag-retrieval-evaluation-day23.md`, `README.md` | Настройки, миграция и фактический отчёт |

## Фаза 1. Зафиксировать baseline и единый контракт настроек

**Файлы:** `server/rag/config.ts`, `retrieval.ts`, `prompt.ts`, `turn-context.ts`, `nuxt.config.ts`, `.env.example`; новые `tests/rag-config.test.ts`, `tests/rag-retrieval.test.ts`, `tests/rag-prompt.test.ts`.

**Интерфейсы:** добавить `RagSearchOptions` с полями из таблицы; расширить `ResolvedRagConfig` полем `search: RagSearchOptions`. Сохранить текущую сигнатуру и результат `rankRagChunks`; `buildRagPromptContext` получает фактический бюджет из config. Настройки baseline и нового pipeline задавать отдельно и явно.

- [ ] Написать тесты текущего cosine ranking: порядок, включение границы `0.35`, исключение значения ниже, dedupe, одинаковые score, некорректный/нулевой вектор и несовместимые размерности. Для новых параметров проверить неверные K, `NaN`, boolean и отношения K.
- [ ] Добавить prompt-тест: нужный чанк находится в ranking, не входит при 4000, входит при 6000; отдельно поздний короткий чанк помещается после пропущенного большого. Проверить существующую ошибку, когда не помещается первый чанк.
- [ ] Выполнить `npm test -- tests/rag-config.test.ts tests/rag-retrieval.test.ts tests/rag-prompt.test.ts`; новые config-проверки должны падать из-за отсутствующего контракта, а не из-за поломки runtime.
- [ ] Вынести настройки в resolver, убрать дубли `5/0.35/6000` из snapshot construction. Снимок сохраняет применённые значения. До включения hybrid baseline явно использует и записывает top-5/0.35; новые defaults не должны изображать уже применённые top-20/40.
- [ ] Повторить целевые тесты и `npm run typecheck`; проверить отсутствие изменения baseline ranking. Зафиксировать отдельным коммитом.

**Опора:** `rankRagChunks`, `buildRagPromptContext` и config из фазы 0. **Ограничение:** не изменять chunking, оценку токенов или embedding profile одновременно с поиском.

## Фаза 2. Добавить FTS5/BM25 и миграцию существующей БД

**Файлы:** `server/rag/repository.ts`, `scripts/rag-index.ts`, `package.json`; новый `tests/rag-repository.test.ts`.

**Новый API:** `repository.searchLexical(buildId: string, matchQuery: string, topK: number): Array<{ chunkId: string; bm25Score: number }>`; `matchQuery` — уже безопасно сформированное FTS-выражение, не сырой вопрос.

- [ ] Создать fixture БД v1 с чанками двух сборок, включая повторяющийся `chunkId`. Написать проверки upgrade/backfill, повторного открытия, отката при ошибке и read-only открытия старой схемы с понятной инструкцией миграции.
- [ ] Написать lexical-тесты для `sumUsage`, `INVALID_INPUT`, `TOO_LARGE`, `1.0.0`, фразы `cron must contain five fields`, кириллицы и `no_matches`. Результаты должны принадлежать только выбранной ready-сборке; проверить стабильный порядок BM25 и совпадений.
- [ ] Запустить `npm test -- tests/rag-repository.test.ts`, зафиксировать ожидаемые падения отсутствующих migration/search API.
- [ ] Поднять RAG schema до v2. По pattern раздела FTS5 4.4.3 создать external-content `chunks_fts` по колонке `text`, `content='chunks'`, `content_rowid='rowid'`; текущая `chunks` — обычная rowid-таблица с составным PK. Добавить insert/delete/update triggers, затем `rebuild` для старых строк в одной миграционной транзакции. Для новой БД последовательно применить создание v1 и переход v2.
- [ ] Использовать `unicode61` с `_` в `tokenchars`; версии искать как quoted phrase из числовых токенов, а точное значение проверять фильтром. Не добавлять `.` в tokenchars глобально: пунктуация в конце предложения не должна становиться частью версии.
- [ ] Реализовать `searchLexical`: `MATCH` с bind-параметром, JOIN `chunks.rowid = chunks_fts.rowid`, ограничение `chunks.build_id = ?` и ready-status до `LIMIT`, сортировка BM25 по возрастанию, затем `chunk_id`. Проверить параметры и закрытие соединения при ошибке migration. SQL не интерполирует пользовательские значения.
- [ ] Добавить `migrate` в существующий CLI и script `rag:migrate`. Использовать writer lock из текущего `index`-pattern; команда мигрирует именно указанный файл БД (`--database`), закрывает repository и освобождает lock, не читает corpus и не вызывает embeddings. Отсутствующий файл — ошибка. Читать v1 в чате до миграции с явным сообщением о необходимом действии; чат не меняет schema.
- [ ] Проверить triggers при insert/update/delete и реальный `MATCH` после backfill; одного `COUNT(*)` недостаточно. Затем выполнить целевые тесты, `npm run typecheck` и сохранить коммит.

**Опора:** FTS5 4.4.3 и существующие `saveChunks`, `acquireWriterLock`, CLI index branch. **Ограничение:** не связывать FTS только по `chunkId`, не переэмбеддить существующие чанки, не менять атомарную публикацию пары сборок. Глобальные BM25-статистики могут меняться при накоплении сборок; сравнение выполняется на одной зафиксированной БД.

## Фаза 3. Объединить каналы и выделить второй этап

**Файлы:** `server/rag/retrieval.ts`, новый `server/rag/hybrid.ts`, `server/rag/types.ts`; новые `tests/rag-hybrid.test.ts`, расширение `tests/rag-retrieval.test.ts`.

**Новые интерфейсы:**

```ts
type RagCandidate = {
  chunk: Chunk
  vectorScore: number
  vectorRank?: number
  lexicalRank?: number
  bm25Score?: number
  fusionScore: number
}
extractExactAnchors(query: string): string[]
buildLexicalMatchQuery(query: string): string | null
fuseRagCandidates(vector: RagCandidate[], lexical: RagCandidate[], topK: number): RagCandidate[]
filterRagCandidates(candidates: RagCandidate[], options: RagSearchOptions, exactAnchors: string[]): {
  selected: RagCandidate[]
  decisions: Array<{ chunkId: string; kept: boolean; reason: string }>
}
```

- [ ] Написать тест RRF: общий кандидат с рангами 2 и 3 получает `1/62 + 1/63`; одиночный с рангом 1 — `1/61`. Добавить отсутствие канала, пустые списки и tie-break.
- [ ] Написать тест: lexical-only кандидат с `TOO_LARGE` и cosine `0.1` проходит exact-правило; `TOO_LARGE_EXTRA` с cosine `0.9` не проходит. Неизвестная версия `9.9.9` не подменяется `1.0.0`; обычный кандидат ниже порога исключается. Проверить несколько anchors и точные фразы с пробелами/переносами.
- [ ] Проверить FTS-builder на кавычках, `OR`, `NEAR`, `*`, дефисах, двоеточиях и пустом результате токенизации. Формировать OR из quoted tokens/phrases с экранированием, сохранять `_`; операторы из вопроса не исполняются. Не использовать substring/prefix как точное совпадение.
- [ ] Запустить целевые тесты и убедиться в ожидаемом RED для новых функций.
- [ ] Отделить расчёт cosine от финального порога: добавить `scoreRagChunks(queryVector, chunks): Array<{ chunk: Chunk; score: number }>` и использовать его также в baseline-wrapper `rankRagChunks`. Получать raw vector top-20, lexical top-20; cosine lexical-кандидатов брать из того же расчёта по выбранной сборке. Применить RRF, затем фильтр, затем `finalTopK`.
- [ ] При дедупликации сначала объединять одинаковый `chunkId`, затем одинаковый `contentHash`; каждый канал даёт не более одного вклада на уникальное содержимое, сохраняется provenance обоих каналов. До фильтра сохранять максимум `candidateTopK`, после — максимум `finalTopK`; пустой результат передавать существующему `no_matches`.
- [ ] Проверить финальные размеры, причины исключения, детерминированность и сохранение baseline-результатов; запустить `npm test -- tests/rag-hybrid.test.ts tests/rag-retrieval.test.ts tests/rag-repository.test.ts`, затем typecheck и коммит.

**Опора:** cosine-валидация текущего retrieval, RRF-формула из предложения, FTS API фазы 2. **Ограничение:** не применять cosine cutoff до слияния и не записывать RRF в `RagSource.score`.

## Фаза 4. Переписывать вопрос перед поиском

**Файлы:** новый `server/rag/query-rewrite.ts`, `server/rag/retrieval.ts`, `server/rag/types.ts`; новый `tests/rag-query-rewrite.test.ts`.

**Новый API:** `rewriteRagQuery({ query: string, model: LanguageModel, abortSignal?: AbortSignal }): Promise<RagQueryRewriteResult>`.

`RagQueryRewriteResult` хранит `originalQuery`, `searchQuery`, `applied`, `promptVersion: 'search-query-v1'`, `durationMs`, optional `usage: ChatTokenUsage` и `fallbackReason: 'timeout' | 'provider_error' | 'empty' | 'too_long' | 'anchors_changed'`. Отключённый rewrite не вызывает модель, использует original query.

- [ ] По mock-pattern `sticky-facts.test.ts` проверить принятую переформулировку, неизменный запрос, пустой/слишком длинный вывод, потерю точного токена, provider failure с usage, локальный timeout и отмену общего запроса. Для parent abort ожидать rejection, без fallback-поиска.
- [ ] Запустить `npm test -- tests/rag-query-rewrite.test.ts` и получить ожидаемый RED.
- [ ] Реализовать один `generateText` с выбранной моделью, `maxOutputTokens: 256`, без tools и автоматических повторов этой стадии (`maxRetries: 0`; параметр подтверждён в установленном `ai/dist/index.d.ts` и документации AI SDK). Локальный предел — 5 секунд, длина принятого запроса — до 512 символов. Скопировать usage/error pattern из summarizer, не смешивать RAG usage с compaction usage.
- [ ] Prompt просит выдать одну строку поискового запроса на языке вопроса, убрать разговорную оболочку, сохранить смысл, отрицания, имена, коды и версии; не отвечать на вопрос и не добавлять придуманных фактов. Извлечённые anchors передавать явно как данные. Использовать только текущий вопрос, без чтения памяти и истории.
- [ ] Проверить сохранность всех anchors в выводе; при нарушении, timeout, пустом выводе или ошибке использовать точный исходный вопрос и сохранить причину/известный usage. Одинаковый результат допустим: `applied=false`, ошибка не записывается. Смысловую эквивалентность автоматически не гарантировать.
- [ ] Ограничить весь retrieval общим deadline 20 секунд, включая rewrite; embedding-часть остаётся не длиннее текущих 15 секунд и оставшегося общего времени. Проверять общий signal между стадиями. После явной отмены/остановки не запускать следующую стадию и не сохранять успешный snapshot.
- [ ] Выполнить целевые тесты, typecheck и коммит. Обновить комментарии и документацию, где таймаут пока описан как 15 секунд для всего retrieval.

**Опора:** `facts.ts`, `summarizer.ts`, уже выбранная модель из chat API. **Ограничение:** не подменять исходное сообщение пользователя, не отправлять документы в rewrite, не запускать эту стадию на continuation.

## Фаза 5. Подключить pipeline к чату и сохранять диагностику

**Файлы:** `shared/rag.ts`, `server/rag/types.ts`, `turn-context.ts`, `prompt.ts`, `retrieval.ts`, `server/api/chat.post.ts`, `server/agent/chat-agent.ts`, `components/ChatRagSources.vue`; новые `tests/rag-turn-context.test.ts`, дополнения `tests/rag-prompt.test.ts` и chat integration tests.

**Контракты:** `retrieveRagContext` дополнительно принимает optional `rewriteModel: LanguageModel`, `strategy: 'vector' | 'hybrid'` и `applyFilter: boolean` для evaluation. Для обычного чата явно выбирать `hybrid`, фильтр включён; `query` в результате остаётся исходным вопросом. `prepareTurnRagContext` получает optional `rewriteModel`, обязательную при включённом rewrite нового RAG-хода. Result дополнить `rewrite`, фактическими `search` options, `candidates`, `decisions`, stage timings и финальными `rankedChunks` с `score = vectorScore`.

- [ ] Написать regression-тесты: off не вызывает providers/БД; on сохраняет v2; continuation v1/v2 воспроизводит тот же `contextText`, original/search query и sources при изменённой конфигурации и недоступном индексе; повторного rewrite/embedding/FTS нет.
- [ ] Проверить `no_matches`, stopped turn, ошибки индекса, embedding, rewrite fallback и context budget. Snapshot и metadata отражают фактические параметры; citation IDs соответствуют только переданным фрагментам.
- [ ] Выполнить целевые тесты, получить ожидаемые падения новых контрактов.
- [ ] Добавить `RagTurnSnapshotV2`, сохранив union с v1 и существующими off-снимками. В v2 хранить original/search query, настройки, версию rewrite, stage counts/timings, оценки/причины отбора по chunk IDs, usage и полный финальный context. В промежуточной диагностике не дублировать полные тексты всех кандидатов.
- [ ] Передать выбранный `model` из chat API только для нового on-хода. Сообщения об ошибках должны различать состояние индекса/embedding и общий сбой подготовки RAG. Rewrite fallback отображать как диагностическое состояние, не как отказ ответа.
- [ ] Сохранить `RagSource.score` как cosine для v1/v2, добавить optional `retrieval: { bm25Score?: number; fusionScore: number; channels: Array<'vector' | 'lexical'>; acceptedBy: 'similarity' | 'exact_match' }`. В расширенной metadata добавить original/search query, fallback, counts и отдельный `rewriteUsage`. Для старых сообщений новые поля необязательны.
- [ ] В `buildRagPromptContext` оставить текущий алгоритм упаковки, добавить `selection` с включёнными и пропущенными ID/причинами; передавать в prompt только status/sources. `metadataFromSnapshot`, stream start/finish, persisted assistant metadata и лог diagnostics явно переносят новые поля. Время подготовки учитывать отдельно от длительности основного ответа.
- [ ] В существующем раскрытии источников показать поисковый запрос, каналы, cosine и дополнительные scores с собственными подписями; для `no_matches` также доступна краткая диагностика. Не показывать на главном экране все внутренние причины и настройки. Проверить старое сообщение без новых полей, новое hybrid-сообщение и узкий экран.
- [ ] Записывать rewrite usage отдельно; отсутствующий usage остаётся неизвестным. Существующую стоимость chat-модели не увеличивать под видом токенов ответа; в UI/документации явно обозначить, что общая стоимость пока не включает preprocessing, а его токены доступны отдельно. Проверить отсутствие двойного учёта при continuation.
- [ ] Выполнить тесты этой фазы и предыдущих фаз, `npm run typecheck`; проверить ручной новый RAG-ход/продолжение на тестовом провайдере. Сохранить коммит.

**Опора:** immutable snapshot и metadata propagation из фазы 0. **Ограничение:** `server/rag/snapshot.ts` отвечает за документы корпуса, а не версию RAG-снимков хода; менять его ради continuation не нужно.

## Фаза 6. Сравнить варианты и откалибровать параметры

**Файлы:** новые `server/rag/evaluation.ts`, `scripts/rag-evaluate.ts`, `examples/rag-retrieval-questions.json`, `tests/rag-evaluation.test.ts`, `docs/rag-day23/rag-retrieval-evaluation-day23.md`; `package.json`, `docs/rag-chat.md`, `docs/rag-indexing/rag-indexing.md`, `README.md`.

**Новый script:** `rag:evaluate` запускает новый runner. Флаги runner: `--build`, `--questions`, `--output`, `--offline`; пути БД/endpoint/model берутся тем же config resolver. `--build` фиксирует одну совместимую ready-сборку, не переключается на latest между вопросами. Offline использует ранее сохранённые rewrite/векторы и проверяет profile/cache keys, без сети; при отсутствии данных завершается с понятной ошибкой. `server/rag/evaluation.ts` экспортирует чистый `evaluateRanking` для расчёта метрик на заданном ranking и evidence-разметке.

### Вопросы, чувствительные к лексике

Это кандидаты для эксперимента, а не уже доказанные промахи dense-поиска.

| Тип | Вопрос | Проверяемый ответ / источник |
| --- | --- | --- |
| Имя функции | Что вернёт `sumUsage` для `inputTokens`, если у одного шага значение 100, а у другого отсутствует? | `undefined`, [token-usage.ts:36](../../../server/agent/token-usage.ts) |
| Имя функции | Как `searchText` считает `totalMatches` и чем оно отличается от `matches.length`? | Все совпадения против ограниченного списка, [text-tools.ts:35](../../../server/tools/files/text-tools.ts) |
| Код ошибки | Когда текстовый поиск возвращает код `INVALID_INPUT`? | Неверный текст/недопустимый query; учесть оба пути, [text-tools.ts:12,40](../../../server/tools/files/text-tools.ts) |
| Код ошибки | При каком условии возвращается `TOO_LARGE`? | Превышение UTF-8 byte limit, [text-tools.ts:16](../../../server/tools/files/text-tools.ts) |
| Точная строка | Где возникает `cron must contain five fields` и что её вызывает? | `parseCron`, число полей не 5, [schedule.ts:30](../../../server/scheduler/schedule.ts) |
| Версия | Какой MCP-сервер объявляет версию `1.0.0`? | `composition-mcp`, [composition-mcp-server.mjs:68](../../../scripts/composition-mcp-server.mjs) |
| Отрицательная версия | Где описано изменение `composition-mcp` версии `9.9.9`? | В корпусе нет такого описания: `no_matches` |
| Неизвестный код | Где обрабатывается `E_RAG_98765`? | В корпусе нет такого кода: `no_matches` |

Дополнить набор длинными разговорными вопросами для rewrite, смысловыми вопросами из старой десятки, внешними темами и близкими темами без нужного факта. Минимум 30 вопросов, включая минимум 8 отрицательных. У каждого указать категорию, `expectedFacts`, группы взаимозаменяемых evidence, обязательные совместные evidence для составного ответа, исходные source/section/lines, привязанные к фиксированному build chunk IDs и заранее выбранный split `calibration`/`holdout`. Файл/имя функции без нужного факта не засчитывать как evidence. Варианты одного вопроса помещать в один split.

### Контролируемые прогоны

| Вариант | Query | Поиск | Второй этап | Назначение |
| --- | --- | --- | --- | --- |
| A | original | Текущий dense top-5 | Прежний встроенный `0.35` | Воспроизводимый baseline |
| B | original | Hybrid, 20+20 → 40 | Выключен, первые 5 RRF | Вклад lexical/fusion |
| C | original | Тот же hybrid | Новый фильтр → 5 | Вклад фильтра |
| D | rewrite/fallback | Как C | Как C | Вклад query rewrite |

Сравнивать C/D попарно при одинаковых K/пороге. Оба используют один зафиксированный индекс и бюджет 6000. Дополнительный диагностический replay SRP при 4000 показывать отдельно; не смешивать с основной таблицей. Для нового сравнения ответов модели создавать независимую сессию на вопрос, одинаково ограничить инструменты и memory, использовать одну chat-модель. Retrieval-оценка не требует генерации ответов для всех режимов.

- [ ] Написать тесты `evaluateRanking` на заранее заданных рангах: MRR, доля найденного evidence, составной ответ, false positives на отрицательных вопросах и потери evidence только на этапе prompt. Проверить, что отсутствие ответа в корпусе не записывается как провал Recall положительных вопросов.
- [ ] Выполнить `npm test -- tests/rag-evaluation.test.ts`, получить ожидаемый RED; затем реализовать чистые метрики и runner. Сохранять JSON в `data/rag/evaluation/`, краткий проверяемый отчёт — в `docs/rag-day23/rag-retrieval-evaluation-day23.md`.
- [ ] Runner сохраняет build/profile/corpus identity, hash набора вопросов, настройки и версии алгоритмов, original/rewrite, полные промежуточные rankings по ID, оценки и причины исключений, финальные prompt sources, usage/timings. Query-векторы/rewrite кэшировать по полному входу и профилю; в offline проверять соответствие, не считать неизвестный usage нулём.
- [ ] До online-прогона проверить рабочий Node binding, FTS5 и совместимый endpoint. Добавляемые команды `rag:migrate`/`rag:evaluate` пока отсутствуют; запускать только после реализации. Не изменять старый JSON исторической оценки.
- [ ] На копии существующей БД выполнить `npm run rag:migrate -- --database data/rag-eval/index.sqlite`, затем online evaluation по фиксированному build и тому же пути через `RAG_DATABASE_PATH`. Проверить offline replay: `npm run rag:evaluate -- --build 3780cacf-499a-4bb0-869d-1f94ad9d0fad --questions examples/rag-retrieval-questions.json --output data/rag/evaluation --offline`.
- [ ] На calibration проверить `vectorTopK/lexicalTopK ∈ {10,20,40}`, `finalTopK ∈ {3,5}`, `minSimilarity ∈ {0.35,0.45,0.55,0.65,0.75}`; `candidateTopK` равен сумме K каналов. Повторно использовать embeddings; для сравнения C/D параметры одинаковы. Выбрать минимальные K, не ухудшающие evidence recall, а порог — по балансу recall и правильного отказа. Зафиксировать выбор до holdout.
- [ ] Отчёт показывает Hit@5, Recall@5 по evidence-группам, MRR@5, precision финальных чанков по ручной разметке, долю корректных `no_matches` и ложных отказов, достаточность prompt evidence, изменение рангов original/rewrite, stage latency и usage. На маленьком наборе указать число наблюдений, не делать выводов о production p95.
- [ ] Если минимум два реальных exact-запроса показывают промах/низкий ранг dense и улучшение hybrid, описать их с фактическими ID/рангами. Если такого эффекта нет, честно указать результат и расширить корпус сложными близкими идентификаторами с разметкой; не выдавать выдуманный сбой за измеренный.
- [ ] Обновить руководства и ссылку на отчёт, исправить устаревшее off/on-утверждение. Запустить весь `npm test`, `npm run typecheck`, `npm run build`; сохранить итоговый коммит.

**Опора:** существующий `docs/rag-evaluation/rag-evaluation-results.json` как источник исходных вопросов/фактов и текущий prompt builder как единственный способ проверить доставку контекста. **Ограничение:** `server/rag/comparison.ts` сравнивает chunking, не превращать его в несвязанный retrieval runner.

## Критерии готовности

- [ ] На новый вопрос выполняются rewrite → два канала → объединение → отдельный фильтр → сборка контекста; параметры и фактические K сохранены.
- [ ] Порог и K выбраны по calibration, holdout оценён отдельно. Опубликованы и улучшения, и ухудшения rewrite; выводы не основаны только на нескольких удачных вопросах.
- [ ] Технические токены сохраняются, lexical-кандидат способен пройти ниже cosine-порога, неизвестные коды/версии дают `no_matches`, результаты разных build не смешиваются.
- [ ] Цель качества для первой итерации: не потерять evidence прежней десятки, улучшить точные запросы и повысить долю правильных отказов на отрицательных вопросах относительно A. Если цели несовместимы при heuristic-фильтре, явно зафиксировать провал калибровки и запланировать model-based relevance stage; не объявлять улучшение по одному наличию новых стадий.
- [ ] Контекст соответствует бюджету и показанным цитатам; retrieval success и prompt evidence success считаются отдельно.
- [ ] Старые snapshots/сообщения читаются, continuation не платит за повторные rewrite/embeddings и воспроизводит сохранённый контекст.
- [ ] Миграция существующего индекса не вызывает embedding API; новые FTS-записи синхронизированы транзакционно. Read-only чат сообщает, если требуется migration.
- [ ] Автотесты, typecheck, build и ручная проверка источников проходят; фактическое состояние окружения и ограничения эксперимента указаны в отчёте.

## За пределами первой итерации

Отдельный reranker-сервис, переход на другую vector DB, ANN-индекс, изменение chunking/overlap, автоматическое добавление соседних чанков, multi-hop retrieval и rewrite с историей чата. Их добавление затруднит измерение трёх требуемых изменений. Поиск остаётся полным cosine-сканированием: для текущих 690 чанков сначала измерить задержку; масштабирование вынести в отдельную задачу по результатам измерений.
