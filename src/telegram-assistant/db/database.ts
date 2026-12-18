import fs from "node:fs";
import path from "node:path";
import { openBunSqliteAdapter, type SqliteDatabaseLike } from "./sqlite-adapter";

interface Migration {
  version: number;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        thread_key TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        topic_id INTEGER,
        title TEXT NOT NULL DEFAULT '',
        codex_thread_id TEXT,
        thread_token TEXT NOT NULL UNIQUE,
        model_override TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_threads_token ON threads (thread_token);

      CREATE TABLE IF NOT EXISTS approval_requests (
        approval_token TEXT PRIMARY KEY,
        rpc_request_id TEXT NOT NULL,
        method TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        codex_thread_id TEXT,
        turn_id TEXT,
        chat_id TEXT NOT NULL,
        topic_id INTEGER,
        message_id INTEGER,
        prompt_message_id INTEGER,
        summary_html TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        decision_label TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approval_requests (status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_approvals_prompt ON approval_requests (chat_id, prompt_message_id, status);

      CREATE TABLE IF NOT EXISTS telegram_state (
        state_key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        thread_key TEXT,
        actor TEXT NOT NULL DEFAULT 'system',
        summary TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (id DESC);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE threads ADD COLUMN reasoning_effort TEXT;
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS turn_activity_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT NOT NULL UNIQUE,
        thread_key TEXT NOT NULL,
        model TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL,
        status TEXT NOT NULL,
        worked_ms INTEGER NOT NULL DEFAULT 0,
        approval_wait_ms INTEGER NOT NULL DEFAULT 0,
        activities_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turn_logs_thread ON turn_activity_logs (thread_key, id DESC);
    `,
  },
];

export class AssistantDatabase {
  public readonly db: SqliteDatabaseLike;

  constructor(databasePath: string) {
    const dir = path.dirname(databasePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    this.db = openBunSqliteAdapter(databasePath);
    if (fs.existsSync(databasePath)) {
      try {
        fs.chmodSync(databasePath, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod.
      }
    }

    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("foreign_keys = ON");

    this.runMigrations();
  }

  private runMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = this.db
      .prepare("SELECT version FROM schema_migrations")
      .all() as Array<{ version: number }>;
    const applied = new Set(appliedRows.map((r) => Number(r.version)));

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      const runTx = this.db.transaction(() => {
        this.db.exec(migration.sql);
        this.db
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
      });
      runTx();
    }
  }

  close(): void {
    this.db.close();
  }
}
