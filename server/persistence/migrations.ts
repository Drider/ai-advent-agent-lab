import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { modelConfigurationNameKey, validateModelConfiguration } from '../../shared/model-config'
import { INITIAL_INVARIANTS } from '../../shared/invariant'

export const CHAT_SCHEMA_VERSION = 23

export const INITIAL_USER_PROFILE_ID = '00000000-0000-4000-8000-000000000001'

function uniqueMigrationName(name: string, usedKeys: Set<string>, existingKeys: Set<string>): string {
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const marker = ` (${suffix})`
    let base = ''
    for (const character of name) {
      if (base.length + character.length > 80 - marker.length) break
      base += character
    }
    const candidate = `${base.trimEnd()}${marker}`
    const key = modelConfigurationNameKey(candidate)
    if (!usedKeys.has(key) && !existingKeys.has(key)) return candidate
  }
  throw new Error('could not generate a unique migrated model configuration name')
}

export function migrateChatDatabase(db: Database.Database): void {
  const currentVersion = Number(db.pragma('user_version', { simple: true }))

  if (currentVersion > CHAT_SCHEMA_VERSION) {
    throw new Error(`unsupported chat database schema version: ${currentVersion}`)
  }

  if (currentVersion === CHAT_SCHEMA_VERSION) {
    return
  }

  db.exec('BEGIN')
  try {
    if (currentVersion === 0) db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        run_log_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_opened_at TEXT,
        status TEXT NOT NULL DEFAULT 'idle'
          CHECK (status IN ('idle', 'running', 'completed', 'failed', 'stopped', 'interrupted', 'needs_review')),
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL UNIQUE,
        source_turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
        position INTEGER NOT NULL CHECK (position >= 0),
        status TEXT NOT NULL
          CHECK (status IN ('running', 'completed', 'failed', 'stopped', 'interrupted', 'needs_review')),
        model_id TEXT NOT NULL,
        agent_config_json TEXT NOT NULL CHECK (json_valid(agent_config_json)),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (session_id, position)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
        position INTEGER NOT NULL CHECK (position >= 0),
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        status TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'interrupted')),
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        storage_version INTEGER NOT NULL DEFAULT 1 CHECK (storage_version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (session_id, position)
      );

      CREATE TABLE IF NOT EXISTS tool_executions (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL CHECK (step_index >= 0),
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        input_json TEXT NOT NULL CHECK (json_valid(input_json)),
        output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
        error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (turn_id, tool_call_id)
      );

      CREATE TABLE IF NOT EXISTS dice_rolls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool_call_id TEXT NOT NULL UNIQUE,
        sides INTEGER NOT NULL CHECK (sides >= 2 AND sides <= 1000),
        result INTEGER NOT NULL CHECK (result >= 1 AND result <= sides),
        rolled_at TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'runtime',
        source_row_index INTEGER,
        UNIQUE (source, source_row_index)
      );

      CREATE INDEX IF NOT EXISTS sessions_updated_at_idx
        ON sessions (updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS sessions_last_opened_at_idx
        ON sessions (last_opened_at DESC);
      CREATE INDEX IF NOT EXISTS messages_session_position_idx
        ON messages (session_id, position);
      CREATE INDEX IF NOT EXISTS turns_session_position_idx
        ON turns (session_id, position);
    `)
    if (currentVersion < 2) db.exec('ALTER TABLE sessions ADD COLUMN model_id TEXT')
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get()) {
      if (currentVersion < 3) {
        db.exec('ALTER TABLE turns ADD COLUMN stop_reason TEXT')
      } else if (currentVersion === 3) {
        const reasons = db.prepare('SELECT id, stop_reason FROM turns WHERE stop_reason IS NOT NULL')
          .all() as Array<{ id: string; stop_reason: string }>
        db.exec('ALTER TABLE turns DROP COLUMN stop_reason')
        db.exec('ALTER TABLE turns ADD COLUMN stop_reason TEXT')
        const restore = db.prepare('UPDATE turns SET stop_reason = ? WHERE id = ?')
        for (const reason of reasons) restore.run(reason.stop_reason, reason.id)
      }
    }
    if (currentVersion < 5) db.exec(`
      CREATE TABLE IF NOT EXISTS context_checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        from_message_position INTEGER NOT NULL CHECK (from_message_position >= 0),
        through_message_position INTEGER NOT NULL CHECK (through_message_position >= from_message_position),
        summary TEXT NOT NULL,
        format_version INTEGER NOT NULL CHECK (format_version >= 1),
        prompt_version INTEGER NOT NULL CHECK (prompt_version >= 1),
        model_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (session_id, through_message_position)
      );

      CREATE TABLE IF NOT EXISTS compaction_attempts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL CHECK (trigger IN ('message_count', 'context_fraction', 'fallback_limit')),
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        model_id TEXT NOT NULL,
        from_message_position INTEGER NOT NULL CHECK (from_message_position >= 0),
        through_message_position INTEGER NOT NULL CHECK (through_message_position >= from_message_position),
        estimated_before_tokens INTEGER NOT NULL CHECK (estimated_before_tokens >= 0),
        estimated_after_tokens INTEGER NOT NULL CHECK (estimated_after_tokens >= 0),
        usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
        cost_json TEXT CHECK (cost_json IS NULL OR json_valid(cost_json)),
        checkpoint_id TEXT REFERENCES context_checkpoints(id) ON DELETE SET NULL,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS context_checkpoints_session_position_idx
        ON context_checkpoints (session_id, through_message_position DESC);
      CREATE INDEX IF NOT EXISTS compaction_attempts_session_started_idx
        ON compaction_attempts (session_id, started_at ASC);
    `)
    if (currentVersion < 6 && !db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'context_strategy_json'").get()) {
      db.exec(`
        ALTER TABLE sessions
        ADD COLUMN context_strategy_json TEXT NOT NULL
          DEFAULT '{"strategy":"summary","windowSize":10,"messageThreshold":20}'
          CHECK (json_valid(context_strategy_json));
      `)
    }
    if (currentVersion < 7) db.exec(`
      CREATE TABLE IF NOT EXISTS facts_updates (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_message_id TEXT NOT NULL,
        through_message_position INTEGER NOT NULL CHECK (through_message_position >= 0),
        facts_json TEXT NOT NULL CHECK (json_valid(facts_json)),
        usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
        cost_json TEXT CHECK (cost_json IS NULL OR json_valid(cost_json)),
        status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
        error TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (session_id, source_message_id)
      );
      CREATE INDEX IF NOT EXISTS facts_updates_session_position_idx
        ON facts_updates (session_id, through_message_position DESC);
    `)
    if (currentVersion < 8 && !db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'parent_session_id'").get()) {
      db.exec(`
        ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
        ALTER TABLE sessions ADD COLUMN branch_source_message_id TEXT;
        CREATE INDEX IF NOT EXISTS sessions_parent_idx ON sessions (parent_session_id);
      `)
    }
    if (currentVersion < 9 && !db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'project_id'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL')
    }
    if (currentVersion < 9) db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS working_memory_entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        category TEXT NOT NULL CHECK (category IN ('goal', 'constraint', 'state', 'result', 'note')),
        memory_key TEXT NOT NULL,
        value TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS working_memory_project_idx
        ON working_memory_entries (project_id, enabled, category, memory_key, id);

      CREATE TABLE IF NOT EXISTS long_term_facts (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('profile', 'decision', 'knowledge')),
        memory_key TEXT NOT NULL,
        value TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        global_enabled INTEGER NOT NULL DEFAULT 0 CHECK (global_enabled IN (0, 1)),
        source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS long_term_facts_enabled_idx
        ON long_term_facts (enabled, global_enabled, category, memory_key, id);

      CREATE TABLE IF NOT EXISTS project_long_term_facts (
        fact_id TEXT NOT NULL REFERENCES long_term_facts(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (fact_id, project_id)
      );
      CREATE INDEX IF NOT EXISTS project_long_term_facts_project_idx
        ON project_long_term_facts (project_id, fact_id);

      CREATE TABLE IF NOT EXISTS memory_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        working_tokens INTEGER NOT NULL CHECK (working_tokens BETWEEN 100 AND 100000),
        long_term_tokens INTEGER NOT NULL CHECK (long_term_tokens BETWEEN 100 AND 100000),
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        updated_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO memory_settings (id, working_tokens, long_term_tokens, revision, updated_at)
      VALUES (1, 2000, 2000, 0, datetime('now'));

      CREATE TABLE IF NOT EXISTS memory_usage_events (
        id TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL UNIQUE,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
        prepared_at TEXT NOT NULL,
        context_cleared INTEGER NOT NULL DEFAULT 0 CHECK (context_cleared IN (0, 1)),
        short_term_count INTEGER NOT NULL CHECK (short_term_count >= 0),
        short_term_bytes INTEGER NOT NULL CHECK (short_term_bytes >= 0),
        short_term_tokens INTEGER NOT NULL CHECK (short_term_tokens >= 0),
        working_count INTEGER NOT NULL CHECK (working_count >= 0),
        working_bytes INTEGER NOT NULL CHECK (working_bytes >= 0),
        working_tokens INTEGER NOT NULL CHECK (working_tokens >= 0),
        long_term_count INTEGER NOT NULL CHECK (long_term_count >= 0),
        long_term_bytes INTEGER NOT NULL CHECK (long_term_bytes >= 0),
        long_term_tokens INTEGER NOT NULL CHECK (long_term_tokens >= 0),
        working_refs_json TEXT NOT NULL CHECK (json_valid(working_refs_json)),
        long_term_refs_json TEXT NOT NULL CHECK (json_valid(long_term_refs_json))
      );
      CREATE INDEX IF NOT EXISTS memory_usage_events_scope_idx
        ON memory_usage_events (session_id, project_id, prepared_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS history_clear_operations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        old_run_log_id TEXT NOT NULL,
        new_run_log_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending_files', 'completed', 'failed')),
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS history_clear_pending_session_idx
        ON history_clear_operations (session_id) WHERE status = 'pending_files';

      CREATE TABLE IF NOT EXISTS cleared_requests (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        cleared_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cleared_tool_calls (
        tool_call_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        cleared_at TEXT NOT NULL
      );
    `)
    if (currentVersion < 10) db.exec(`
      CREATE TABLE IF NOT EXISTS model_configurations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
        name_key TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL,
        configuration_json TEXT NOT NULL CHECK (json_valid(configuration_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS model_configurations_name_key_unique_idx
        ON model_configurations (name_key);
      CREATE INDEX IF NOT EXISTS model_configurations_updated_at_idx
        ON model_configurations (updated_at DESC, id DESC);
    `)
    if (currentVersion < 11) {
      const columns = db.prepare("SELECT name FROM pragma_table_info('model_configurations')").all() as Array<{ name: string }>
      if (!columns.some(column => column.name === 'name_key')) {
        db.exec("ALTER TABLE model_configurations ADD COLUMN name_key TEXT NOT NULL DEFAULT ''")
      }

      db.exec(`
        DROP INDEX IF EXISTS model_configurations_name_unique_idx;
        DROP INDEX IF EXISTS model_configurations_name_key_unique_idx;
      `)

      const rows = db.prepare(`
        SELECT id, name, model_id, configuration_json
        FROM model_configurations
        ORDER BY created_at ASC, id ASC
      `).all() as Array<{ id: string; name: string; model_id: string; configuration_json: string }>
      const existingKeys = new Set(rows.map(row => modelConfigurationNameKey(row.name)))
      const usedKeys = new Set<string>()
      const updateConfiguration = db.prepare(`
        UPDATE model_configurations
        SET name = ?, name_key = ?, configuration_json = ?
        WHERE id = ?
      `)

      for (const row of rows) {
        const stored = JSON.parse(row.configuration_json) as unknown
        if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
          throw new Error(`stored model configuration ${row.id} is invalid`)
        }
        let configuration = validateModelConfiguration({
          ...stored,
          name: row.name,
          modelId: row.model_id,
        })
        const originalKey = modelConfigurationNameKey(configuration.name)
        let name = configuration.name
        let nameKey = originalKey
        if (usedKeys.has(nameKey)) {
          name = uniqueMigrationName(configuration.name, usedKeys, existingKeys)
          configuration = validateModelConfiguration({ ...configuration, name })
          nameKey = modelConfigurationNameKey(name)
        }
        usedKeys.add(nameKey)
        updateConfiguration.run(name, nameKey, JSON.stringify(configuration), row.id)
      }

      db.exec(`
        CREATE UNIQUE INDEX model_configurations_name_key_unique_idx
          ON model_configurations (name_key);
      `)
    }
    if (currentVersion < 12) {
      const columns = db.prepare("SELECT name FROM pragma_table_info('memory_usage_events')").all() as Array<{ name: string }>
      if (!columns.some(column => column.name === 'exclusions_json')) {
        db.exec("ALTER TABLE memory_usage_events ADD COLUMN exclusions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(exclusions_json))")
      }
    }
    if (currentVersion < 13) {
      const timestamp = new Date().toISOString()
      db.exec(`
        CREATE TABLE user_profiles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
          name_key TEXT NOT NULL UNIQUE,
          instructions TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE user_profile_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          default_profile_id TEXT NOT NULL REFERENCES user_profiles(id) ON DELETE RESTRICT,
          updated_at TEXT NOT NULL
        );
      `)
      db.prepare(`
        INSERT INTO user_profiles (id, name, name_key, instructions, revision, created_at, updated_at)
        VALUES (?, 'Основной', 'основной', '', 0, ?, ?)
      `).run(INITIAL_USER_PROFILE_ID, timestamp, timestamp)
      db.prepare(`
        INSERT INTO user_profile_settings (id, default_profile_id, updated_at)
        VALUES (1, ?, ?)
      `).run(INITIAL_USER_PROFILE_ID, timestamp)
      db.exec(`
        ALTER TABLE sessions ADD COLUMN user_profile_id TEXT REFERENCES user_profiles(id) ON DELETE RESTRICT;
      `)
      db.prepare('UPDATE sessions SET user_profile_id = ? WHERE user_profile_id IS NULL').run(INITIAL_USER_PROFILE_ID)
      db.exec(`
        CREATE TRIGGER sessions_user_profile_required_insert
        BEFORE INSERT ON sessions WHEN NEW.user_profile_id IS NULL
        BEGIN SELECT RAISE(ABORT, 'sessions.user_profile_id is required'); END;
        CREATE TRIGGER sessions_user_profile_required_update
        BEFORE UPDATE OF user_profile_id ON sessions WHEN NEW.user_profile_id IS NULL
        BEGIN SELECT RAISE(ABORT, 'sessions.user_profile_id is required'); END;
        CREATE INDEX sessions_user_profile_idx ON sessions (user_profile_id, updated_at DESC);
      `)
    }
    if (currentVersion < 14) db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        template_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        stage TEXT NOT NULL,
        step TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done', 'cancelled')),
        pending_stage TEXT,
        pending_summary TEXT,
        artifacts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(artifacts_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tasks_one_open_per_session
        ON tasks (session_id) WHERE status IN ('active', 'paused');
    `)
    if (currentVersion < 15 && !db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name = 'answers_json'").get()) {
      db.exec("ALTER TABLE tasks ADD COLUMN answers_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_json))")
    }
    if (currentVersion < 16) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name = 'revision'").get()) {
        db.exec('ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)')
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_transitions (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          from_stage TEXT NOT NULL,
          to_stage TEXT NOT NULL,
          summary TEXT NOT NULL,
          requested_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          outcome TEXT CHECK (outcome IS NULL OR outcome IN ('approved', 'rejected', 'expired', 'cancelled')),
          resolved_at TEXT,
          CHECK ((outcome IS NULL AND resolved_at IS NULL) OR (outcome IS NOT NULL AND resolved_at IS NOT NULL))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS task_transitions_one_pending_idx
          ON task_transitions (task_id) WHERE outcome IS NULL;
        CREATE INDEX IF NOT EXISTS task_transitions_task_requested_idx
          ON task_transitions (task_id, requested_at DESC, id DESC);
      `)
      const migratedAt = new Date().toISOString()
      const expiresAt = new Date(Date.parse(migratedAt) + 7 * 24 * 60 * 60 * 1_000).toISOString()
      const pending = db.prepare(`
        SELECT id, stage, pending_stage, pending_summary
        FROM tasks
        WHERE pending_stage IS NOT NULL AND pending_summary IS NOT NULL
      `).all() as Array<{ id: string; stage: string; pending_stage: string; pending_summary: string }>
      const insertTransition = db.prepare(`
        INSERT INTO task_transitions
          (id, task_id, from_stage, to_stage, summary, requested_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      for (const row of pending) {
        insertTransition.run(randomUUID(), row.id, row.stage, row.pending_stage, row.pending_summary, migratedAt, expiresAt)
      }
    }
    if (currentVersion < 17) {
      const transitionColumns = db.prepare("SELECT name FROM pragma_table_info('task_transitions')").all() as Array<{ name: string }>
      if (!transitionColumns.some(column => column.name === 'requested_revision')) {
        db.exec('ALTER TABLE task_transitions ADD COLUMN requested_revision INTEGER NOT NULL DEFAULT 0 CHECK (requested_revision >= 0)')
      }
      if (!transitionColumns.some(column => column.name === 'resolved_revision')) {
        db.exec('ALTER TABLE task_transitions ADD COLUMN resolved_revision INTEGER CHECK (resolved_revision IS NULL OR resolved_revision >= 0)')
      }
      if (!transitionColumns.some(column => column.name === 'repeat_count')) {
        db.exec('ALTER TABLE task_transitions ADD COLUMN repeat_count INTEGER NOT NULL DEFAULT 0 CHECK (repeat_count >= 0)')
      }
      db.exec(`
        UPDATE task_transitions
        SET requested_revision = MAX(
          COALESCE((SELECT revision FROM tasks WHERE tasks.id = task_transitions.task_id), 0)
            - CASE WHEN outcome IS NULL THEN 0 ELSE 1 END,
          0
        ),
        resolved_revision = CASE
          WHEN outcome IS NULL THEN NULL
          ELSE COALESCE((SELECT revision FROM tasks WHERE tasks.id = task_transitions.task_id), 0)
        END
        WHERE requested_revision = 0;
      `)
    }
    if (currentVersion < 18) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS invariants (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL CHECK (category IN ('architecture', 'decision', 'stack', 'business')),
          title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
          rule TEXT NOT NULL CHECK (length(rule) BETWEEN 1 AND 2000),
          forbidden_json TEXT NOT NULL CHECK (json_valid(forbidden_json)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS invariant_changes (
          id TEXT PRIMARY KEY,
          invariant_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('create', 'update', 'remove')),
          before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
          after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
          changed_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS invariants_category_id_idx
          ON invariants (category, id);
        CREATE INDEX IF NOT EXISTS invariant_changes_changed_at_idx
          ON invariant_changes (changed_at DESC, id DESC);
      `)
      const timestamp = new Date().toISOString()
      const insert = db.prepare(`
        INSERT OR IGNORE INTO invariants
          (id, category, title, rule, forbidden_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      for (const invariant of INITIAL_INVARIANTS) {
        insert.run(
          invariant.id,
          invariant.category,
          invariant.title,
          invariant.rule,
          JSON.stringify(invariant.forbidden),
          timestamp,
          timestamp,
        )
      }
    }
    if (currentVersion < 19) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_changes (
          id TEXT PRIMARY KEY,
          layer TEXT NOT NULL CHECK (layer IN ('working', 'long_term')),
          entry_id TEXT NOT NULL,
          project_id TEXT,
          category TEXT NOT NULL,
          memory_key TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('replace', 'forget', 'task_cleanup')),
          old_value TEXT NOT NULL,
          new_value TEXT,
          source_session_id TEXT,
          changed_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS memory_changes_changed_at_idx
          ON memory_changes (changed_at DESC, id DESC);
      `)
    }
    if (currentVersion < 20) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_jobs (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
          source_id TEXT NOT NULL,
          source_query_json TEXT NOT NULL CHECK (json_valid(source_query_json)),
          collect_cron TEXT NOT NULL,
          report_cron TEXT NOT NULL,
          timezone TEXT NOT NULL,
          summary_instruction TEXT NOT NULL,
          model_id TEXT,
          status TEXT NOT NULL CHECK (status IN ('active', 'paused')),
          next_collect_at TEXT NOT NULL,
          next_report_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS scheduled_jobs_status_collect_idx
          ON scheduled_jobs (status, next_collect_at);
        CREATE TABLE IF NOT EXISTS scheduled_runs (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
          scheduled_for TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'missed')),
          observed_at TEXT,
          error TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          UNIQUE (job_id, scheduled_for)
        );
        CREATE INDEX IF NOT EXISTS scheduled_runs_job_time_idx
          ON scheduled_runs (job_id, scheduled_for DESC);
        CREATE TABLE IF NOT EXISTS scheduled_results (
          run_id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
          scheduled_for TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
          created_at TEXT NOT NULL,
          FOREIGN KEY (job_id, scheduled_for) REFERENCES scheduled_runs(job_id, scheduled_for)
            ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS scheduled_results_job_time_idx
          ON scheduled_results (job_id, scheduled_for, run_id);
        CREATE TABLE IF NOT EXISTS scheduled_reports (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
          scheduled_for TEXT NOT NULL,
          period_from TEXT NOT NULL,
          period_to TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
          run_count INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
          success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0),
          failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
          missed_count INTEGER NOT NULL DEFAULT 0 CHECK (missed_count >= 0),
          result_count INTEGER NOT NULL DEFAULT 0 CHECK (result_count >= 0),
          text TEXT,
          text_status TEXT NOT NULL CHECK (text_status IN ('pending', 'completed', 'failed')),
          error TEXT,
          created_at TEXT NOT NULL,
          finished_at TEXT,
          UNIQUE (job_id, scheduled_for)
        );
        CREATE INDEX IF NOT EXISTS scheduled_reports_job_time_idx
          ON scheduled_reports (job_id, scheduled_for DESC);
        CREATE TABLE IF NOT EXISTS scheduled_report_results (
          report_id TEXT NOT NULL REFERENCES scheduled_reports(id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES scheduled_results(run_id) ON DELETE CASCADE,
          PRIMARY KEY (report_id, run_id)
        );
        CREATE TABLE IF NOT EXISTS scheduler_lease (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          owner_id TEXT NOT NULL,
          acquired_at TEXT NOT NULL,
          renewed_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
      `)
    }
    if (currentVersion < 21) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('scheduled_jobs') WHERE name = 'session_id'").get()) {
        db.exec('ALTER TABLE scheduled_jobs ADD COLUMN session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL')
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS scheduled_jobs_session_idx
          ON scheduled_jobs (session_id);
        CREATE TABLE IF NOT EXISTS scheduled_report_deliveries (
          report_id TEXT PRIMARY KEY REFERENCES scheduled_reports(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          message_id TEXT UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')),
          created_at TEXT NOT NULL,
          delivered_at TEXT
        );
      `)
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_executions'").get()) db.exec(`
        UPDATE scheduled_jobs
        SET session_id = (
          SELECT turns.session_id
          FROM tool_executions
          JOIN turns ON turns.id = tool_executions.turn_id
          WHERE tool_executions.tool_name = 'create_scheduled_job'
            AND json_extract(CASE WHEN json_valid(tool_executions.output_json) THEN tool_executions.output_json ELSE '{}' END, '$.created') = 1
            AND json_extract(CASE WHEN json_valid(tool_executions.output_json) THEN tool_executions.output_json ELSE '{}' END, '$.job.id') = scheduled_jobs.id
          ORDER BY tool_executions.created_at DESC
          LIMIT 1
        )
        WHERE session_id IS NULL;
      `)
    }
    if (currentVersion < 22) {
      const columns = db.pragma('table_info(scheduled_report_deliveries)') as Array<{ name: string; notnull: number }>
      const names = new Set(columns.map(column => column.name))
      if (!names.has('status') || !names.has('created_at') || columns.some(column => ['message_id', 'delivered_at'].includes(column.name) && column.notnull === 1)) {
        db.exec(`
          CREATE TABLE scheduled_report_deliveries_v22 (
            report_id TEXT PRIMARY KEY REFERENCES scheduled_reports(id) ON DELETE CASCADE,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            message_id TEXT UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
            status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')),
            created_at TEXT NOT NULL,
            delivered_at TEXT
          );
        `)
        const status = names.has('status') ? 'status' : "'delivered'"
        const createdAt = names.has('created_at') ? 'created_at' : 'delivered_at'
        db.exec(`
          INSERT INTO scheduled_report_deliveries_v22
            (report_id, session_id, message_id, status, created_at, delivered_at)
          SELECT report_id, session_id, message_id, ${status}, ${createdAt}, delivered_at
          FROM scheduled_report_deliveries;
          DROP TABLE scheduled_report_deliveries;
          ALTER TABLE scheduled_report_deliveries_v22 RENAME TO scheduled_report_deliveries;
        `)
      }
    }
    if (currentVersion < 23) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'rag_mode'").get()) {
        db.exec("ALTER TABLE sessions ADD COLUMN rag_mode TEXT NOT NULL DEFAULT 'off' CHECK (rag_mode IN ('off', 'on'))")
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get()
        && !db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name = 'rag_context_json'").get()) {
        db.exec('ALTER TABLE turns ADD COLUMN rag_context_json TEXT CHECK (rag_context_json IS NULL OR json_valid(rag_context_json))')
      }
    }
    db.pragma(`user_version = ${CHAT_SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
