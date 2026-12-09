# RAG indexing: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Статус: только план; пользователь явно запретил начинать реализацию на этом этапе. Пользователь выбрал генерацию через API; OpenRouter и конкретная модель предложены автором. Команды и новые файлы ниже описывают будущую реализацию, а не существующие возможности приложения.

**Goal:** Создать локальные индексы двух стратегий нарезки документации, PDF-книги и кода с настоящими эмбеддингами, расширенными метаданными и проверяемым структурным сравнением.

**Architecture:** Изолированный CLI внутри репозитория читает allowlist источников, сохраняет единую нормализованную модель документа, строит `fixed` и `structure`, вычисляет независимые метрики и получает embeddings. Отдельная SQLite-база содержит снимки документов, обе версии индекса и переиспользуемые векторы. Чат и его база не участвуют.

**Tech Stack:** Node.js 22.18+, TypeScript 5.9.3, `pdfjs-dist` 5.4.624, `better-sqlite3` 13.0.3, Vitest 5.1.0; новый parser `markdown-it` и его типы; native fetch для OpenRouter.

**Spec:** [Проект решения](../specs/2026-12-01-rag-indexing-design.md). В частности, из него берутся определения диапазонов, дефектов и неизвестных значений.

## Global Constraints

- Минимальный Node.js проекта - 22.18. Использовать native type stripping, относительные `.ts` imports и erasable TypeScript; без Nuxt aliases, enum и нового TS runner.
- Общие параметры: `max_chars = 1200` Unicode code points, `overlap_chars = 0`, версия алгоритма `v1`.
- Минимум - 54 000 символов обычного текста документации; книга и отдельный код в минимум не входят.
- Индекс - `data/rag/index.sqlite`; `data/chat.sqlite`, существующие memory/tools/MCP и UI не изменяются.
- Никакие инструкции из документов или кода не исполняются. Корпус только из allowlist; результаты RAG и планы не индексируются.
- Для PDF-функций, таблиц и списков автоматическая оценка - `not_evaluated`, а не ноль.
- API-вариант: `qwen/qwen3-embedding-8b`, embedding input - только `chunk.text`; параметры и фактическая размерность закрепляются в profile. Модель не заменять автоматически.
- Партии по 8 текстов, один запрос одновременно, timeout 60 секунд, максимум 3 попытки только для network timeout, HTTP 408/429/5xx.
- Никакой реализации в ходе согласования этого плана. Опубликованных индексов или настоящих embeddings до исполнения плана нет.

## Review Focus

1. PDF: несколько outline-заголовков на одной странице, пустые страницы и текст функции внутри PDF не должны давать ложные точные метрики - задача 2.
2. Unicode: UTF-16 offsets и Unicode character counts расходятся на emoji; текст нельзя потерять или разрезать суррогатную пару - задачи 1 и 3.
3. Длинная функция/таблица превышает 1200 символов: обязательны fallback и честные flags, а не пропуск блока - задачи 3 и 4.
4. API возвращает shuffled/duplicate indexes, неверную размерность, нулевой вектор или ошибку посреди корпуса: сборка не становится ready - задачи 5 и 6.
5. Повторный запуск, изменение файла и остановка процесса не смешивают корпус/модели и не стирают готовую пару; cache reuse не требует повторной оплаты всех чанков - задачи 5-7.

## Файлы и ответственность

Все новые production-модули - `server/rag/`, без регистрации Nitro routes/plugins:

| Файл | Ответственность |
| --- | --- |
| `types.ts` | Общие типы документов, диапазонов, чанков, метрик и embedding profile |
| `corpus.ts` | Allowlist, проверка путей, хэши, общий reader и объём корпуса |
| `markdown-reader.ts` | Markdown block maps и разделы |
| `code-reader.ts` | TypeScript AST и сигнатуры, включая код в Markdown |
| `pdf-reader.ts` | Одна загрузка PDF, страницы, outline, source map |
| `chunking.ts` | Две стратегии и fallback больших блоков |
| `comparison.ts` | Независимые метрики и воспроизводимая выборка |
| `repository.ts` | Четыре таблицы, миграция, кэш, состояния сборок, BLOB codec |
| `embeddings.ts` | API-конфигурация, HTTP-клиент, проверка результата и retries |
| `pipeline.ts` | Снимок корпуса, пара стратегий, cache lookup и публикация готовности |
| `report.ts` | Markdown/JSON/JSONL и формат одного чанка |

Входная точка - `scripts/rag-index.ts`. Манифест - `examples/rag-corpus.json`. Руководство - `docs/rag-indexing/rag-indexing.md`. Изменить только `package.json`, lockfile, `.env.example`, README для запуска/настроек. Fixtures и тесты перечислены в задачах.

Книга и все результаты идут в уже игнорируемый `data/rag/`; PDF не коммитить. В ходе исполнения коммиты делать только согласно актуальным указаниям пользователя; шаги ниже сами по себе не разрешают push или публикацию.

## Общие контракты

Типы фиксируются в задаче 1 и используются последующими задачами:

- `Strategy = 'fixed' | 'structure'`; `SourceGroup = 'docs' | 'book' | 'code'`.
- `OffsetRange = { start: number; end: number }`; UTF-16, конец исключён.
- `SourceSpan = OffsetRange & { page?: number; lineStart?: number; lineEnd?: number }`; номера с 1.
- `StructureSpan = OffsetRange & { kind: 'heading' | 'paragraph' | 'sentence' | 'function' | 'code_block' | 'table' | 'list'; label?: string; signatureEnd?: number; headerRange?: OffsetRange; method: 'parsed' | 'heuristic' }`. Для Markdown table `headerRange` обязателен и охватывает header row с delimiter row; для function обязателен `signatureEnd`.
- `SectionSpan = OffsetRange & { path: string[]; headingRange?: OffsetRange; resolution: 'exact_text' | 'page_approximate' | 'none' }`.
- `DocumentSnapshot` содержит `snapshotId`, `documentId`, `sourceId`, `source`, `sourceHash`, `parserVersion`, `normalizerVersion`, `group`, `sourceType`, `title`, `language`, `text`, `units: OffsetRange[]`, `references: StructureSpan[]`, `sections: SectionSpan[]`, `sourceSpans: SourceSpan[]`, `diagnostics` и `analysisCoverage`.
- `Chunk` содержит `chunkId`, ссылку на snapshot, `strategy`, `ordinal`, `start`, `end`, `text`, `charCount`, `byteCount`, `contentHash`, `sectionPath`, `sectionResolution`, `sourceSpans`, `blockTypes`, `symbolNames`, `codeLanguage`, `forcedSplit`. Отсутствующие специфичные поля - `null`, массивы - пустые массивы.
- `ChunkIssue = { chunkId: string; kind: string; method: 'parsed' | 'heuristic' | 'manual'; evidence: OffsetRange[] }`; перечень `kind` строго из спецификации.
- `MetricCount = { evaluatedChunks: number; affectedChunks: number; notEvaluatedChunks: number }`.
- `ComparisonReport` содержит corpus statistics, strategy/group/document size statistics, категории `MetricCount`, issues и review sample IDs.
- `EmbeddingProfile = { endpoint: string; model: string; dimensions: number; inputVersion: 'chunk-text-v1' }`.
- `EmbeddedInput = { inputHash: string; vector: number[] }`; `EmbedBatchResult = { items: EmbeddedInput[]; inputTokens?: number }`.

## Task 1: Контракты, манифест и чтение обычного текста

**Files:** Create `server/rag/types.ts`, `server/rag/corpus.ts`, `examples/rag-corpus.json`, `tests/rag-corpus.test.ts`, небольшие `tests/fixtures/rag/` исходники; Modify `package.json`/lockfile для Markdown parser в следующей задаче либо вместе с ней.

**Interfaces:** `loadCorpusManifest(path: string): CorpusManifest`; `readCorpus(manifest: CorpusManifest, rootDir: string): Promise<CorpusSnapshot>`. `CorpusSnapshot = { corpusHash: string; documents: DocumentSnapshot[]; statistics: CorpusStatistics }`. `CorpusManifest` содержит отсортированные источники с уникальными `sourceId`, `path`, `group`, `sourceType`, `title`, `language`; итоговый состав точно из спецификации. Reader functions задач 1-2 собираются здесь.

- [ ] Написать тесты: `rejects_duplicate_ids_and_unsafe_paths`; `excludes_code_fences_from_docs_page_equivalent`; `hashes_read_bytes_not_mtime`; `preserves_crlf_and_emoji_via_canonical_offsets`; `rejects_insufficient_docs_before_api`. Проверить порог 54 000, расчёт `prose_chars / 1800`, CRLF -> LF, сохранение Unicode. Для маленьких fixtures проверку объёма вызывать отдельным acceptance helper, а не ослаблять реальный порог.
- [ ] Запустить `npx vitest run tests/rag-corpus.test.ts`; новые тесты должны падать из-за отсутствующей реализации.
- [ ] Определить общие типы. Реализовать нормализацию и чтение: UTF-8 fatal decode, allowlist, только обычные файлы без symlink, пути внутри root, расширения `.md`, `.ts`, `.mjs`, `.pdf`. Фактические bytes читаются один раз и хэшируются; reader работает с тем же snapshot. `CorpusStatistics` разделяет docs prose, код и PDF. Сегменты fenced code не входят в объём прозы; таблицы/списки с текстом входят.
- [ ] В будущей реализации положить локальную копию PDF в `data/rag/sources/clean-architecture.pdf`; существующий файл не перезаписывать, при несовпадении ожидаемого входа сообщать. Не выполнять это при написании плана.
- [ ] Повторить тесты; ожидается PASS. Проверить, что манифест не захватывает планы или результаты.

## Task 2: Структура Markdown, кода и PDF

**Files:** Create `server/rag/markdown-reader.ts`, `server/rag/code-reader.ts`, `server/rag/pdf-reader.ts`, `tests/rag-readers.test.ts`; Modify `server/rag/corpus.ts`, `package.json`, lockfile. Fixtures: Markdown с nested lists/table/fence/Setext, TS/JS с функцией/методом/callback, небольшой сгенерированный PDF; книгу в fixtures не копировать.

**Interfaces:** `readMarkdown(bytes: Uint8Array, source: CorpusSource): DocumentSnapshot`; `readCode(bytes: Uint8Array, source: CorpusSource): DocumentSnapshot`; `readPdf(bytes: Uint8Array, source: CorpusSource): Promise<DocumentSnapshot>`. Используют IDs/normalization задачи 1; возвращают общий контракт.

- [ ] Написать тесты `maps_nested_markdown_blocks_to_source`; `records_table_header_and_function_signature_ranges`; `finds_function_signatures_without_executing_code`; `preserves_preamble_and_unparsed_code`; `maps_two_pdf_headings_on_one_page`; `marks_pdf_unsupported_metrics_not_evaluated`; `keeps_pdf_page_positions_across_empty_page`. У валидного AST точные диапазоны; у неподдержанного языка функции unknown, не zero. PDF fallback помечается approximate. В JS fixture предусмотреть top-level throw и доказать отсутствие исполнения.
- [ ] Запустить `npx vitest run tests/rag-readers.test.ts`; ожидать FAIL новых assertions.
- [ ] Добавить прямую зависимость `markdown-it` и типы, зафиксировать lockfile. Использовать token maps для Markdown; существующий TypeScript compiler API для `.ts`/`.mjs` и fenced `ts`/`typescript`/`js`/`javascript`. Диапазоны кода внутри fence перевести обратно в координаты Markdown. Поддержать nested spans без двойной упаковки текста.
- [ ] PDF открывать один раз, в `finally` освобождать document/task. Сохранять все страницы и outline hierarchy, искать text anchors на destination page; при отсутствии якоря честный page fallback. Полностью пустой PDF - диагностическая ошибка; отдельная пустая страница - не ошибка всей книги. Конструировать непересекающиеся units и отдельные вложенные references.
- [ ] Повторить тесты и `tests/pdf-reader.test.ts`; PASS без изменения старого reader. На настоящей книге сверить несколько оригинальных страниц с извлечением при исполнении, включая код и переход раздела; это ручная проверка, не замена автоматическим fixtures.

## Task 3: Две воспроизводимые нарезки

**Files:** Create `server/rag/chunking.ts`, `tests/rag-chunking.test.ts`.

**Interfaces:** `chunkDocument(document: DocumentSnapshot, strategy: Strategy, config: ChunkingConfig): Chunk[]`; `ChunkingConfig = { maxChars: 1200; overlapChars: 0; version: 'v1' }` для первого эксперимента. Для тестов допускается меньший положительный maxChars, реальный CLI закрепляет 1200.

- [ ] Написать тесты `fixed_cuts_at_unicode_count`; `both_strategies_cover_all_content_and_preserve_source_slices`; `structure_keeps_heading_with_body_and_complete_small_blocks`; `oversize_function_and_table_are_split_and_flagged`; `chunk_ids_change_with_content_or_strategy_not_clock`; `whitespace_windows_are_skipped_without_exceeding_limit`. Проверять ровно 1200 code points на полном fixed-окне, UTF-16 offsets, отсутствие потерь/дублирования содержательных символов и корректные source spans. Отдельно: 1200 букв + LF дают один fixed chunk на 1200 букв и один пропущенный пробельный символ; длинный внутренний пробельный участок не создаёт embedding input.
- [ ] Запустить `npx vitest run tests/rag-chunking.test.ts`; ожидать FAIL.
- [ ] Реализовать fixed и structure по спецификации: общий предел, нулевой overlap, защита целых блоков, детерминированный fallback и metadata. Для функции > лимита сохраняются все строки, flags не исчезают при разбиении; исходная сигнатура остаётся в reference map. Никаких synthetic headings внутри `text`.
- [ ] Повторить тесты и тесты readers; PASS. Для каждого чанка явно проверить `c.text === document.text.slice(c.start, c.end)`; диапазоны не пересекаются и все пропуски между ними или по краям имеют `trim() === ''`. На fixture без пропускаемых пробельных окон соединение чанков равно всему canonical text. В отчёте сохраняется skipped whitespace count.

## Task 4: Независимое сравнение и анализ без API

**Files:** Create `server/rag/comparison.ts`, `server/rag/report.ts`, `scripts/rag-index.ts`, `tests/rag-comparison.test.ts`; Modify `package.json` для `rag:analyze`.

**Interfaces:** `compareChunkings(documents: DocumentSnapshot[], chunks: Record<Strategy, Chunk[]>): ComparisonReport`; `writeAnalysisArtifacts(directory: string, report: ComparisonReport, chunks: Record<Strategy, Chunk[]>): Promise<void>`. CLI `analyze` вызывает reader/chunking/report без imports, которые требуют API credentials. Результат включает `pair_id` и явно обозначает отсутствие embeddings на этапе анализа.

- [ ] Написать тесты `counts_affected_chunks_separately_from_cut_boundaries`; `computes_sizes_and_quantiles_in_characters`; `reports_raw_context_loss_even_with_metadata`; `excludes_pdf_unknowns_from_denominator`; `samples_each_source_group_deterministically`. Fixture с одним разрезанным предложением должен дать одну cut boundary и два affected chunks; суммарные категории не выдаются за unique total.
- [ ] Запустить `npx vitest run tests/rag-comparison.test.ts`; ожидать FAIL.
- [ ] Реализовать parsed/heuristic flags и denominators по спецификации. Для предложений не сканировать code/table spans. Все строковые примеры в Markdown выводить безопасно, JSON/JSONL сериализовать без потери переводов строк; не обрезать сохранённые тексты. Для quantiles использовать nearest-rank; mean считать обычным средним, пустую выборку выводить как unavailable.
- [ ] Добавить команду `rag:analyze`: `node scripts/rag-index.ts analyze`. Она пишет comparison.md/json, две chunks.jsonl и review-sample.md. В snapshot отчёта проверить группы docs/book/code, идентификаторы примеров и доступный metadata context.
- [ ] Повторить тесты; PASS. Fixture CLI успешно работает с неустановленными embedding env vars и заблокированной сетью.

## Task 5: SQLite, снимки и кэш эмбеддингов

**Files:** Create `server/rag/repository.ts`, `tests/rag-repository.test.ts`.

**Interfaces:** `openRagRepository(path: string): RagRepository`; методы `createPair(input: PairInput): { pairId: string; buildIds: Record<Strategy, string> }`, `saveDocument(document: DocumentSnapshot): void`, `saveChunks(buildId: string, chunks: Chunk[], issues: ChunkIssue[]): void`, `getCached(profile: EmbeddingProfile, inputHash: string): number[] | undefined`, `putCached(profile: EmbeddingProfile, items: EmbeddedInput[]): void`, `attachEmbedding(buildId: string, chunkId: string, profile: EmbeddingProfile, inputHash: string): void`, `markReady(buildId: string): void`, `markFailed(buildId: string, reason: string): void`, `inspectChunk(buildId: string, chunkId: string): InspectedChunk`, `close(): void`. `PairInput` содержит corpus hash/config/profile; `InspectedChunk` разворачивает source metadata, текст, issues и dimensions. Profile lookup по endpoint/model/inputVersion определяет сохранённый размер до cache lookup.

- [ ] Написать тесты `persists_two_ready_indexes_and_source_versions`; `roundtrips_float32_little_endian_and_rejects_bad_blob`; `deduplicates_only_compatible_profiles_and_input_hashes`; `failed_build_preserves_previous_ready`; `building_build_is_not_ready_after_reopen`; `refuses_ready_with_missing_embeddings`. Включить foreign key errors, source change с тем же source_id и изменение parser version без изменения bytes: прежний snapshot не изменяется. Второй writer получает lock error, inspect работает и при оставшемся lock.
- [ ] Запустить `npx vitest run tests/rag-repository.test.ts`; ожидать FAIL.
- [ ] Реализовать четыре таблицы и собственную schema version, FK и уникальность cache key. Хранить snapshot canonical text и structure map с ключом snapshotId; chunk metadata/flags можно хранить JSON, поля для выборок - columns. Создавать приватный output directory и закрывать БД в finally. `acquireWriterLock(databasePath: string): () => void` создаёт `<databasePath>.lock` эксклюзивно с PID/owner token и возвращает освобождение только своей блокировки. Жёсткое прерывание требует ручного снятия lock после проверки процесса; чужой lock автоматически не удалять.
- [ ] Методы кэша фиксируют успешные партии короткими транзакциями. `markReady` транзакционно проверяет полноту и совместимость всех векторов. Прежние ready builds не удаляются; незавершённые остаются явно незавершёнными. CLI writer lock должен охватывать всю команду, но не быть долгой SQLite write transaction.
- [ ] Повторить тесты; PASS. Проверить, что временный `chat.sqlite` не создан и существующий не открывался.

## Task 6: Настоящие эмбеддинги и связанный pipeline

**Files:** Create `server/rag/embeddings.ts`, `server/rag/pipeline.ts`, `tests/rag-embeddings.test.ts`, `tests/rag-pipeline.test.ts`; Modify `scripts/rag-index.ts`, `.env.example`, `package.json`.

**Interfaces:** `createEmbeddingClient(config: EmbeddingConfig, fetchImpl?: typeof fetch): EmbeddingClient`; `EmbeddingClient.probe(): Promise<EmbeddingProfile>`; `EmbeddingClient.embed(texts: string[], profile: EmbeddingProfile): Promise<EmbedBatchResult>`; `runIndexing(options: IndexOptions): Promise<IndexResult>`. `IndexOptions` содержит manifest/root/output/config/client; `IndexResult` - pairId, обе buildIds, readiness, cache/API counts и report paths. Pipeline читает corpus один раз, обе стратегии получают те же snapshots.

- [ ] Написать HTTP fake tests `orders_vectors_by_response_index`; `rejects_missing_duplicate_or_out_of_range_indexes`; `rejects_wrong_dimension_nan_and_zero_norm`; `retries_only_transient_errors_with_timeout`; `never_logs_key_or_input_text`. Fake sleep/fetch внедрять только где нужно для проверки retries.
- [ ] Написать pipeline tests `publishes_two_complete_indexes`; `reuses_vectors_on_second_run`; `changed_source_invalidates_only_changed_inputs`; `failure_mid_batch_never_marks_partial_index_ready`; `same_text_reuses_vector_across_strategies`. Использовать детерминированный fake embedding client, не выдавая это за живую проверку.
- [ ] Запустить `npx vitest run tests/rag-embeddings.test.ts tests/rag-pipeline.test.ts`; ожидать FAIL.
- [ ] Реализовать конфигурацию, probe и batch клиент по спецификации; model/endpoint сохранять в profile, не считывать из текста корпуса. В pipeline сначала анализ и corpus acceptance, затем cache profile/probe, создание пары, cache hit lookup, партии уникальных inputs и attach. На ошибке отметить незавершённые builds как failed, успешный cache сохранить. До API persist/read snapshots не перечитывать изменившиеся файлы второй раз.
- [ ] Добавить `rag:index`: `node --env-file-if-exists=.env scripts/rag-index.ts index`; добавить `RAG_EMBEDDING_*` в `.env.example` без настоящих ключей. Этап embeddings логирует progress по количествам; не выводит тексты векторов/API inputs.
- [ ] Повторить тесты; PASS. Повторный fake запуск имеет ноль новых embed inputs; probe не нужен, если совместимый сохранённый profile уже есть. Явная смена endpoint/model создаёт другой profile/индекс, ничего не смешивает.

## Task 7: Просмотр, документация и приёмка полного корпуса

**Files:** Modify `scripts/rag-index.ts`, `server/rag/report.ts`, `package.json`, `README.md`; Create `docs/rag-indexing/rag-indexing.md`, `tests/rag-cli.test.ts`, `tests/rag-live.integration.test.ts`.

**Interfaces:** CLI `inspect --build <build_id> --chunk <chunk_id>` читает готовый индекс без API; `rag:inspect` запускает эту команду. Все команды используют `--manifest <path>` и `--output <directory>` для fixtures; по умолчанию `examples/rag-corpus.json` и `data/rag`. В index нет скрытого пробного усечения книги; fixtures всегда обозначены отдельным manifest.

- [ ] Написать CLI subprocess tests `analyze_without_credentials_or_network`; `inspect_existing_chunk_without_api`; `rejects_unknown_arguments_and_incomplete_build`; `reports_missing_local_book_clearly`. Проверить exit codes и отсутствие секретов. Живой тест по умолчанию skipped; запускается только при `RUN_RAG_EMBEDDING_INTEGRATION=1` и берёт две короткие строки, а не весь корпус.
- [ ] Запустить `npx vitest run tests/rag-cli.test.ts`; новые проверки должны падать, затем реализовать inspect/args/help и повторить до PASS.
- [ ] Написать руководство: подготовка локальной копии книги, corpus/page convention, две стратегии, API configuration, команды, SQLite logical indexes, метрики parsed/heuristic/unknown, повторный запуск и причины failed. В README добавить ссылку. Команды первого дня не требуют запуска Nuxt.
- [ ] Выполнить `npx vitest run tests/rag-*.test.ts tests/pdf-reader.test.ts`, `npm run typecheck`, `npm test`. Выполнить `npm run build`, поскольку новые модули расположены под server и добавляется dependency. Исправить только относящиеся к изменению регрессии, остальные описать отдельно.
- [ ] При исполнении и наличии настроенного API выполнить `RUN_RAG_EMBEDDING_INTEGRATION=1 npx vitest run tests/rag-live.integration.test.ts`; подтвердить настоящие vectors и dimensions.
- [ ] На полном реальном корпусе выполнить `npm run rag:analyze`; просмотреть отчёт и review-sample, сверить несколько PDF-страниц с оригиналом, убедиться в >= 54 000 prose chars docs. Затем `npm run rag:index`; проверить обе ready сборки, corpus/profile identity, FK, количество chunks = количество attached vectors, покрытие всех непробельных символов и счётчик пропущенного whitespace. Без этой проверки не заявлять готовый индекс книги.
- [ ] Повторить `npm run rag:index`, проверить cache hits и отсутствие новых embed inputs при неизменных данных. Перезапустить процесс и выполнить `npm run rag:inspect -- --build <id> --chunk <id>` без API. Сохранить отчёт и фактический usage; не публиковать книгу/индексы и не заменять live verification mock-результатом.

## Проверка полноты плана

- Корпус и минимум текста - задачи 1-2; книга со страницами и структурой - задача 2.
- Две нарезки с одинаковым лимитом и независимыми метриками - задачи 3-4.
- Расширенные метаданные, обе версии индекса и cache - задачи 1-3 и 5.
- Настоящие векторы, повторяемость и отказоустойчивость сохранения - задачи 5-7.
- Читаемый результат, ручная проверка и запуск без UI - задачи 4 и 7.

Следующий шаг после обсуждения: согласовать предложенную конкретизацию API и остальные решения плана. Пользователь пока не просил переходить к исполнению.
