import type { SqliteDatabaseLike } from "./sqlite-adapter";

export interface AuditEntry {
  id: number;
  kind: string;
  threadKey: string | null;
  actor: string;
  summary: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

interface RawAuditRow {
  id: number;
  kind: string;
  thread_key: string | null;
  actor: string;
  summary: string;
  detail_json: string;
  created_at: string;
}

export class AuditStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  log(input: {
    kind: string;
    threadKey?: string | null;
    actor?: string;
    summary: string;
    detail?: Record<string, unknown>;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO audit_logs (kind, thread_key, actor, summary, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.kind,
        input.threadKey ?? null,
        input.actor ?? "system",
        input.summary,
        JSON.stringify(input.detail ?? {}),
        now,
      );
  }

  listRecent(limit = 100): AuditEntry[] {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = this.db
      .prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?")
      .all(safeLimit) as RawAuditRow[];

    return rows.map((row) => {
      let detail: Record<string, unknown> = {};
      try {
        detail = JSON.parse(row.detail_json || "{}");
      } catch {
        detail = {};
      }
      return {
        id: Number(row.id),
        kind: row.kind,
        threadKey: row.thread_key || null,
        actor: row.actor,
        summary: row.summary,
        detail,
        createdAt: row.created_at,
      };
    });
  }
}
