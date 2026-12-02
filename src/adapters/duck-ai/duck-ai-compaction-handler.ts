import { decodeCompactionSummary } from "../../responses/compaction";
import type { CodexParsedRequest } from "../../types";
import type {
  NormalizedCodexRequest,
  NormalizedToolResult,
} from "../web/normalization";
import { SHORT_OUTPUT_FORMAT_ANCHOR } from "../web/prompt";
import { parseStrictWebResponse } from "../web/protocol";
import {
  clampDuckAiPromptLength,
  DUCK_AI_COMPOSER_SAFE_MAX_CHARS,
} from "./duck-ai-browser-worker";
import { normalizeCopiedDuckAiSnippet } from "./duck-ai-dom-observer";

const LOCAL_SUMMARY_INSTRUCTION_LIMIT = 1_500;
const LOCAL_SUMMARY_HISTORY_LIMIT = 6;
const LOCAL_SUMMARY_HISTORY_ITEM_LIMIT = 350;
const LOCAL_SUMMARY_TOOL_BUDGET = 9_000;

const TOOL_ERROR_PATTERNS = [
  /process exited with code\s+[1-9]\d*/i,
  /exit code:\s*[1-9]\d*/i,
  /apply_patch verification failed/i,
  /command failed/i,
  /^\s*(?:error|fatal):/im,
];

function truncateMiddle(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 60) return trimmed.slice(0, maxChars);
  const marker = "\n... [đã rút gọn phần giữa] ...\n";
  const budget = Math.max(0, maxChars - marker.length);
  const headChars = Math.floor(budget * 0.45);
  const tailChars = Math.max(0, budget - headChars);
  return `${trimmed.slice(0, headChars)}${marker}${
    tailChars > 0 ? trimmed.slice(-tailChars) : ""
  }`;
}

function truncateTail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}

function isToolResultError(output: string): boolean {
  return TOOL_ERROR_PATTERNS.some((pattern) => pattern.test(output));
}

function parseTurnMetadataObject(
  rawValue: unknown,
): Record<string, unknown> | null {
  if (!rawValue) return null;
  if (typeof rawValue === "string") {
    try {
      const parsed = JSON.parse(rawValue);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof rawValue === "object" && !Array.isArray(rawValue)) {
    return rawValue as Record<string, unknown>;
  }
  return null;
}

function readTurnMetadata(
  parsed: CodexParsedRequest,
  headers?: Headers,
): Record<string, unknown> | null {
  const rawBody = parsed._rawBody as
    | { client_metadata?: Record<string, unknown> }
    | undefined;
  const fromBody = parseTurnMetadataObject(
    rawBody?.client_metadata?.["x-codex-turn-metadata"],
  );
  if (fromBody) return fromBody;
  return parseTurnMetadataObject(headers?.get("x-codex-turn-metadata"));
}

function extractInputItemText(item: Record<string, unknown>): string {
  const content = item.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (
        part &&
        typeof part === "object" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        return (part as { text: string }).text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function isInternalWrapperUserMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return (
    /^<environment_context>[\s\S]*<\/environment_context>$/.test(trimmed) ||
    /^<codex_internal_context\b[^>]*>[\s\S]*<\/codex_internal_context>$/.test(
      trimmed,
    ) ||
    /^<goal_context>[\s\S]*<\/goal_context>$/.test(trimmed)
  );
}

function isRealUserInputItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  const isUser =
    rec.role === "user" &&
    (rec.type === undefined || rec.type === "message");
  if (!isUser) return false;
  return !isInternalWrapperUserMessage(extractInputItemText(rec));
}

function isToolOutputInputItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const type = (item as { type?: unknown }).type;
  return type === "function_call_output" || type === "custom_tool_call_output";
}

function isCompactionInputItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const type = (item as { type?: unknown }).type;
  return type === "compaction" || type === "compaction_summary";
}

/**
 * Xử lý cô lập các kịch bản Remote Compaction v2 và khôi phục ngữ cảnh sau compaction
 * riêng cho Duck.ai Adapter, không làm thay đổi logic dùng chung của `WebTurnEngine`.
 */
export class DuckAiCompactionHandler {
  public isAutoMidTurnCompaction(
    parsed: CodexParsedRequest,
    normalized: NormalizedCodexRequest,
    headers?: Headers,
  ): boolean {
    if (parsed._compactionRequest !== true) return false;
    if (headers?.get("x-codex-compact-v1") === "1") return false;

    const metadata = readTurnMetadata(parsed, headers);
    const compactionMeta = metadata?.compaction;
    if (
      compactionMeta &&
      typeof compactionMeta === "object" &&
      !Array.isArray(compactionMeta)
    ) {
      const trigger = (compactionMeta as { trigger?: unknown }).trigger;
      if (trigger === "manual") return false;
      if (trigger === "auto") return true;
    }

    if (normalized.trailingToolResults.length > 0) return true;
    return false;
  }

  public buildLocalCompactionSummary(normalized: NormalizedCodexRequest): string {
    const sections: string[] = [];

    if (normalized.latestUserInstruction?.trim()) {
      sections.push(
        `### 1. Yêu cầu hiện tại\n${truncateMiddle(
          normalized.latestUserInstruction,
          LOCAL_SUMMARY_INSTRUCTION_LIMIT,
        )}`,
      );
    }

    if (normalized.workspaceCwd?.trim()) {
      sections.push(
        `### 2. Thư mục làm việc\n\`${normalized.workspaceCwd.trim()}\``,
      );
    }

    const recentHistory = normalized.priorHistory
      .filter((item) => item.content?.trim())
      .slice(-LOCAL_SUMMARY_HISTORY_LIMIT);
    if (recentHistory.length > 0) {
      const lines = recentHistory.map((item) => {
        const label = item.toolName
          ? `${item.role} (${item.toolName})`
          : item.role;
        return `- **${label}:** ${truncateTail(
          item.content.replace(/\s+/g, " "),
          LOCAL_SUMMARY_HISTORY_ITEM_LIMIT,
        )}`;
      });
      sections.push(`### 3. Các bước gần đây\n${lines.join("\n")}`);
    }

    if (normalized.trailingToolResults.length > 0) {
      const toolSection = this.formatTrailingToolResults(
        normalized.trailingToolResults,
      );
      if (toolSection) {
        sections.push(`### 4. Kết quả công cụ mới nhất\n${toolSection}`);
      }
    }

    sections.push(
      "### 5. Hướng dẫn tiếp nối\nHãy dựa vào các kết quả công cụ và tiến độ ở trên để tiếp tục bước kế tiếp ngay, không lặp lại các bước đã hoàn tất.",
    );

    const summary = sections.join("\n\n").trim();
    return (
      summary ||
      "Checkpoint ngữ cảnh hiện tại: tiếp tục xử lý nhiệm vụ đang mở từ bước kế tiếp mà không lặp lại các bước đã hoàn tất."
    );
  }

  public buildManualCompactionPrompt(
    normalized: NormalizedCodexRequest,
    isNewConversation: boolean,
    maxPromptChars = DUCK_AI_COMPOSER_SAFE_MAX_CHARS,
  ): string {
    const parts: string[] = [
      "Mình muốn nhờ bạn tóm tắt lại ngữ cảnh công việc tụi mình đang làm dở để làm checkpoint bàn giao cho lượt tiếp theo (compact ngữ cảnh).",
      `Bạn viết giúp mình một bản tóm tắt súc tích, rõ ràng gồm:
- Tiến độ hiện tại và các quyết định đã chốt
- Các file, câu lệnh đã đọc, chạy hoặc chỉnh sửa
- Các lỗi, ràng buộc kỹ thuật và lưu ý quan trọng cần nhớ
- Bước kế tiếp cụ thể cần làm ngay sau checkpoint này`,
      `Quy ước đầu ra bắt buộc cho lượt tóm tắt này:
- Bọc toàn bộ bản tóm tắt trong đúng 1 codeblock Markdown chứa 1 cặp thẻ \`<webResponse>...</webResponse>\`.
- **Tuyệt đối không** xuất \`<tool_call>\` hay \`<custom_tool_call>\` trong lượt này, chỉ viết văn bản tóm tắt thuần túy.`,
    ];

    if (isNewConversation) {
      parts.push(
        `Dưới đây là ngữ cảnh công việc hiện tại để bạn tổng hợp lại:\n\n${this.buildLocalCompactionSummary(
          normalized,
        )}`,
      );
    } else {
      const contextNotes: string[] = [];
      if (normalized.latestUserInstruction?.trim()) {
        contextNotes.push(
          `Yêu cầu hiện tại: ${truncateMiddle(
            normalized.latestUserInstruction,
            LOCAL_SUMMARY_INSTRUCTION_LIMIT,
          )}`,
        );
      }
      if (normalized.trailingToolResults.length > 0) {
        contextNotes.push(
          `Kết quả công cụ mới nhất:\n${this.formatTrailingToolResults(
            normalized.trailingToolResults,
          )}`,
        );
      }
      if (contextNotes.length > 0) {
        parts.push(contextNotes.join("\n\n"));
      }
    }

    return clampDuckAiPromptLength(parts.join("\n\n"), maxPromptChars);
  }

  public extractCleanCompactionSummary(rawResponse: string): string | null {
    const trimmed = rawResponse.trim();
    if (!trimmed) return null;
    if (/<(?:custom_)?tool_call\b/i.test(trimmed)) return null;

    let parsed = parseStrictWebResponse(trimmed);
    if (
      parsed.kind === "protocol_error" &&
      parsed.code === "MISSING_TRANSPORT_FENCE"
    ) {
      parsed = parseStrictWebResponse(normalizeCopiedDuckAiSnippet(trimmed));
    }

    if (parsed.kind !== "final_answer") return null;
    const content = parsed.content.trim();
    if (!content || /<(?:custom_)?tool_call\b/i.test(content)) return null;
    return content;
  }

  public extractTrailingCompactionSummary(
    parsed: CodexParsedRequest,
  ): string | null {
    const rawBody = parsed._rawBody as { input?: unknown } | undefined;
    const rawInput = rawBody?.input;
    if (!Array.isArray(rawInput) || rawInput.length === 0) return null;

    let lastRealUserIndex = -1;
    for (let i = 0; i < rawInput.length; i += 1) {
      if (isRealUserInputItem(rawInput[i])) {
        lastRealUserIndex = i;
      }
    }

    let trailingCompactionIndex = -1;
    let trailingEncryptedContent: string | undefined;
    for (let i = lastRealUserIndex + 1; i < rawInput.length; i += 1) {
      const item = rawInput[i];
      if (isToolOutputInputItem(item)) {
        return null;
      }
      if (isCompactionInputItem(item)) {
        trailingCompactionIndex = i;
        const encrypted = (item as { encrypted_content?: unknown })
          .encrypted_content;
        trailingEncryptedContent =
          typeof encrypted === "string" ? encrypted : undefined;
      }
    }

    if (trailingCompactionIndex < 0 || !trailingEncryptedContent) {
      return null;
    }

    for (let i = trailingCompactionIndex + 1; i < rawInput.length; i += 1) {
      if (isRealUserInputItem(rawInput[i]) || isToolOutputInputItem(rawInput[i])) {
        return null;
      }
    }

    const messages = parsed.context?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg) continue;
      if (msg.role === "toolResult") return null;
      if (msg.role === "user") break;
    }

    const decoded = decodeCompactionSummary(trailingEncryptedContent);
    const cleaned = decoded?.trim();
    return cleaned ? cleaned : null;
  }

  public buildPostCompactionContinuationPrompt(summary: string): string {
    return [
      "Mình vừa nén lại ngữ cảnh để tiếp tục phiên làm việc mượt mà hơn. Dưới đây là checkpoint tiến độ và các kết quả công cụ mới nhất đã có trên máy:",
      summary.trim(),
      "Bạn dựa vào checkpoint và kết quả công cụ trên để làm tiếp bước kế tiếp ngay nhé (không lặp lại các bước đã hoàn tất ở trên).",
      SHORT_OUTPUT_FORMAT_ANCHOR,
    ].join("\n\n");
  }

  private formatTrailingToolResults(results: NormalizedToolResult[]): string {
    if (results.length === 0) return "";
    const perItemBudget = Math.max(
      400,
      Math.floor(LOCAL_SUMMARY_TOOL_BUDGET / results.length),
    );
    return results
      .map((result, index) => {
        const status = isToolResultError(result.output) ? "LỖI" : "THÀNH CÔNG";
        const name = result.toolName || `tool_${index + 1}`;
        const body = truncateMiddle(
          result.output || "(không có output)",
          perItemBudget,
        );
        return `- [${status}] \`${name}\` (call_id: \`${result.callId}\`):\n\`\`\`\n${body}\n\`\`\``;
      })
      .join("\n\n");
  }
}
