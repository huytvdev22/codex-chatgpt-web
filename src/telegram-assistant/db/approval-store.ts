import crypto from "node:crypto";
import type { SqliteDatabaseLike } from "./sqlite-adapter";

export type ApprovalStatus = "pending" | "awaiting_input" | "processing" | "resolved" | "expired";

export interface ApprovalRecord {
  approvalToken: string;
  rpcRequestId: string;
  method: string;
  threadKey: string;
  codexThreadId: string | null;
  turnId: string | null;
  chatId: string;
  topicId: number | null;
  messageId: number | null;
  promptMessageId: number | null;
  summaryHtml: string;
  payload: Record<string, unknown>;
  status: ApprovalStatus;
  decisionLabel: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawApprovalRow {
  approval_token: string;
  rpc_request_id: string;
  method: string;
  thread_key: string;
  codex_thread_id: string | null;
  turn_id: string | null;
  chat_id: string;
  topic_id: number | null;
  message_id: number | null;
  prompt_message_id: number | null;
  summary_html: string;
  payload_json: string;
  status: ApprovalStatus;
  decision_label: string | null;
  created_at: string;
  updated_at: string;
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapRow(row: RawApprovalRow | undefined): ApprovalRecord | null {
  if (!row) return null;
  return {
    approvalToken: row.approval_token,
    rpcRequestId: row.rpc_request_id,
    method: row.method,
    threadKey: row.thread_key,
    codexThreadId: row.codex_thread_id || null,
    turnId: row.turn_id || null,
    chatId: row.chat_id,
    topicId: row.topic_id === null || row.topic_id === undefined ? null : Number(row.topic_id),
    messageId: row.message_id === null || row.message_id === undefined ? null : Number(row.message_id),
    promptMessageId:
      row.prompt_message_id === null || row.prompt_message_id === undefined
        ? null
        : Number(row.prompt_message_id),
    summaryHtml: row.summary_html || "",
    payload: safeJsonParse(row.payload_json),
    status: row.status,
    decisionLabel: row.decision_label || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createApprovalToken(): string {
  return `apr_${crypto.randomBytes(6).toString("hex")}`;
}

export class ApprovalStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  create(input: {
    rpcRequestId: string | number;
    method: string;
    threadKey: string;
    codexThreadId?: string | null;
    turnId?: string | null;
    chatId: string;
    topicId?: number | null;
    summaryHtml?: string;
    payload?: Record<string, unknown>;
    status?: ApprovalStatus;
  }): ApprovalRecord {
    const token = createApprovalToken();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO approval_requests (
          approval_token, rpc_request_id, method, thread_key, codex_thread_id, turn_id,
          chat_id, topic_id, message_id, prompt_message_id, summary_html, payload_json,
          status, decision_label, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        token,
        JSON.stringify(input.rpcRequestId),
        input.method,
        input.threadKey,
        input.codexThreadId ?? null,
        input.turnId ?? null,
        String(input.chatId),
        input.topicId ?? null,
        input.summaryHtml ?? "",
        JSON.stringify(input.payload ?? {}),
        input.status ?? "pending",
        now,
        now,
      );

    return this.getByToken(token)!;
  }

  getByToken(approvalToken: string): ApprovalRecord | null {
    if (!approvalToken) return null;
    const row = this.db
      .prepare("SELECT * FROM approval_requests WHERE approval_token = ?")
      .get(approvalToken) as RawApprovalRow | undefined;
    return mapRow(row);
  }

  attachMessage(approvalToken: string, messageId: number, summaryHtml?: string): ApprovalRecord | null {
    const existing = this.getByToken(approvalToken);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE approval_requests SET message_id = ?, summary_html = ?, updated_at = ? WHERE approval_token = ?",
      )
      .run(messageId, summaryHtml ?? existing.summaryHtml, now, approvalToken);
    return this.getByToken(approvalToken);
  }

  setAwaitingInput(approvalToken: string, promptMessageId: number | null): ApprovalRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE approval_requests SET status = 'awaiting_input', prompt_message_id = ?, updated_at = ? WHERE approval_token = ?",
      )
      .run(promptMessageId, now, approvalToken);
    return this.getByToken(approvalToken);
  }

  findAwaitingByPrompt(chatId: string, promptMessageId: number): ApprovalRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM approval_requests
         WHERE chat_id = ? AND prompt_message_id = ? AND status = 'awaiting_input'
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(String(chatId), promptMessageId) as RawApprovalRow | undefined;
    return mapRow(row);
  }

  findLatestAwaitingByChat(chatId: string, topicId: number | null): ApprovalRecord | null {
    const row = topicId !== null
      ? (this.db
          .prepare(
            `SELECT * FROM approval_requests
             WHERE chat_id = ? AND topic_id = ? AND status = 'awaiting_input'
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(String(chatId), topicId) as RawApprovalRow | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM approval_requests
             WHERE chat_id = ? AND topic_id IS NULL AND status = 'awaiting_input'
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(String(chatId)) as RawApprovalRow | undefined);
    return mapRow(row);
  }

  claimForProcessing(
    approvalToken: string,
    allowedStatuses: ApprovalStatus[] = ["pending", "awaiting_input"],
  ): { claimed: boolean; record: ApprovalRecord | null } {
    const allowed = new Set(allowedStatuses);
    const tx = this.db.transaction(() => {
      const existing = this.getByToken(approvalToken);
      if (!existing) return { claimed: false, record: null };
      if (!allowed.has(existing.status)) return { claimed: false, record: existing };

      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE approval_requests SET status = 'processing', updated_at = ? WHERE approval_token = ?")
        .run(now, approvalToken);

      return { claimed: true, record: this.getByToken(approvalToken) };
    });

    return tx();
  }

  markResolved(
    approvalToken: string,
    decisionLabel: string,
    status: "resolved" | "expired" = "resolved",
  ): ApprovalRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE approval_requests SET status = ?, decision_label = ?, updated_at = ? WHERE approval_token = ?",
      )
      .run(status, decisionLabel, now, approvalToken);
    return this.getByToken(approvalToken);
  }

  expireAllPending(reason = "Phiên làm việc đã khởi động lại"): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'expired', decision_label = ?, updated_at = ?
         WHERE status IN ('pending', 'awaiting_input', 'processing')`,
      )
      .run(reason, now);
    return res.changes;
  }

  listPending(): ApprovalRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_requests
         WHERE status IN ('pending', 'awaiting_input', 'processing')
         ORDER BY created_at DESC`,
      )
      .all() as RawApprovalRow[];
    return rows.map((r) => mapRow(r)!);
  }
}
