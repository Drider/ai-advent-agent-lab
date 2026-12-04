import { chmodSync, closeSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { embeddingInputHash } from './embeddings.ts'
import { sha256 } from './snapshot.ts'
import type { Chunk, ChunkIssue, DocumentSnapshot, EmbedBatchResult, EmbeddingProfile, InspectedChunk, RagReadyBuild, Strategy } from './types.ts'

const SCHEMA_VERSION = 2
type BuildRow = { build_id: string; pair_id: string; strategy: Strategy; status: string; profile_json: string }
type ChunkRow = { chunk_id: string; build_id: string; snapshot_id: string; ordinal: number; start: number; end: number; char_count: number; byte_count: number; content_hash: string; text: string; metadata_json: string; issues_json: string; embedding_cache_key: string; vector: Buffer; dimensions: number; model: string }

function ensurePrivatePath(path: string, mode: number): void {
  if (process.platform !== 'win32') {
    try { chmodSync(path, mode) } catch { /* Existing restrictive permissions are acceptable. */ }
  }
}

function databaseSchema(db: Database.Database): void {
  const version = Number(db.pragma('user_version', { simple: true }))
  if (version > SCHEMA_VERSION) throw new Error(`RAG database schema ${version} is newer than supported schema ${SCHEMA_VERSION}.`)
  if (version === SCHEMA_VERSION) return
  if (version !== 0 && version !== 1) throw new Error(`No RAG database migration exists from schema ${version}.`)
  if (version === 0) {
    const create = db.transaction(() => {
    db.exec(`
      CREATE TABLE index_builds (
        build_id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        strategy TEXT NOT NULL CHECK (strategy IN ('fixed', 'structure')),
        corpus_hash TEXT NOT NULL,
        config_json TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed')),
        failure_reason TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX index_builds_pair ON index_builds(pair_id, strategy, status);
      CREATE TABLE documents (
        snapshot_id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        parser_version TEXT NOT NULL,
        normalizer_version TEXT NOT NULL,
        group_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        title TEXT NOT NULL,
        language TEXT NOT NULL,
        canonical_text TEXT NOT NULL,
        structure_json TEXT NOT NULL,
        source_spans_json TEXT NOT NULL,
        diagnostics_json TEXT NOT NULL,
        coverage_json TEXT NOT NULL,
        page_count INTEGER NOT NULL,
        empty_pages_json TEXT NOT NULL
      );
      CREATE TABLE embeddings (
        cache_key TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL,
        model TEXT NOT NULL,
        dimensions INTEGER NOT NULL CHECK (dimensions > 0),
        input_version TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (endpoint, model, dimensions, input_version, input_hash)
      );
      CREATE TABLE chunks (
        build_id TEXT NOT NULL REFERENCES index_builds(build_id) ON DELETE CASCADE,
        chunk_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL REFERENCES documents(snapshot_id),
        ordinal INTEGER NOT NULL,
        start_offset INTEGER NOT NULL,
        end_offset INTEGER NOT NULL,
        char_count INTEGER NOT NULL,
        byte_count INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        text TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        issues_json TEXT NOT NULL,
        embedding_input_hash TEXT NOT NULL,
        embedding_cache_key TEXT REFERENCES embeddings(cache_key),
        PRIMARY KEY (build_id, chunk_id),
        UNIQUE (build_id, snapshot_id, ordinal)
      );
      CREATE INDEX chunks_snapshot ON chunks(snapshot_id, start_offset);
    `)
      db.pragma('user_version = 1')
    })
    create()
  }
  const migrate = db.transaction(() => {
    db.exec(`
      CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='rowid', tokenize="unicode61 tokenchars '_'");
      CREATE TRIGGER chunks_fts_insert AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
      CREATE TRIGGER chunks_fts_delete AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      END;
      CREATE TRIGGER chunks_fts_update AFTER UPDATE OF text ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
        INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
      INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild');
    `)
    db.pragma('user_version = 2')
  })
  migrate()
}

function cacheKey(profile: EmbeddingProfile, inputHash: string): string {
  return sha256(JSON.stringify([profile.endpoint, profile.model, profile.dimensions, profile.inputVersion, inputHash]))
}

function encodeVector(values: number[], dimensions: number): Buffer {
  if (values.length !== dimensions || values.length === 0 || values.some(value => !Number.isFinite(value))) {
    throw new Error('Cannot store an invalid embedding vector.')
  }
  if (!values.some(value => value !== 0)) throw new Error('Cannot store a zero embedding vector.')
  const encodedValues = values.map(value => Math.fround(value))
  if (encodedValues.some((value, index) => !Number.isFinite(value) || (values[index] !== 0 && value === 0))) {
    throw new Error('Embedding vector cannot be represented safely as float32.')
  }
  if (!encodedValues.some(value => value !== 0)) throw new Error('Embedding vector underflows to zero in float32 storage.')
  const bytes = Buffer.allocUnsafe(values.length * 4)
  encodedValues.forEach((value, index) => bytes.writeFloatLE(value, index * 4))
  return bytes
}

function decodeVector(bytes: Buffer, dimensions: number): number[] {
  if (bytes.length !== dimensions * 4) throw new Error('Stored embedding vector has an invalid BLOB length.')
  const result = Array.from({ length: dimensions }, (_, index) => bytes.readFloatLE(index * 4))
  if (result.some(value => !Number.isFinite(value)) || !result.some(value => value !== 0)) {
    throw new Error('Stored embedding vector contains invalid values.')
  }
  return result
}

export function acquireWriterLock(databasePath: string): () => void {
  const path = `${databasePath}.lock`
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const owner = randomUUID()
  let descriptor: number
  try {
    descriptor = openSync(path, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      let ownerDetails = 'owner unknown'
      try { ownerDetails = readFileSync(path, 'utf8').trim() || ownerDetails } catch { /* The competing lock may be changing. */ }
      throw new Error(`Another RAG index writer holds ${path} (${ownerDetails}). Check that process before removing a stale lock.`)
    }
    throw error
  }
  const contents = JSON.stringify({ pid: process.pid, owner, createdAt: new Date().toISOString() })
  try {
    writeFileSync(descriptor, contents, { encoding: 'utf8' })
    fchmodSync(descriptor, 0o600)
  } catch (error) {
    closeSync(descriptor)
    unlinkSync(path)
    throw error
  }
  closeSync(descriptor)
  return () => {
    try {
      const current = JSON.parse(readFileSync(path, 'utf8')) as { owner?: string }
      if (current.owner === owner) unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

export type RagRepository = ReturnType<typeof openRagRepository>

export function openRagRepository(path: string, options: { readonly?: boolean } = {}) {
  const absolute = resolve(path)
  try {
    if (lstatSync(absolute).isSymbolicLink()) throw new Error('RAG database path cannot be a symlink.')
  } catch (error) {
    if (error instanceof Error && error.message === 'RAG database path cannot be a symlink.') throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (options.readonly && !existsSync(absolute)) throw new Error('RAG database does not exist yet.')
  if (!options.readonly) {
    mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 })
    ensurePrivatePath(dirname(absolute), 0o700)
  }
  const db = new Database(absolute, { readonly: options.readonly === true, fileMustExist: options.readonly === true })
  if (!options.readonly) {
    ensurePrivatePath(absolute, 0o600)
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = FULL')
    databaseSchema(db)
  } else if (Number(db.pragma('user_version', { simple: true })) !== SCHEMA_VERSION) {
    db.close()
    throw new Error('RAG database schema is missing or unsupported. Run rag:migrate before searching.')
  }
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 1000')

  const insertDocument = db.prepare(`
    INSERT OR IGNORE INTO documents (
      snapshot_id, document_id, source_id, source, source_hash, parser_version, normalizer_version,
      group_name, source_type, title, language, canonical_text, structure_json, source_spans_json,
      diagnostics_json, coverage_json, page_count, empty_pages_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const documentMatches = db.prepare('SELECT source_hash, canonical_text, parser_version, normalizer_version FROM documents WHERE snapshot_id = ?')
  const insertBuild = db.prepare(`
    INSERT INTO index_builds (build_id, pair_id, strategy, corpus_hash, config_json, profile_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'building', ?)
  `)
  const insertChunk = db.prepare(`
    INSERT INTO chunks (
      build_id, chunk_id, snapshot_id, ordinal, start_offset, end_offset, char_count, byte_count,
      content_hash, text, metadata_json, issues_json, embedding_input_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const setEmbedding = db.prepare('UPDATE chunks SET embedding_cache_key = ? WHERE build_id = ? AND chunk_id = ?')
  const readCache = db.prepare('SELECT vector, dimensions FROM embeddings WHERE cache_key = ?')

  function getBuild(buildId: string): BuildRow | undefined {
    return db.prepare('SELECT build_id, pair_id, strategy, status, profile_json FROM index_builds WHERE build_id = ?').get(buildId) as BuildRow | undefined
  }

  function assertBuildComplete(buildId: string): void {
    const build = getBuild(buildId)
    if (!build || build.status !== 'building') throw new Error(`Index build ${buildId} is not building.`)
    const counts = db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN c.embedding_cache_key IS NULL OR e.cache_key IS NULL THEN 1 ELSE 0 END) AS missing
      FROM chunks c LEFT JOIN embeddings e ON e.cache_key = c.embedding_cache_key WHERE c.build_id = ?
    `).get(buildId) as { total: number; missing: number | null }
    if (counts.total === 0 || (counts.missing ?? 0) !== 0) throw new Error(`Index build ${buildId} has chunks without embeddings.`)
    const profile = JSON.parse(build.profile_json) as EmbeddingProfile
    const mismatched = db.prepare(`
      SELECT COUNT(*) AS count FROM chunks c JOIN embeddings e ON e.cache_key = c.embedding_cache_key
      WHERE c.build_id = ? AND (
        e.endpoint != ? OR e.model != ? OR e.dimensions != ? OR e.input_version != ?
        OR e.input_hash != c.embedding_input_hash
      )
    `).get(buildId, profile.endpoint, profile.model, profile.dimensions, profile.inputVersion) as { count: number }
    if (mismatched.count) throw new Error(`Index build ${buildId} contains incompatible embeddings.`)
  }

  return {
    searchLexical(buildId: string, matchQuery: string, topK: number): Array<{ chunkId: string; bm25Score: number }> {
      if (!Number.isSafeInteger(topK) || topK < 1) throw new Error('RAG lexical topK must be positive.')
      if (!matchQuery.trim()) return []
      return db.prepare(`
        SELECT c.chunk_id AS chunkId, bm25(chunks_fts) AS bm25Score
        FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid
        JOIN index_builds b ON b.build_id = c.build_id
        WHERE chunks_fts MATCH ? AND c.build_id = ? AND b.status = 'ready'
        ORDER BY bm25Score ASC, c.chunk_id ASC LIMIT ?
      `).all(matchQuery, buildId, topK) as Array<{ chunkId: string; bm25Score: number }>
    },
    createPair(input: { corpusHash: string; config: unknown; profile: EmbeddingProfile }) {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const pairId = randomUUID()
      const buildIds = { fixed: randomUUID(), structure: randomUUID() }
      const insert = db.transaction(() => {
        for (const strategy of ['fixed', 'structure'] as const) {
          insertBuild.run(buildIds[strategy], pairId, strategy, input.corpusHash, JSON.stringify(input.config), JSON.stringify(input.profile), new Date().toISOString())
        }
      })
      insert()
      return { pairId, buildIds }
    },
    saveDocument(document: DocumentSnapshot) {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const structure = { units: document.units, references: document.references, sections: document.sections }
      insertDocument.run(
        document.snapshotId, document.documentId, document.sourceId, document.source, document.sourceHash,
        document.parserVersion, document.normalizerVersion, document.group, document.sourceType, document.title,
        document.language, document.text, JSON.stringify(structure), JSON.stringify(document.sourceSpans),
        JSON.stringify(document.diagnostics), JSON.stringify(document.analysisCoverage), document.pageCount,
        JSON.stringify(document.emptyPages),
      )
      const row = documentMatches.get(document.snapshotId) as { source_hash: string; canonical_text: string; parser_version: string; normalizer_version: string } | undefined
      if (!row || row.source_hash !== document.sourceHash || row.canonical_text !== document.text
        || row.parser_version !== document.parserVersion || row.normalizer_version !== document.normalizerVersion) {
        throw new Error(`Stored document snapshot conflicts with source identity: ${document.sourceId}`)
      }
    },
    saveChunks(buildId: string, chunks: Chunk[], issues: ChunkIssue[]) {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const build = getBuild(buildId)
      if (!build || build.status !== 'building') throw new Error(`Index build ${buildId} is not writable.`)
      const issuesByChunk = new Map<string, ChunkIssue[]>()
      for (const issue of issues) issuesByChunk.set(issue.chunkId, [...(issuesByChunk.get(issue.chunkId) ?? []), issue])
      const transaction = db.transaction(() => {
        for (const chunk of chunks) {
          const { text, ...metadata } = chunk
          insertChunk.run(
            buildId, chunk.chunkId, chunk.snapshotId, chunk.ordinal, chunk.start, chunk.end, chunk.charCount,
            chunk.byteCount, chunk.contentHash, text, JSON.stringify(metadata),
            JSON.stringify(issuesByChunk.get(chunk.chunkId) ?? []), embeddingInputHash(text),
          )
        }
      })
      transaction()
    },
    getCached(profile: EmbeddingProfile, inputHash: string): number[] | undefined {
      const row = readCache.get(cacheKey(profile, inputHash)) as { vector: Buffer; dimensions: number } | undefined
      return row ? decodeVector(row.vector, row.dimensions) : undefined
    },
    putCached(profile: EmbeddingProfile, result: EmbedBatchResult): void {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const insert = db.prepare(`
        INSERT OR IGNORE INTO embeddings (cache_key, endpoint, model, dimensions, input_version, input_hash, vector, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const transaction = db.transaction(() => {
        for (const item of result.items) {
          insert.run(cacheKey(profile, item.inputHash), profile.endpoint, profile.model, profile.dimensions,
            profile.inputVersion, item.inputHash, encodeVector(item.vector, profile.dimensions), new Date().toISOString())
        }
      })
      transaction()
    },
    attachEmbedding(buildId: string, chunkId: string, profile: EmbeddingProfile, inputHash: string) {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const key = cacheKey(profile, inputHash)
      const row = readCache.get(key) as { dimensions: number } | undefined
      if (!row || row.dimensions !== profile.dimensions) throw new Error(`Embedding cache entry is missing or incompatible for chunk ${chunkId}.`)
      const result = setEmbedding.run(key, buildId, chunkId)
      if (result.changes !== 1) throw new Error(`Could not attach embedding to chunk ${chunkId}.`)
    },
    findProfile(endpoint: string, model: string): EmbeddingProfile | undefined {
      const row = db.prepare(`
        SELECT profile_json FROM index_builds WHERE json_extract(profile_json, '$.endpoint') = ?
          AND json_extract(profile_json, '$.model') = ? ORDER BY created_at DESC LIMIT 1
      `).get(endpoint, model) as { profile_json: string } | undefined
      if (!row) return undefined
      const profile = JSON.parse(row.profile_json) as EmbeddingProfile
      return profile.dimensions > 0 ? profile : undefined
    },
    findReadyBuild(input: { strategy: Strategy; endpoint: string; model: string; inputVersion: EmbeddingProfile['inputVersion'] }): RagReadyBuild | undefined {
      const rows = db.prepare(`
        SELECT build_id, strategy, profile_json, completed_at, created_at
        FROM index_builds
        WHERE strategy = ? AND status = 'ready' AND completed_at IS NOT NULL
        ORDER BY completed_at DESC, created_at DESC, build_id ASC
      `).all(input.strategy) as Array<{ build_id: string; strategy: Strategy; profile_json: string; completed_at: string; created_at: string }>
      for (const row of rows) {
        const profile = JSON.parse(row.profile_json) as EmbeddingProfile
        if (profile.endpoint !== input.endpoint || profile.model !== input.model || profile.inputVersion !== input.inputVersion || !Number.isInteger(profile.dimensions) || profile.dimensions < 1) continue
        return { buildId: row.build_id, strategy: row.strategy, profile, completedAt: row.completed_at }
      }
      return undefined
    },
    readSearchChunks(buildId: string): Array<{ chunk: Chunk; vector: number[] }> {
      const build = db.prepare('SELECT strategy, status, profile_json FROM index_builds WHERE build_id = ?').get(buildId) as { strategy: Strategy; status: string; profile_json: string } | undefined
      if (!build || build.status !== 'ready') throw new Error('Only ready index builds can be searched.')
      const profile = JSON.parse(build.profile_json) as EmbeddingProfile
      return (db.prepare(`
        SELECT c.chunk_id, c.snapshot_id, c.ordinal, c.start_offset AS start, c.end_offset AS end,
          c.char_count AS charCount, c.byte_count AS byteCount, c.content_hash AS contentHash, c.text,
          c.metadata_json AS metadataJson, c.embedding_input_hash AS embeddingInputHash,
          e.endpoint, e.model, e.dimensions, e.input_version AS inputVersion, e.input_hash AS inputHash, e.vector
        FROM chunks c LEFT JOIN embeddings e ON e.cache_key = c.embedding_cache_key
        WHERE c.build_id = ? ORDER BY c.ordinal ASC, c.chunk_id ASC
      `).all(buildId) as Array<{
        chunk_id: string; snapshot_id: string; ordinal: number; start: number; end: number; charCount: number; byteCount: number
        contentHash: string; text: string; metadataJson: string; embeddingInputHash: string; endpoint: string; model: string
        dimensions: number | null; inputVersion: string | null; inputHash: string | null; vector: Buffer | null
      }>).map((row) => {
        if (!row.vector || row.endpoint !== profile.endpoint || row.model !== profile.model || row.dimensions !== profile.dimensions
          || row.inputVersion !== profile.inputVersion || row.inputHash !== row.embeddingInputHash
          || row.embeddingInputHash !== embeddingInputHash(row.text) || row.vector.length !== profile.dimensions * 4) {
          throw new Error(`RAG build ${buildId} contains an incompatible embedding.`)
        }
        const metadata = JSON.parse(row.metadataJson) as Omit<Chunk, 'text'>
        const chunk = {
          ...metadata,
          chunkId: row.chunk_id,
          snapshotId: row.snapshot_id,
          ordinal: row.ordinal,
          start: row.start,
          end: row.end,
          charCount: row.charCount,
          byteCount: row.byteCount,
          contentHash: row.contentHash,
          text: row.text,
        } as Chunk
        return { chunk, vector: decodeVector(row.vector, profile.dimensions) }
      })
    },
    markReady(buildId: string): void {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const finish = db.transaction(() => {
        assertBuildComplete(buildId)
        db.prepare("UPDATE index_builds SET status = 'ready', completed_at = ? WHERE build_id = ?").run(new Date().toISOString(), buildId)
      })
      finish()
    },
    markPairReady(pairId: string): void {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const finish = db.transaction(() => {
        const builds = db.prepare('SELECT build_id, strategy FROM index_builds WHERE pair_id = ? ORDER BY strategy').all(pairId) as Array<{ build_id: string; strategy: Strategy }>
        if (builds.length !== 2 || new Set(builds.map(build => build.strategy)).size !== 2) throw new Error(`Index pair ${pairId} is incomplete.`)
        for (const build of builds) assertBuildComplete(build.build_id)
        const completedAt = new Date().toISOString()
        db.prepare("UPDATE index_builds SET status = 'ready', completed_at = ? WHERE pair_id = ? AND status = 'building'").run(completedAt, pairId)
      })
      finish()
    },
    markPairFailed(pairId: string, reason: string): void {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      const transaction = db.transaction(() => db.prepare("UPDATE index_builds SET status = 'failed', failure_reason = ?, completed_at = ? WHERE pair_id = ? AND status = 'building'")
        .run(reason.slice(0, 500), new Date().toISOString(), pairId))
      transaction()
    },
    markFailed(buildId: string, reason: string): void {
      if (options.readonly) throw new Error('RAG repository is read-only.')
      db.prepare("UPDATE index_builds SET status = 'failed', failure_reason = ?, completed_at = ? WHERE build_id = ? AND status = 'building'")
        .run(reason.slice(0, 500), new Date().toISOString(), buildId)
    },
    inspectChunk(buildId: string, chunkId: string): InspectedChunk {
      const build = getBuild(buildId)
      if (!build || build.status !== 'ready') throw new Error('Only ready index builds can be inspected.')
      const row = db.prepare(`
        SELECT c.chunk_id, c.build_id, c.snapshot_id, c.ordinal, c.start_offset AS start, c.end_offset AS end,
          c.char_count, c.byte_count, c.content_hash, c.text, c.metadata_json, c.issues_json,
          c.embedding_cache_key, e.vector, e.dimensions, e.model
        FROM chunks c JOIN embeddings e ON e.cache_key = c.embedding_cache_key
        WHERE c.build_id = ? AND c.chunk_id = ?
      `).get(buildId, chunkId) as ChunkRow | undefined
      if (!row) throw new Error(`Chunk ${chunkId} was not found in ready build ${buildId}.`)
      const metadata = JSON.parse(row.metadata_json) as Omit<Chunk, 'text'>
      const profile = JSON.parse(build.profile_json) as EmbeddingProfile
      if (row.dimensions !== profile.dimensions) throw new Error(`Chunk ${chunkId} has an incompatible embedding.`)
      return {
        chunk: { ...metadata, text: row.text, start: row.start, end: row.end, charCount: row.char_count, byteCount: row.byte_count, contentHash: row.content_hash } as Chunk,
        issues: JSON.parse(row.issues_json) as ChunkIssue[],
        embedding: { model: row.model, dimensions: row.dimensions, vector: decodeVector(row.vector, row.dimensions) },
      }
    },
    getBuild(buildId: string) { return getBuild(buildId) },
    close() { db.close() },
  }
}
