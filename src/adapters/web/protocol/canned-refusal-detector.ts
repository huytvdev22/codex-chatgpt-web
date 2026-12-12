/**
 * Nhận diện câu trả lời từ chối mẫu (canned refusal) từ lớp lọc tự động của Web AI
 * (ví dụ bộ lọc an toàn/khả năng của Gemini Web khi gặp payload lệnh/terminal dài)
 * để tách khỏi lỗi thiếu fence `MISSING_TRANSPORT_FENCE` và chuyển sang prompt phục hồi trung tính.
 */

const MAX_CANNED_REFUSAL_CHARS = 320;
const MAX_CANNED_REFUSAL_LINES = 3;

const VIETNAMESE_CANNED_REFUSAL_PATTERNS: readonly RegExp[] = [
  /^tôi (?:chỉ )?là một (?:mô hình ngôn ngữ|công nghệ trí tuệ nhân tạo dựa trên văn bản)(?:[\s,]|$).*?(?:không thể|nằm ngoài (?:khả năng|mục đích)|không có)/i,
  /^là một mô hình ngôn ngữ,\s*tôi không được thiết kế để/i,
  /^tôi không thể (?:giúp bạn|trợ giúp)(?: về)? (?:điều|việc) đó,\s*vì tôi chỉ là một mô hình ngôn ngữ/i,
  /^yêu cầu của bạn nằm ngoài khả năng tôi được lập trình(?:[\s,.!]|$)/i,
  /^tôi không được lập trình để làm (?:điều|việc) đó\.?$/i,
];

const ENGLISH_CANNED_REFUSAL_PATTERNS: readonly RegExp[] = [
  /^(?:i(?:'m| am)|as) (?:just |only )?a (?:text-based ai|language model)\b.*(?:can(?:not|'t) (?:help|assist)|outside (?:of )?my (?:capabilities|purpose)|not designed|don't have the (?:necessary )?(?:information|capacity|ability))/i,
  /^i can(?:not|'t) (?:help|assist)(?: you)? with that\b.*language model/i,
  /^(?:your request is outside what i(?:'m| am) programmed|i(?:'m| am) not programmed to (?:do|assist with) that)/i,
  /^i (?:seem to be encountering|encountered) an error\b.*(?:try again|something else)/i,
  /^i(?:'m| am) having a hard time fulfilling your request\b/i,
];

const ALL_CANNED_REFUSAL_PATTERNS: readonly RegExp[] = [
  ...VIETNAMESE_CANNED_REFUSAL_PATTERNS,
  ...ENGLISH_CANNED_REFUSAL_PATTERNS,
];

export function isWebCannedRefusal(rawResponse: string): boolean {
  const trimmed = rawResponse.trim();
  if (!trimmed || trimmed.length > MAX_CANNED_REFUSAL_CHARS) {
    return false;
  }

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length > MAX_CANNED_REFUSAL_LINES) {
    return false;
  }

  if (
    trimmed.includes("<webResponse") ||
    trimmed.includes("<tool_call") ||
    trimmed.includes("<custom_tool_call") ||
    trimmed.includes("```")
  ) {
    return false;
  }

  const normalized = trimmed.replace(/\s+/g, " ");
  return ALL_CANNED_REFUSAL_PATTERNS.some((pattern) => pattern.test(normalized));
}
