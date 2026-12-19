import {
  formatDurationShort,
  truncateActivityText,
  type TurnActivityItem,
} from "../codex/turn-activity.js";
import type { TurnProgressEvent } from "../codex/turn-queue-manager.js";
import type { TurnLogRecord } from "../db/turn-log-store.js";
import { escapeTelegramHtml } from "./telegram-api-client.js";

export interface TurnFooterMeta {
  model: string;
  reasoningEffort: string;
  workedMs: number;
  approvalWaitMs: number;
}

type InlineButton = { text: string; callback_data: string };
type InlineKeyboardMarkup = { inline_keyboard: InlineButton[][] };

function escapeInlineCodeMarkdown(text: string): string {
  return String(text || "").replace(/[`\r\n]/g, " ").trim();
}

function escapePlainMarkdown(text: string): string {
  return String(text || "").replace(/[*_`\[\]]/g, "");
}

function activityIcon(status: TurnActivityItem["status"]): string {
  if (status === "running") return "⏳";
  if (status === "failed") return "❌";
  if (status === "declined") return "🚫";
  return "✅";
}

function formatActivitySuffix(item: TurnActivityItem): string {
  const parts: string[] = [];
  if (item.status === "failed" && typeof item.exitCode === "number" && item.exitCode !== 0) {
    parts.push(`exit ${item.exitCode}`);
  }
  if (typeof item.durationMs === "number" && item.durationMs >= 200) {
    parts.push(formatDurationShort(item.durationMs));
  }
  return parts.length > 0 ? ` (${parts.join(" · ")})` : "";
}

function computeLiveWorkedMs(evt: TurnProgressEvent, nowMs = Date.now()): number {
  if (!evt.startedAtMs) return 0;
  return Math.max(0, nowMs - evt.startedAtMs - (evt.approvalWaitMs ?? 0));
}

export function formatTurnFooterMarkdown(meta: TurnFooterMeta): string {
  const worked = formatDurationShort(meta.workedMs);
  const waitNote =
    meta.approvalWaitMs >= 1000
      ? ` · chờ duyệt ${formatDurationShort(meta.approvalWaitMs)}`
      : "";
  const model = escapeInlineCodeMarkdown(meta.model || "default");
  const effort = escapeInlineCodeMarkdown(meta.reasoningEffort || "medium");
  return `---\n🤖 \`${model}\` · 🧠 \`${effort}\` · ⏱ Worked ${worked}${waitNote}`;
}

export function formatTurnFooterHtml(meta: TurnFooterMeta): string {
  const worked = formatDurationShort(meta.workedMs);
  const waitNote =
    meta.approvalWaitMs >= 1000
      ? ` · chờ duyệt ${formatDurationShort(meta.approvalWaitMs)}`
      : "";
  return [
    "──────────",
    `🤖 <code>${escapeTelegramHtml(meta.model || "default")}</code> · 🧠 <code>${escapeTelegramHtml(meta.reasoningEffort || "medium")}</code> · ⏱ Worked ${escapeTelegramHtml(worked)}${escapeTelegramHtml(waitNote)}`,
  ].join("\n");
}

export function formatTurnFooterPlain(meta: TurnFooterMeta): string {
  const worked = formatDurationShort(meta.workedMs);
  const waitNote =
    meta.approvalWaitMs >= 1000
      ? ` · chờ duyệt ${formatDurationShort(meta.approvalWaitMs)}`
      : "";
  return `---\n🤖 ${meta.model || "default"} · 🧠 ${meta.reasoningEffort || "medium"} · ⏱ Worked ${worked}${waitNote}`;
}

export function buildTurnReplyMarkup(
  logId: number | null,
  activities: TurnActivityItem[],
): InlineKeyboardMarkup | undefined {
  if (!logId || !Array.isArray(activities) || activities.length === 0) {
    return undefined;
  }
  const total = activities.length;
  const failedItems = activities.filter((a) => a.status === "failed");
  const failedCount = failedItems.length;
  const hasErrorOutput = failedItems.some((a) => Boolean(a.errorOutput));

  const row: InlineButton[] = [
    {
      text:
        failedCount > 0
          ? `📋 Chi tiết ${total} bước (⚠️ ${failedCount} lỗi)`
          : `📋 Chi tiết ${total} bước`,
      callback_data: `lg:show:${logId}`,
    },
  ];
  if (hasErrorOutput) {
    row.push({
      text: "🪵 Xem lỗi",
      callback_data: `lg:err:${logId}`,
    });
  }
  return { inline_keyboard: [row] };
}

function formatLiveProgress(
  evt: TurnProgressEvent,
  maxChars: number,
  mode: "markdown" | "html",
): string {
  const activities = evt.activities ?? [];
  const elapsed = formatDurationShort(computeLiveWorkedMs(evt));
  const rawModel = evt.model || "assistant";
  const rawEffort = evt.reasoningEffort || "medium";
  const header =
    mode === "markdown"
      ? `🧠 \`${escapeInlineCodeMarkdown(rawModel)}\` · \`${escapeInlineCodeMarkdown(rawEffort)}\` · ⏱ ${elapsed}`
      : `🧠 <code>${escapeTelegramHtml(rawModel)}</code> · <code>${escapeTelegramHtml(rawEffort)}</code> · ⏱ ${escapeTelegramHtml(elapsed)}`;

  const lines: string[] = [header];
  const isAnswering =
    !evt.isExecutingTool &&
    (evt.type === "delta" || Boolean(String(evt.text || "").trim()));

  if (activities.length > 0) {
    const maxVisible = 6;
    const hiddenCount = Math.max(0, activities.length - maxVisible);
    const visibleItems = activities.slice(-maxVisible);
    lines.push("");
    if (hiddenCount > 0) {
      lines.push(
        mode === "markdown"
          ? `_… (+${hiddenCount} bước trước)_`
          : `<i>… (+${hiddenCount} bước trước)</i>`,
      );
    }
    for (const item of visibleItems) {
      const icon = activityIcon(item.status);
      const truncated = truncateActivityText(item.label, 68);
      const label =
        mode === "markdown"
          ? escapePlainMarkdown(truncated)
          : escapeTelegramHtml(truncated);
      const rawSuffix = formatActivitySuffix(item);
      const suffix = mode === "markdown" ? rawSuffix : escapeTelegramHtml(rawSuffix);
      lines.push(`${icon} ${label}${suffix}`);
    }
  }

  if (isAnswering) {
    const label = evt.statusLine || "Đang trả lời...";
    lines.push("");
    lines.push(
      mode === "markdown"
        ? `✍️ *${escapePlainMarkdown(label)}*`
        : `✍️ <i>${escapeTelegramHtml(label)}</i>`,
    );
  } else if (activities.length === 0 && evt.statusLine) {
    lines.push("");
    lines.push(
      mode === "markdown"
        ? `⏳ *${escapePlainMarkdown(evt.statusLine)}*`
        : `⏳ <i>${escapeTelegramHtml(evt.statusLine)}</i>`,
    );
  }

  const limit = mode === "markdown" ? maxChars : Math.min(4000, maxChars);
  return lines.join("\n").slice(0, limit);
}

export function formatLiveProgressMarkdown(
  evt: TurnProgressEvent,
  maxChars: number,
): string {
  return formatLiveProgress(evt, maxChars, "markdown");
}

export function formatLiveProgressHtml(
  evt: TurnProgressEvent,
  maxChars: number,
): string {
  return formatLiveProgress(evt, maxChars, "html");
}

export function renderTurnLogCardHtml(record: TurnLogRecord): {
  textHtml: string;
  replyMarkup: InlineKeyboardMarkup;
} {
  const activities = record.activities ?? [];
  const total = activities.length;
  const failedItems = activities.filter((a) => a.status === "failed");
  const failedCount = failedItems.length;
  const hasErrorOutput = failedItems.some((a) => Boolean(a.errorOutput));

  const title =
    failedCount > 0
      ? `📋 <b>Nhật ký thực thi</b> (${total} bước · ⚠️ ${failedCount} lỗi)`
      : `📋 <b>Nhật ký thực thi</b> (${total} bước)`;

  const meta = formatTurnFooterHtml({
    model: record.model,
    reasoningEffort: record.reasoningEffort,
    workedMs: record.workedMs,
    approvalWaitMs: record.approvalWaitMs,
  }).split("\n")[1];

  const stepLines = activities.map((item, idx) => {
    const icon = activityIcon(item.status);
    const label = escapeTelegramHtml(truncateActivityText(item.label, 90));
    const suffix = escapeTelegramHtml(formatActivitySuffix(item));
    return `${idx + 1}. ${icon} ${label}${suffix}`;
  });

  const maxBlockChars = 3300;
  let visibleLines = stepLines;
  let joined = visibleLines.join("\n");
  if (joined.length > maxBlockChars) {
    const kept: string[] = [];
    let used = 0;
    for (let i = visibleLines.length - 1; i >= 0; i--) {
      const line = visibleLines[i];
      if (used + line.length + 1 > maxBlockChars - 40) break;
      kept.unshift(line);
      used += line.length + 1;
    }
    const omitted = visibleLines.length - kept.length;
    visibleLines = omitted > 0 ? [`<i>… (+${omitted} bước trước đó)</i>`, ...kept] : kept;
    joined = visibleLines.join("\n");
  }

  const textHtml = [
    title,
    meta,
    "",
    `<blockquote expandable>${joined || "<i>Không có bước nào.</i>"}</blockquote>`,
  ].join("\n");

  const buttons: InlineButton[] = [];
  if (hasErrorOutput) {
    buttons.push({ text: "🪵 Xem output lỗi", callback_data: `lg:ecard:${record.id}` });
  }
  buttons.push({ text: "🗑️ Đóng", callback_data: `lg:close:${record.id}` });

  return {
    textHtml: textHtml.slice(0, 4096),
    replyMarkup: { inline_keyboard: [buttons] },
  };
}

export function renderTurnErrorCardHtml(record: TurnLogRecord): {
  textHtml: string;
  replyMarkup: InlineKeyboardMarkup;
} {
  const failedWithOutput = (record.activities ?? []).filter(
    (a) => a.status === "failed" && (a.errorOutput || a.rawCommand),
  );

  const sections: string[] = [`🪵 <b>Chi tiết lệnh lỗi</b>`];
  if (failedWithOutput.length === 0) {
    sections.push("<i>Không có output lỗi được ghi nhận.</i>");
  } else {
    const budgetPerItem = Math.max(
      400,
      Math.floor(3200 / Math.min(3, failedWithOutput.length)),
    );
    for (const item of failedWithOutput.slice(0, 3)) {
      const header = `❌ <b>${escapeTelegramHtml(truncateActivityText(item.label, 80))}</b>${escapeTelegramHtml(formatActivitySuffix(item))}`;
      const cmdLine = item.rawCommand
        ? `<code>${escapeTelegramHtml(truncateActivityText(item.rawCommand, 160))}</code>`
        : "";
      const rawOut = item.errorOutput || "(Không có stdout/stderr)";
      const tail =
        rawOut.length > budgetPerItem
          ? `...\n${rawOut.slice(-(budgetPerItem - 4))}`
          : rawOut;
      sections.push([header, ...(cmdLine ? [cmdLine] : []), `<pre>${escapeTelegramHtml(tail)}</pre>`].join("\n"));
    }
    if (failedWithOutput.length > 3) {
      sections.push(`<i>… còn ${failedWithOutput.length - 3} mục lỗi khác.</i>`);
    }
  }

  return {
    textHtml: sections.join("\n\n").slice(0, 4096),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "◀️ Xem các bước", callback_data: `lg:scard:${record.id}` },
          { text: "🗑️ Đóng", callback_data: `lg:close:${record.id}` },
        ],
      ],
    },
  };
}
