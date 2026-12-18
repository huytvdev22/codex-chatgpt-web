import type { TurnActivityItem } from "../codex/turn-activity";
import type { SqliteDatabaseLike } from "./sqlite-adapter";

export interface TurnLogRecord {
  id: number;
  turnId: string;
  threadKey: string;
  model: string;
  reasoningEffort: string;
  status: string;
  workedMs: number;
  approvalWaitMs: number;
  activities: TurnActivityItem[];
  createdAt: string;
}

interface RawTurnLogRow {
  id: number;
  turn_id: string;
  thread_key: string;
  model: string;
  reasoning_effort: string;
  status: string;
  worked_ms: number;
  approval_wait_ms: number;
  activities_json: string;
  created_at: string;
}

const MAX_RETAINED_LOGS = 500;

export class TurnLogStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  save(input: {
    turnId: string;
    threadKey: string;
    model: string;
    reasoningEffort: string;
    status: string;
    workedMs: number;
    approvalWaitMs: number;
    activities: TurnActivityItem[];
  }): TurnLogRecord {
    const now = new Date().toISOString();
    const activitiesJson = JSON.stringify(input.activities ?? []);

    this.db
      .prepare(
        `INSERT INTO turn_activity_logs (
           turn_id, thread_key, model, reasoning_effort, status,
           worked_ms, approval_wait_ms, activities_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET
           model = excluded.model,
           reasoning_effort = excluded.reasoning_effort,
           status = excluded.status,
           worked_ms = excluded.worked_ms,
           approval_wait_ms = excluded.approval_wait_ms,
           activities_json = excluded.activities_json`,
      )
      .run(
        input.turnId,
        input.threadKey,
        input.model,
        input.reasoningEffort,
        input.status,
        Math.max(0, Math.round(input.workedMs)),
        Math.max(0, Math.round(input.approvalWaitMs)),
        activitiesJson,
        now,
      );

    this.db
      .prepare(
        `DELETE FROM turn_activity_logs
         WHERE id NOT IN (SELECT id FROM turn_activity_logs ORDER BY id DESC LIMIT ?)`,
      )
      .run(MAX_RETAINED_LOGS);

    const row = this.db
      .prepare("SELECT * FROM turn_activity_logs WHERE turn_id = ?")
      .get(input.turnId) as RawTurnLogRow;
    return this.mapRow(row);
  }

  getById(id: number): TurnLogRecord | null {
    const row = this.db
      .prepare("SELECT * FROM turn_activity_logs WHERE id = ?")
      .get(Number(id)) as RawTurnLogRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  getByTurnId(turnId: string): TurnLogRecord | null {
    const row = this.db
      .prepare("SELECT * FROM turn_activity_logs WHERE turn_id = ?")
      .get(turnId) as RawTurnLogRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  private mapRow(row: RawTurnLogRow): TurnLogRecord {
    let activities: TurnActivityItem[] = [];
    try {
      const parsed = JSON.parse(row.activities_json || "[]");
      if (Array.isArray(parsed)) {
        activities = parsed as TurnActivityItem[];
      }
    } catch {
      activities = [];
    }
    return {
      id: Number(row.id),
      turnId: row.turn_id,
      threadKey: row.thread_key,
      model: row.model,
      reasoningEffort: row.reasoning_effort,
      status: row.status,
      workedMs: Number(row.worked_ms || 0),
      approvalWaitMs: Number(row.approval_wait_ms || 0),
      activities,
      createdAt: row.created_at,
    };
  }
}
