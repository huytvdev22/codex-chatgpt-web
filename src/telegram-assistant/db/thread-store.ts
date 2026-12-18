import crypto from "node:crypto";
import type { SqliteDatabaseLike } from "./sqlite-adapter";

export type ReasoningEffortLevel = "low" | "medium" | "high";

export function normalizeReasoningEffort(raw: unknown): ReasoningEffortLevel | null {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "low" || val === "medium" || val === "high") {
    return val;
  }
  return null;
}

export interface ThreadRecord {
  threadKey: string;
  chatId: string;
  topicId: number | null;
  title: string;
  codexThreadId: string | null;
  threadToken: string;
  modelOverride: string | null;
  reasoningEffort: ReasoningEffortLevel | null;
  createdAt: string;
  updatedAt: string;
}

interface RawThreadRow {
  thread_key: string;
  chat_id: string;
  topic_id: number | null;
  title: string;
  codex_thread_id: string | null;
  thread_token: string;
  model_override: string | null;
  reasoning_effort: string | null;
  created_at: string;
  updated_at: string;
}

export function buildThreadKey(chatId: string, topicId: number | null): string {
  const cleanChat = String(chatId || "").trim();
  return topicId !== null && Number.isInteger(topicId)
    ? `${cleanChat}:topic:${topicId}`
    : `${cleanChat}:dm`;
}

function createThreadToken(): string {
  return `thd_${crypto.randomBytes(8).toString("hex")}`;
}

function mapRow(row: RawThreadRow | undefined): ThreadRecord | null {
  if (!row) return null;
  return {
    threadKey: row.thread_key,
    chatId: row.chat_id,
    topicId: row.topic_id === null || row.topic_id === undefined ? null : Number(row.topic_id),
    title: row.title || "",
    codexThreadId: row.codex_thread_id || null,
    threadToken: row.thread_token,
    modelOverride: row.model_override || null,
    reasoningEffort: normalizeReasoningEffort(row.reasoning_effort),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ThreadStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  getOrCreate(chatId: string, topicId: number | null, title = ""): ThreadRecord {
    const threadKey = buildThreadKey(chatId, topicId);
    const existing = this.getByKey(threadKey);
    if (existing) {
      if (title && title !== existing.title) {
        const now = new Date().toISOString();
        this.db
          .prepare("UPDATE threads SET title = ?, updated_at = ? WHERE thread_key = ?")
          .run(title, now, threadKey);
        return this.getByKey(threadKey)!;
      }
      return existing;
    }

    const now = new Date().toISOString();
    const token = createThreadToken();
    this.db
      .prepare(
        `INSERT INTO threads (
          thread_key, chat_id, topic_id, title, codex_thread_id, thread_token, model_override, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        threadKey,
        String(chatId),
        topicId !== null && Number.isInteger(topicId) ? topicId : null,
        title || (topicId ? `Topic #${topicId}` : "Trợ lý cá nhân"),
        token,
        now,
        now,
      );

    return this.getByKey(threadKey)!;
  }

  getByKey(threadKey: string): ThreadRecord | null {
    const row = this.db
      .prepare("SELECT * FROM threads WHERE thread_key = ?")
      .get(threadKey) as RawThreadRow | undefined;
    return mapRow(row);
  }

  getByToken(threadToken: string): ThreadRecord | null {
    if (!threadToken) return null;
    const row = this.db
      .prepare("SELECT * FROM threads WHERE thread_token = ?")
      .get(String(threadToken).trim()) as RawThreadRow | undefined;
    return mapRow(row);
  }

  setCodexThreadId(threadKey: string, codexThreadId: string | null): ThreadRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE threads SET codex_thread_id = ?, updated_at = ? WHERE thread_key = ?")
      .run(codexThreadId, now, threadKey);
    return this.getByKey(threadKey);
  }

  setModelOverride(threadKey: string, model: string | null): ThreadRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE threads SET model_override = ?, updated_at = ? WHERE thread_key = ?")
      .run(model ? model.trim() : null, now, threadKey);
    return this.getByKey(threadKey);
  }

  setReasoningEffort(threadKey: string, effort: ReasoningEffortLevel | null): ThreadRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE threads SET reasoning_effort = ?, updated_at = ? WHERE thread_key = ?")
      .run(effort ? normalizeReasoningEffort(effort) : null, now, threadKey);
    return this.getByKey(threadKey);
  }

  resetSession(threadKey: string): ThreadRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE threads SET codex_thread_id = NULL, updated_at = ? WHERE thread_key = ?")
      .run(now, threadKey);
    return this.getByKey(threadKey);
  }

  listAll(): ThreadRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM threads ORDER BY updated_at DESC")
      .all() as RawThreadRow[];
    return rows.map((r) => mapRow(r)!);
  }
}
