import type { GatewayLimitEntry, GatewayLimitWindow } from "../gateway/gateway-health-watcher.js";
import { escapeTelegramHtml } from "./telegram-api-client.js";

const HO_CHI_MINH_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Ho_Chi_Minh",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export const TELEGRAM_MESSAGE_MAX_CHARS = 4096;
const DEFAULT_PAGE_MAX_CHARS = 3900;
const PAGE_FOOTER_RESERVE_CHARS = 48;

export type LimitsFilter = "all" | "warnings" | "chatgpt" | "gemini" | "aistudio" | "m365";
export type LimitsProviderGroupKey = "chatgpt" | "gemini" | "aistudio" | "m365" | "other";

export interface FormatLimitsOptions {
  filter?: LimitsFilter;
  page?: number;
  fetchedAt?: Date | string | number | null;
  maxChars?: number;
}

export interface FormattedLimitsDashboard {
  textHtml: string;
  page: number;
  totalPages: number;
  filter: LimitsFilter;
  totalEntries: number;
  filteredEntries: number;
  warningCount: number;
}

export interface LimitsInlineButton {
  text: string;
  callback_data: string;
}

export interface LimitsInlineKeyboardMarkup {
  inline_keyboard: LimitsInlineButton[][];
}

const FILTER_LABELS: Record<LimitsFilter, string> = {
  all: "Tất cả",
  warnings: "Cảnh báo",
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  aistudio: "Google AI Studio",
  m365: "M365 Copilot",
};

const CHATGPT_ALIASES = new Set(["chatgpt", "chat-gpt", "chatgpt-web"]);
const GEMINI_ALIASES = new Set(["gemini", "gemini-web", "google-gemini"]);
const AISTUDIO_ALIASES = new Set([
  "aistudio",
  "ai-studio",
  "google-ai-studio",
  "google-aistudio",
]);
const M365_ALIASES = new Set([
  "m365-copilot",
  "m365_copilot",
  "m365",
  "copilot",
  "microsoft-copilot",
  "m365copilot",
]);

const BUCKET_LABEL_MAP: Record<string, string> = {
  "5h": "Khung 5 giờ",
  "5hr": "Khung 5 giờ",
  "5-hour": "Khung 5 giờ",
  "5 hour": "Khung 5 giờ",
  "5 hours": "Khung 5 giờ",
  "5h limit": "Khung 5 giờ",
  "5-hour limit": "Khung 5 giờ",
  "5 hour limit": "Khung 5 giờ",
  "5h window": "Khung 5 giờ",
  session: "Khung 5 giờ",
  "7d": "Khung 7 ngày",
  "7-day": "Khung 7 ngày",
  "7 day": "Khung 7 ngày",
  "7 days": "Khung 7 ngày",
  "7d limit": "Khung 7 ngày",
  "7d window": "Khung 7 ngày",
  weekly: "Khung 7 ngày",
  "weekly limit": "Khung 7 ngày",
  week: "Khung 7 ngày",
  "1w": "Khung 7 ngày",
  "24h": "Khung 24 giờ",
  "1d": "Khung 24 giờ",
  "1-day": "Khung 24 giờ",
  "24h limit": "Khung 24 giờ",
  daily: "Khung 24 giờ",
  "daily limit": "Khung 24 giờ",
  day: "Khung 24 giờ",
  "1h": "Khung 1 giờ",
  "1hr": "Khung 1 giờ",
  "1-hour": "Khung 1 giờ",
  hourly: "Khung 1 giờ",
  "hourly limit": "Khung 1 giờ",
  hour: "Khung 1 giờ",
  "30d": "Khung tháng",
  monthly: "Khung tháng",
  "monthly limit": "Khung tháng",
  month: "Khung tháng",
  primary: "Hạn mức chính",
  secondary: "Hạn mức phụ",
};

const STRUCTURED_DATETIME_WITH_TZ_REGEX =
  /(?:^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$)|(?:\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:GMT|UTC|[+-]\d{2}:?\d{2})\b)/i;

const RELATIVE_RESET_REGEX =
  /^(?:resets?\s+)?(in\s+)?((?:(?:\d+\s*(?:days?|d)\s*))?(?:(?:\d+\s*(?:hours?|hrs?|hr|h)\s*))?(?:(?:\d+\s*(?:minutes?|mins?|min|m)\s*))?(?:(?:\d+\s*(?:seconds?|secs?|sec|s)\s*))?)$/i;

function isValidPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function formatDatePartsHoChiMinh(date: Date): string | null {
  if (Number.isNaN(date.getTime())) return null;
  const parts = HO_CHI_MINH_FORMATTER.formatToParts(date);
  const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  const day = getPart("day");
  const month = getPart("month");
  const hour = getPart("hour");
  const minute = getPart("minute");
  if (!day || !month || !hour || !minute) return null;
  return `${day}/${month} ${hour}:${minute}`;
}

function formatFetchedTimestamp(input?: Date | string | number | null): string {
  let date: Date;
  if (input instanceof Date) {
    date = Number.isNaN(input.getTime()) ? new Date() : input;
  } else if (typeof input === "number" && Number.isFinite(input) && input > 0) {
    const ms = input < 1e12 ? input * 1000 : input;
    date = new Date(ms);
  } else if (typeof input === "string" && input.trim()) {
    const parsed = new Date(input.trim());
    date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  } else {
    date = new Date();
  }
  return formatDatePartsHoChiMinh(date) ?? formatDatePartsHoChiMinh(new Date()) ?? "";
}

/**
 * Chuẩn hóa chuỗi bộ lọc từ callback hoặc tham số.
 */
export function parseLimitsFilter(raw?: string | null): LimitsFilter {
  const normalized = String(raw || "").trim().toLowerCase();
  if (normalized === "warnings" || normalized === "warn") return "warnings";
  if (normalized === "chatgpt" || CHATGPT_ALIASES.has(normalized)) return "chatgpt";
  if (normalized === "gemini" || GEMINI_ALIASES.has(normalized)) return "gemini";
  if (normalized === "aistudio" || AISTUDIO_ALIASES.has(normalized)) return "aistudio";
  if (normalized === "m365" || M365_ALIASES.has(normalized)) return "m365";
  return "all";
}

/**
 * Ánh xạ providerId (bao gồm alias) về nhóm hiển thị chuẩn và thứ tự ưu tiên trên dashboard.
 */
export function resolveLimitsProviderGroup(providerId: string): {
  key: LimitsProviderGroupKey;
  label: string;
  order: number;
} {
  const raw = String(providerId || "").trim();
  const normalized = raw.toLowerCase();
  if (CHATGPT_ALIASES.has(normalized)) {
    return { key: "chatgpt", label: "ChatGPT", order: 0 };
  }
  if (GEMINI_ALIASES.has(normalized)) {
    return { key: "gemini", label: "Gemini", order: 1 };
  }
  if (AISTUDIO_ALIASES.has(normalized)) {
    return { key: "aistudio", label: "Google AI Studio", order: 2 };
  }
  if (M365_ALIASES.has(normalized)) {
    return { key: "m365", label: "M365 Copilot", order: 3 };
  }
  return { key: "other", label: raw || "Khác", order: 4 };
}

/**
 * Chuẩn hóa phần trăm đã sử dụng từ bucket/window, suy ra từ remainingPercent khi hợp lệ,
 * và giữ nguyên null nếu không có dữ liệu số hợp lệ.
 */
export function resolveWindowUsedPercent(window: GatewayLimitWindow): number | null {
  if (isValidPercent(window.usedPercent)) return window.usedPercent;
  if (isValidPercent(window.percentUsed)) return window.percentUsed;
  if (isValidPercent(window.remainingPercent)) return 100 - window.remainingPercent;
  return null;
}

const ELLIPSIS = "…";

/**
 * Cắt chuỗi raw sao cho sau khi escape HTML không vượt quá `maxEscapedChars`
 * và không bao giờ cắt đôi surrogate pair (emoji/Unicode).
 */
function fitRawTextToEscapedBudget(
  rawText: string,
  maxEscapedChars: number,
): { fitted: string; rest: string } {
  const budget = Math.max(0, Math.trunc(maxEscapedChars));
  if (!rawText || budget === 0) {
    return { fitted: "", rest: rawText };
  }
  let rawEnd = 0;
  let escapedLen = 0;
  for (const ch of rawText) {
    const chEscapedLen = ch === "&" ? 5 : ch === "<" || ch === ">" ? 4 : ch.length;
    if (escapedLen + chEscapedLen > budget) {
      break;
    }
    escapedLen += chEscapedLen;
    rawEnd += ch.length;
  }
  if (rawEnd === 0 && rawText.length > 0) {
    const first = Array.from(rawText)[0] ?? "";
    return { fitted: first, rest: rawText.slice(first.length) };
  }
  return {
    fitted: rawText.slice(0, rawEnd),
    rest: rawText.slice(rawEnd),
  };
}

/**
 * Rút gọn chuỗi raw kèm dấu `…` sao cho sau khi escape HTML không vượt `maxEscapedChars`,
 * an toàn với surrogate pair.
 */
function truncateRawForEscapedBudget(rawText: string, maxEscapedChars: number): string {
  const clean = String(rawText || "").trim();
  if (!clean) return "";
  if (escapeTelegramHtml(clean).length <= maxEscapedChars) {
    return clean;
  }
  const budget = Math.max(1, Math.trunc(maxEscapedChars) - ELLIPSIS.length);
  const { fitted } = fitRawTextToEscapedBudget(clean, budget);
  const trimmed = fitted.trimEnd();
  return `${trimmed || fitted}${ELLIPSIS}`;
}

/**
 * Định dạng phần trăm đã dùng: giữ nguyên số nguyên, hiển thị tối đa 1 chữ số thập phân khi cần,
 * tránh hiển thị `100%` khi giá trị dưới 100 và tránh `0%` khi giá trị dương.
 */
export function formatQuotaPercent(usedPercent: number): string {
  if (!Number.isFinite(usedPercent) || usedPercent <= 0) {
    return "0%";
  }
  if (usedPercent >= 100) {
    return "100%";
  }
  if (Number.isInteger(usedPercent)) {
    return `${usedPercent}%`;
  }
  const rounded = Math.round(usedPercent * 10) / 10;
  if (rounded >= 100) {
    return "99.9%";
  }
  if (rounded <= 0) {
    return "0.1%";
  }
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

/**
 * Tạo thanh tiến độ Unicode 10 ô `█`/`░` cho phần trăm đã dùng (0..100).
 */
export function renderQuotaProgressBar(usedPercent: number, width = 10): string {
  const safeWidth = Math.max(1, Math.trunc(width));
  const clamped = Math.max(0, Math.min(100, Number.isFinite(usedPercent) ? usedPercent : 0));
  const filled = Math.round((clamped / 100) * safeWidth);
  return `${"█".repeat(filled)}${"░".repeat(safeWidth - filled)}`;
}

function translateBaseBucketLabel(trimmed: string): string {
  const mapped = BUCKET_LABEL_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;

  const hourMatch = trimmed.match(/^(\d+)\s*-?\s*hours?\s+limit$/i);
  if (hourMatch) {
    return `Khung ${hourMatch[1]} giờ`;
  }

  const dayMatch = trimmed.match(/^(\d+)\s*-?\s*days?\s+limit$/i);
  if (dayMatch) {
    return `Khung ${dayMatch[1]} ngày`;
  }

  return trimmed;
}

/**
 * Chuẩn hóa nhãn bucket/window phổ biến sang tiếng Việt, giữ nguyên phạm vi Code Review và tên model riêng.
 */
export function normalizeLimitBucketLabel(label?: string | null): string {
  const trimmed = String(label || "").trim();
  if (!trimmed) return "Hạn mức";

  const codeReviewMatch = trimmed.match(/^code review\s*[·•-]\s*(.+)$/i);
  if (codeReviewMatch) {
    const inner = translateBaseBucketLabel(codeReviewMatch[1].trim());
    return `Code Review · ${inner}`;
  }

  return translateBaseBucketLabel(trimmed);
}

function normalizeAmbiguityFreeResetText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";

  const match = trimmed.match(RELATIVE_RESET_REGEX);
  if (!match) return trimmed;

  const hasInPrefix = Boolean(match[1]);
  const body = (match[2] || "").trim();
  if (!body) return trimmed;

  const parts: string[] = [];
  const dayMatch = body.match(/(\d+)\s*(?:days?|d)\b/i);
  const hourMatch = body.match(/(\d+)\s*(?:hours?|hrs?|hr|h)\b/i);
  const minMatch = body.match(/(\d+)\s*(?:minutes?|mins?|min|m)\b/i);
  const secMatch = body.match(/(\d+)\s*(?:seconds?|secs?|sec|s)\b/i);

  if (dayMatch) parts.push(`${dayMatch[1]} ngày`);
  if (hourMatch) parts.push(`${hourMatch[1]} giờ`);
  if (minMatch) parts.push(`${minMatch[1]} phút`);
  if (secMatch) parts.push(`${secMatch[1]} giây`);

  if (parts.length === 0) return trimmed;
  return hasInPrefix ? `${parts.join(" ")} nữa` : parts.join(" ");
}

/**
 * Định dạng thời điểm reset: ưu tiên `resetAt` có cấu trúc theo `dd/MM HH:mm` (`Asia/Ho_Chi_Minh`),
 * fallback về `resetText` nếu `resetAt` thiếu hoặc không xác định được timezone/ngày rõ ràng.
 */
export function formatLimitResetTime(
  resetAt?: string | number | null,
  resetText?: string | null,
): string | null {
  if (resetAt !== null && resetAt !== undefined && String(resetAt).trim() !== "") {
    let date: Date | null = null;
    if (typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > 0) {
      const ms = resetAt < 1e12 ? resetAt * 1000 : resetAt;
      date = new Date(ms);
    } else if (typeof resetAt === "string") {
      const raw = resetAt.trim();
      if (/^\d+(\.\d+)?$/.test(raw)) {
        const num = Number(raw);
        if (Number.isFinite(num) && num > 0) {
          const ms = num < 1e12 ? num * 1000 : num;
          date = new Date(ms);
        }
      } else if (STRUCTURED_DATETIME_WITH_TZ_REGEX.test(raw)) {
        date = new Date(raw);
      }
    }

    if (date) {
      const formatted = formatDatePartsHoChiMinh(date);
      if (formatted) return formatted;
    }
  }

  if (typeof resetText === "string" && resetText.trim()) {
    const normalized = normalizeAmbiguityFreeResetText(resetText);
    return normalized || null;
  }
  return null;
}

/**
 * Phân biệt entry không hỗ trợ đo quota trực tiếp đang ở trạng thái cooldown thụ động (`exhausted`).
 * Các provider được hỗ trợ (ChatGPT/Gemini) có status `exhausted` là hết quota bình thường, không phải cooldown thụ động.
 */
export function isPassiveExhaustedEntry(entry: GatewayLimitEntry): boolean {
  const statusLower = String(entry.status || "").trim().toLowerCase();
  return entry.support === "unsupported" && statusLower === "exhausted";
}

function isStatusIssueStatus(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s === "signed_out" || s === "challenge" || s === "error";
}

function isCooldownStatus(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s === "cooldown" || s === "rate_limited";
}

function isCreditsBucket(window: GatewayLimitWindow): boolean {
  const idLower = String(window.id || "").trim().toLowerCase();
  const labelLower = String(window.label || "").trim().toLowerCase();
  return idLower === "credits" || labelLower === "credits";
}

/**
 * Xác định một entry có nằm trong nhóm cảnh báo hay không:
 * bao gồm quota đạt threshold, exhausted, cooldown, signed_out/challenge/error;
 * entry unsupported bình thường không phải cảnh báo.
 */
export function isWarningLimitEntry(entry: GatewayLimitEntry, warnThreshold: number): boolean {
  const threshold = Number.isFinite(warnThreshold)
    ? Math.max(0, Math.min(100, warnThreshold))
    : 80;
  const statusLower = String(entry.status || "").trim().toLowerCase();

  if (isStatusIssueStatus(statusLower)) return true;
  if (isCooldownStatus(statusLower)) return true;
  if (isPassiveExhaustedEntry(entry)) return true;
  if (statusLower === "exhausted") return true;

  const quotaWindows = entry.windows.filter((w) => !isCreditsBucket(w));
  for (const w of quotaWindows) {
    const sev = String(w.severity || "").trim().toLowerCase();
    if (sev === "cooldown" || sev === "exhausted") return true;
    if (entry.support !== "unsupported") {
      const usedPct = resolveWindowUsedPercent(w);
      if (usedPct !== null && (usedPct >= 100 || usedPct >= threshold)) {
        return true;
      }
    }
  }

  return false;
}

function formatCreditsBucketLine(window: GatewayLimitWindow): string | null {
  const parts: string[] = [];
  const remaining = typeof window.remainingText === "string" ? window.remainingText.trim() : "";
  const used = typeof window.usedText === "string" ? window.usedText.trim() : "";
  const reset = typeof window.resetText === "string" ? window.resetText.trim() : "";

  if (remaining) {
    if (/^unlimited(?:\s+credits)?$/i.test(remaining)) {
      parts.push("Không giới hạn");
    } else {
      const remMatch = remaining.match(/^(.+?)\s+credits?\s+remaining$/i);
      if (remMatch) {
        parts.push(`${escapeTelegramHtml(remMatch[1].trim())} credits còn lại`);
      } else {
        parts.push(escapeTelegramHtml(remaining));
      }
    }
  } else if (used) {
    parts.push(escapeTelegramHtml(used));
  }

  if (reset) {
    const passMatch = reset.match(/^(\d+)\s+reset\s+pass(?:es)?\s+available$/i);
    if (passMatch) {
      parts.push(`${passMatch[1]} reset pass khả dụng`);
    } else {
      const formattedReset = formatLimitResetTime(window.resetAt, reset);
      parts.push(escapeTelegramHtml(formattedReset ?? reset));
    }
  } else if (window.resetAt !== null && window.resetAt !== undefined) {
    const formattedReset = formatLimitResetTime(window.resetAt, null);
    if (formattedReset) {
      parts.push(`↻ ${escapeTelegramHtml(formattedReset)}`);
    }
  }

  if (parts.length === 0) return null;
  return `  💳 Credits: ${parts.join(" · ")}`;
}

function formatCreditsLine(credits: GatewayLimitEntry["credits"]): string | null {
  if (credits === null || credits === undefined) return null;
  if (typeof credits === "string") {
    const trimmed = credits.trim();
    return trimmed ? `  💳 Credits: ${escapeTelegramHtml(trimmed)}` : null;
  }
  if (typeof credits === "number") {
    return Number.isFinite(credits) ? `  💳 Credits: ${credits}` : null;
  }
  if (typeof credits === "object") {
    if (credits.unlimited === true) {
      return "  💳 Credits: Không giới hạn";
    }
    const unit =
      typeof credits.unit === "string" && credits.unit.trim()
        ? ` ${escapeTelegramHtml(credits.unit.trim())}`
        : "";
    if (
      credits.balance !== null &&
      credits.balance !== undefined &&
      String(credits.balance).trim() !== ""
    ) {
      return `  💳 Credits: ${escapeTelegramHtml(String(credits.balance).trim())}${unit}`;
    }
    if (
      credits.remaining !== null &&
      credits.remaining !== undefined &&
      String(credits.remaining).trim() !== ""
    ) {
      return `  💳 Credits còn lại: ${escapeTelegramHtml(String(credits.remaining).trim())}${unit}`;
    }
    if (credits.hasCredits === true) {
      return "  💳 Credits: Có";
    }
  }
  return null;
}

function formatStatusIssueLine(status: string): string {
  const s = status.trim().toLowerCase();
  if (s === "signed_out") {
    return "  ⚠️ Chưa đăng nhập (<code>signed_out</code>)";
  }
  if (s === "challenge") {
    return "  ⚠️ Cần xác minh (<code>challenge</code>)";
  }
  return `  ⚠️ Lỗi kiểm tra (<code>${escapeTelegramHtml(status)}</code>)`;
}

function splitPlainTextChunks(rawText: string, maxEscapedChunkChars: number): string[] {
  let remaining = rawText.trim();
  if (!remaining) return [];
  const budget = Math.max(40, Math.trunc(maxEscapedChunkChars));
  const chunks: string[] = [];
  while (remaining.length > 0) {
    if (escapeTelegramHtml(remaining).length <= budget) {
      chunks.push(remaining);
      break;
    }
    const { fitted, rest } = fitRawTextToEscapedBudget(remaining, budget);
    const trimmedFitted = fitted.trimEnd();
    chunks.push(trimmedFitted || fitted);
    remaining = rest.trimStart();
  }
  return chunks;
}

type RenderedUnit =
  | { kind: "bucket"; rawLabel: string; headerSuffix: string; secondLine: string }
  | { kind: "plain"; rawText: string; prefix: string }
  | { kind: "html"; html: string };

interface RenderedProfile {
  rawName: string;
  rawPlan: string;
  badgeSuffix: string;
  header: string;
  units: RenderedUnit[];
}

interface ProviderGroupBucket {
  mapKey: string;
  label: string;
  order: number;
  profiles: RenderedProfile[];
}

function buildProfileHeaderHtml(
  rawName: string,
  rawPlan: string,
  badgeSuffix: string,
  maxChars?: number,
): string {
  const build = (name: string, plan: string): string => {
    const title = escapeTelegramHtml(name);
    const planBadge = plan ? ` · <i>${escapeTelegramHtml(plan)}</i>` : "";
    return `<b>${title}</b>${planBadge}${badgeSuffix}`;
  };

  let name = rawName;
  let plan = rawPlan;
  let html = build(name, plan);
  if (maxChars === undefined || html.length <= maxChars) {
    return html;
  }

  // Rút gọn plan trước nếu cần, sau đó rút gọn tên profile để giữ nguyên badge trạng thái.
  if (plan) {
    const withoutPlan = build(name, "");
    const planBudget = maxChars - withoutPlan.length - " · <i></i>".length;
    if (planBudget >= 6) {
      plan = truncateRawForEscapedBudget(plan, planBudget);
    } else {
      plan = "";
    }
    html = build(name, plan);
    if (html.length <= maxChars) {
      return html;
    }
  }

  const fixedLen = `<b></b>${plan ? ` · <i>${escapeTelegramHtml(plan)}</i>` : ""}${badgeSuffix}`.length;
  const nameBudget = Math.max(8, maxChars - fixedLen);
  name = truncateRawForEscapedBudget(name, nameBudget);
  return build(name, plan);
}

function renderUnitHtml(unit: RenderedUnit, maxChars?: number): string {
  if (unit.kind === "html") {
    return unit.html;
  }
  if (unit.kind === "plain") {
    const text =
      maxChars !== undefined
        ? truncateRawForEscapedBudget(unit.rawText, Math.max(10, maxChars - unit.prefix.length))
        : unit.rawText;
    return `${unit.prefix}${escapeTelegramHtml(text)}`;
  }
  const fixedLen = `▸ <b></b>${unit.headerSuffix}\n${unit.secondLine}`.length;
  const label =
    maxChars !== undefined
      ? truncateRawForEscapedBudget(unit.rawLabel, Math.max(8, maxChars - fixedLen))
      : unit.rawLabel;
  return `▸ <b>${escapeTelegramHtml(label)}</b>${unit.headerSuffix}\n${unit.secondLine}`;
}

function renderProfileEntry(
  entry: GatewayLimitEntry,
  warnThreshold: number,
  maxRawSummaryEscapedChars = 800,
): RenderedProfile {
  const statusLower = String(entry.status || "").trim().toLowerCase();
  const passiveExhausted = isPassiveExhaustedEntry(entry);
  const statusIssue = isStatusIssueStatus(statusLower);
  const cooldownStatus = isCooldownStatus(statusLower);
  const creditBuckets = entry.windows.filter((w) => isCreditsBucket(w));
  const quotaWindows = entry.windows.filter((w) => !isCreditsBucket(w));

  const numericPercents =
    passiveExhausted || entry.support === "unsupported"
      ? []
      : quotaWindows
          .map((w) => resolveWindowUsedPercent(w))
          .filter((v): v is number => v !== null);
  const hasExhaustedWindow =
    !passiveExhausted &&
    entry.support !== "unsupported" &&
    quotaWindows.some((w) => {
      const pct = resolveWindowUsedPercent(w);
      const sev = String(w.severity || "").trim().toLowerCase();
      return (pct !== null && pct >= 100) || sev === "exhausted";
    });
  const isSupportedExhausted =
    !passiveExhausted &&
    (statusLower === "exhausted" || hasExhaustedWindow);
  const hasWarningPct = numericPercents.some((v) => v >= warnThreshold);
  const isWarning = isWarningLimitEntry(entry, warnThreshold);

  const rawName = truncateRawForEscapedBudget(
    entry.profileName || entry.profileId || "default",
    100,
  );
  const rawPlan =
    entry.planName && entry.planName.trim()
      ? truncateRawForEscapedBudget(entry.planName.trim(), 50)
      : "";
  const activeBadge = entry.isActive ? " 🟢" : "";
  const stateMark = statusIssue
    ? " ⚠️"
    : isSupportedExhausted
      ? " 🔴"
      : isWarning || hasWarningPct
        ? " ⚠️"
        : "";
  const badgeSuffix = `${activeBadge}${stateMark}`;
  const header = buildProfileHeaderHtml(rawName, rawPlan, badgeSuffix);
  const units: RenderedUnit[] = [];

  if (statusIssue) {
    units.push({ kind: "html", html: formatStatusIssueLine(entry.status) });
  } else if (cooldownStatus) {
    units.push({
      kind: "html",
      html: `  ⏳ Đang cooldown (<code>${escapeTelegramHtml(entry.status)}</code>)`,
    });
  }

  const creditLines = creditBuckets
    .map((w) => formatCreditsBucketLine(w))
    .filter((line): line is string => line !== null);

  if (quotaWindows.length > 0) {
    if (passiveExhausted) {
      units.push({ kind: "html", html: "  ⏳ Tạm hết lượt theo model (ghi nhận thụ động)" });
    }
    for (const w of quotaWindows) {
      const rawLabel = truncateRawForEscapedBudget(normalizeLimitBucketLabel(w.label), 120);
      const reset = formatLimitResetTime(w.resetAt, w.resetText);
      const safeReset = reset ? truncateRawForEscapedBudget(reset, 60) : null;
      const resetSuffix = safeReset ? ` · ↻ ${escapeTelegramHtml(safeReset)}` : "";
      const severityLower = String(w.severity || "").trim().toLowerCase();

      if (passiveExhausted || severityLower === "cooldown") {
        units.push({
          kind: "bucket",
          rawLabel,
          headerSuffix: "",
          secondLine: `  ⏳ Đang cooldown${resetSuffix}`,
        });
      } else if (entry.support === "unsupported") {
        if (severityLower === "exhausted") {
          units.push({
            kind: "bucket",
            rawLabel,
            headerSuffix: "",
            secondLine: `  ⏳ Tạm hết lượt${resetSuffix}`,
          });
        } else {
          units.push({
            kind: "bucket",
            rawLabel,
            headerSuffix: "",
            secondLine: `  ℹ️ Không hỗ trợ đo quota trực tiếp${resetSuffix}`,
          });
        }
      } else {
        const usedPct = resolveWindowUsedPercent(w);
        if (usedPct !== null) {
          const pctText = formatQuotaPercent(usedPct);
          const bar = renderQuotaProgressBar(usedPct);
          const isBucketExhausted = usedPct >= 100 || severityLower === "exhausted";
          const isBucketWarn = !isBucketExhausted && usedPct >= warnThreshold;
          const badge = isBucketExhausted ? " 🔴 Hết quota" : isBucketWarn ? " ⚠️" : "";
          units.push({
            kind: "bucket",
            rawLabel,
            headerSuffix: badge,
            secondLine: `  <code>${bar}</code> <b>${pctText}</b>${resetSuffix}`,
          });
        } else if (severityLower === "exhausted") {
          units.push({
            kind: "bucket",
            rawLabel,
            headerSuffix: " 🔴 Hết quota",
            secondLine: `  ⏳ Đã hết hạn mức${resetSuffix}`,
          });
        } else {
          units.push({
            kind: "bucket",
            rawLabel,
            headerSuffix: "",
            secondLine: `  ❔ Chưa rõ mức dùng${resetSuffix}`,
          });
        }
      }
    }
  } else if (passiveExhausted) {
    units.push({ kind: "html", html: "  ⏳ Tạm hết lượt theo model (ghi nhận thụ động)" });
    if (entry.rawSummary && entry.rawSummary.trim()) {
      for (const chunk of splitPlainTextChunks(entry.rawSummary, maxRawSummaryEscapedChars)) {
        units.push({ kind: "plain", rawText: chunk, prefix: "  " });
      }
    }
  } else if (entry.support === "unsupported") {
    units.push({ kind: "html", html: "  ℹ️ Không hỗ trợ đo quota trực tiếp" });
  } else if (statusLower === "exhausted") {
    units.push({ kind: "html", html: "  🔴 Đã hết quota (<code>exhausted</code>)" });
    if (entry.rawSummary && entry.rawSummary.trim()) {
      for (const chunk of splitPlainTextChunks(entry.rawSummary, maxRawSummaryEscapedChars)) {
        units.push({ kind: "plain", rawText: chunk, prefix: "  " });
      }
    }
  } else if (!statusIssue && !cooldownStatus && creditLines.length === 0) {
    if (entry.rawSummary && entry.rawSummary.trim()) {
      for (const chunk of splitPlainTextChunks(entry.rawSummary, maxRawSummaryEscapedChars)) {
        units.push({ kind: "plain", rawText: chunk, prefix: "  " });
      }
    } else {
      units.push({
        kind: "html",
        html: `  <code>${escapeTelegramHtml(entry.status || "unknown")}</code> · chưa rõ quota`,
      });
    }
  }

  if (creditLines.length > 0) {
    for (const line of creditLines) {
      units.push({ kind: "html", html: line });
    }
  } else {
    const legacyCreditsLine = formatCreditsLine(entry.credits);
    if (legacyCreditsLine) {
      units.push({ kind: "html", html: legacyCreditsLine });
    }
  }

  return { rawName, rawPlan, badgeSuffix, header, units };
}

function filterEntriesByMode(
  entries: GatewayLimitEntry[],
  filter: LimitsFilter,
  warnThreshold: number,
): GatewayLimitEntry[] {
  if (filter === "all") return entries;
  if (filter === "warnings") {
    return entries.filter((entry) => isWarningLimitEntry(entry, warnThreshold));
  }
  return entries.filter((entry) => resolveLimitsProviderGroup(entry.providerId).key === filter);
}

function groupEntriesByProvider(
  entries: GatewayLimitEntry[],
  warnThreshold: number,
  maxRawSummaryEscapedChars = 800,
): ProviderGroupBucket[] {
  const buckets = new Map<string, ProviderGroupBucket>();
  for (const entry of entries) {
    const groupInfo = resolveLimitsProviderGroup(entry.providerId);
    const mapKey =
      groupInfo.key === "other"
        ? `other:${String(entry.providerId || "").trim().toLowerCase() || "unknown"}`
        : groupInfo.key;
    let bucket = buckets.get(mapKey);
    if (!bucket) {
      bucket = {
        mapKey,
        label: groupInfo.label,
        order: groupInfo.order,
        profiles: [],
      };
      buckets.set(mapKey, bucket);
    }
    bucket.profiles.push(renderProfileEntry(entry, warnThreshold, maxRawSummaryEscapedChars));
  }
  return Array.from(buckets.values()).sort((a, b) => a.order - b.order);
}

function paginateProviderGroups(
  headerHtml: string,
  groups: ProviderGroupBucket[],
  maxChars: number,
): string[] {
  const safeMax = Math.max(300, Math.min(TELEGRAM_MESSAGE_MAX_CHARS, Math.trunc(maxChars)));
  const bodyBudget = Math.max(220, safeMax - PAGE_FOOTER_RESERVE_CHARS);

  const pages: string[] = [];
  let currentText = headerHtml;
  let hasProfileInCurrentPage = false;
  let currentGroupKey: string | null = null;

  const flushPage = (): void => {
    if (hasProfileInCurrentPage) {
      pages.push(currentText);
    }
    currentText = headerHtml;
    hasProfileInCurrentPage = false;
    currentGroupKey = null;
  };

  const tryAppendProfile = (
    groupKey: string,
    groupHeaderLine: string,
    profileHeaderLine: string,
    units: RenderedUnit[],
  ): boolean => {
    const renderedUnits = units.map((u) => renderUnitHtml(u));
    const profileBlock =
      renderedUnits.length > 0 ? `${profileHeaderLine}\n${renderedUnits.join("\n")}` : profileHeaderLine;
    const prefix =
      currentGroupKey === groupKey
        ? `\n\n`
        : `\n\n${groupHeaderLine}\n`;
    const candidate = `${currentText}${prefix}${profileBlock}`;
    if (candidate.length <= bodyBudget) {
      currentText = candidate;
      hasProfileInCurrentPage = true;
      currentGroupKey = groupKey;
      return true;
    }
    return false;
  };

  for (const group of groups) {
    const escapedLabel = escapeTelegramHtml(truncateRawForEscapedBudget(group.label, 60));
    const firstGroupHeader = `━━ <b>${escapedLabel}</b> ━━`;
    const contGroupHeader = `━━ <b>${escapedLabel}</b> <i>(tiếp)</i> ━━`;
    let groupStarted = false;

    for (const profile of group.profiles) {
      const activeGroupHeader = groupStarted ? contGroupHeader : firstGroupHeader;
      if (tryAppendProfile(group.mapKey, activeGroupHeader, profile.header, profile.units)) {
        groupStarted = true;
        continue;
      }

      if (hasProfileInCurrentPage) {
        flushPage();
      }

      const freshGroupHeader = groupStarted ? contGroupHeader : firstGroupHeader;
      if (tryAppendProfile(group.mapKey, freshGroupHeader, profile.header, profile.units)) {
        groupStarted = true;
        continue;
      }

      // Profile đơn lẻ quá lớn vượt ngân sách 1 trang: tách an toàn theo từng unit HTML hoàn chỉnh.
      let unitIndex = 0;
      let isProfileCont = false;
      while (unitIndex < profile.units.length || !isProfileCont) {
        if (hasProfileInCurrentPage) {
          flushPage();
        }
        const chunkGroupHeader = groupStarted ? contGroupHeader : firstGroupHeader;
        const baseOverhead = currentText.length + 2 + chunkGroupHeader.length + 1;
        const availableForBlock = Math.max(40, bodyBudget - baseOverhead);
        const contSuffix = isProfileCont ? " <i>(tiếp)</i>" : "";
        const maxProfileHeaderChars =
          unitIndex < profile.units.length
            ? Math.max(24, Math.floor(availableForBlock * 0.45))
            : availableForBlock;
        const fittedBaseHeader = buildProfileHeaderHtml(
          profile.rawName,
          profile.rawPlan,
          profile.badgeSuffix,
          Math.max(16, maxProfileHeaderChars - contSuffix.length),
        );
        const chunkProfileHeader = `${fittedBaseHeader}${contSuffix}`;
        let chunkUnits: string[] = [];

        if (unitIndex < profile.units.length) {
          while (unitIndex < profile.units.length) {
            const unitObj = profile.units[unitIndex];
            const currentBlockLen =
              chunkUnits.length > 0
                ? chunkProfileHeader.length + 1 + chunkUnits.join("\n").length
                : chunkProfileHeader.length;
            if (chunkUnits.length > 0 && availableForBlock - currentBlockLen - 1 < 16) {
              break;
            }
            const unitHtml =
              chunkUnits.length === 0
                ? renderUnitHtml(
                    unitObj,
                    Math.max(20, availableForBlock - chunkProfileHeader.length - 1),
                  )
                : renderUnitHtml(unitObj);
            const nextUnits = [...chunkUnits, unitHtml];
            const block = `${chunkProfileHeader}\n${nextUnits.join("\n")}`;
            const candidate = `${currentText}\n\n${chunkGroupHeader}\n${block}`;
            if (chunkUnits.length > 0 && candidate.length > bodyBudget) {
              break;
            }
            chunkUnits = nextUnits;
            unitIndex += 1;
            if (candidate.length >= bodyBudget) {
              break;
            }
          }
        }

        const finalBlock =
          chunkUnits.length > 0
            ? `${chunkProfileHeader}\n${chunkUnits.join("\n")}`
            : chunkProfileHeader;
        currentText = `${currentText}\n\n${chunkGroupHeader}\n${finalBlock}`;
        hasProfileInCurrentPage = true;
        currentGroupKey = group.mapKey;
        groupStarted = true;
        isProfileCont = true;

        if (unitIndex >= profile.units.length) {
          break;
        }
      }
    }
  }

  if (hasProfileInCurrentPage) {
    pages.push(currentText);
  }

  return pages;
}

/**
 * Xây dựng inline keyboard 2 cột cho Quota Dashboard, đánh dấu filter hiện hành
 * và chỉ hiển thị nút Trước/Sau khi có nhiều hơn 1 trang.
 */
export function buildLimitsReplyMarkup(params: {
  filter: LimitsFilter;
  page: number;
  totalPages: number;
}): LimitsInlineKeyboardMarkup {
  const { filter, page, totalPages } = params;
  const mark = (target: LimitsFilter, label: string): LimitsInlineButton => ({
    text: filter === target ? `✓ ${label}` : label,
    callback_data: `lim:f:${target}:0`,
  });

  const rows: LimitsInlineButton[][] = [
    [mark("all", "📋 Tất cả"), mark("warnings", "⚠️ Cảnh báo")],
    [mark("chatgpt", "ChatGPT"), mark("gemini", "Gemini")],
    [mark("aistudio", "AI Studio"), mark("m365", "M365 Copilot")],
  ];

  if (totalPages > 1) {
    const navRow: LimitsInlineButton[] = [];
    if (page > 0) {
      navRow.push({ text: "◀️ Trước", callback_data: `lim:p:${filter}:${page - 1}` });
    }
    if (page < totalPages - 1) {
      navRow.push({ text: "Sau ▶️", callback_data: `lim:p:${filter}:${page + 1}` });
    }
    if (navRow.length > 0) {
      rows.push(navRow);
    }
  }

  rows.push([
    { text: "🔄 Làm mới", callback_data: `lim:r:${filter}:${page}` },
    { text: "◀️ Menu", callback_data: "cmd:menu" },
  ]);

  return { inline_keyboard: rows };
}

/**
 * Định dạng Quota Dashboard hoàn chỉnh kèm lọc provider/cảnh báo và phân trang an toàn dưới 4096 ký tự.
 */
export function formatLimitsDashboard(
  entries: GatewayLimitEntry[],
  warnThreshold: number,
  options: FormatLimitsOptions = {},
): FormattedLimitsDashboard {
  const safeThreshold = Number.isFinite(warnThreshold)
    ? Math.max(0, Math.min(100, warnThreshold))
    : 80;
  const filter = parseLimitsFilter(options.filter);
  const requestedPage = Math.max(0, Math.trunc(options.page ?? 0));
  const maxChars = options.maxChars ?? DEFAULT_PAGE_MAX_CHARS;
  const fetchedLabel = formatFetchedTimestamp(options.fetchedAt);

  const warningCount = entries.filter((e) => isWarningLimitEntry(e, safeThreshold)).length;
  const filtered = filterEntriesByMode(entries, filter, safeThreshold);

  const headerLines = [
    "📊 <b>AI QUOTA DASHBOARD</b>",
    `🕒 ${escapeTelegramHtml(fetchedLabel)} (GMT+7) · Lọc: <b>${escapeTelegramHtml(FILTER_LABELS[filter])}</b>`,
    `<i>% ĐÃ DÙNG · 🟢 Đang hoạt động · ⚠️ ≥${Math.round(safeThreshold)}% · 🔴 Hết quota</i>`,
  ];
  const headerHtml = headerLines.join("\n");

  if (entries.length === 0) {
    return {
      textHtml: `${headerHtml}\n\nℹ️ <i>Gateway chưa trả về thông tin quota nào.</i>`,
      page: 0,
      totalPages: 1,
      filter,
      totalEntries: 0,
      filteredEntries: 0,
      warningCount: 0,
    };
  }

  if (filtered.length === 0) {
    const emptyMsg =
      filter === "warnings"
        ? `✅ <i>Không có tài khoản nào đang cảnh báo (ngưỡng ≥${Math.round(safeThreshold)}%).</i>`
        : `ℹ️ <i>Không có dữ liệu quota cho nhóm ${escapeTelegramHtml(FILTER_LABELS[filter])}.</i>`;
    return {
      textHtml: `${headerHtml}\n\n${emptyMsg}`,
      page: 0,
      totalPages: 1,
      filter,
      totalEntries: entries.length,
      filteredEntries: 0,
      warningCount,
    };
  }

  const safeMax = Math.max(300, Math.min(TELEGRAM_MESSAGE_MAX_CHARS, Math.trunc(maxChars)));
  const bodyBudget = Math.max(220, safeMax - PAGE_FOOTER_RESERVE_CHARS);
  const rawSummaryBudget = Math.max(80, Math.min(800, bodyBudget - headerHtml.length - 120));
  const groups = groupEntriesByProvider(filtered, safeThreshold, rawSummaryBudget);
  const pages = paginateProviderGroups(headerHtml, groups, maxChars);
  const totalPages = Math.max(1, pages.length);
  const page = Math.max(0, Math.min(requestedPage, totalPages - 1));
  const body = pages[page] ?? headerHtml;
  const textHtml =
    totalPages > 1 ? `${body}\n\n📄 <i>Trang ${page + 1}/${totalPages}</i>` : body;

  return {
    textHtml,
    page,
    totalPages,
    filter,
    totalEntries: entries.length,
    filteredEntries: filtered.length,
    warningCount,
  };
}

/**
 * Định dạng danh sách quota từ Gateway thành HTML (tương thích chữ ký cũ, mặc định trang đầu bộ lọc `all`).
 */
export function formatLimitsHtml(
  entries: GatewayLimitEntry[],
  warnThreshold: number,
  options?: FormatLimitsOptions,
): string {
  return formatLimitsDashboard(entries, warnThreshold, options).textHtml;
}
