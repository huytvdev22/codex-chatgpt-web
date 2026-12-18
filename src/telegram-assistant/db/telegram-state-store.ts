import type { SqliteDatabaseLike } from "./sqlite-adapter";

const LAST_UPDATE_ID_KEY = "telegram_last_update_id";

export class TelegramStateStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  getValue(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM telegram_state WHERE state_key = ?")
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setValue(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO telegram_state (state_key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(state_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  getLastUpdateOffset(): number {
    const raw = this.getValue(LAST_UPDATE_ID_KEY);
    const parsed = Number(raw || 0);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  setLastUpdateOffset(nextOffset: number): void {
    if (!Number.isInteger(nextOffset) || nextOffset < 0) return;
    this.setValue(LAST_UPDATE_ID_KEY, String(nextOffset));
  }
}
