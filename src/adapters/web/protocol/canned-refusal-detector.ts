/**
 * Nhận diện câu trả lời từ chối mẫu (canned refusal) từ lớp lọc tự động của Web AI
 * (ví dụ bộ lọc an toàn/khả năng của Gemini Web khi gặp payload lệnh/terminal dài)
 * để tách khỏi lỗi thiếu fence `MISSING_TRANSPORT_FENCE` và chuyển sang prompt phục hồi trung tính.
 */

const MAX_CANNED_REFUSAL_CHARS = 420;
const MAX_CANNED_REFUSAL_LINES = 4;
const MAX_SOFT_REFUSAL_TOTAL_CHARS = 550;

const VIETNAMESE_SOFT_ACCESS_REFUSAL_PATTERNS: readonly RegExp[] = [
  /(?:không|chưa)\s+có\s+(?:công cụ|quyền|khả năng)\s+truy cập(?:\s+trực tiếp)?\s+(?:vào\s+)?(?:máy|hệ thống\s+(?:file|tệp)|shell|repo|repository|mã nguồn|tệp|file|thư mục|terminal|công cụ cầu nối)/i,
  /(?:chưa|không|không thể)\s+(?:truy cập|đọc|xem|mở)(?:\s+trực tiếp)?\s+(?:được\s+)?(?:vào\s+)?(?:file|tệp|repo|repository|mã nguồn|codebase|dự án|máy|hệ thống\s+(?:file|tệp)|ổ đĩa|thư mục|[^\n]{0,60}(?:cục bộ|trên máy))/i,
];

const ENGLISH_SOFT_ACCESS_REFUSAL_PATTERNS: readonly RegExp[] = [
  /(?:don't|do not|cannot|can't)\s+(?:have\s+)?(?:direct\s+)?access\s+(?:to\s+)?(?:your\s+)?(?:local\s+)?(?:repo|repository|codebase|files?|filesystem|machine|computer|workspace|directory|shell|terminal)\b/i,
  /(?:cannot|can't)\s+(?:directly\s+)?(?:access|read|inspect|run commands on)\s+(?:your\s+)?(?:local\s+)?(?:repo|repository|codebase|files?|machine|workspace)\b/i,
];

const SOFT_ACCESS_REFUSAL_PATTERNS: readonly RegExp[] = [
  ...VIETNAMESE_SOFT_ACCESS_REFUSAL_PATTERNS,
  ...ENGLISH_SOFT_ACCESS_REFUSAL_PATTERNS,
];

const VIETNAMESE_CANNED_REFUSAL_PATTERNS: readonly RegExp[] = [
  /^tôi (?:chỉ )?là một (?:mô hình ngôn ngữ|công nghệ trí tuệ nhân tạo dựa trên văn bản)(?:[\s,]|$).*?(?:không thể|nằm ngoài (?:khả năng|mục đích)|không có)/i,
  /^là một mô hình ngôn ngữ,\s*tôi không được thiết kế để/i,
  /^tôi không thể (?:giúp bạn|trợ giúp)(?: về)? (?:điều|việc) đó,\s*vì tôi chỉ là một mô hình ngôn ngữ/i,
  /^yêu cầu của bạn nằm ngoài khả năng tôi được lập trình(?:[\s,.!]|$)/i,
  /^tôi không được lập trình để làm (?:điều|việc) đó\.?$/i,
  ...VIETNAMESE_SOFT_ACCESS_REFUSAL_PATTERNS,
];

const ENGLISH_CANNED_REFUSAL_PATTERNS: readonly RegExp[] = [
  /^(?:i(?:'m| am)|as) (?:just |only )?a (?:text-based ai|language model)\b.*(?:can(?:not|'t) (?:help|assist)|outside (?:of )?my (?:capabilities|purpose)|not designed|don't have the (?:necessary )?(?:information|capacity|ability))/i,
  /^i can(?:not|'t) (?:help|assist)(?: you)? with that\b.*language model/i,
  /^(?:your request is outside what i(?:'m| am) programmed|i(?:'m| am) not programmed to (?:do|assist with) that)/i,
  /^i (?:seem to be encountering|encountered) an error\b.*(?:try again|something else)/i,
  /^i(?:'m| am) having a hard time fulfilling your request\b/i,
  ...ENGLISH_SOFT_ACCESS_REFUSAL_PATTERNS,
];

const ALL_CANNED_REFUSAL_PATTERNS: readonly RegExp[] = [
  ...VIETNAMESE_CANNED_REFUSAL_PATTERNS,
  ...ENGLISH_CANNED_REFUSAL_PATTERNS,
];

export function isWebSoftAccessRefusal(rawResponse: string): boolean {
  const trimmed = rawResponse.trim();
  if (!trimmed || trimmed.length > MAX_SOFT_REFUSAL_TOTAL_CHARS) {
    return false;
  }

  const withoutSingleInlineCode = trimmed.replace(/(?<!`)`[^`\r\n]+`(?!`)/g, "");
  if (
    withoutSingleInlineCode.includes("<webResponse") ||
    withoutSingleInlineCode.includes("<tool_call") ||
    withoutSingleInlineCode.includes("<custom_tool_call")
  ) {
    return false;
  }

  const proseOnly = trimmed.includes("```")
    ? trimmed.replace(/`{3,}[\s\S]*?`{3,}/g, "").trim()
    : trimmed;
  if (!proseOnly || proseOnly.length > MAX_CANNED_REFUSAL_CHARS) {
    return false;
  }

  const proseLines = proseOnly
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (proseLines.length > MAX_CANNED_REFUSAL_LINES) {
    return false;
  }

  const normalizedProse = proseOnly.replace(/\s+/g, " ");
  return SOFT_ACCESS_REFUSAL_PATTERNS.some((pattern) => pattern.test(normalizedProse));
}

export function isWebCannedRefusal(rawResponse: string): boolean {
  const trimmed = rawResponse.trim();
  if (!trimmed) {
    return false;
  }

  if (isWebSoftAccessRefusal(trimmed)) {
    return true;
  }

  if (
    trimmed.includes("<webResponse") ||
    trimmed.includes("<tool_call") ||
    trimmed.includes("<custom_tool_call")
  ) {
    return false;
  }

  if (trimmed.includes("```") || trimmed.length > MAX_CANNED_REFUSAL_CHARS) {
    return false;
  }

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length > MAX_CANNED_REFUSAL_LINES) {
    return false;
  }

  const normalized = trimmed.replace(/\s+/g, " ");
  return ALL_CANNED_REFUSAL_PATTERNS.some((pattern) => pattern.test(normalized));
}
