import Database from 'better-sqlite3'
import { openRagRepository } from '../server/rag/repository'
import { embeddingInputHash } from '../server/rag/embeddings'
import type { Chunk, EmbeddingProfile } from '../server/rag/types'

export const fixtureBuildId = 'fixture-structure'
export const fixtureProfile: EmbeddingProfile = { endpoint: 'https://example.test/api/v1', model: 'fixture-embedding', dimensions: 2, inputVersion: 'chunk-text-v1' }

export function createRagFixture(path: string, legacy = false): void {
  openRagRepository(path).close()
  const db = new Database(path)
  db.pragma('foreign_keys = ON')
  db.prepare(`INSERT INTO index_builds (build_id, pair_id, strategy, corpus_hash, config_json, profile_json, status, created_at, completed_at)
    VALUES (?, ?, 'structure', 'fixture-corpus', '{}', ?, 'ready', '2026-01-01', '2026-01-01')`)
    .run(fixtureBuildId, 'fixture-pair', JSON.stringify(fixtureProfile))
  db.prepare(`INSERT INTO documents (snapshot_id, document_id, source_id, source, source_hash, parser_version, normalizer_version,
    group_name, source_type, title, language, canonical_text, structure_json, source_spans_json, diagnostics_json,
    coverage_json, page_count, empty_pages_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('fixture-snapshot', 'fixture-document', 'fixture-source', 'fixture.ts', 'hash', 'fixture-v1', 'fixture-v1',
      'code', 'code', 'Fixture', 'typescript', 'fixture text', '{}', '[]', '[]', '{}', 0, '[]')

  const chunks: Array<{ id: string; text: string; vector: [number, number] }> = [
    { id: 'error-chunk', text: 'throw new Error("cron must contain five fields")', vector: [0, 1] },
    { id: 'usage-chunk', text: 'function sumUsage() { return inputTokens === undefined ? undefined : inputTokens }', vector: [1, 0] },
  ]
  for (const [ordinal, item] of chunks.entries()) {
    const vector = Buffer.alloc(8)
    vector.writeFloatLE(item.vector[0], 0)
    vector.writeFloatLE(item.vector[1], 4)
    const hash = embeddingInputHash(item.text)
    const key = `embedding-${ordinal}`
    db.prepare(`INSERT INTO embeddings (cache_key, endpoint, model, dimensions, input_version, input_hash, vector, created_at)
      VALUES (?, ?, ?, 2, 'chunk-text-v1', ?, ?, '2026-01-01')`).run(key, fixtureProfile.endpoint, fixtureProfile.model, hash, vector)
    const chunk: Chunk = {
      chunkId: item.id, snapshotId: 'fixture-snapshot', documentId: 'fixture-document', sourceId: 'fixture-source',
      source: 'fixture.ts', sourceHash: 'hash', group: 'code', sourceType: 'code', title: 'Fixture', language: 'typescript',
      strategy: 'structure', ordinal, start: ordinal * 100, end: ordinal * 100 + item.text.length, text: item.text,
      charCount: item.text.length, byteCount: Buffer.byteLength(item.text), contentHash: item.id,
      sectionPath: [], sectionResolution: 'none', sourceSpans: [{ start: 0, end: item.text.length, lineStart: ordinal + 1, lineEnd: ordinal + 1 }],
      blockTypes: ['function'], symbolNames: [], codeLanguage: 'typescript', forcedSplit: false,
    }
    const { text, ...metadata } = chunk
    db.prepare(`INSERT INTO chunks (build_id, chunk_id, snapshot_id, ordinal, start_offset, end_offset, char_count,
      byte_count, content_hash, text, metadata_json, issues_json, embedding_input_hash, embedding_cache_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`)
      .run(fixtureBuildId, item.id, chunk.snapshotId, ordinal, chunk.start, chunk.end, chunk.charCount, chunk.byteCount,
        chunk.contentHash, text, JSON.stringify(metadata), hash, key)
  }
  if (legacy) {
    db.exec(`DROP TRIGGER chunks_fts_insert; DROP TRIGGER chunks_fts_delete; DROP TRIGGER chunks_fts_update; DROP TABLE chunks_fts;`)
    db.pragma('user_version = 1')
  }
  db.close()
}
