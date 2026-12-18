import type { SqliteDatabaseLike } from "./sqlite-adapter";
import { TelegramStateStore } from "./telegram-state-store";

export type ApprovalMode = "ask" | "auto" | "full";

export const DEFAULT_APPROVAL_MODE: ApprovalMode = "ask";
export const APPROVAL_MODES: readonly ApprovalMode[] = ["ask", "auto", "full"] as const;

const DEFAULT_MODE_KEY = "approval_mode:default";
const SCOPE_MODE_PREFIX = "approval_mode:scope:";

export function buildApprovalUserScopeKey(userId: string): string {
  return `tg_user:${String(userId || "").trim()}`;
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === "ask" || value === "auto" || value === "full";
}

export function parseApprovalMode(value: unknown): ApprovalMode {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (isApprovalMode(normalized)) {
      return normalized;
    }
  }
  return DEFAULT_APPROVAL_MODE;
}

function normalizeScopeKey(scopeKey?: string): string | null {
  if (typeof scopeKey !== "string") return null;
  const trimmed = scopeKey.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildStateKey(scopeKey?: string): string {
  const normalized = normalizeScopeKey(scopeKey);
  return normalized ? `${SCOPE_MODE_PREFIX}${normalized}` : DEFAULT_MODE_KEY;
}

export interface ScopedApprovalMode {
  scopeKey: string;
  mode: ApprovalMode;
  updatedAt: string;
}

export class ApprovalModeStore {
  private readonly stateStore: TelegramStateStore;

  constructor(private readonly db: SqliteDatabaseLike) {
    this.stateStore = new TelegramStateStore(db);
  }

  getMode(scopeKey?: string): ApprovalMode {
    if (scopeKey !== undefined) {
      const normalizedScope = normalizeScopeKey(scopeKey);
      if (!normalizedScope) {
        return DEFAULT_APPROVAL_MODE;
      }
      const scopedRaw = this.stateStore.getValue(buildStateKey(normalizedScope));
      if (scopedRaw !== null) {
        return parseApprovalMode(scopedRaw);
      }
      return DEFAULT_APPROVAL_MODE;
    }

    const defaultRaw = this.stateStore.getValue(DEFAULT_MODE_KEY);
    return parseApprovalMode(defaultRaw);
  }

  getScopedMode(scopeKey: string): ApprovalMode | null {
    const normalizedScope = normalizeScopeKey(scopeKey);
    if (!normalizedScope) return null;
    const raw = this.stateStore.getValue(buildStateKey(normalizedScope));
    if (raw === null) return null;
    return parseApprovalMode(raw);
  }

  setMode(mode: ApprovalMode, scopeKey?: string): ApprovalMode {
    if (!isApprovalMode(mode)) {
      throw new Error(`Chế độ duyệt không hợp lệ: ${String(mode)}. Chỉ hỗ trợ: ask, auto, full.`);
    }
    if (scopeKey !== undefined && !normalizeScopeKey(scopeKey)) {
      throw new Error("Scope key không hợp lệ.");
    }
    this.stateStore.setValue(buildStateKey(scopeKey), mode);
    return mode;
  }

  resetMode(scopeKey?: string): boolean {
    if (scopeKey !== undefined && !normalizeScopeKey(scopeKey)) {
      return false;
    }
    const res = this.db
      .prepare("DELETE FROM telegram_state WHERE state_key = ?")
      .run(buildStateKey(scopeKey));
    return res.changes > 0;
  }

  listScopedModes(): ScopedApprovalMode[] {
    const rows = this.db
      .prepare(
        `SELECT state_key, value, updated_at
         FROM telegram_state
         WHERE state_key LIKE ?
         ORDER BY state_key ASC`,
      )
      .all(`${SCOPE_MODE_PREFIX}%`) as Array<{
      state_key: string;
      value: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      scopeKey: row.state_key.slice(SCOPE_MODE_PREFIX.length),
      mode: parseApprovalMode(row.value),
      updatedAt: row.updated_at,
    }));
  }
}
