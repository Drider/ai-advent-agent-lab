import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

let localChatDatabase: Database.Database | undefined
let localChatDatabasePath: string | undefined

function setPrivatePermissions(path: string, mode: number): void {
  if (process.platform === 'win32') return
  try { chmodSync(path, mode) } catch { /* newly created files may already have the requested mode */ }
}

export function openLocalChatDatabase(filePath: string): Database.Database {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  setPrivatePermissions(dirname(filePath), 0o700)

  const db = new Database(filePath)
  setPrivatePermissions(filePath, 0o600)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 1000')
  db.pragma('synchronous = FULL')

  const version = Number(db.pragma('user_version', { simple: true }))
  if (version > 5) {
    db.close()
    throw new Error(`Unsupported local chat schema version: ${version}`)
  }
  if (version === 0) {
    db.exec(`
      BEGIN;
      CREATE TABLE local_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE local_requests (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES local_sessions(id) ON DELETE CASCADE,
        payload_hash TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'stopped', 'failed', 'interrupted')),
        error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
        limit_reached INTEGER NOT NULL DEFAULT 0 CHECK (limit_reached IN (0, 1)),
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE UNIQUE INDEX local_requests_one_running_idx
        ON local_requests(status) WHERE status = 'running';
      CREATE INDEX local_requests_session_started_idx
        ON local_requests(session_id, started_at DESC, id DESC);

      CREATE TABLE local_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES local_sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL REFERENCES local_requests(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'interrupted')),
        model_id TEXT NOT NULL,
        error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
        limit_reached INTEGER NOT NULL DEFAULT 0 CHECK (limit_reached IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (session_id, position),
        UNIQUE (request_id, role)
      );

      CREATE INDEX local_messages_session_position_idx
        ON local_messages(session_id, position);
      CREATE INDEX local_sessions_updated_idx
        ON local_sessions(updated_at DESC, id DESC);

      PRAGMA user_version = 1;
      COMMIT;
    `)
  }
  let updatedVersion = Number(db.pragma('user_version', { simple: true }))
  if (updatedVersion === 1) {
    db.exec(`
      BEGIN;
      ALTER TABLE local_sessions ADD COLUMN context_tokens INTEGER NOT NULL DEFAULT 8192
        CHECK (context_tokens BETWEEN 1024 AND 131072);
      ALTER TABLE local_sessions ADD COLUMN max_output_tokens INTEGER NOT NULL DEFAULT 1024
        CHECK (max_output_tokens BETWEEN 1 AND 8192);
      ALTER TABLE local_sessions ADD COLUMN think_enabled INTEGER NOT NULL DEFAULT 0
        CHECK (think_enabled IN (0, 1));
      PRAGMA user_version = 2;
      COMMIT;
    `)
    updatedVersion = 2
  }
  if (updatedVersion === 2) {
    db.exec(`
      BEGIN;
      ALTER TABLE local_requests ADD COLUMN prompt_tokens INTEGER
        CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0);
      PRAGMA user_version = 3;
      COMMIT;
    `)
    updatedVersion = 3
  }
  if (updatedVersion === 3) {
    db.exec(`
      BEGIN;
      ALTER TABLE local_sessions ADD COLUMN rag_mode TEXT NOT NULL DEFAULT 'off'
        CHECK (rag_mode IN ('off', 'on'));
      ALTER TABLE local_messages ADD COLUMN rag_json TEXT
        CHECK (rag_json IS NULL OR json_valid(rag_json));
      PRAGMA user_version = 4;
      COMMIT;
    `)
    updatedVersion = 4
  }
  if (updatedVersion === 4) {
    db.exec(`
      BEGIN;
      ALTER TABLE local_sessions ADD COLUMN context_strategy_json TEXT NOT NULL
        DEFAULT '{"strategy":"summary","windowSize":10,"messageThreshold":20}'
        CHECK (json_valid(context_strategy_json));
      ALTER TABLE local_sessions ADD COLUMN context_state_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(context_state_json));
      PRAGMA user_version = 5;
      COMMIT;
    `)
  }
  return db
}

export function getLocalChatDatabase(filePath: string): Database.Database {
  if (localChatDatabase && localChatDatabasePath !== filePath) {
    throw new Error('Local chat database path changed while the server is running.')
  }
  if (!localChatDatabase) {
    localChatDatabase = openLocalChatDatabase(filePath)
    localChatDatabasePath = filePath
  }
  return localChatDatabase
}

export function closeLocalChatDatabase(): void {
  localChatDatabase?.close()
  localChatDatabase = undefined
  localChatDatabasePath = undefined
}
