import type {
  CodexAppServerClient,
  IncomingServerRequest,
  JsonRpcId,
} from "../codex/codex-app-server-client.js";
import type { ApprovalRecord, ApprovalStore } from "../db/approval-store.js";
import type { AuditStore } from "../db/audit-store.js";
import type { ThreadRecord } from "../db/thread-store.js";
import { escapeTelegramHtml, type TelegramApiClient } from "./telegram-api-client.js";

function parseRpcId(raw: string): JsonRpcId {
  try {
    return JSON.parse(raw) as JsonRpcId;
  } catch {
    return raw;
  }
}

export class ApprovalPresenter {
  private onMessageSent: ((chatId: string, topicId: number | null) => void) | null = null;

  constructor(
    private readonly apiClient: TelegramApiClient,
    private readonly approvalStore: ApprovalStore,
    private readonly codexClient: CodexAppServerClient,
    private readonly auditStore: AuditStore,
  ) {}

  setOnMessageSent(hook: (chatId: string, topicId: number | null) => void): void {
    this.onMessageSent = hook;
  }

  async handleServerRequest(
    botToken: string,
    fallbackChatId: string,
    req: IncomingServerRequest,
    thread: ThreadRecord | null,
  ): Promise<void> {
    const chatId = thread?.chatId || fallbackChatId;
    const topicId = thread?.topicId ?? null;
    const threadKey = thread?.threadKey || `${chatId}:dm`;
    const params = req.params;

    const record = this.approvalStore.create({
      rpcRequestId: req.id,
      method: req.method,
      threadKey,
      codexThreadId: typeof params.threadId === "string" ? params.threadId : null,
      turnId: typeof params.turnId === "string" ? params.turnId : null,
      chatId,
      topicId,
      payload: params,
      status: "pending",
    });

    const { textHtml, replyMarkup } = this.renderCard(record);
    const sendRes = await this.apiClient.sendMessage({
      botToken,
      chatId,
      topicId,
      textHtml,
      replyMarkup,
    });

    if (sendRes.ok && sendRes.result?.message_id) {
      this.approvalStore.attachMessage(
        record.approvalToken,
        sendRes.result.message_id,
        textHtml,
      );
      this.onMessageSent?.(chatId, topicId);
    }
  }

  private renderCard(record: ApprovalRecord): { textHtml: string; replyMarkup: unknown } {
    const p = record.payload;
    const token = record.approvalToken;

    if (
      record.method === "item/commandExecution/requestApproval" ||
      record.method === "execCommandApproval"
    ) {
      const command = String(p.command || "(lệnh shell)");
      const cwd = String(p.cwd || "");
      const reason = String(p.reason || "").trim();
      const lines = [
        "🛡️ <b>Yêu cầu duyệt chạy lệnh</b>",
        ...(reason ? [`📝 <i>${escapeTelegramHtml(reason)}</i>`] : []),
        ...(cwd ? [`📁 <code>${escapeTelegramHtml(cwd)}</code>`] : []),
        `<pre>${escapeTelegramHtml(command.slice(0, 1200))}</pre>`,
      ];
      return {
        textHtml: lines.join("\n"),
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "✅ Cho phép", callback_data: `ap:ok:${token}` },
              { text: "✅ Cả phiên", callback_data: `ap:ses:${token}` },
            ],
            [{ text: "❌ Từ chối", callback_data: `ap:no:${token}` }],
          ],
        },
      };
    }

    if (
      record.method === "item/fileChange/requestApproval" ||
      record.method === "applyPatchApproval"
    ) {
      const reason = String(p.reason || "Trợ lý muốn ghi/sửa tệp ngoài vùng tự do.").trim();
      const grantRoot = String(p.grantRoot || "").trim();
      const lines = [
        "📝 <b>Yêu cầu duyệt sửa/ghi tệp</b>",
        `ℹ️ ${escapeTelegramHtml(reason)}`,
        ...(grantRoot ? [`📁 Thư mục: <code>${escapeTelegramHtml(grantRoot)}</code>`] : []),
      ];
      return {
        textHtml: lines.join("\n"),
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "✅ Cho phép", callback_data: `ap:ok:${token}` },
              { text: "✅ Cả phiên", callback_data: `ap:ses:${token}` },
            ],
            [{ text: "❌ Từ chối", callback_data: `ap:no:${token}` }],
          ],
        },
      };
    }

    if (record.method === "item/permissions/requestApproval") {
      const reason = String(p.reason || "Trợ lý xin cấp thêm quyền hệ thống/mạng/tệp.").trim();
      const cwd = String(p.cwd || "").trim();
      const lines = [
        "🔐 <b>Yêu cầu cấp quyền mở rộng</b>",
        `ℹ️ ${escapeTelegramHtml(reason)}`,
        ...(cwd ? [`📁 <code>${escapeTelegramHtml(cwd)}</code>`] : []),
      ];
      return {
        textHtml: lines.join("\n"),
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "✅ Cấp lượt này", callback_data: `ap:ok:${token}` },
              { text: "✅ Cấp cả phiên", callback_data: `ap:ses:${token}` },
            ],
            [{ text: "❌ Từ chối", callback_data: `ap:no:${token}` }],
          ],
        },
      };
    }

    if (record.method === "mcpServer/elicitation/request") {
      const serverName = String(p.serverName || "MCP");
      const message = String(p.message || "MCP Server yêu cầu xác nhận.");
      const url = typeof p.url === "string" ? p.url : "";
      const lines = [
        `🔌 <b>Xác nhận từ MCP (${escapeTelegramHtml(serverName)})</b>`,
        escapeTelegramHtml(message.slice(0, 1200)),
        ...(url ? [`🔗 ${escapeTelegramHtml(url)}`] : []),
      ];
      return {
        textHtml: lines.join("\n"),
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "✅ Đồng ý", callback_data: `ap:ok:${token}` },
              { text: "❌ Từ chối", callback_data: `ap:no:${token}` },
            ],
          ],
        },
      };
    }

    if (record.method === "item/tool/requestUserInput") {
      const questions = Array.isArray(p.questions)
        ? (p.questions as Array<{
            id?: string;
            header?: string;
            question?: string;
            options?: Array<{ label?: string; description?: string }>;
          }>)
        : [];
      const firstQ = questions[0];
      const qText = firstQ?.question || "Trợ lý cần bạn làm rõ thêm thông tin.";
      const lines = [
        "❓ <b>Trợ lý cần bạn xác nhận</b>",
        ...(firstQ?.header ? [`<b>${escapeTelegramHtml(firstQ.header)}</b>`] : []),
        escapeTelegramHtml(qText.slice(0, 1500)),
      ];

      const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
      if (questions.length === 1 && Array.isArray(firstQ?.options) && firstQ.options.length > 0) {
        firstQ.options.slice(0, 4).forEach((opt, idx) => {
          keyboard.push([
            {
              text: String(opt.label || `Chọn ${idx + 1}`).slice(0, 48),
              callback_data: `ui:${idx}:${token}`,
            },
          ]);
        });
      }
      keyboard.push([{ text: "✏️ Nhập câu trả lời", callback_data: `ui:ask:${token}` }]);

      return {
        textHtml: lines.join("\n"),
        replyMarkup: { inline_keyboard: keyboard },
      };
    }

    return {
      textHtml: `⚠️ <b>Yêu cầu xác nhận (${escapeTelegramHtml(record.method)})</b>`,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "✅ Đồng ý", callback_data: `ap:ok:${token}` },
            { text: "❌ Từ chối", callback_data: `ap:no:${token}` },
          ],
        ],
      },
    };
  }

  async handleCallback(
    botToken: string,
    callbackQueryId: string,
    prefix: string,
    action: string,
    token: string,
  ): Promise<boolean> {
    if (prefix !== "ap" && prefix !== "ui") return false;

    const record = this.approvalStore.getByToken(token);
    if (!record) {
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId,
        text: "Yêu cầu duyệt không tồn tại hoặc đã hết hạn.",
      });
      return true;
    }

    if (record.status === "resolved" || record.status === "expired") {
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId,
        text: record.decisionLabel || "Yêu cầu này đã được xử lý rồi.",
      });
      await this.updateMessageResolved(botToken, record, record.decisionLabel || "ℹ️ Đã xử lý");
      return true;
    }

    if (prefix === "ui" && action === "ask") {
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId,
        text: "Hãy nhập câu trả lời vào tin nhắn tiếp theo.",
      });
      const promptRes = await this.apiClient.sendMessage({
        botToken,
        chatId: record.chatId,
        topicId: record.topicId,
        textHtml: "✏️ <b>Trả lời tin nhắn này để gửi cho trợ lý:</b>",
        replyToMessageId: record.messageId,
        replyMarkup: {
          force_reply: true,
          selective: true,
          input_field_placeholder: "Nhập câu trả lời...",
        },
      });
      this.approvalStore.setAwaitingInput(
        record.approvalToken,
        promptRes.ok ? (promptRes.result?.message_id ?? null) : null,
      );
      if (promptRes.ok) {
        this.onMessageSent?.(record.chatId, record.topicId);
      }
      return true;
    }

    const claim = this.approvalStore.claimForProcessing(token);
    if (!claim.claimed || !claim.record) {
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId,
        text: "Đang xử lý...",
      });
      return true;
    }

    const claimed = claim.record;
    const rpcId = parseRpcId(claimed.rpcRequestId);

    if (prefix === "ui") {
      const idx = Number(action);
      const questions = Array.isArray(claimed.payload.questions)
        ? (claimed.payload.questions as Array<{
            id?: string;
            options?: Array<{ label?: string }>;
          }>)
        : [];
      const q = questions[0];
      const chosen = q?.options?.[idx]?.label || `Lựa chọn ${idx + 1}`;
      const answers = q?.id ? { [q.id]: { answers: [chosen] } } : {};

      this.codexClient.respondToServerRequest(rpcId, { answers });
      const label = `✅ Đã chọn: "${chosen}"`;
      this.approvalStore.markResolved(token, label);
      this.auditStore.log({
        kind: "approval.user_input",
        threadKey: claimed.threadKey,
        actor: "telegram-user",
        summary: label,
      });
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId, text: label });
      await this.updateMessageResolved(botToken, claimed, label);
      return true;
    }

    const isApprove = action === "ok" || action === "ses";
    const isSession = action === "ses";
    const label = isApprove
      ? isSession
        ? "✅ Đã cho phép cả phiên"
        : "✅ Đã cho phép"
      : "❌ Đã từ chối";

    if (
      claimed.method === "item/commandExecution/requestApproval" ||
      claimed.method === "item/fileChange/requestApproval"
    ) {
      this.codexClient.respondToServerRequest(rpcId, {
        decision: isApprove ? (isSession ? "acceptForSession" : "accept") : "decline",
      });
    } else if (
      claimed.method === "execCommandApproval" ||
      claimed.method === "applyPatchApproval"
    ) {
      this.codexClient.respondToServerRequest(rpcId, {
        decision: isApprove ? (isSession ? "approved_for_session" : "approved") : "denied",
      });
    } else if (claimed.method === "item/permissions/requestApproval") {
      const requestedPerms = claimed.payload.permissions ?? {};
      this.codexClient.respondToServerRequest(rpcId, {
        permissions: isApprove ? requestedPerms : {},
        scope: isSession ? "session" : "turn",
      });
    } else if (claimed.method === "mcpServer/elicitation/request") {
      this.codexClient.respondToServerRequest(rpcId, {
        action: isApprove ? "accept" : "decline",
        content: null,
      });
    } else {
      this.codexClient.respondErrorToServerRequest(rpcId, "Người dùng đã hủy hoặc không hỗ trợ.");
    }

    this.approvalStore.markResolved(token, label);
    this.auditStore.log({
      kind: isApprove ? "approval.accepted" : "approval.declined",
      threadKey: claimed.threadKey,
      actor: "telegram-user",
      summary: `${claimed.method} -> ${label}`,
      detail: claimed.payload,
    });

    await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId, text: label });
    await this.updateMessageResolved(botToken, claimed, label);
    return true;
  }

  async tryHandleAwaitingTextInput(
    botToken: string,
    chatId: string,
    topicId: number | null,
    replyToMessageId: number | null,
    text: string,
  ): Promise<boolean> {
    const waiting =
      (replyToMessageId !== null
        ? this.approvalStore.findAwaitingByPrompt(chatId, replyToMessageId)
        : null) || this.approvalStore.findLatestAwaitingByChat(chatId, topicId);

    if (!waiting) return false;

    const claim = this.approvalStore.claimForProcessing(waiting.approvalToken, ["awaiting_input"]);
    if (!claim.claimed || !claim.record) return false;

    const claimed = claim.record;
    const rpcId = parseRpcId(claimed.rpcRequestId);
    const questions = Array.isArray(claimed.payload.questions)
      ? (claimed.payload.questions as Array<{ id?: string }>)
      : [];
    const answers: Record<string, { answers: string[] }> = {};
    for (const q of questions) {
      if (q?.id) {
        answers[q.id] = { answers: [text] };
      }
    }

    this.codexClient.respondToServerRequest(rpcId, { answers });
    const label = `✅ Đã trả lời: "${text.slice(0, 80)}${text.length > 80 ? "..." : ""}"`;
    this.approvalStore.markResolved(claimed.approvalToken, label);
    await this.updateMessageResolved(botToken, claimed, label);
    return true;
  }

  private async updateMessageResolved(
    botToken: string,
    record: ApprovalRecord,
    label: string,
  ): Promise<void> {
    if (record.promptMessageId) {
      await this.apiClient
        .deleteMessage({
          botToken,
          chatId: record.chatId,
          messageId: record.promptMessageId,
        })
        .catch(() => {});
    }

    if (!record.messageId) return;
    const delRes = await this.apiClient.deleteMessage({
      botToken,
      chatId: record.chatId,
      messageId: record.messageId,
    });
    if (delRes.ok) return;

    await this.apiClient.editMessageText({
      botToken,
      chatId: record.chatId,
      messageId: record.messageId,
      textHtml: `<b>${escapeTelegramHtml(label)}</b>`,
      replyMarkup: { inline_keyboard: [] },
    });
  }
}
