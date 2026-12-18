import { sanitizeWebMangledFileLinks } from "../adapters/web/file-link-normalizer";
import { isWebCannedRefusal } from "../adapters/web/protocol/canned-refusal-detector";
import {
  parseStrictWebResponse,
  type StrictWebResponseResult,
  type StrictWebToolCall,
} from "../adapters/web/protocol/strict-response-parser";
import {
  RESERVED_CONTROL_MARKER_REGEX,
  TRAILING_WEBRESPONSE_FENCE_REGEX,
  extractOuterTransportFence,
  hasUnclosedCodeFence,
  normalizeEscapedToolMarkers,
  stripNonTransportCodeBlocks,
  toCanonicalQuadTransportFence,
  unescapeTurndownInsideToolTags,
} from "../adapters/web/protocol/transport-fence";
import type {
  ResponseParseDiagnostics,
  ResponseParseLogContext,
} from "../adapters/web/diagnostics";
import type { AssistantParsedResponse } from "./types";

export { normalizeEscapedToolMarkers };

/**
 * Gỡ wrapper vận chuyển tùy chọn (4-backtick hoặc 3-backtick kèm `<webResponse>...</webResponse>`)
 * để làm sạch câu trả lời cuối khi cần (vd. đồng bộ finalize text trên Stream Gate).
 */
export function unwrapOptionalAssistantEnvelope(rawResponse: string): string {
  let text = String(rawResponse || "").trim();
  if (!text) return "";

  const extracted = extractOuterTransportFence(text);
  if (extracted) {
    text = extracted.inner;
  }

  const envelopeMatch = /^<webResponse\b[^>]*>([\s\S]*?)<\/\s*webResponse\s*>$/i.exec(text);
  if (envelopeMatch) {
    text = envelopeMatch[1].trim();
  } else {
    text = text
      .replace(/^<webResponse\b[^>]*>\s*/i, "")
      .replace(/\s*<\/\s*webResponse\s*>`{0,4}$/i, "")
      .trim();
  }

  return text;
}

/**
 * Parser "Strict Actions — Natural Answers" cho Trợ lý cá nhân (`src/assistant/`):
 * - **Final Answer:** Chấp nhận thẳng Markdown tự nhiên (không ép 4-backtick hay `<webResponse>`),
 *   giúp streaming lên Telegram mượt mà. Ví dụ XML minh họa bên trong code block ` ```...``` ` được bỏ qua.
 * - **Action Turn:** Đồng bộ 100% với `parseStrictWebResponse` — yêu cầu `<webResponse>...</webResponse>`
 *   (và không lẫn chữ/text thừa bên trong hay giữa các `<tool_call>`, cấm `<thought>`, kiểm đủ patch grammar
 *   và `SafeCommandGuard`). Riêng trường hợp AI lỡ viết câu dẫn ngắn phía trước khối ` ````markdown\n<webResponse> `
 *   đã kịp stream lên Telegram thì tách câu dẫn thành `commentaryText` trước khi parse strict phần Action.
 */
export class AssistantResponseParser {
  constructor(private readonly diagnostics?: ResponseParseDiagnostics) {}

  public parse(
    rawResponse: string,
    context?: Partial<ResponseParseLogContext>,
  ): AssistantParsedResponse {
    const start = performance.now();
    const { parsed, normalized } = this.parseInternal(rawResponse);
    const parserDurationMs = Math.round((performance.now() - start) * 100) / 100;

    if (this.diagnostics && context?.providerId) {
      this.diagnostics.record(
        {
          ...context,
          providerId: context.providerId,
          source: context.source ?? "assistant",
          extractedResponse: context.extractedResponse ?? rawResponse,
          normalizedResponse: context.normalizedResponse ?? normalized,
          parserDurationMs,
        },
        this.toStrictDiagnosticResult(parsed),
      );
    }

    return parsed;
  }

  private parseInternal(rawResponse: string): {
    parsed: AssistantParsedResponse;
    normalized: string;
  } {
    const trimmedRaw = String(rawResponse || "").trim();
    if (!trimmedRaw) {
      return {
        parsed: {
          kind: "protocol_error",
          code: "EMPTY_RESPONSE",
          message: "Phản hồi từ AI Web bị rỗng.",
          rawResponse,
        },
        normalized: trimmedRaw,
      };
    }

    const normalized = normalizeEscapedToolMarkers(trimmedRaw);

    // 1. Toàn bộ phản hồi nằm trong 1 khối 4-backtick hoặc 3-backtick kèm `<webResponse>`:
    //    chuẩn hóa về 4-backtick rồi ủy quyền thẳng sang parseStrictWebResponse.
    const outerTransport = extractOuterTransportFence(normalized);
    if (outerTransport) {
      const strictResult = parseStrictWebResponse(toCanonicalQuadTransportFence(outerTransport.inner));
      return {
        parsed: this.mapStrictResult(strictResult, rawResponse),
        normalized,
      };
    }

    // 2. Ngoại lệ phục vụ Telegram streaming: câu dẫn tự nhiên sạch ở đầu + khối 3/4-backtick `<webResponse>` ở cuối.
    const trailingFenceMatch = TRAILING_WEBRESPONSE_FENCE_REGEX.exec(normalized);
    if (trailingFenceMatch) {
      const fenceText = trailingFenceMatch[1];
      const extractedTrailing = extractOuterTransportFence(fenceText.trim());
      const fenceStart = trailingFenceMatch.index + (trailingFenceMatch[0].length - fenceText.length);
      const preamble = normalized.slice(0, fenceStart).trim();

      if (
        extractedTrailing &&
        !hasUnclosedCodeFence(preamble) &&
        !RESERVED_CONTROL_MARKER_REGEX.test(stripNonTransportCodeBlocks(preamble))
      ) {
        const strictResult = parseStrictWebResponse(
          toCanonicalQuadTransportFence(extractedTrailing.inner),
        );
        if (strictResult.kind === "final_answer") {
          const combined = preamble
            ? `${preamble}\n\n${strictResult.content}`
            : strictResult.content;
          return {
            parsed: {
              kind: "final_answer",
              content: sanitizeWebMangledFileLinks(combined),
              rawResponse,
            },
            normalized,
          };
        }
        return {
          parsed: this.mapStrictResult(strictResult, rawResponse, preamble || undefined),
          normalized,
        };
      }
    }

    // 3. Nếu ngoài code fence minh họa có bất kỳ control marker nào (hoặc có transport fence chứa marker
    //    nhưng bị dính text/rác bên ngoài khiến không match envelope chuẩn): tuyệt đối không hạ cấp thành Final Answer.
    const plainOutsideCode = stripNonTransportCodeBlocks(normalized);
    if (RESERVED_CONTROL_MARKER_REGEX.test(plainOutsideCode)) {
      const preparedForStrict = unescapeTurndownInsideToolTags(normalized);
      const strictResult = parseStrictWebResponse(preparedForStrict);
      if (strictResult.kind === "final_answer") {
        // Phòng trường hợp marker xuất hiện với biến thể ngoài khả năng nhận diện của `strict-response-parser`
        return {
          parsed: {
            kind: "protocol_error",
            code: "MISSING_RESPONSE_ENVELOPE",
            message:
              "Phát hiện thẻ điều khiển chưa bọc trong 1 code block chứa `<webResponse>...</webResponse>`.",
            rawResponse,
          },
          normalized: preparedForStrict,
        };
      }
      return {
        parsed: this.mapStrictResult(strictResult, rawResponse),
        normalized: preparedForStrict,
      };
    }

    if (isWebCannedRefusal(trimmedRaw)) {
      return {
        parsed: {
          kind: "protocol_error",
          code: "CANNED_REFUSAL",
          message:
            "Hệ thống lọc tự động của Web AI vừa trả về câu từ chối mẫu (canned refusal) thay vì xử lý yêu cầu.",
          rawResponse,
        },
        normalized,
      };
    }

    // 4. Final Answer Markdown tự nhiên thuần túy.
    return {
      parsed: {
        kind: "final_answer",
        content: sanitizeWebMangledFileLinks(trimmedRaw),
        rawResponse,
      },
      normalized,
    };
  }

  private toStrictDiagnosticResult(
    parsed: AssistantParsedResponse,
  ): StrictWebResponseResult {
    if (parsed.kind === "protocol_error") {
      return {
        kind: "protocol_error",
        code: parsed.code,
        message: parsed.message,
        rawResponse: parsed.rawResponse,
      };
    }
    if (parsed.kind === "tool_calls") {
      return {
        kind: "tool_calls",
        calls: parsed.calls,
        ...(parsed.commentaryText ? { commentary: parsed.commentaryText } : {}),
        rawResponse: parsed.rawResponse,
      };
    }
    return {
      kind: "final_answer",
      content: parsed.content,
      rawResponse: parsed.rawResponse,
    };
  }

  private mapStrictResult(
    strictResult: ReturnType<typeof parseStrictWebResponse>,
    rawResponse: string,
    commentaryText?: string,
  ): AssistantParsedResponse {
    if (strictResult.kind === "protocol_error") {
      return {
        kind: "protocol_error",
        code: strictResult.code,
        message: strictResult.message,
        rawResponse,
      };
    }
    if (strictResult.kind === "tool_calls") {
      const mergedCommentary = [commentaryText, strictResult.commentary]
        .filter((text): text is string => Boolean(text && text.trim()))
        .join("\n\n");
      return {
        kind: "tool_calls",
        calls: strictResult.calls as StrictWebToolCall[],
        ...(mergedCommentary ? { commentaryText: mergedCommentary } : {}),
        rawResponse,
      };
    }
    return {
      kind: "final_answer",
      content: sanitizeWebMangledFileLinks(strictResult.content),
      rawResponse,
    };
  }
}

export const assistantResponseParser = new AssistantResponseParser();
