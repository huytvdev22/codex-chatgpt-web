import type { Page } from "playwright-core";

export const DUCK_AI_ORIGIN = "https://duck.ai";
export const DUCK_AI_HOME_URL = `${DUCK_AI_ORIGIN}/`;
export const DUCK_AI_CONVERSATION_ID_WAIT_TIMEOUT_MS = 10_000;

const ALLOWED_DUCK_AI_ORIGINS = new Set([
  "https://duck.ai",
  "https://www.duck.ai",
]);

const DUCK_AI_CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Chuẩn hóa và kiểm tra tính hợp lệ của `chatID` trên Duck.ai.
 */
export function normalizeDuckAiConversationId(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return DUCK_AI_CONVERSATION_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

/**
 * Tạo URL hội thoại Duck.ai chuẩn dạng `https://duck.ai/?chatID=<id>`.
 */
export function buildDuckAiConversationUrl(conversationId: string): string {
  const normalized = normalizeDuckAiConversationId(conversationId);
  if (!normalized) {
    throw new Error(
      `Duck.ai conversation id is invalid: ${String(conversationId)}`,
    );
  }
  return `${DUCK_AI_ORIGIN}/?chatID=${encodeURIComponent(normalized)}`;
}

/**
 * Trích xuất `chatID` từ URL Duck.ai (`https://duck.ai/?chatID=...`).
 */
export function parseDuckAiConversationId(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (
    !ALLOWED_DUCK_AI_ORIGINS.has(url.origin) ||
    url.username ||
    url.password
  ) {
    return undefined;
  }
  const chatId = url.searchParams.get("chatID");
  return normalizeDuckAiConversationId(chatId);
}

/**
 * Kiểm tra URL có thuộc host Duck.ai hợp lệ hay không.
 */
export function isDuckAiOriginUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  return ALLOWED_DUCK_AI_ORIGINS.has(url.origin);
}

/**
 * Poll URL của trang tới khi Duck.ai SPA gắn `?chatID=<uuid>` hoặc hết timeout.
 */
export async function waitForDuckAiConversationId(
  page: Page,
  timeoutMs = DUCK_AI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (signal?.aborted) return undefined;
    const conversationId = parseDuckAiConversationId(page.url());
    if (conversationId) return conversationId;
    await new Promise((resolve) => setTimeout(resolve, 120));
  } while (Date.now() < deadline);
  return undefined;
}
