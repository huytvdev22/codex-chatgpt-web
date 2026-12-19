import type {
  NormalizedDocumentAttachment,
  NormalizedTurn,
} from "../normalization/canonical-types";
import { buildHistoryAttachmentPointer } from "./templates";

export const DEFAULT_HISTORY_FILE_NAME = "conversation-history.txt";
export const DEFAULT_OLD_TOOL_OUTPUT_MAX_CHARS = 1_600;
export const DEFAULT_ORPHAN_CONTEXT_MAX_CHARS = 4_000;
export const DEFAULT_RECENT_TOOL_KEEP_TURNS = 2;
export const DEFAULT_INLINE_TAIL_BUDGET_CHARS = 8_000;
export const DEFAULT_INLINE_TAIL_MAX_TURNS = 4;
export const DEFAULT_FIRST_USER_ANCHOR_MAX_CHARS = 1_200;
export const DEFAULT_MAX_HISTORY_ATTACHMENT_CHARS = 1_500_000;
export const DEFAULT_HISTORY_ATTACH_THRESHOLD_CAP_CHARS = 35_000;

export interface PriorHistoryPackageInput {
  priorHistory: readonly NormalizedTurn[];
  maxPromptChars: number;
  allowAttachment?: boolean;
  fileName?: string;
  attachThresholdChars?: number;
  oldToolOutputMaxChars?: number;
  orphanContextMaxChars?: number;
  recentTailBudgetChars?: number;
  recentTailMaxTurns?: number;
  maxAttachmentChars?: number;
}

export interface PriorHistoryPackageResult {
  /** Văn bản lịch sử dùng trực tiếp trong prompt chính (inline hoặc bản rút gọn + chỉ đường tới file đính kèm). */
  inlineHistoryText: string;
  /** Văn bản lịch sử dùng khi upload file đính kèm thất bại hoặc provider không hỗ trợ `.txt`. */
  fallbackHistoryText: string;
  /** Danh sách file `.txt` đính kèm (rỗng nếu giữ inline). */
  documentAttachments: NormalizedDocumentAttachment[];
  /** Có chuyển lịch sử sang file đính kèm hay không. */
  attachedAsDocument: boolean;
  /** Độ dài lịch sử sau khi khử nhiễu/nén tool output cũ. */
  prunedHistoryChars: number;
  /** Độ dài lịch sử thô trước khi khử nhiễu. */
  rawHistoryChars: number;
  /** Số lượt tool output cũ đã được thu gọn. */
  prunedToolOutputsCount: number;
}

interface FormattedHistoryEntry {
  role: NormalizedTurn["role"];
  isOrphanContext: boolean;
  inlineLine: string;
  transcriptBlock: string;
  wasPruned: boolean;
}

const PROTOCOL_TAG_PATTERN =
  /<(\/?)(webResponse|tool_call|custom_tool_call|tool_result|step_note)>/gi;

/**
 * Đóng gói lịch sử trao đổi cũ (`priorHistory`) cho lượt mở đoạn chat mới (`isNewConversation = true`,
 * ví dụ Branch in new chat / Continued from chat):
 * - Tầng 1: Khử nhiễu thẻ XML giao thức cũ & nén gọn tool output cũ (nhất là JSON lớn) để giảm token rác.
 * - Tầng 2: Nếu sau Tầng 1 vẫn vượt ngưỡng và provider hỗ trợ `.txt`, đóng gói in-memory
 *   `conversation-history.txt` kèm bản tóm tắt neo mục tiêu + vài lượt gần nhất inline.
 * - Tầng 3: Luôn cung cấp `trimHeadTail` thông minh để giữ cả mục tiêu đầu lẫn lượt cuối khi fallback.
 */
export class PriorHistoryPackager {
  /**
   * Trung hòa thẻ XML giao thức cũ trong transcript để model ở đoạn chat mới
   * không nhầm là envelope `<webResponse>` hoặc lệnh `<tool_call>` còn đang chờ chạy.
   */
  public sanitizeTranscriptContent(text: string): string {
    if (!text) return "";
    return text.replace(PROTOCOL_TAG_PATTERN, "[$1$2]");
  }

  /**
   * Thu gọn phần giữa của các output cũ quá dài, giữ lại đầu & cuối để không mất lỗi/cấu trúc chính.
   */
  public pruneOldToolOutput(content: string, maxChars: number): {
    text: string;
    pruned: boolean;
  } {
    if (!maxChars || content.length <= maxChars) {
      return { text: content, pruned: false };
    }
    const markerBudget = 96;
    const usable = Math.max(80, maxChars - markerBudget);
    const headLen = Math.floor(usable * 0.65);
    const tailLen = Math.max(0, usable - headLen);
    const head = content.slice(0, headLen).trimEnd();
    const tail = tailLen > 0 ? content.slice(-tailLen).trimStart() : "";
    const omitted = Math.max(0, content.length - head.length - tail.length);
    const text = tail
      ? `${head}\n[... Đã lược ${omitted} ký tự output cũ ...]\n${tail}`
      : `${head}\n[... Đã lược ${omitted} ký tự output cũ ...]`;
    return { text, pruned: true };
  }

  /**
   * Cắt thông minh giữ cả phần đầu (~25% mục tiêu/bối cảnh gốc) và phần cuối (~75% diễn biến gần nhất)
   * thay vì `slice(-limit)` làm mất toàn bộ phần mở đầu cuộc trò chuyện.
   */
  public trimHeadTail(
    text: string,
    maxChars: number,
    marker = "... [Một số lịch sử trao đổi cũ ở giữa được rút gọn để tối ưu độ dài] ...",
  ): string {
    if (maxChars <= 0) return "";
    if (text.length <= maxChars) return text;
    if (maxChars <= marker.length + 120) {
      return text.slice(-maxChars);
    }

    const bodyBudget = maxChars - marker.length - 4;
    const headBudget = Math.min(Math.floor(bodyBudget * 0.25), 12_000);
    const tailBudget = Math.max(0, bodyBudget - headBudget);
    const head = headBudget > 0 ? text.slice(0, headBudget).trimEnd() : "";
    const tail = tailBudget > 0 ? text.slice(-tailBudget).trimStart() : "";
    if (!head) return `${marker}\n\n${tail}`;
    if (!tail) return `${head}\n\n${marker}`;
    return `${head}\n\n${marker}\n\n${tail}`;
  }

  public package(input: PriorHistoryPackageInput): PriorHistoryPackageResult {
    const { priorHistory, maxPromptChars } = input;
    if (!priorHistory || priorHistory.length === 0) {
      return {
        inlineHistoryText: "",
        fallbackHistoryText: "",
        documentAttachments: [],
        attachedAsDocument: false,
        prunedHistoryChars: 0,
        rawHistoryChars: 0,
        prunedToolOutputsCount: 0,
      };
    }

    const fileName = input.fileName ?? DEFAULT_HISTORY_FILE_NAME;
    const oldToolOutputMaxChars =
      input.oldToolOutputMaxChars ?? DEFAULT_OLD_TOOL_OUTPUT_MAX_CHARS;
    const orphanContextMaxChars =
      input.orphanContextMaxChars ?? DEFAULT_ORPHAN_CONTEXT_MAX_CHARS;
    const recentTailBudgetChars =
      input.recentTailBudgetChars ?? DEFAULT_INLINE_TAIL_BUDGET_CHARS;
    const recentTailMaxTurns =
      input.recentTailMaxTurns ?? DEFAULT_INLINE_TAIL_MAX_TURNS;
    const maxAttachmentChars =
      input.maxAttachmentChars ?? DEFAULT_MAX_HISTORY_ATTACHMENT_CHARS;
    const attachThresholdChars =
      input.attachThresholdChars ??
      Math.min(
        DEFAULT_HISTORY_ATTACH_THRESHOLD_CAP_CHARS,
        Math.max(12_000, Math.floor(maxPromptChars * 0.35)),
      );

    let rawHistoryChars = 0;
    let prunedToolOutputsCount = 0;
    const recentKeepStartIdx = Math.max(0, priorHistory.length - DEFAULT_RECENT_TOOL_KEEP_TURNS);

    const entries: FormattedHistoryEntry[] = [];
    for (let i = 0; i < priorHistory.length; i += 1) {
      const turn = priorHistory[i]!;
      const rawContent = typeof turn.content === "string" ? turn.content : "";
      rawHistoryChars += rawContent.length;

      let sanitized = this.sanitizeTranscriptContent(rawContent);
      let wasPruned = false;
      const isOrphanContext =
        turn.role === "tool" && !(turn.callId && turn.callId.trim().length > 0);

      if (turn.role === "tool") {
        const limit = isOrphanContext
          ? orphanContextMaxChars
          : i < recentKeepStartIdx
            ? oldToolOutputMaxChars
            : oldToolOutputMaxChars * 2;
        const pruned = this.pruneOldToolOutput(sanitized, limit);
        sanitized = pruned.text;
        if (pruned.pruned) {
          wasPruned = true;
          prunedToolOutputsCount += 1;
        }
      }

      if (turn.role === "user") {
        entries.push({
          role: "user",
          isOrphanContext: false,
          inlineLine: `Mình: ${sanitized}`,
          transcriptBlock: `### [USER #${i + 1}]\n${sanitized}`,
          wasPruned,
        });
      } else if (turn.role === "assistant") {
        entries.push({
          role: "assistant",
          isOrphanContext: false,
          inlineLine: `Bạn: ${sanitized}`,
          transcriptBlock: `### [ASSISTANT #${i + 1}]\n${sanitized}`,
          wasPruned,
        });
      } else if (turn.role === "tool") {
        if (!isOrphanContext) {
          const label = turn.toolName ? ` (${turn.toolName})` : "";
          entries.push({
            role: "tool",
            isOrphanContext: false,
            inlineLine: `Kết quả lệnh trước đó${label}:\n${sanitized}`,
            transcriptBlock: `### [TOOL_RESULT #${i + 1}${label}]\n${sanitized}`,
            wasPruned,
          });
        } else {
          // Ngữ cảnh IDE mồ côi (callId rỗng) đưa dạng văn bản thường để tránh model nghi ngờ fake tool injection.
          entries.push({
            role: "tool",
            isOrphanContext: true,
            inlineLine: `Ngữ cảnh hiện tại từ IDE của mình:\n${sanitized}`,
            transcriptBlock: `### [IDE_CONTEXT #${i + 1}]\n${sanitized}`,
            wasPruned,
          });
        }
      }
    }

    if (entries.length === 0) {
      return {
        inlineHistoryText: "",
        fallbackHistoryText: "",
        documentAttachments: [],
        attachedAsDocument: false,
        prunedHistoryChars: 0,
        rawHistoryChars,
        prunedToolOutputsCount,
      };
    }

    const fullInlineBody = entries.map((e) => e.inlineLine).join("\n\n");
    const fullInlineText = `Bối cảnh trước đó:\n${fullInlineBody}`;
    const prunedHistoryChars = fullInlineText.length;

    const fallbackHistoryText = fullInlineText;

    // Nếu sau Tầng 1 đã gọn dưới ngưỡng, hoặc caller không cho phép đính kèm `.txt` → giữ inline
    if (
      !input.allowAttachment ||
      fullInlineText.length <= attachThresholdChars
    ) {
      return {
        inlineHistoryText: fullInlineText,
        fallbackHistoryText,
        documentAttachments: [],
        attachedAsDocument: false,
        prunedHistoryChars,
        rawHistoryChars,
        prunedToolOutputsCount,
      };
    }

    // Tầng 2: Đóng gói `conversation-history.txt` bằng Buffer in-memory
    const transcriptHeader = [
      `# LỊCH SỬ HỘI THOẠI TRƯỚC ĐÓ (${priorHistory.length} lượt)`,
      "Ghi chú: File này chỉ dùng để tham khảo ngữ cảnh cũ. Các lệnh/thao tác bên dưới đã hoàn tất ở phiên trước, không cần chạy lại.",
      "",
      "---",
      "",
    ].join("\n");
    const rawTranscript = transcriptHeader + entries.map((e) => e.transcriptBlock).join("\n\n---\n\n");
    const finalTranscript =
      rawTranscript.length > maxAttachmentChars
        ? this.trimHeadTail(
            rawTranscript,
            maxAttachmentChars,
            "\n[... Đã rút gọn phần giữa của file lịch sử để đảm bảo giới hạn kích thước upload ...]\n",
          )
        : rawTranscript;

    const documentAttachment: NormalizedDocumentAttachment = {
      name: fileName,
      mimeType: "text/plain",
      buffer: Buffer.from(finalTranscript, "utf8"),
      kind: "conversation_history",
      originalChars: rawHistoryChars,
    };

    const inlineSections: string[] = [
      buildHistoryAttachmentPointer(
        fileName,
        finalTranscript.length,
        priorHistory.length,
      ),
    ];

    // Giữ lại mục tiêu đầu tiên của user (nếu không phải nằm luôn trong tail) làm neo ngữ cảnh
    const firstUserIdx = entries.findIndex((e) => e.role === "user");
    const tailEntries = this.selectRecentTailEntries(
      entries,
      recentTailMaxTurns,
      recentTailBudgetChars,
    );
    const tailStartIdx = entries.length - tailEntries.length;

    if (firstUserIdx >= 0 && firstUserIdx < tailStartIdx) {
      const anchor = entries[firstUserIdx]!.inlineLine;
      inlineSections.push(
        `Mở đầu cuộc trò chuyện trước:\n${
          anchor.length > DEFAULT_FIRST_USER_ANCHOR_MAX_CHARS
            ? `${anchor.slice(0, DEFAULT_FIRST_USER_ANCHOR_MAX_CHARS).trimEnd()}…`
            : anchor
        }`,
      );
    }

    if (tailEntries.length > 0) {
      inlineSections.push(
        `Vài lượt gần nhất trước khi chuyển sang đoạn chat mới:\n${tailEntries
          .map((e) => e.inlineLine)
          .join("\n\n")}`,
      );
    }

    return {
      inlineHistoryText: inlineSections.join("\n\n"),
      fallbackHistoryText,
      documentAttachments: [documentAttachment],
      attachedAsDocument: true,
      prunedHistoryChars,
      rawHistoryChars,
      prunedToolOutputsCount,
    };
  }

  private selectRecentTailEntries(
    entries: readonly FormattedHistoryEntry[],
    maxTurns: number,
    budgetChars: number,
  ): FormattedHistoryEntry[] {
    const picked: FormattedHistoryEntry[] = [];
    let usedChars = 0;

    for (let i = entries.length - 1; i >= 0 && picked.length < maxTurns; i -= 1) {
      const entry = entries[i]!;
      const len = entry.inlineLine.length;
      if (picked.length > 0 && usedChars + len > budgetChars) {
        break;
      }
      if (picked.length === 0 && len > budgetChars) {
        picked.unshift({
          ...entry,
          inlineLine: this.trimHeadTail(
            entry.inlineLine,
            budgetChars,
            "... [rút gọn phần giữa lượt gần nhất] ...",
          ),
        });
        usedChars = budgetChars;
        break;
      }
      picked.unshift(entry);
      usedChars += len;
    }

    return picked;
  }
}

export const priorHistoryPackager = new PriorHistoryPackager();
