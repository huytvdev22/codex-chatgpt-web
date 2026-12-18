import crypto from "node:crypto";
import { convertMarkdownToTelegramV2 as convertMarkdownToTelegramV2Helper } from "./markdown-v2";
import type { v2 } from "../codex/protocol/index.js";
import type { TurnQueueManager, TurnSkillInput } from "../codex/turn-queue-manager.js";
import { inferProviderFromSlug, type CodexHomeSynchronizer } from "../config/codex-home-sync.js";
import type { SettingsStore } from "../config/settings-store.js";
import {
  buildApprovalUserScopeKey,
  isApprovalMode,
  type ApprovalMode,
  type ApprovalModeStore,
} from "../db/approval-mode-store.js";
import type { AuditStore } from "../db/audit-store.js";
import type { TelegramStateStore } from "../db/telegram-state-store.js";
import type { TurnLogRecord, TurnLogStore } from "../db/turn-log-store.js";
import {
  buildThreadKey,
  normalizeReasoningEffort,
  type ReasoningEffortLevel,
  type ThreadStore,
} from "../db/thread-store.js";
import type { GatewayHealthWatcher, GatewayLimitEntry } from "../gateway/gateway-health-watcher.js";
import type { MemoryLoader } from "../memory/memory-loader.js";
import type { ApprovalPresenter } from "./approval-presenter.js";
import type { InboxDownloader } from "./inbox-downloader.js";
import {
  buildLimitsReplyMarkup,
  formatLimitsDashboard,
  parseLimitsFilter,
  type LimitsFilter,
} from "./limits-formatter.js";
import {
  escapeTelegramHtml,
  sanitizeToken,
  type TelegramApiClient,
  type TelegramApiResult,
  type TelegramBotCommandScope,
} from "./telegram-api-client.js";
import {
  buildTurnReplyMarkup,
  formatLiveProgressHtml,
  formatTurnFooterHtml,
  formatTurnFooterMarkdown,
  formatTurnFooterPlain,
  renderTurnErrorCardHtml,
  renderTurnLogCardHtml,
  type TurnFooterMeta,
} from "./turn-activity-presenter.js";

const BACKOFF_MS = [2000, 5000, 15000, 30000];
const RICH_MESSAGE_MAX_CHARS = 28000;
const LONG_MESSAGE_THRESHOLD = 3500;
const STREAM_PREVIEW_MAX_CHARS = 3500;
const SKILL_SELECTION_TTL_MS = 10 * 60 * 1000;
const LIMITS_SNAPSHOT_TTL_MS = 60 * 1000;
const LIMITS_SNAPSHOT_MAX_ENTRIES = 50;
const REPLY_TEXT_MAX_CHARS = 2000;
const TELEGRAM_CALLBACK_MAX_BYTES = 64;
const APPROVAL_MENU_TTL_MS = 15 * 60 * 1000;
const APPROVAL_FULL_CONFIRM_TTL_MS = 5 * 60 * 1000;
const APPROVAL_SESSION_MAX_ENTRIES = 100;
const MCP_PROPOSAL_TTL_MS = 10 * 60 * 1000;
const MCP_PROPOSAL_MAX_ENTRIES = 50;
const DEFAULT_COMMAND_RETRY_DELAYS_MS = [1000, 2000];

const TELEGRAM_BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "menu", description: "Mở bảng nút bấm chọn nhanh lệnh" },
  { command: "status", description: "Xem trạng thái trợ lý & lượt chạy" },
  { command: "thinking", description: "Chọn mức độ thinking (low/medium/high)" },
  { command: "skills", description: "Xem & gắn skill cho tin kế tiếp" },
  { command: "mcp", description: "Trạng thái các MCP server" },
  { command: "memory", description: "Xem bộ nhớ trợ lý" },
  { command: "remember", description: "Ghi nhớ nhanh vào notes.md" },
  { command: "limits", description: "Xem quota tài khoản AI Web" },
  { command: "model", description: "Đổi model AI cho luồng hiện tại" },
  { command: "approval", description: "Chọn chế độ duyệt thao tác (ask/auto/full)" },
  { command: "new", description: "Bắt đầu cuộc hội thoại mới" },
  { command: "threads", description: "Danh sách các luồng/Topic" },
  { command: "stop", description: "Dừng lượt xử lý đang chạy" },
  { command: "help", description: "Hướng dẫn sử dụng" },
];

type MemoryTab = "notes" | "profile" | "preferences";
type InlineButton = { text: string; callback_data: string };
type InlineKeyboardMarkup = { inline_keyboard: InlineButton[][] };

const MENU_BACK_BUTTON: InlineButton = {
  text: "◀️ Quay lại Menu",
  callback_data: "cmd:menu",
};

function buildCommandMenuMarkup(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "📊 Trạng thái", callback_data: "cmd:status" },
        { text: "📈 Quota", callback_data: "cmd:limits" },
        { text: "🧵 Luồng", callback_data: "cmd:threads" },
      ],
      [
        { text: "🧠 Đổi Model", callback_data: "cmd:model" },
        { text: "💭 Thinking", callback_data: "cmd:thinking" },
        { text: "🧩 Skills", callback_data: "cmd:skills" },
      ],
      [
        { text: "🔌 MCP", callback_data: "cmd:mcp" },
        { text: "📝 Bộ nhớ", callback_data: "cmd:memory" },
        { text: "📌 Ghi nhớ", callback_data: "cmd:remember" },
      ],
      [
        { text: "🆕 Phiên mới", callback_data: "cmd:new" },
        { text: "⏹ Dừng lượt", callback_data: "cmd:stop" },
        { text: "🛡️ Duyệt lệnh", callback_data: "cmd:approval" },
      ],
      [
        { text: "❓ Trợ giúp", callback_data: "cmd:help" },
        { text: "📌 Ghim Menu lên đầu", callback_data: "cmd:pin" },
      ],
    ],
  };
}

function buildWelcomeHelpHtml(): string {
  return [
    "🤖 <b>Codex Personal Assistant đã sẵn sàng</b>",
    "Bạn có thể nhắn yêu cầu bất kỳ, gửi ảnh/tài liệu, hoặc reply vào tin nhắn cũ để tiếp tục ngữ cảnh.",
    "",
    "<b>Lệnh nhanh:</b>",
    "• /menu — Mở bảng nút bấm chọn nhanh lệnh",
    "• /status — Xem trạng thái & lượt đang chạy",
    "• /thinking — Chọn mức độ thinking (low/medium/high)",
    "• /skills — Xem & gắn skill cho tin nhắn kế tiếp (hoặc gõ <code>$tên-skill</code>)",
    "• /mcp — Trạng thái các MCP server",
    "• /memory — Xem bộ nhớ trợ lý (notes, profile, preferences)",
    "• /remember &lt;nội dung&gt; — Ghi nhớ nhanh vào notes.md",
    "• /limits — Xem quota tài khoản AI Web",
    "• /model — Chọn model AI cho luồng này",
    "• /approval (hoặc /approve) — Chọn chế độ duyệt thao tác (Ask / Approve for me / Full access)",
    "• /new — Tạo phiên hội thoại mới",
    "• /threads — Xem danh sách luồng/Topic",
    "• /stop — Dừng lượt đang chạy",
  ].join("\n");
}

function extractChatContext(msg: Record<string, unknown> | undefined): {
  chatId: string;
  topicId: number | null;
  messageId: number | null;
} {
  const chat = msg?.chat as { id?: number } | undefined;
  const chatId = chat?.id !== undefined && chat?.id !== null ? String(chat.id) : "";
  const topicId =
    msg?.is_topic_message && Number.isInteger(msg.message_thread_id)
      ? Number(msg.message_thread_id)
      : null;
  const rawMessageId = Number(msg?.message_id || 0);
  const messageId = Number.isInteger(rawMessageId) && rawMessageId > 0 ? rawMessageId : null;
  return { chatId, topicId, messageId };
}

function convertMarkdownToTelegramV2(markdown: string): string | null {
  return convertMarkdownToTelegramV2Helper(markdown);
}

function truncateText(text: string, maxChars: number): string {
  const clean = String(text || "").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 3)}...`;
}

function sortEnabledSkills(skills: v2.SkillMetadata[]): v2.SkillMetadata[] {
  const rank = (scope: v2.SkillScope): number => {
    if (scope === "user") return 0;
    if (scope === "system") return 2;
    return 1;
  };
  return skills
    .filter((s) => s.enabled)
    .slice()
    .sort((a, b) => {
      const diff = rank(a.scope) - rank(b.scope);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });
}

function buildSkillCallbackData(skillName: string, index: number): string {
  const direct = `sk:${skillName}`;
  if (Buffer.byteLength(direct, "utf8") <= TELEGRAM_CALLBACK_MAX_BYTES) {
    return direct;
  }
  return `sk:#${index}`;
}

function extractSkillMentions(text: string): string[] {
  const matches: string[] = [];
  const regex = /(?:^|\s)\$([A-Za-z0-9][A-Za-z0-9._-]*)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    matches.push(match[1]);
  }
  return matches;
}

function renderMemoryMessage(tab: MemoryTab, content: string): { textHtml: string; replyMarkup: unknown } {
  const titles: Record<MemoryTab, string> = {
    notes: "📝 <b>notes.md</b> (Ghi chú dài hạn)",
    profile: "👤 <b>profile.md</b> (Hồ sơ người dùng)",
    preferences: "⚙️ <b>preferences.md</b> (Quy tắc làm việc)",
  };
  const body = truncateText(content || "(Trống)", 3500);
  const buttons: Array<{ text: string; callback_data: string }> = [];
  if (tab !== "notes") buttons.push({ text: "📝 Xem notes.md", callback_data: "mem:notes" });
  if (tab !== "profile") buttons.push({ text: "👤 Xem profile.md", callback_data: "mem:profile" });
  if (tab !== "preferences") buttons.push({ text: "⚙️ Xem preferences.md", callback_data: "mem:preferences" });

  return {
    textHtml: `${titles[tab]}\n<pre>${escapeTelegramHtml(body)}</pre>`,
    replyMarkup: {
      inline_keyboard: [buttons, [MENU_BACK_BUTTON]],
    },
  };
}

function formatApprovalModeLabel(mode: ApprovalMode): string {
  if (mode === "auto") return "Approve for me";
  if (mode === "full") return "Full access";
  return "Ask for approval";
}

function parseSlashCommand(rawText: string): { command: string; mention: string | null } {
  const head = String(rawText || "").trim().split(/\s+/)[0] || "";
  if (!head.startsWith("/")) {
    return { command: "", mention: null };
  }
  const atIndex = head.indexOf("@");
  if (atIndex === -1) {
    return { command: head.toLowerCase(), mention: null };
  }
  const command = head.slice(0, atIndex).toLowerCase();
  const mention = head.slice(atIndex + 1).trim().replace(/^@+/, "").toLowerCase() || null;
  return { command, mention };
}

function isRetryableTelegramSetupError(res: TelegramApiResult<unknown>): boolean {
  if (res.aborted) return false;
  const code = res.errorCode ?? res.statusCode;
  if (code === undefined) return true;
  if (code === 429) return true;
  return code >= 500;
}

function renderApprovalModeView(params: {
  userId: string;
  currentMode: ApprovalMode;
  sessionToken: string;
}): { textHtml: string; replyMarkup: InlineKeyboardMarkup } {
  const { userId, currentMode, sessionToken } = params;
  const currentLabel = formatApprovalModeLabel(currentMode);
  const textHtml = [
    "🛡️ <b>Chế độ duyệt (/approval · /approve)</b>",
    `Hiện tại: <b>${escapeTelegramHtml(currentLabel)}</b> (<code>${escapeTelegramHtml(currentMode)}</code>) · User: <code>${escapeTelegramHtml(userId)}</code>`,
    "",
    "• <b>Ask for approval</b> (<code>ask</code>): Giữ sandbox, luôn hỏi duyệt trên Telegram.",
    "• <b>Approve for me</b> (<code>auto</code>): Giữ sandbox, tự duyệt quy tắc/skill &amp; đọc/ghi trong workspace; vẫn hỏi khi vượt sandbox/mở mạng.",
    "• <b>Full access</b> (<code>full</code>): Mở toàn quyền như Codex Desktop (<code>danger-full-access</code>, mở mạng, chạy lệnh/sửa tệp không hỏi duyệt; cần xác nhận riêng).",
    "",
    "🔒 <i>Chế độ <code>ask</code>/<code>auto</code> luôn giữ sandbox &amp; hard-deny (PathPolicy); khi bật <code>Full access</code>, quyền mạng và lệnh thực thi được mở hoàn toàn.</i>",
  ].join("\n");

  const replyMarkup: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: `${currentMode === "ask" ? "✓ " : ""}🛡️ Ask for approval`,
          callback_data: `apr:s:ask:${sessionToken}`,
        },
      ],
      [
        {
          text: `${currentMode === "auto" ? "✓ " : ""}⚡ Approve for me`,
          callback_data: `apr:s:auto:${sessionToken}`,
        },
      ],
      [
        {
          text: `${currentMode === "full" ? "✓ " : ""}⚠️ Full access`,
          callback_data: `apr:s:full:${sessionToken}`,
        },
      ],
      [MENU_BACK_BUTTON],
    ],
  };

  return { textHtml, replyMarkup };
}

function renderApprovalFullConfirmView(params: {
  userId: string;
  confirmToken: string;
  sessionToken: string;
}): { textHtml: string; replyMarkup: InlineKeyboardMarkup } {
  const { userId, confirmToken, sessionToken } = params;
  const textHtml = [
    "⚠️ <b>Xác nhận bật chế độ Full access</b>",
    `Áp dụng cho user <code>${escapeTelegramHtml(userId)}</code> (<code>full</code>).`,
    "",
    "🔓 <i>Chế độ này mở toàn quyền như Codex Desktop (<code>danger-full-access</code>, <code>approvalPolicy=&quot;never&quot;</code>): mở truy cập mạng, tự động chạy lệnh shell và đọc/ghi tệp trên máy không cần hỏi duyệt từng bước.</i>",
    "",
    "Xác nhận lưu chế độ <b>Full access</b>?",
  ].join("\n");

  return {
    textHtml,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "✅ Xác nhận Full access", callback_data: `apr:cf:${confirmToken}` },
          { text: "❌ Hủy", callback_data: `apr:bk:${sessionToken}` },
        ],
      ],
    },
  };
}

function renderApprovalModeSavedView(params: {
  userId: string;
  savedMode: ApprovalMode;
}): { textHtml: string; replyMarkup: InlineKeyboardMarkup } {
  const label = formatApprovalModeLabel(params.savedMode);
  const noteLine =
    params.savedMode === "full"
      ? "🔓 <i>Đang mở toàn quyền (<code>danger-full-access</code>, mở mạng, không hỏi duyệt lệnh/tệp). Gõ /approval bất kỳ lúc nào để hạ về Ask/Auto.</i>"
      : "🔒 <i>Luôn giữ sandbox &amp; hard-deny (PathPolicy).</i>";
  return {
    textHtml: [
      `🛡️ Đã đặt chế độ duyệt: <b>${escapeTelegramHtml(label)}</b> (<code>${escapeTelegramHtml(params.savedMode)}</code>) · User: <code>${escapeTelegramHtml(params.userId)}</code>`,
      noteLine,
    ].join("\n"),
    replyMarkup: { inline_keyboard: [] },
  };
}

export interface TelegramPollingStatus {
  state: "stopped" | "listening" | "error";
  lastPollAt: string | null;
  lastError: string | null;
}

export interface PairResult {
  botUsername: string;
  chatId: string;
  userId: string;
  displayName: string;
  isForumGroup: boolean;
}

interface PendingMcpProposal {
  token: string;
  chatId: string;
  topicId: number | null;
  allowedUserId: string;
  threadKey: string;
  server: {
    id: string;
    name: string;
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
  expiresAt: number;
}

export class TelegramBotService {
  private running = false;
  private loopToken = 0;
  private abortController: AbortController | null = null;
  private backoffTimer: NodeJS.Timeout | null = null;
  private consecutiveErrors = 0;
  private memoryLoader: MemoryLoader | null = null;
  private gatewayWatcher: GatewayHealthWatcher | null = null;
  private turnLogStore: TurnLogStore | null = null;
  private approvalModeStore: ApprovalModeStore | null = null;
  private readonly memoryTurnLogs = new Map<number, TurnLogRecord>();
  private nextMemoryLogId = 1;
  private readonly pendingSkillByThread = new Map<
    string,
    { name: string; path: string; expiresAt: number }
  >();
  private readonly approvalMenuSessions = new Map<
    string,
    { userId: string; chatId: string; topicId: number | null; expiresAt: number }
  >();
  private readonly approvalFullConfirmations = new Map<
    string,
    {
      userId: string;
      chatId: string;
      topicId: number | null;
      sessionToken: string;
      expiresAt: number;
    }
  >();
  private readonly pendingMcpProposals = new Map<string, PendingMcpProposal>();
  private readonly skillMenuCache = new Map<string, v2.SkillMetadata[]>();
  private readonly limitsSnapshotCache = new Map<
    string,
    { entries: GatewayLimitEntry[]; fetchedAtMs: number }
  >();
  private readonly activePlaceholderByThread = new Map<
    string,
    { messageId: number; dirty: boolean }
  >();
  private readonly activeDraftById = new Map<number, string>();
  private status: TelegramPollingStatus = {
    state: "stopped",
    lastPollAt: null,
    lastError: null,
  };

  private readonly commandRetryDelaysMs: number[];

  constructor(
    private readonly apiClient: TelegramApiClient,
    private readonly settingsStore: SettingsStore,
    private readonly telegramStateStore: TelegramStateStore,
    private readonly threadStore: ThreadStore,
    private readonly turnQueue: TurnQueueManager,
    private readonly approvalPresenter: ApprovalPresenter,
    private readonly inboxDownloader: InboxDownloader,
    private readonly homeSync: CodexHomeSynchronizer,
    private readonly auditStore: AuditStore,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
    options: { commandRetryDelaysMs?: number[] } = {},
  ) {
    this.commandRetryDelaysMs = Array.isArray(options.commandRetryDelaysMs)
      ? options.commandRetryDelaysMs
      : DEFAULT_COMMAND_RETRY_DELAYS_MS;
    this.approvalPresenter.setOnMessageSent?.((chatId, topicId) => {
      this.markThreadActivity(chatId, topicId);
    });
  }

  markThreadActivity(chatId: string, topicId: number | null): void {
    const threadKey = buildThreadKey(chatId, topicId);
    const active = this.activePlaceholderByThread.get(threadKey);
    if (active) {
      active.dirty = true;
    }
  }

  setMemoryLoader(loader: MemoryLoader): void {
    this.memoryLoader = loader;
  }

  setGatewayWatcher(watcher: GatewayHealthWatcher): void {
    this.gatewayWatcher = watcher;
  }

  setTurnLogStore(store: TurnLogStore): void {
    this.turnLogStore = store;
  }

  setApprovalModeStore(store: ApprovalModeStore): void {
    this.approvalModeStore = store;
  }

  private pruneExpiredMcpProposals(now = Date.now()): void {
    for (const [k, item] of this.pendingMcpProposals.entries()) {
      if (item.expiresAt <= now) {
        this.pendingMcpProposals.delete(k);
      }
    }
    while (this.pendingMcpProposals.size >= MCP_PROPOSAL_MAX_ENTRIES) {
      const oldestKey = this.pendingMcpProposals.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingMcpProposals.delete(oldestKey);
    }
  }

  async submitMcpServerProposal(params: {
    chatId: string;
    topicId: number | null;
    threadKey: string;
    server: {
      id: string;
      name: string;
      command: string;
      args: string[];
      env?: Record<string, string>;
    };
  }): Promise<{ ok: true; token: string; message: string } | { ok: false; error: string }> {
    const settings = this.settingsStore.getInternal();
    const botToken = settings.telegram.botToken;
    const allowedUserId = String(settings.telegram.allowedUserId || "").trim();
    if (!botToken || !allowedUserId) {
      return {
        ok: false,
        error: "Chưa ghép nối Telegram Bot hoặc thiếu allowedUserId để gửi thẻ xác nhận.",
      };
    }

    this.pruneExpiredMcpProposals();
    const token = crypto.randomBytes(8).toString("hex");
    this.pendingMcpProposals.set(token, {
      token,
      chatId: params.chatId,
      topicId: params.topicId,
      allowedUserId,
      threadKey: params.threadKey,
      server: params.server,
      expiresAt: Date.now() + MCP_PROPOSAL_TTL_MS,
    });

    const argsText = params.server.args.length > 0 ? params.server.args.join(" ") : "(không có)";
    const envKeys = params.server.env ? Object.keys(params.server.env) : [];
    const lines = [
      "🔌 <b>Đề xuất thêm MCP Server mới</b>",
      `• ID: <code>${escapeTelegramHtml(params.server.id)}</code>`,
      `• Tên: <b>${escapeTelegramHtml(params.server.name)}</b>`,
      `• Lệnh: <code>${escapeTelegramHtml(params.server.command)}</code>`,
      `• Tham số: <code>${escapeTelegramHtml(argsText)}</code>`,
      ...(envKeys.length > 0
        ? [`• Biến môi trường: <code>${escapeTelegramHtml(envKeys.join(", "))}</code>`]
        : []),
      "",
      "🛡️ <i>MCP mới mặc định yêu cầu duyệt thủ công khi gọi tool. Xác nhận lưu và nạp vào Codex?</i>",
    ];

    const sent = await this.apiClient.sendMessage({
      botToken,
      chatId: params.chatId,
      topicId: params.topicId,
      textHtml: lines.join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "✅ Thêm & Nạp MCP", callback_data: `mcpadd:ok:${token}` },
            { text: "❌ Hủy", callback_data: `mcpadd:no:${token}` },
          ],
        ],
      },
    });

    if (!sent.ok) {
      this.pendingMcpProposals.delete(token);
      return {
        ok: false,
        error: sent.error || "Không gửi được thẻ xác nhận MCP lên Telegram.",
      };
    }

    this.markThreadActivity(params.chatId, params.topicId);
    return {
      ok: true,
      token,
      message: `Đã gửi thẻ xác nhận thêm MCP "${params.server.id}" lên Telegram. Hãy nhắc người dùng bấm "✅ Thêm & Nạp MCP" để kích hoạt.`,
    };
  }

  private async handleMcpAddCallback(params: {
    botToken: string;
    cbId: string;
    chatId: string;
    topicId: number | null;
    messageId: number | null;
    userId: string;
    action: string;
    token: string;
  }): Promise<void> {
    const { botToken, cbId, chatId, topicId, messageId, userId, action, token } = params;
    if ((action !== "ok" && action !== "no") || !token) {
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: "Thao tác không hợp lệ.",
      });
      return;
    }

    const proposal = this.pendingMcpProposals.get(token);
    if (!proposal || proposal.expiresAt <= Date.now()) {
      this.pendingMcpProposals.delete(token);
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: "Yêu cầu thêm MCP đã hết hạn hoặc đã xử lý.",
      });
      return;
    }

    if (
      proposal.allowedUserId !== userId ||
      proposal.chatId !== chatId ||
      proposal.topicId !== topicId
    ) {
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: "Không đúng người dùng hoặc luồng chat của đề xuất này.",
      });
      return;
    }

    this.pendingMcpProposals.delete(token);

    if (action === "no") {
      this.auditStore.log({
        kind: "mcp.proposal_rejected",
        threadKey: proposal.threadKey,
        actor: "telegram-user",
        summary: `Từ chối thêm MCP "${proposal.server.id}"`,
      });
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: `Đã hủy thêm MCP ${proposal.server.id}.`,
      });
      if (messageId) {
        await this.apiClient.editMessageText({
          botToken,
          chatId,
          messageId,
          textHtml: `❌ Đã hủy thêm MCP <code>${escapeTelegramHtml(proposal.server.id)}</code>.`,
          replyMarkup: { inline_keyboard: [] },
        });
      }
      return;
    }

    const current = this.settingsStore.getInternal();
    const existingList = current.mcp.servers;
    const idx = existingList.findIndex((s) => s.id === proposal.server.id);
    const existingEntry = idx >= 0 ? existingList[idx] : undefined;
    const nextEntry = {
      id: proposal.server.id,
      name: proposal.server.name,
      description: existingEntry?.description || `MCP server thêm từ Telegram (${proposal.server.command})`,
      enabled: true,
      preset: existingEntry?.preset ?? false,
      command: proposal.server.command,
      args: proposal.server.args,
      ...(proposal.server.env && Object.keys(proposal.server.env).length > 0
        ? { env: proposal.server.env }
        : {}),
    };
    const nextServers =
      idx >= 0
        ? existingList.map((s, i) => (i === idx ? nextEntry : s))
        : [...existingList, nextEntry];

    const updated = this.settingsStore.update({
      mcp: { servers: nextServers },
    });
    this.homeSync.sync(updated);

    let reloadError: string | null = null;
    try {
      await this.turnQueue.reloadMcpServers();
    } catch (error) {
      reloadError = error instanceof Error ? error.message : String(error);
    }

    this.auditStore.log({
      kind: "mcp.added_from_telegram",
      threadKey: proposal.threadKey,
      actor: "telegram-user",
      summary: `Đã thêm và nạp MCP "${proposal.server.id}" từ Telegram`,
      detail: {
        id: proposal.server.id,
        command: proposal.server.command,
        args: proposal.server.args,
        reloadError,
      },
    });

    await this.apiClient.answerCallbackQuery({
      botToken,
      callbackQueryId: cbId,
      text: reloadError
        ? `Đã lưu MCP ${proposal.server.id}, nhưng reload báo lỗi.`
        : `Đã thêm và nạp MCP ${proposal.server.id}.`,
    });

    if (messageId) {
      const statusNote = reloadError
        ? `\n⚠️ <i>Đã lưu cấu hình nhưng reload chưa xong (${escapeTelegramHtml(reloadError)}). Có thể dùng /mcp hoặc /new để kiểm tra.</i>`
        : "\nℹ️ <i>Có thể kiểm tra bằng /mcp hoặc dùng trực tiếp ở lượt tiếp theo.</i>";
      await this.apiClient.editMessageText({
        botToken,
        chatId,
        messageId,
        textHtml: `✅ Đã thêm và nạp MCP <b>${escapeTelegramHtml(proposal.server.name)}</b> (<code>${escapeTelegramHtml(proposal.server.id)}</code>).${statusNote}`,
        replyMarkup: { inline_keyboard: [] },
      });
    }
  }

  private saveTurnLogRecord(input: {
    turnId: string;
    threadKey: string;
    model: string;
    reasoningEffort: string;
    status: string;
    workedMs: number;
    approvalWaitMs: number;
    activities: import("../codex/turn-activity.js").TurnActivityItem[];
  }): TurnLogRecord | null {
    if (!input.turnId) return null;
    if (this.turnLogStore) {
      return this.turnLogStore.save(input);
    }
    const id = this.nextMemoryLogId++;
    const record: TurnLogRecord = {
      id,
      ...input,
      createdAt: new Date().toISOString(),
    };
    this.memoryTurnLogs.set(id, record);
    if (this.memoryTurnLogs.size > 100) {
      const oldestKey = this.memoryTurnLogs.keys().next().value;
      if (oldestKey !== undefined) {
        this.memoryTurnLogs.delete(oldestKey);
      }
    }
    return record;
  }

  private getTurnLogRecord(id: number): TurnLogRecord | null {
    if (this.turnLogStore) {
      return this.turnLogStore.getById(id);
    }
    return this.memoryTurnLogs.get(id) ?? null;
  }

  getStatus(): TelegramPollingStatus {
    return { ...this.status };
  }

  start(): boolean {
    const settings = this.settingsStore.getInternal();
    if (
      !settings.telegram.botToken ||
      !settings.telegram.allowedChatId ||
      !settings.telegram.allowedUserId
    ) {
      this.stop();
      return false;
    }

    if (this.running) return true;
    this.running = true;
    this.consecutiveErrors = 0;
    const token = ++this.loopToken;
    this.status = { state: "listening", lastPollAt: null, lastError: null };

    void this.registerCommands(settings.telegram.botToken, token);
    void this.runPollLoop(token);
    return true;
  }

  stop(): void {
    this.running = false;
    this.loopToken += 1;
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        // Bỏ qua.
      }
      this.abortController = null;
    }
    this.status = { ...this.status, state: "stopped" };
  }

  reconfigure(): void {
    this.stop();
    this.start();
  }

  private buildCommandRegistrationScopes(): Array<{
    label: string;
    scope?: TelegramBotCommandScope;
  }> {
    const settings = this.settingsStore.getInternal();
    const scopes: Array<{ label: string; scope?: TelegramBotCommandScope }> = [
      { label: "default" },
      { label: "all_group_chats", scope: { type: "all_group_chats" } },
    ];

    const allowedChatIds = Array.from(
      new Set(
        String(settings.telegram.allowedChatId || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
    const rawUserId = String(settings.telegram.allowedUserId || "").trim();
    const parsedUserId = Number(rawUserId);
    const hasNumericUserId = Number.isSafeInteger(parsedUserId) && parsedUserId > 0;

    for (const chatId of allowedChatIds) {
      scopes.push({
        label: `chat:${chatId}`,
        scope: { type: "chat", chat_id: chatId },
      });
      if (chatId.startsWith("-") && hasNumericUserId) {
        scopes.push({
          label: `chat_member:${chatId}:${parsedUserId}`,
          scope: { type: "chat_member", chat_id: chatId, user_id: parsedUserId },
        });
      }
    }

    return scopes;
  }

  private async executeSetupStepWithRetry(
    botToken: string,
    loopToken: number | undefined,
    stepLabel: string,
    fn: () => Promise<TelegramApiResult<boolean>>,
  ): Promise<boolean> {
    const maxAttempts = 1 + this.commandRetryDelaysMs.length;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (loopToken !== undefined && (!this.running || this.loopToken !== loopToken)) {
        return false;
      }

      let res: TelegramApiResult<boolean>;
      try {
        res = await fn();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        res = {
          ok: false,
          error: sanitizeToken(msg, botToken),
        };
      }

      if (res && res.ok) {
        return true;
      }

      const safeErr = sanitizeToken(
        res?.error || "Telegram API trả về ok=false không rõ nguyên nhân",
        botToken,
      );
      const retryable = !res || isRetryableTelegramSetupError(res);
      const hasNextAttempt = attempt < maxAttempts;

      if (!retryable || !hasNextAttempt) {
        this.logger.warn(
          `[TelegramBotService] Đăng ký ${stepLabel} thất bại (lần ${attempt}/${maxAttempts}): ${safeErr}`,
        );
        return false;
      }

      const delayMs = Math.max(0, this.commandRetryDelaysMs[attempt - 1] ?? 0);
      this.logger.warn(
        `[TelegramBotService] Đăng ký ${stepLabel} lỗi tạm thời (lần ${attempt}/${maxAttempts}): ${safeErr}; thử lại sau ${delayMs}ms.`,
      );
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          timer.unref?.();
        });
      }
    }

    return false;
  }

  private async registerCommands(botToken: string, loopToken?: number): Promise<void> {
    const scopes = this.buildCommandRegistrationScopes();
    const tasks: Array<Promise<boolean>> = scopes.map(({ label, scope }) =>
      this.executeSetupStepWithRetry(botToken, loopToken, `setMyCommands(${label})`, () =>
        this.apiClient.setMyCommands(botToken, TELEGRAM_BOT_COMMANDS, scope),
      ),
    );
    tasks.push(
      this.executeSetupStepWithRetry(botToken, loopToken, "setChatMenuButton(commands)", () =>
        this.apiClient.setChatMenuButton(botToken, { type: "commands" }),
      ),
    );
    await Promise.all(tasks);
  }

  /**
   * Chế độ ghép nối nhanh: đợi người dùng nhắn `/start` tới bot trong tối đa `timeoutSec` giây
   * để tự động lấy `allowedChatId`, `allowedUserId`, và `botUsername`.
   */
  async waitForPairing(botToken: string, timeoutSec = 60): Promise<PairResult> {
    const me = await this.apiClient.getMe(botToken);
    if (!me.ok || !me.result) {
      throw new Error(me.error || "Bot Token không hợp lệ.");
    }

    const wasRunning = this.running;
    if (wasRunning) {
      this.stop();
    }

    try {
      const botUsername = me.result.username || "";
      let offset = this.telegramStateStore.getLastUpdateOffset();
      const deadline = Date.now() + timeoutSec * 1000;

      while (Date.now() < deadline) {
        const remainingSec = Math.max(1, Math.min(10, Math.ceil((deadline - Date.now()) / 1000)));
        const res = await this.apiClient.getUpdates({
          botToken,
          offset,
          timeoutSec: remainingSec,
          allowedUpdates: ["message"],
        });

        if (!res.ok) {
          throw new Error(res.error || "Lỗi polling Telegram khi ghép nối.");
        }

        const updates = Array.isArray(res.result) ? res.result : [];
        for (const update of updates) {
          const updateId = Number(update.update_id);
          if (Number.isInteger(updateId) && updateId >= offset) {
            offset = updateId + 1;
            this.telegramStateStore.setLastUpdateOffset(offset);
          }

          const msg = update.message as Record<string, unknown> | undefined;
          const from = msg?.from as { id?: number; is_bot?: boolean; first_name?: string; username?: string } | undefined;
          const chat = msg?.chat as { id?: number; type?: string; is_forum?: boolean; title?: string } | undefined;
          if (!msg || !from?.id || from.is_bot || !chat?.id) continue;

          return {
            botUsername,
            chatId: String(chat.id),
            userId: String(from.id),
            displayName: from.username ? `@${from.username}` : from.first_name || String(from.id),
            isForumGroup: Boolean(chat.is_forum),
          };
        }
      }

      throw new Error("Hết thời gian chờ ghép nối (không nhận được tin nhắn nào).");
    } finally {
      if (wasRunning) {
        this.start();
      }
    }
  }

  async sendSystemAlert(title: string, bodyText: string): Promise<boolean> {
    const settings = this.settingsStore.getInternal();
    const { botToken, allowedChatId } = settings.telegram;
    const primaryChatId = allowedChatId
      .split(",")
      .map((s) => s.trim())
      .find(Boolean);
    if (!botToken || !primaryChatId) return false;

    try {
      const res = await this.apiClient.sendMessage({
        botToken,
        chatId: primaryChatId,
        textHtml: `🔔 <b>${escapeTelegramHtml(title)}</b>\n${escapeTelegramHtml(bodyText)}`,
      });
      if (!res.ok) {
        this.logger.warn(
          `[TelegramBotService] Không thể gửi thông báo hệ thống: ${sanitizeToken(res.error || "Telegram API trả về lỗi", botToken)}`,
        );
        return false;
      }
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `[TelegramBotService] Lỗi khi gửi thông báo hệ thống: ${sanitizeToken(msg, botToken)}`,
      );
      return false;
    }
  }

  private async runPollLoop(myToken: number): Promise<void> {
    while (this.running && this.loopToken === myToken) {
      const settings = this.settingsStore.getInternal();
      const botToken = settings.telegram.botToken;
      if (!botToken) {
        this.stop();
        return;
      }

      const controller = new AbortController();
      this.abortController = controller;
      const offset = this.telegramStateStore.getLastUpdateOffset();

      const res = await this.apiClient.getUpdates({
        botToken,
        offset,
        timeoutSec: 25,
        signal: controller.signal,
      });

      this.abortController = null;
      if (!this.running || this.loopToken !== myToken) return;

      if (res.ok) {
        this.consecutiveErrors = 0;
        this.status = {
          state: "listening",
          lastPollAt: new Date().toISOString(),
          lastError: null,
        };

        const updates = Array.isArray(res.result) ? res.result : [];
        let nextOffset = offset;
        for (const update of updates) {
          const updateId = Number(update.update_id);
          if (Number.isInteger(updateId) && updateId >= nextOffset) {
            nextOffset = updateId + 1;
            this.telegramStateStore.setLastUpdateOffset(nextOffset);
          }
          try {
            await this.handleUpdate(update);
          } catch (error) {
            this.logger.error("[TelegramBotService] Lỗi xử lý update:", error);
          }
        }
        continue;
      }

      if (res.aborted) return;

      this.consecutiveErrors += 1;
      const isConflict = res.errorCode === 409 || res.statusCode === 409;
      this.status = {
        ...this.status,
        state: "error",
        lastError: isConflict
          ? "Xung đột kết nối (409): Bot đang chạy ở nơi khác."
          : res.error || "Mất kết nối Long Polling Telegram.",
      };

      const delay = BACKOFF_MS[Math.min(this.consecutiveErrors - 1, BACKOFF_MS.length - 1)];
      await new Promise<void>((resolve) => {
        if (!this.running || this.loopToken !== myToken) {
          resolve();
          return;
        }
        this.backoffTimer = setTimeout(() => {
          this.backoffTimer = null;
          resolve();
        }, delay);
      });
    }
  }

  private isAuthorized(chatId: unknown, userId: unknown): boolean {
    const settings = this.settingsStore.getInternal();
    const expectedChats = settings.telegram.allowedChatId
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const expectedUser = settings.telegram.allowedUserId;
    if (expectedChats.length === 0 || !expectedUser) return false;
    return (
      expectedChats.includes(String(chatId ?? "").trim()) &&
      String(userId ?? "").trim() === expectedUser
    );
  }

  async handleUpdate(update: Record<string, unknown>): Promise<void> {
    if (update.stopped_message_generation) {
      await this.handleStoppedMessageGeneration(
        update.stopped_message_generation as Record<string, unknown>,
      );
      return;
    }
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query as Record<string, unknown>);
      return;
    }
    if (update.message) {
      await this.handleMessage(update.message as Record<string, unknown>);
    }
  }

  private async handleStoppedMessageGeneration(ev: Record<string, unknown>): Promise<void> {
    const chat = ev.chat as { id?: number } | undefined;
    const from = ev.from as { id?: number } | undefined;
    const rawChatId = chat?.id ?? ev.chat_id;
    const rawUserId = from?.id ?? ev.user_id ?? rawChatId;
    if (!this.isAuthorized(rawChatId, rawUserId)) {
      return;
    }
    const draftId = Number(ev.draft_id || 0);
    const topicId = Number.isInteger(ev.message_thread_id) ? Number(ev.message_thread_id) : null;
    const threadKey =
      (draftId > 0 ? this.activeDraftById.get(draftId) : undefined) ||
      buildThreadKey(String(rawChatId ?? "").trim(), topicId);
    await this.turnQueue.interruptByThreadKey(threadKey);
  }

  private async handleCallbackQuery(cb: Record<string, unknown>): Promise<void> {
    const settings = this.settingsStore.getInternal();
    const botToken = settings.telegram.botToken;
    const msg = cb.message as { chat?: { id?: number }; message_thread_id?: number; is_topic_message?: boolean } | undefined;
    const from = cb.from as { id?: number } | undefined;
    if (!this.isAuthorized(msg?.chat?.id, from?.id)) {
      return;
    }

    const userId = String(from!.id);
    const cbId = String(cb.id || "");
    const data = String(cb.data || "");
    const parts = data.split(":");
    if (parts.length < 2) return;

    const [prefix, action, ...rest] = parts;
    const token = rest.join(":");

    if (prefix === "ap" || prefix === "ui") {
      await this.approvalPresenter.handleCallback(botToken, cbId, prefix, action, token);
      return;
    }

    if (prefix === "apr") {
      const { chatId, topicId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      await this.handleApprovalCallback({
        botToken,
        cbId,
        chatId,
        topicId,
        messageId,
        userId,
        action,
        rest,
      });
      return;
    }

    if (prefix === "mcpadd") {
      const { chatId, topicId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      await this.handleMcpAddCallback({
        botToken,
        cbId,
        chatId,
        topicId,
        messageId,
        userId,
        action,
        token,
      });
      return;
    }

    if (prefix === "stop") {
      const threadKey = data.slice("stop:".length);
      const stopped = await this.turnQueue.interruptByThreadKey(threadKey);
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: stopped ? "Đã gửi lệnh dừng tới trợ lý." : "Lượt này đã kết thúc.",
      });
      return;
    }

    if (prefix === "mdl") {
      const targetModel = data.slice("mdl:".length);
      const { chatId, topicId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      const threadKey = buildThreadKey(chatId, topicId);
      const thread = this.threadStore.getOrCreate(chatId, topicId);
      const prevModel = thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
      const nextModel =
        targetModel === "__default__" ? this.homeSync.resolveEffectiveModel(settings) : targetModel;
      const switchedProvider =
        Boolean(thread.codexThreadId) &&
        inferProviderFromSlug(prevModel) !== inferProviderFromSlug(nextModel);

      this.threadStore.setModelOverride(threadKey, targetModel === "__default__" ? null : targetModel);
      if (switchedProvider) {
        this.threadStore.resetSession(threadKey);
      }

      const display = targetModel === "__default__" ? "Mặc định hệ thống" : targetModel;
      const note = switchedProvider ? "\n<i>(Đã tạo phiên mới do đổi sang provider khác)</i>" : "";
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: switchedProvider
          ? `Đã chọn ${display} (tạo phiên mới cho provider mới)`
          : `Đã chọn model: ${display}`,
      });
      if (messageId) {
        await this.apiClient.editMessageText({
          botToken,
          chatId,
          messageId,
          textHtml: `🧠 Đã đặt model cho luồng này: <b>${escapeTelegramHtml(display)}</b>${note}`,
          replyMarkup: { inline_keyboard: [] },
        });
      }
      return;
    }

    if (prefix === "thk") {
      const targetEffort = data.slice("thk:".length);
      const { chatId, topicId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      const threadKey = buildThreadKey(chatId, topicId);
      this.threadStore.getOrCreate(chatId, topicId);
      const normalized: ReasoningEffortLevel | null =
        targetEffort === "__default__" ? null : normalizeReasoningEffort(targetEffort);
      this.threadStore.setReasoningEffort(threadKey, normalized);
      const display = normalized
        ? normalized
        : `Mặc định hệ thống (${settings.gateway.reasoningEffort})`;
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: `Đã đặt mức thinking: ${display}`,
      });
      if (messageId) {
        await this.apiClient.editMessageText({
          botToken,
          chatId,
          messageId,
          textHtml: `🧠 Đã đặt mức thinking cho luồng này: <b>${escapeTelegramHtml(display)}</b>`,
          replyMarkup: { inline_keyboard: [] },
        });
      }
      return;
    }

    if (prefix === "sk") {
      const { chatId, topicId } = extractChatContext(msg as Record<string, unknown> | undefined);
      const threadKey = buildThreadKey(chatId, topicId);
      const selector = data.slice("sk:".length);
      const skill = await this.resolveSkillSelector(threadKey, selector);
      if (!skill) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Không tìm thấy skill này hoặc skill đã bị tắt. Hãy gõ /skills lại.",
        });
        return;
      }

      this.pendingSkillByThread.set(threadKey, {
        name: skill.name,
        path: skill.path,
        expiresAt: Date.now() + SKILL_SELECTION_TTL_MS,
      });

      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: `Đã chọn skill ${skill.name} cho tin nhắn kế tiếp.`,
      });
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: `🧩 Đã chọn skill <b>${escapeTelegramHtml(skill.name)}</b>. Hãy gửi yêu cầu tiếp theo (hết hạn sau 10 phút).`,
      });
      return;
    }

    if (prefix === "mem") {
      const { chatId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      if (!this.memoryLoader) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Chưa gắn MemoryLoader.",
        });
        return;
      }
      const tab: MemoryTab =
        action === "profile" || action === "preferences" ? action : "notes";
      const memories = this.memoryLoader.readMemories();
      const view = renderMemoryMessage(tab, memories[tab]);
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      if (messageId) {
        await this.apiClient.editMessageText({
          botToken,
          chatId,
          messageId,
          textHtml: view.textHtml,
          replyMarkup: view.replyMarkup,
        });
      }
      return;
    }

    if (prefix === "lg") {
      const { chatId, topicId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      const logId = Number(token);
      if (!chatId || !Number.isInteger(logId) || logId <= 0) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Nhật ký không hợp lệ.",
        });
        return;
      }

      if (action === "close") {
        await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
        if (messageId) {
          const delRes = await this.apiClient
            .deleteMessage({ botToken, chatId, messageId })
            .catch(() => ({ ok: false }));
          if (!delRes.ok) {
            await this.apiClient.editMessageText({
              botToken,
              chatId,
              messageId,
              textHtml: "<i>Đã đóng nhật ký.</i>",
              replyMarkup: { inline_keyboard: [] },
            });
          }
        }
        return;
      }

      const record = this.getTurnLogRecord(logId);
      if (!record) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Nhật ký lượt này không còn khả dụng.",
        });
        return;
      }

      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      const view =
        action === "err" || action === "ecard"
          ? renderTurnErrorCardHtml(record)
          : renderTurnLogCardHtml(record);

      if ((action === "scard" || action === "ecard") && messageId) {
        await this.apiClient.editMessageText({
          botToken,
          chatId,
          messageId,
          textHtml: view.textHtml,
          replyMarkup: view.replyMarkup,
        });
        return;
      }

      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        replyToMessageId: messageId,
        textHtml: view.textHtml,
        replyMarkup: view.replyMarkup,
      });
      return;
    }

    if (prefix === "lim") {
      const { chatId, topicId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      if (!chatId) return;
      if (action !== "f" && action !== "p" && action !== "r") {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Thao tác quota không hợp lệ.",
        });
        return;
      }
      const filter = parseLimitsFilter(rest[0]);
      const parsedPage = Number.parseInt(rest[1] ?? "0", 10);
      const requestedPage = Number.isInteger(parsedPage) && parsedPage >= 0 ? parsedPage : 0;
      const isRefresh = action === "r";
      const targetPage = action === "f" ? 0 : requestedPage;

      // Acknowledge ngay trước khi gọi Gateway để tránh Telegram callback query timeout khi mạng chậm.
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        ...(isRefresh ? { text: "Đang làm mới quota..." } : {}),
      });
      await this.handleLimitsCommand(
        botToken,
        chatId,
        topicId,
        settings.gateway.limitWarnThresholdPercent,
        messageId,
        {
          filter,
          page: targetPage,
          useCache: !isRefresh,
        },
      );
      return;
    }

    if (prefix === "cmd") {
      const { chatId, topicId, messageId } = extractChatContext(msg as Record<string, unknown> | undefined);
      if (!chatId) return;
      await this.handleMenuCommandCallback({
        botToken,
        cbId,
        chatId,
        topicId,
        messageId,
        userId,
        commandName: action,
        settings,
      });
    }
  }

  private async handleMessage(message: Record<string, unknown>): Promise<void> {
    const settings = this.settingsStore.getInternal();
    const botToken = settings.telegram.botToken;
    const chat = message.chat as { id?: number; title?: string; type?: string } | undefined;
    const from = message.from as { id?: number } | undefined;

    if (!this.isAuthorized(chat?.id, from?.id)) {
      return;
    }

    const chatId = String(chat!.id);
    const userId = String(from!.id);
    const topicId =
      message.is_topic_message && Number.isInteger(message.message_thread_id)
        ? Number(message.message_thread_id)
        : null;
    const topicTitle =
      ((message.reply_to_message as { forum_topic_created?: { name?: string } } | undefined)
        ?.forum_topic_created?.name) || "";

    // Chống replay tin nhắn tồn đọng quá ngưỡng TTL khi máy sleep / restart.
    const msgDateSec = Number(message.date || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (msgDateSec > 0 && nowSec - msgDateSec > settings.telegram.maxReplayAgeSec) {
      this.auditStore.log({
        kind: "telegram.stale_skipped",
        threadKey: buildThreadKey(chatId, topicId),
        actor: "system",
        summary: `Bỏ qua tin nhắn cũ quá ${settings.telegram.maxReplayAgeSec}s sau restart/sleep.`,
      });
      return;
    }

    const rawText = String(message.text || message.caption || "").trim();
    const replyMsg = message.reply_to_message as Record<string, unknown> | undefined;
    const replyToId = (replyMsg as { message_id?: number } | undefined)?.message_id ?? null;

    this.markThreadActivity(chatId, topicId);

    if (rawText && !rawText.startsWith("/")) {
      const handledInput = await this.approvalPresenter.tryHandleAwaitingTextInput(
        botToken,
        chatId,
        topicId,
        replyToId,
        rawText,
      );
      if (handledInput) return;
    }

    if (rawText.startsWith("/")) {
      const handledCmd = await this.handleSlashCommand(
        botToken,
        chatId,
        topicId,
        topicTitle,
        rawText,
        userId,
      );
      if (handledCmd) return;
    }

    const threadKey = buildThreadKey(chatId, topicId);
    const replyContext = await this.extractReplyContext(botToken, message, replyMsg, topicId);
    const attachments = await this.inboxDownloader.downloadMessageAttachments(botToken, message);
    if (
      !rawText &&
      attachments.length === 0 &&
      !replyContext.text &&
      replyContext.attachments.length === 0
    ) {
      return;
    }

    const selectedSkills = await this.collectTurnSkills(threadKey, rawText);
    const promptParts: string[] = [];
    if (replyContext.text) {
      const header = replyContext.isQuote
        ? "[Đoạn trích dẫn từ tin nhắn được trả lời]"
        : "[Ngữ cảnh tin nhắn được trả lời]";
      promptParts.push(header, replyContext.text, "");
    }

    if (rawText) {
      if (replyContext.text) {
        promptParts.push("[Yêu cầu hiện tại]");
      }
      promptParts.push(rawText);
    } else {
      promptParts.push("Người dùng vừa gửi tệp đính kèm, hãy xem và hỏi hoặc xử lý phù hợp.");
    }

    const localImages: string[] = [];
    const collectAttachmentNotes = (
      items: Awaited<ReturnType<InboxDownloader["downloadMessageAttachments"]>>,
      sectionTitle: string,
    ): void => {
      if (items.length === 0) return;
      const notes: string[] = [];
      for (const att of items) {
        if (att.kind === "image") {
          localImages.push(att.filePath);
          notes.push(`Ảnh đính kèm đã lưu tại: ${att.filePath}`);
        } else {
          notes.push(
            `Tệp đính kèm (${att.originalName}, ${att.sizeBytes} bytes) đã lưu tại: ${att.filePath}`,
          );
        }
      }
      promptParts.push("", sectionTitle, ...notes);
    };

    collectAttachmentNotes(replyContext.attachments, "[Tệp đính kèm từ tin nhắn được trả lời]");
    collectAttachmentNotes(attachments, "[Tệp đính kèm từ Telegram Inbox]");

    const isPrivateDm =
      chat?.type === "private" ||
      (topicId === null &&
        !chatId.startsWith("-") &&
        chat?.type !== "group" &&
        chat?.type !== "supergroup" &&
        chat?.type !== "channel");

    void this.runAssistantTurn({
      botToken,
      chatId,
      topicId,
      topicTitle,
      userId,
      isPrivateDm,
      promptText: promptParts.join("\n"),
      localImages,
      skills: selectedSkills,
      replyToMessageId: Number(message.message_id || 0) || null,
    });
  }

  private async extractReplyContext(
    botToken: string,
    message: Record<string, unknown>,
    replyMsg: Record<string, unknown> | undefined,
    topicId: number | null,
  ): Promise<{
    text: string;
    isQuote: boolean;
    attachments: Awaited<ReturnType<InboxDownloader["downloadMessageAttachments"]>>;
  }> {
    if (!replyMsg) {
      return { text: "", isQuote: false, attachments: [] };
    }
    const isFakeForumReply =
      Boolean(replyMsg.forum_topic_created) ||
      (topicId !== null && Number(replyMsg.message_id) === topicId);
    if (isFakeForumReply) {
      return { text: "", isQuote: false, attachments: [] };
    }

    const quoteText = String((message.quote as { text?: string } | undefined)?.text || "").trim();
    const fallbackText = String(replyMsg.text || replyMsg.caption || "").trim();
    const text = truncateText(quoteText || fallbackText, REPLY_TEXT_MAX_CHARS);

    let attachments: Awaited<ReturnType<InboxDownloader["downloadMessageAttachments"]>> = [];
    try {
      attachments = await this.inboxDownloader.downloadMessageAttachments(botToken, replyMsg);
    } catch (error) {
      this.logger.warn("[TelegramBotService] Không tải được tệp từ tin nhắn được reply:", error);
    }

    return { text, isQuote: Boolean(quoteText), attachments };
  }

  private async resolveSkillSelector(
    threadKey: string,
    selector: string,
  ): Promise<v2.SkillMetadata | null> {
    const cached = this.skillMenuCache.get(threadKey) ?? [];
    if (selector.startsWith("#")) {
      const idx = Number(selector.slice(1));
      if (Number.isInteger(idx) && idx >= 0 && idx < cached.length) {
        return cached[idx].enabled ? cached[idx] : null;
      }
    }

    const fromCache = cached.find((s) => s.enabled && s.name === selector);
    if (fromCache) return fromCache;

    try {
      const fresh = sortEnabledSkills(await this.turnQueue.listWorkspaceSkills());
      this.skillMenuCache.set(threadKey, fresh);
      return fresh.find((s) => s.name === selector) ?? null;
    } catch {
      return null;
    }
  }

  private async collectTurnSkills(threadKey: string, rawText: string): Promise<TurnSkillInput[]> {
    const selected: TurnSkillInput[] = [];
    const seenPaths = new Set<string>();
    const addSkill = (skill: { name: string; path: string }): void => {
      if (seenPaths.has(skill.path)) return;
      seenPaths.add(skill.path);
      selected.push({ name: skill.name, path: skill.path });
    };

    const pending = this.pendingSkillByThread.get(threadKey);
    if (pending) {
      this.pendingSkillByThread.delete(threadKey);
      if (pending.expiresAt > Date.now()) {
        addSkill(pending);
      }
    }

    const mentions = extractSkillMentions(rawText);
    if (mentions.length > 0) {
      try {
        const available = sortEnabledSkills(await this.turnQueue.listWorkspaceSkills());
        for (const token of mentions) {
          const lower = token.toLowerCase();
          const matched =
            available.find((s) => s.name === token) ??
            available.find((s) => s.name.toLowerCase() === lower);
          if (matched) {
            addSkill(matched);
          }
        }
      } catch (error) {
        this.logger.warn("[TelegramBotService] Không thể lấy danh sách skill cho $mention:", error);
      }
    }

    return selected;
  }

  private async deliverMenuView(params: {
    botToken: string;
    chatId: string;
    topicId: number | null;
    editMessageId?: number | null;
    textHtml: string;
    replyMarkup?: unknown;
  }): Promise<{ ok: boolean; error?: string }> {
    if (params.editMessageId) {
      const res = await this.apiClient.editMessageText({
        botToken: params.botToken,
        chatId: params.chatId,
        messageId: params.editMessageId,
        textHtml: params.textHtml,
        replyMarkup: params.replyMarkup ?? { inline_keyboard: [[MENU_BACK_BUTTON]] },
      });
      return res ?? { ok: true };
    }
    const res = await this.apiClient.sendMessage({
      botToken: params.botToken,
      chatId: params.chatId,
      topicId: params.topicId,
      textHtml: params.textHtml,
      ...(params.replyMarkup !== undefined ? { replyMarkup: params.replyMarkup } : {}),
    });
    return res ?? { ok: true };
  }

  private async handleMenuCommandCallback(params: {
    botToken: string;
    cbId: string;
    chatId: string;
    topicId: number | null;
    messageId: number | null;
    userId: string;
    commandName: string;
    settings: ReturnType<SettingsStore["getInternal"]>;
  }): Promise<void> {
    const { botToken, cbId, chatId, topicId, messageId, userId, commandName, settings } = params;
    const thread = this.threadStore.getOrCreate(chatId, topicId);

    if (commandName === "menu") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleMenuCommand(botToken, chatId, topicId, messageId);
      return;
    }

    if (commandName === "pin") {
      if (!messageId) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Không xác định được tin nhắn Menu để ghim.",
        });
        return;
      }
      const pinRes = await this.apiClient.pinChatMessage({
        botToken,
        chatId,
        messageId,
        disableNotification: true,
      });
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: pinRes.ok
          ? "📌 Đã ghim Menu lên đầu Topic/Nhóm!"
          : `⚠️ Không thể ghim Menu: ${pinRes.error || 'Hãy cấp quyền "Pin Messages" cho Bot.'}`,
        showAlert: !pinRes.ok,
      });
      return;
    }

    if (commandName === "help") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId: messageId,
        textHtml: buildWelcomeHelpHtml(),
        replyMarkup: buildCommandMenuMarkup(),
      });
      return;
    }

    if (commandName === "new") {
      this.threadStore.resetSession(thread.threadKey);
      const newSessionHtml = this.buildNewSessionHtml(thread, settings);
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: "🆕 Đã tạo phiên hội thoại mới cho luồng này.",
      });
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId: messageId,
        textHtml: newSessionHtml,
        replyMarkup: { inline_keyboard: [[MENU_BACK_BUTTON]] },
      });
      return;
    }

    if (commandName === "stop") {
      const stopped = await this.turnQueue.interruptByThreadKey(thread.threadKey);
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: stopped
          ? "⏹ Đã gửi yêu cầu dừng lượt hiện tại."
          : "ℹ️ Không có lượt nào đang chạy trong luồng này.",
      });
      return;
    }

    if (commandName === "status") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleStatusCommand(botToken, chatId, topicId, thread, settings, messageId, userId);
      return;
    }

    if (commandName === "threads") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleThreadsCommand(botToken, chatId, topicId, messageId);
      return;
    }

    if (commandName === "model") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleModelCommand(botToken, chatId, topicId, settings, messageId);
      return;
    }

    if (commandName === "thinking") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleThinkingCommand(botToken, chatId, topicId, thread, settings, messageId);
      return;
    }

    if (commandName === "skills") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleSkillsCommand(botToken, chatId, topicId, thread.threadKey, messageId);
      return;
    }

    if (commandName === "mcp") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleMcpCommand(botToken, chatId, topicId, thread.codexThreadId, messageId);
      return;
    }

    if (commandName === "memory") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleMemoryCommand(botToken, chatId, topicId, messageId);
      return;
    }

    if (commandName === "remember") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleRememberCommand(
        botToken,
        chatId,
        topicId,
        thread.threadKey,
        "/remember",
        messageId,
      );
      return;
    }

    if (commandName === "limits") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleLimitsCommand(
        botToken,
        chatId,
        topicId,
        settings.gateway.limitWarnThresholdPercent,
        messageId,
      );
      return;
    }

    if (commandName === "approval") {
      await this.apiClient.answerCallbackQuery({ botToken, callbackQueryId: cbId });
      await this.handleApprovalCommand(botToken, chatId, topicId, userId, messageId);
      return;
    }

    await this.apiClient.answerCallbackQuery({
      botToken,
      callbackQueryId: cbId,
      text: "Lệnh menu không hợp lệ.",
    });
  }

  private async handleMenuCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    editMessageId: number | null = null,
  ): Promise<void> {
    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: "🧭 <b>Menu lệnh nhanh</b>\n<i>Chọn một chức năng bên dưới:</i>",
      replyMarkup: buildCommandMenuMarkup(),
    });
  }

  private async handleSlashCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    topicTitle: string,
    rawText: string,
    userId: string,
  ): Promise<boolean> {
    const { command: cmd, mention } = parseSlashCommand(rawText);
    if (!cmd) return false;

    const settings = this.settingsStore.getInternal();
    const configuredUsername = String(settings.telegram.botUsername || "")
      .trim()
      .replace(/^@+/, "")
      .toLowerCase();
    if (mention && configuredUsername && mention !== configuredUsername) {
      return true;
    }

    const thread = this.threadStore.getOrCreate(chatId, topicId, topicTitle);

    if (cmd === "/menu") {
      await this.handleMenuCommand(botToken, chatId, topicId);
      return true;
    }

    if (cmd === "/start" || cmd === "/help") {
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: buildWelcomeHelpHtml(),
        replyMarkup: buildCommandMenuMarkup(),
      });
      return true;
    }

    if (cmd === "/new") {
      this.threadStore.resetSession(thread.threadKey);
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: this.buildNewSessionHtml(thread, settings),
      });
      return true;
    }

    if (cmd === "/stop") {
      const stopped = await this.turnQueue.interruptByThreadKey(thread.threadKey);
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: stopped
          ? "⏹ Đã gửi yêu cầu dừng lượt hiện tại."
          : "ℹ️ Không có lượt nào đang chạy trong luồng này.",
      });
      return true;
    }

    if (cmd === "/status") {
      await this.handleStatusCommand(botToken, chatId, topicId, thread, settings, null, userId);
      return true;
    }

    if (cmd === "/threads") {
      await this.handleThreadsCommand(botToken, chatId, topicId);
      return true;
    }

    if (cmd === "/model") {
      await this.handleModelCommand(botToken, chatId, topicId, settings);
      return true;
    }

    if (cmd === "/skills") {
      await this.handleSkillsCommand(botToken, chatId, topicId, thread.threadKey);
      return true;
    }

    if (cmd === "/mcp") {
      await this.handleMcpCommand(botToken, chatId, topicId, thread.codexThreadId);
      return true;
    }

    if (cmd === "/memory") {
      await this.handleMemoryCommand(botToken, chatId, topicId);
      return true;
    }

    if (cmd === "/remember") {
      await this.handleRememberCommand(botToken, chatId, topicId, thread.threadKey, rawText);
      return true;
    }

    if (cmd === "/limits") {
      await this.handleLimitsCommand(botToken, chatId, topicId, settings.gateway.limitWarnThresholdPercent);
      return true;
    }

    if (cmd === "/thinking") {
      await this.handleThinkingCommand(botToken, chatId, topicId, thread, settings);
      return true;
    }

    if (cmd === "/approval" || cmd === "/approve") {
      await this.handleApprovalCommand(botToken, chatId, topicId, userId);
      return true;
    }

    return false;
  }

  private buildNewSessionHtml(
    thread: ReturnType<ThreadStore["getOrCreate"]>,
    settings: ReturnType<SettingsStore["getInternal"]>,
  ): string {
    const currentModel = thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
    const currentEffort = thread.reasoningEffort ?? settings.gateway.reasoningEffort;
    const effortSuffix = thread.reasoningEffort ? "riêng cho luồng" : "mặc định hệ thống";
    return [
      "🆕 Đã tạo phiên hội thoại mới cho luồng này.",
      `• Model: <code>${escapeTelegramHtml(currentModel)}</code>`,
      `• Thinking: <code>${escapeTelegramHtml(currentEffort)}</code> (${effortSuffix})`,
    ].join("\n");
  }

  private async handleStatusCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    thread: ReturnType<ThreadStore["getOrCreate"]>,
    settings: ReturnType<SettingsStore["getInternal"]>,
    editMessageId: number | null = null,
    userId?: string,
  ): Promise<void> {
    const active = this.turnQueue.getActiveTurnsSnapshot();
    const currentModel = thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
    const currentEffort = thread.reasoningEffort ?? settings.gateway.reasoningEffort;
    const effortSuffix = thread.reasoningEffort ? "riêng cho luồng" : "mặc định hệ thống";
    const approvalMode =
      this.approvalModeStore && userId
        ? this.approvalModeStore.getMode(buildApprovalUserScopeKey(userId))
        : null;
    const lines = [
      "📊 <b>Trạng thái Trợ lý</b>",
      `• Luồng: <code>${escapeTelegramHtml(thread.threadKey)}</code>`,
      `• Model hiện tại: <code>${escapeTelegramHtml(currentModel)}</code>`,
      `• Mức thinking: <code>${escapeTelegramHtml(currentEffort)}</code> (${effortSuffix})`,
      ...(approvalMode
        ? [
            `• Chế độ duyệt: <b>${escapeTelegramHtml(formatApprovalModeLabel(approvalMode))}</b> (<code>${escapeTelegramHtml(approvalMode)}</code>)`,
          ]
        : []),
      `• Số lượt đang chạy: <b>${active.length}</b>`,
    ];
    for (const item of active) {
      lines.push(`  ▸ <code>${escapeTelegramHtml(item.threadKey)}</code> (${escapeTelegramHtml(item.statusLine)})`);
    }
    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: lines.join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 Làm mới", callback_data: "cmd:status" },
            MENU_BACK_BUTTON,
          ],
        ],
      },
    });
  }

  private async handleThreadsCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    editMessageId: number | null = null,
  ): Promise<void> {
    const list = this.threadStore.listAll().slice(0, 10);
    const lines = ["🧵 <b>Các luồng gần đây</b>"];
    for (const item of list) {
      lines.push(
        `• <b>${escapeTelegramHtml(item.title || item.threadKey)}</b> — <code>${escapeTelegramHtml(item.threadKey)}</code>`,
      );
    }
    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: lines.join("\n"),
      replyMarkup: {
        inline_keyboard: [[MENU_BACK_BUTTON]],
      },
    });
  }

  private async handleModelCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    settings: ReturnType<SettingsStore["getInternal"]>,
    editMessageId: number | null = null,
  ): Promise<void> {
    const models = await this.homeSync.fetchGatewayModels(
      settings.gateway.baseUrl,
      settings.gateway.allowM365Copilot,
    );
    const rows: InlineButton[][] = [];
    for (const m of models.slice(0, 24)) {
      const callbackData = `mdl:${m.slug}`;
      if (Buffer.byteLength(callbackData, "utf8") > TELEGRAM_CALLBACK_MAX_BYTES) {
        continue;
      }
      rows.push([
        {
          text: `${m.displayName} (${m.slug})`,
          callback_data: callbackData,
        },
      ]);
    }
    rows.push([{ text: "🔄 Dùng mặc định hệ thống", callback_data: "mdl:__default__" }]);
    rows.push([MENU_BACK_BUTTON]);
    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: "🧠 <b>Chọn model cho luồng này:</b>",
      replyMarkup: { inline_keyboard: rows },
    });
  }

  private async handleThinkingCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    thread: ReturnType<ThreadStore["getOrCreate"]>,
    settings: ReturnType<SettingsStore["getInternal"]>,
    editMessageId: number | null = null,
  ): Promise<void> {
    const currentModel = thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
    const catalog = await this.homeSync.fetchGatewayModels(
      settings.gateway.baseUrl,
      settings.gateway.allowM365Copilot,
    );
    const modelMeta = catalog.find((m) => m.slug === currentModel);
    const supportedLevels: ReasoningEffortLevel[] =
      modelMeta && modelMeta.supportedReasoningLevels.length > 0
        ? modelMeta.supportedReasoningLevels.map((l) => l.effort)
        : ["low", "medium", "high"];

    const labelMap: Record<ReasoningEffortLevel, string> = {
      low: "⚡ Thấp (low)",
      medium: "⚖️ Trung bình (medium)",
      high: "🧠 Cao (high)",
    };

    const currentEffort = thread.reasoningEffort ?? settings.gateway.reasoningEffort;
    const modeNote = thread.reasoningEffort ? "riêng cho luồng" : "mặc định hệ thống";
    const levelButtons = supportedLevels.map((lvl) => ({
      text: thread.reasoningEffort === lvl ? `✓ ${labelMap[lvl]}` : labelMap[lvl],
      callback_data: `thk:${lvl}`,
    }));

    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: [
        "🧠 <b>Chọn mức độ thinking cho luồng này:</b>",
        `• Model: <code>${escapeTelegramHtml(currentModel)}</code>`,
        `• Đang dùng: <b>${escapeTelegramHtml(currentEffort)}</b> (${modeNote})`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          levelButtons,
          [
            {
              text: `🔄 Mặc định hệ thống (${settings.gateway.reasoningEffort})`,
              callback_data: "thk:__default__",
            },
          ],
          [MENU_BACK_BUTTON],
        ],
      },
    });
  }

  private pruneApprovalSessions(nowMs = Date.now()): void {
    for (const [token, entry] of this.approvalMenuSessions.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.approvalMenuSessions.delete(token);
      }
    }
    for (const [token, entry] of this.approvalFullConfirmations.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.approvalFullConfirmations.delete(token);
      }
    }
  }

  private clearApprovalFullConfirmationsForUser(userId: string): void {
    for (const [token, entry] of this.approvalFullConfirmations.entries()) {
      if (entry.userId === userId) {
        this.approvalFullConfirmations.delete(token);
      }
    }
  }

  private createApprovalMenuSession(
    userId: string,
    chatId: string,
    topicId: number | null,
  ): string {
    const nowMs = Date.now();
    this.pruneApprovalSessions(nowMs);
    for (const [existingToken, entry] of this.approvalMenuSessions.entries()) {
      if (entry.userId === userId) {
        this.approvalMenuSessions.delete(existingToken);
      }
    }
    this.clearApprovalFullConfirmationsForUser(userId);

    while (this.approvalMenuSessions.size >= APPROVAL_SESSION_MAX_ENTRIES) {
      const oldest = this.approvalMenuSessions.keys().next().value;
      if (oldest === undefined) break;
      this.approvalMenuSessions.delete(oldest);
    }

    const sessionToken = crypto.randomBytes(6).toString("hex");
    this.approvalMenuSessions.set(sessionToken, {
      userId,
      chatId,
      topicId,
      expiresAt: nowMs + APPROVAL_MENU_TTL_MS,
    });
    return sessionToken;
  }

  private createApprovalFullConfirmation(
    userId: string,
    chatId: string,
    topicId: number | null,
    sessionToken: string,
  ): string {
    const nowMs = Date.now();
    this.pruneApprovalSessions(nowMs);
    this.clearApprovalFullConfirmationsForUser(userId);

    while (this.approvalFullConfirmations.size >= APPROVAL_SESSION_MAX_ENTRIES) {
      const oldest = this.approvalFullConfirmations.keys().next().value;
      if (oldest === undefined) break;
      this.approvalFullConfirmations.delete(oldest);
    }

    const confirmToken = crypto.randomBytes(6).toString("hex");
    this.approvalFullConfirmations.set(confirmToken, {
      userId,
      chatId,
      topicId,
      sessionToken,
      expiresAt: nowMs + APPROVAL_FULL_CONFIRM_TTL_MS,
    });
    return confirmToken;
  }

  private async handleApprovalCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    userId: string,
    editMessageId: number | null = null,
  ): Promise<void> {
    if (!this.approvalModeStore) {
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: "⚠️ ApprovalModeStore chưa được gắn vào bot service.",
      });
      return;
    }

    const scopeKey = buildApprovalUserScopeKey(userId);
    const currentMode = this.approvalModeStore.getMode(scopeKey);
    const sessionToken = this.createApprovalMenuSession(userId, chatId, topicId);
    const view = renderApprovalModeView({ userId, currentMode, sessionToken });

    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: view.textHtml,
      replyMarkup: view.replyMarkup,
    });
  }

  private async handleApprovalCallback(params: {
    botToken: string;
    cbId: string;
    chatId: string;
    topicId: number | null;
    messageId: number | null;
    userId: string;
    action: string;
    rest: string[];
  }): Promise<void> {
    const { botToken, cbId, chatId, topicId, messageId, userId, action, rest } = params;
    if (!this.approvalModeStore) {
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: "ApprovalModeStore chưa được gắn.",
        showAlert: true,
      });
      return;
    }

    const nowMs = Date.now();
    const threadKey = buildThreadKey(chatId, topicId);

    if (action === "s") {
      const modeArg = rest[0] || "";
      const sessionToken = rest.slice(1).join(":");
      const session = sessionToken ? this.approvalMenuSessions.get(sessionToken) : undefined;
      if (
        !session ||
        session.expiresAt <= nowMs ||
        session.chatId !== chatId ||
        session.topicId !== topicId
      ) {
        if (session && session.expiresAt <= nowMs) {
          this.approvalMenuSessions.delete(sessionToken);
        }
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Phiên chọn chế độ duyệt đã hết hạn hoặc không còn hợp lệ. Hãy gõ /approval lại.",
          showAlert: true,
        });
        return;
      }

      if (session.userId !== userId) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Bạn không có quyền thao tác trên phiên chọn này.",
          showAlert: true,
        });
        return;
      }

      if (!isApprovalMode(modeArg)) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Chế độ duyệt không hợp lệ.",
          showAlert: true,
        });
        return;
      }

      if (modeArg === "full") {
        const nextSessionToken = this.createApprovalMenuSession(userId, chatId, topicId);
        const confirmToken = this.createApprovalFullConfirmation(
          userId,
          chatId,
          topicId,
          nextSessionToken,
        );
        const confirmView = renderApprovalFullConfirmView({
          userId,
          confirmToken,
          sessionToken: nextSessionToken,
        });
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Vui lòng xác nhận bật chế độ Full access.",
        });
        await this.deliverMenuView({
          botToken,
          chatId,
          topicId,
          editMessageId: messageId,
          textHtml: confirmView.textHtml,
          replyMarkup: confirmView.replyMarkup,
        });
        return;
      }

      const scopeKey = buildApprovalUserScopeKey(userId);
      const savedMode = this.approvalModeStore.setMode(modeArg, scopeKey);
      const label = formatApprovalModeLabel(savedMode);
      this.auditStore.log({
        kind: "approval_mode.changed",
        threadKey,
        actor: `telegram-user:${userId}`,
        summary: `Đặt chế độ duyệt sang ${label} (${savedMode})`,
      });
      this.approvalMenuSessions.delete(sessionToken);
      this.clearApprovalFullConfirmationsForUser(userId);
      const view = renderApprovalModeSavedView({
        userId,
        savedMode,
      });
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: `Đã đặt chế độ duyệt: ${label}`,
      });
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId: messageId,
        textHtml: view.textHtml,
        replyMarkup: view.replyMarkup,
      });
      return;
    }

    if (action === "cf") {
      const confirmToken = rest.join(":");
      const pending = confirmToken ? this.approvalFullConfirmations.get(confirmToken) : undefined;
      if (
        !pending ||
        pending.expiresAt <= nowMs ||
        pending.chatId !== chatId ||
        pending.topicId !== topicId
      ) {
        if (pending && pending.expiresAt <= nowMs) {
          this.approvalFullConfirmations.delete(confirmToken);
        }
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Yêu cầu xác nhận Full access đã hết hạn hoặc đã được sử dụng. Hãy gõ /approval lại.",
          showAlert: true,
        });
        return;
      }

      if (pending.userId !== userId) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Chỉ người dùng đã yêu cầu mới có thể xác nhận Full access.",
          showAlert: true,
        });
        return;
      }

      this.approvalFullConfirmations.delete(confirmToken);
      const session = this.approvalMenuSessions.get(pending.sessionToken);
      if (
        !session ||
        session.expiresAt <= nowMs ||
        session.userId !== userId ||
        session.chatId !== chatId ||
        session.topicId !== topicId
      ) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Phiên chọn chế độ duyệt đã hết hạn. Hãy gõ /approval lại.",
          showAlert: true,
        });
        return;
      }

      const scopeKey = buildApprovalUserScopeKey(userId);
      const savedMode = this.approvalModeStore.setMode("full", scopeKey);
      this.auditStore.log({
        kind: "approval_mode.changed",
        threadKey,
        actor: `telegram-user:${userId}`,
        summary: "Xác nhận đặt chế độ duyệt sang Full access (full)",
      });
      this.approvalMenuSessions.delete(pending.sessionToken);
      this.clearApprovalFullConfirmationsForUser(userId);
      const view = renderApprovalModeSavedView({
        userId,
        savedMode,
      });
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: "Đã xác nhận bật chế độ duyệt: Full access",
      });
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId: messageId,
        textHtml: view.textHtml,
        replyMarkup: view.replyMarkup,
      });
      return;
    }

    if (action === "bk") {
      const sessionToken = rest.join(":");
      const session = sessionToken ? this.approvalMenuSessions.get(sessionToken) : undefined;
      if (
        !session ||
        session.expiresAt <= nowMs ||
        session.chatId !== chatId ||
        session.topicId !== topicId
      ) {
        if (session && session.expiresAt <= nowMs) {
          this.approvalMenuSessions.delete(sessionToken);
        }
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Phiên chọn chế độ duyệt đã hết hạn. Hãy gõ /approval lại.",
          showAlert: true,
        });
        return;
      }

      if (session.userId !== userId) {
        await this.apiClient.answerCallbackQuery({
          botToken,
          callbackQueryId: cbId,
          text: "Bạn không có quyền thao tác trên phiên chọn này.",
          showAlert: true,
        });
        return;
      }

      const nextSessionToken = this.createApprovalMenuSession(userId, chatId, topicId);
      const currentMode = this.approvalModeStore.getMode(buildApprovalUserScopeKey(userId));
      const view = renderApprovalModeView({
        userId,
        currentMode,
        sessionToken: nextSessionToken,
      });
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: "Đã hủy chuyển sang Full access.",
      });
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId: messageId,
        textHtml: view.textHtml,
        replyMarkup: view.replyMarkup,
      });
      return;
    }

    await this.apiClient.answerCallbackQuery({
      botToken,
      callbackQueryId: cbId,
      text: "Thao tác chế độ duyệt không hợp lệ.",
    });
  }

  private async handleSkillsCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    threadKey: string,
    editMessageId: number | null = null,
  ): Promise<void> {
    let skills: v2.SkillMetadata[];
    try {
      skills = sortEnabledSkills(await this.turnQueue.listWorkspaceSkills(true));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: `❌ Không lấy được danh sách skill từ Codex: ${escapeTelegramHtml(msg)}`,
      });
      return;
    }

    if (skills.length === 0) {
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: "ℹ️ Hiện chưa có skill nào đang bật.",
      });
      return;
    }

    this.skillMenuCache.set(threadKey, skills);

    const userSkills = skills.filter((s) => s.scope !== "system");
    const systemSkills = skills.filter((s) => s.scope === "system");
    const lines: string[] = [
      "🧩 <b>Danh sách Skills đang bật</b>",
      "<i>Bấm nút bên dưới để gắn skill cho tin nhắn kế tiếp, hoặc gõ thẳng</i> <code>$tên-skill yêu cầu...</code>",
    ];

    const formatSkillLine = (s: v2.SkillMetadata): string => {
      const desc = truncateText(
        s.interface?.shortDescription || s.shortDescription || s.description || "",
        80,
      );
      return desc
        ? `• <code>${escapeTelegramHtml(s.name)}</code> — ${escapeTelegramHtml(desc)}`
        : `• <code>${escapeTelegramHtml(s.name)}</code>`;
    };

    if (userSkills.length > 0) {
      lines.push("", "<b>Skill cá nhân / Workspace:</b>");
      for (const s of userSkills) lines.push(formatSkillLine(s));
    }
    if (systemSkills.length > 0) {
      lines.push("", "<b>Skill hệ thống:</b>");
      for (const s of systemSkills) lines.push(formatSkillLine(s));
    }

    const rows: InlineButton[][] = [];
    for (let i = 0; i < skills.length; i += 2) {
      const row: InlineButton[] = [
        {
          text: `🧩 ${skills[i].name}`.slice(0, 48),
          callback_data: buildSkillCallbackData(skills[i].name, i),
        },
      ];
      if (i + 1 < skills.length) {
        row.push({
          text: `🧩 ${skills[i + 1].name}`.slice(0, 48),
          callback_data: buildSkillCallbackData(skills[i + 1].name, i + 1),
        });
      }
      rows.push(row);
    }
    rows.push([MENU_BACK_BUTTON]);

    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: lines.join("\n"),
      replyMarkup: { inline_keyboard: rows },
    });
  }

  private resolveMcpDisplayStatus(srv: v2.McpServerStatus): string {
    if (srv.runtimeStatus) {
      return String(srv.runtimeStatus);
    }
    if (srv.toolsError) {
      return "failed";
    }
    if (srv.authStatus === "notLoggedIn") {
      return "authenticationRequired";
    }
    const toolCount = Object.keys(srv.tools || {}).length;
    if (toolCount > 0 || srv.serverInfo !== null) {
      return "ready";
    }
    return "unknown";
  }

  private async handleMcpCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    codexThreadId: string | null = null,
    editMessageId: number | null = null,
  ): Promise<void> {
    let servers: v2.McpServerStatus[];
    try {
      servers = await this.turnQueue.listMcpServerStatus(codexThreadId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: `❌ Không kiểm tra được MCP server: ${escapeTelegramHtml(msg)}`,
      });
      return;
    }

    if (servers.length === 0) {
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: "ℹ️ Không có MCP server nào đang được nạp.",
      });
      return;
    }

    const autoApproveSet = new Set(
      this.settingsStore.getInternal().security?.autoApproveMcpServers ?? ["assistant_telegram"],
    );
    const lines = ["🔌 <b>Trạng thái MCP Servers</b>"];
    for (const srv of servers) {
      const toolCount = Object.keys(srv.tools || {}).length;
      const runtime = this.resolveMcpDisplayStatus(srv);
      const autoNote = autoApproveSet.has(srv.name)
        ? " · ⚡ tự duyệt (auto/full)"
        : " · 🛡️ hỏi thủ công";
      const errNote = srv.toolsError ? ` — ⚠️ ${escapeTelegramHtml(truncateText(srv.toolsError, 100))}` : "";
      lines.push(
        `• <b>${escapeTelegramHtml(srv.name)}</b>: <code>${escapeTelegramHtml(runtime)}</code> · ${toolCount} tool${autoNote}${errNote}`,
      );
    }

    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: lines.join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 Làm mới", callback_data: "cmd:mcp" },
            MENU_BACK_BUTTON,
          ],
        ],
      },
    });
  }

  private async handleMemoryCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    editMessageId: number | null = null,
  ): Promise<void> {
    if (!this.memoryLoader) {
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: "⚠️ Bộ nhớ dài hạn chưa được gắn vào bot service.",
      });
      return;
    }
    const memories = this.memoryLoader.readMemories();
    const view = renderMemoryMessage("notes", memories.notes);
    await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: view.textHtml,
      replyMarkup: view.replyMarkup,
    });
  }

  private async handleRememberCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    threadKey: string,
    rawText: string,
    editMessageId: number | null = null,
  ): Promise<void> {
    if (!this.memoryLoader) {
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: "⚠️ Bộ nhớ dài hạn chưa được gắn vào bot service.",
      });
      return;
    }
    const noteText = rawText.replace(/^\/remember(?:@[A-Za-z0-9_]+)?\s*/i, "").trim();
    if (!noteText) {
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: "ℹ️ Cách dùng: <code>/remember nội dung cần ghi nhớ</code>",
      });
      return;
    }

    const entry = this.memoryLoader.appendNote(noteText);
    this.auditStore.log({
      kind: "memory.remember",
      threadKey,
      actor: "telegram-user",
      summary: `Ghi nhanh vào notes.md: ${truncateText(noteText, 120)}`,
    });
    await this.apiClient.sendMessage({
      botToken,
      chatId,
      topicId,
      textHtml: `✅ Đã ghi vào <code>notes.md</code>:\n<code>${escapeTelegramHtml(entry)}</code>`,
    });
  }

  private getCachedLimitsSnapshot(
    threadKey: string,
  ): { entries: GatewayLimitEntry[]; fetchedAtMs: number } | null {
    const cached = this.limitsSnapshotCache.get(threadKey);
    if (!cached) return null;
    if (Date.now() - cached.fetchedAtMs > LIMITS_SNAPSHOT_TTL_MS) {
      this.limitsSnapshotCache.delete(threadKey);
      return null;
    }
    return cached;
  }

  private saveLimitsSnapshot(
    threadKey: string,
    entries: GatewayLimitEntry[],
    fetchedAtMs: number,
  ): void {
    this.limitsSnapshotCache.delete(threadKey);
    this.limitsSnapshotCache.set(threadKey, { entries, fetchedAtMs });
    while (this.limitsSnapshotCache.size > LIMITS_SNAPSHOT_MAX_ENTRIES) {
      const oldestKey = this.limitsSnapshotCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.limitsSnapshotCache.delete(oldestKey);
    }
  }

  private async handleLimitsCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    warnThreshold: number,
    editMessageId: number | null = null,
    options: {
      filter?: LimitsFilter;
      page?: number;
      useCache?: boolean;
    } = {},
  ): Promise<{ ok: boolean; error?: string }> {
    const filter = options.filter ?? "all";
    const requestedPage = Math.max(0, Math.min(9999, Math.trunc(options.page ?? 0)));

    if (!this.gatewayWatcher) {
      await this.deliverMenuView({
        botToken,
        chatId,
        topicId,
        editMessageId,
        textHtml: "⚠️ Gateway watcher chưa được gắn vào bot service.",
      });
      return { ok: false, error: "Gateway watcher chưa được gắn." };
    }

    const threadKey = buildThreadKey(chatId, topicId);
    const cached = options.useCache ? this.getCachedLimitsSnapshot(threadKey) : null;

    let entries: GatewayLimitEntry[];
    let fetchedAtMs: number;
    if (cached) {
      entries = cached.entries;
      fetchedAtMs = cached.fetchedAtMs;
    } else {
      const result = await this.gatewayWatcher.fetchLimits();
      if (!result.ok) {
        await this.deliverMenuView({
          botToken,
          chatId,
          topicId,
          editMessageId,
          textHtml: [
            "📊 <b>AI QUOTA DASHBOARD</b>",
            "",
            "❌ <b>Không lấy được quota từ Gateway</b>",
            `<code>${escapeTelegramHtml(result.error || "Offline")}</code>`,
          ].join("\n"),
          replyMarkup: {
            inline_keyboard: [
              [
                { text: "🔄 Thử lại", callback_data: `lim:r:${filter}:${requestedPage}` },
                MENU_BACK_BUTTON,
              ],
            ],
          },
        });
        return { ok: false, error: result.error || "Offline" };
      }
      entries = result.entries;
      fetchedAtMs = Date.now();
      this.saveLimitsSnapshot(threadKey, entries, fetchedAtMs);
    }

    const dashboard = formatLimitsDashboard(entries, warnThreshold, {
      filter,
      page: requestedPage,
      fetchedAt: fetchedAtMs,
    });
    const replyMarkup = buildLimitsReplyMarkup({
      filter: dashboard.filter,
      page: dashboard.page,
      totalPages: dashboard.totalPages,
    });

    const delivery = await this.deliverMenuView({
      botToken,
      chatId,
      topicId,
      editMessageId,
      textHtml: dashboard.textHtml,
      replyMarkup,
    });
    if (!delivery.ok) {
      return {
        ok: false,
        error: delivery.error || "Không thể cập nhật tin nhắn quota.",
      };
    }
    return { ok: true };
  }

  private async resolvePlaceholderForFinal(
    botToken: string,
    chatId: string,
    threadKey: string,
    placeholderId: number | null,
    forceReplace = false,
  ): Promise<number | null> {
    const state = this.activePlaceholderByThread.get(threadKey);
    if (state && state.messageId === placeholderId) {
      this.activePlaceholderByThread.delete(threadKey);
    }
    if (!placeholderId || (!forceReplace && !state?.dirty)) {
      return placeholderId;
    }

    const del = await this.apiClient
      .deleteMessage({ botToken, chatId, messageId: placeholderId })
      .catch(() => ({ ok: false }));
    if (!del.ok) {
      await this.apiClient
        .editMessageText({
          botToken,
          chatId,
          messageId: placeholderId,
          textHtml: "✅ <i>Đã xử lý xong (xem kết quả bên dưới).</i>",
          replyMarkup: { inline_keyboard: [] },
        })
        .catch(() => {});
    }
    return null;
  }

  private async runAssistantTurn(params: {
    botToken: string;
    chatId: string;
    topicId: number | null;
    topicTitle: string;
    userId: string;
    isPrivateDm: boolean;
    promptText: string;
    localImages: string[];
    skills?: TurnSkillInput[];
    replyToMessageId: number | null;
  }): Promise<void> {
    const thread = this.threadStore.getOrCreate(params.chatId, params.topicId, params.topicTitle);
    const settings = this.settingsStore.getInternal();
    const targetModel = thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
    const targetProvider = inferProviderFromSlug(targetModel);
    const activeSnapshot = this.turnQueue.getActiveTurnsSnapshot?.() ?? [];
    const blockingTurn = activeSnapshot.find(
      (item) => item.threadKey === thread.threadKey || item.provider === targetProvider,
    );
    const initialQueueHtml = blockingTurn
      ? `⏳ <b>Đang xếp hàng chờ lượt khác...</b>\n<i>Đang chạy: <code>${escapeTelegramHtml(blockingTurn.threadKey)}</code> (${escapeTelegramHtml(blockingTurn.statusLine)})</i>`
      : "⏳ <b>Đang xếp hàng &amp; khởi chạy trợ lý...</b>";

    let placeholderId: number | null = null;
    const placeholder = await this.apiClient.sendMessage({
      botToken: params.botToken,
      chatId: params.chatId,
      topicId: params.topicId,
      replyToMessageId: params.replyToMessageId,
      textHtml: initialQueueHtml,
      replyMarkup: {
        inline_keyboard: [[{ text: "⏹ Dừng", callback_data: `stop:${thread.threadKey}` }]],
      },
    });
    placeholderId = placeholder.ok ? (placeholder.result?.message_id ?? null) : null;
    if (placeholderId) {
      this.activePlaceholderByThread.set(thread.threadKey, {
        messageId: placeholderId,
        dirty: false,
      });
    }

    let lastRendered = "";
    let finished = false;
    let editChain = Promise.resolve();
    let hasShownAnsweringState = false;

    const enqueueProgressUpdate = (nextPayload: string): void => {
      if (finished) return;
      if (!placeholderId || this.activePlaceholderByThread.get(thread.threadKey)?.dirty) {
        return;
      }
      if (nextPayload === lastRendered) return;
      lastRendered = nextPayload;
      editChain = editChain
        .then(async () => {
          if (finished || !placeholderId || this.activePlaceholderByThread.get(thread.threadKey)?.dirty) return;
          await this.apiClient.editMessageText({
            botToken: params.botToken,
            chatId: params.chatId,
            messageId: placeholderId,
            textHtml: nextPayload,
            replyMarkup: {
              inline_keyboard: [[{ text: "⏹ Dừng", callback_data: `stop:${thread.threadKey}` }]],
            },
          });
        })
        .catch(() => {});
    };

    const formatStreamingHtml = (
      evt: import("../codex/turn-queue-manager.js").TurnProgressEvent,
    ): string => formatLiveProgressHtml(evt, STREAM_PREVIEW_MAX_CHARS);

    const typingTimer = setInterval(() => {
      void this.apiClient.sendChatAction({
        botToken: params.botToken,
        chatId: params.chatId,
        topicId: params.topicId,
        action: "typing",
      });
    }, 4500);

    const deliverLegacyFinalText = async (
      targetId: number | null,
      options: {
        textHtml: string;
        parseMode?: "HTML" | "MarkdownV2";
        fallbackPlainText?: string;
        replyMarkup?: unknown;
      },
    ): Promise<void> => {
      if (targetId) {
        await this.apiClient.editMessageText({
          botToken: params.botToken,
          chatId: params.chatId,
          messageId: targetId,
          textHtml: options.textHtml,
          parseMode: options.parseMode,
          fallbackPlainText: options.fallbackPlainText,
          replyMarkup: options.replyMarkup ?? { inline_keyboard: [] },
        });
      } else {
        await this.apiClient.sendMessage({
          botToken: params.botToken,
          chatId: params.chatId,
          topicId: params.topicId,
          replyToMessageId: params.replyToMessageId,
          textHtml: options.textHtml,
          parseMode: options.parseMode,
          fallbackPlainText: options.fallbackPlainText,
          ...(options.replyMarkup !== undefined ? { replyMarkup: options.replyMarkup } : {}),
        });
      }
    };

    const deliverLegacyBody = async (
      finalBody: string,
      footerMeta?: TurnFooterMeta,
      finalReplyMarkup?: unknown,
    ): Promise<void> => {
      const targetId = await this.resolvePlaceholderForFinal(
        params.botToken,
        params.chatId,
        thread.threadKey,
        placeholderId,
      );
      const mdWithFooter = footerMeta
        ? `${finalBody}\n\n${formatTurnFooterMarkdown(footerMeta)}`
        : finalBody;
      const plainWithFooter = footerMeta
        ? `${finalBody}\n\n${formatTurnFooterPlain(footerMeta)}`
        : finalBody;
      const htmlWithFooter = footerMeta
        ? `${escapeTelegramHtml(finalBody)}\n\n${formatTurnFooterHtml(footerMeta)}`
        : escapeTelegramHtml(finalBody);

      const convertedMdV2 =
        mdWithFooter.length <= LONG_MESSAGE_THRESHOLD
          ? convertMarkdownToTelegramV2(mdWithFooter)
          : null;

      if (mdWithFooter.length <= LONG_MESSAGE_THRESHOLD && convertedMdV2 && convertedMdV2.length <= 4096) {
        await deliverLegacyFinalText(targetId, {
          textHtml: convertedMdV2,
          parseMode: "MarkdownV2",
          fallbackPlainText: plainWithFooter,
          replyMarkup: finalReplyMarkup,
        });
      } else if (htmlWithFooter.length <= LONG_MESSAGE_THRESHOLD) {
        await deliverLegacyFinalText(targetId, {
          textHtml: htmlWithFooter,
          replyMarkup: finalReplyMarkup,
        });
      } else {
        const footerHtml = footerMeta ? `\n\n${formatTurnFooterHtml(footerMeta)}` : "";
        const excerpt = `${escapeTelegramHtml(finalBody.slice(0, 1500))}...\n\n📄 <i>Nội dung đầy đủ được đính kèm bên dưới.</i>${footerHtml}`;
        await deliverLegacyFinalText(targetId, {
          textHtml: excerpt,
          replyMarkup: finalReplyMarkup,
        });
        await this.apiClient.sendDocumentBuffer({
          botToken: params.botToken,
          chatId: params.chatId,
          topicId: params.topicId,
          fileName: `assistant-reply-${Date.now()}.md`,
          buffer: Buffer.from(finalBody, "utf8"),
          mimeType: "text/markdown; charset=utf-8",
        });
      }
    };

    try {
      const result = await this.turnQueue.enqueueTurn({
        chatId: params.chatId,
        topicId: params.topicId,
        topicTitle: params.topicTitle,
        userId: params.userId,
        promptText: params.promptText,
        localImages: params.localImages,
        skills: params.skills,
        onProgress: (evt) => {
          if (finished) return;
          if (!placeholderId || this.activePlaceholderByThread.get(thread.threadKey)?.dirty) {
            return;
          }
          if (evt.type === "delta") {
            if (hasShownAnsweringState) return;
            hasShownAnsweringState = true;
          } else {
            hasShownAnsweringState = false;
          }
          enqueueProgressUpdate(formatStreamingHtml(evt));
        },
      });

      finished = true;
      await editChain;

      const finalBody =
        result.status === "completed"
          ? result.finalText.trim() || "✅ Đã hoàn tất."
          : result.status === "interrupted"
            ? `⏹ Đã dừng theo yêu cầu.${result.finalText ? `\n\n${result.finalText}` : ""}`
            : `❌ Lỗi: ${result.error || "Không xác định"}`;

      const footerMeta: TurnFooterMeta = {
        model: result.model,
        reasoningEffort: result.reasoningEffort,
        workedMs: result.workedMs,
        approvalWaitMs: result.approvalWaitMs,
      };
      const footerMarkdown = formatTurnFooterMarkdown(footerMeta);
      const savedLog =
        result.activities.length > 0
          ? this.saveTurnLogRecord({
              turnId: result.turnId || `turn_${Date.now()}`,
              threadKey: thread.threadKey,
              model: result.model,
              reasoningEffort: result.reasoningEffort,
              status: result.status,
              workedMs: result.workedMs,
              approvalWaitMs: result.approvalWaitMs,
              activities: result.activities,
            })
          : null;
      const finalReplyMarkup = buildTurnReplyMarkup(savedLog?.id ?? null, result.activities);
      const finalRichBody = `${finalBody}\n\n${footerMarkdown}`;

      if (finalRichBody.length <= RICH_MESSAGE_MAX_CHARS) {
        const richRes = await this.apiClient.sendRichMessage({
          botToken: params.botToken,
          chatId: params.chatId,
          topicId: params.topicId,
          replyToMessageId: params.replyToMessageId,
          richMessage: { markdown: finalRichBody },
          ...(finalReplyMarkup ? { replyMarkup: finalReplyMarkup } : {}),
        });
        if (richRes.ok) {
          await this.resolvePlaceholderForFinal(
            params.botToken,
            params.chatId,
            thread.threadKey,
            placeholderId,
            true,
          );
        } else {
          await deliverLegacyBody(finalBody, footerMeta, finalReplyMarkup);
        }
      } else {
        const richExcerpt = `${finalBody.slice(0, 1500)}...\n\n📄 *Nội dung đầy đủ được đính kèm bên dưới.*\n\n${footerMarkdown}`;
        const richRes = await this.apiClient.sendRichMessage({
          botToken: params.botToken,
          chatId: params.chatId,
          topicId: params.topicId,
          replyToMessageId: params.replyToMessageId,
          richMessage: { markdown: richExcerpt },
          ...(finalReplyMarkup ? { replyMarkup: finalReplyMarkup } : {}),
        });
        if (richRes.ok) {
          await this.resolvePlaceholderForFinal(
            params.botToken,
            params.chatId,
            thread.threadKey,
            placeholderId,
            true,
          );
        } else {
          const targetId = await this.resolvePlaceholderForFinal(
            params.botToken,
            params.chatId,
            thread.threadKey,
            placeholderId,
          );
          const excerptHtml = `${escapeTelegramHtml(finalBody.slice(0, 1500))}...\n\n📄 <i>Nội dung đầy đủ được đính kèm bên dưới.</i>\n\n${formatTurnFooterHtml(footerMeta)}`;
          await deliverLegacyFinalText(targetId, {
            textHtml: excerptHtml,
            replyMarkup: finalReplyMarkup,
          });
        }
        await this.apiClient.sendDocumentBuffer({
          botToken: params.botToken,
          chatId: params.chatId,
          topicId: params.topicId,
          fileName: `assistant-reply-${Date.now()}.md`,
          buffer: Buffer.from(finalBody, "utf8"),
          mimeType: "text/markdown; charset=utf-8",
        });
      }
    } catch (error) {
      finished = true;
      await editChain;
      const targetPlaceholderId = await this.resolvePlaceholderForFinal(
        params.botToken,
        params.chatId,
        thread.threadKey,
        placeholderId,
      );
      const msg = error instanceof Error ? error.message : String(error);
      await deliverLegacyFinalText(targetPlaceholderId, {
        textHtml: `❌ <b>Lỗi xử lý:</b> ${escapeTelegramHtml(msg)}`,
      });
    } finally {
      clearInterval(typingTimer);
    }
  }
}
