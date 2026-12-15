import type { Page } from "playwright-core";

export const GEMINI_ORIGIN = "https://gemini.google.com";
export const GEMINI_HOME_URL = `${GEMINI_ORIGIN}/app`;
export const GEMINI_CONVERSATION_ID_WAIT_TIMEOUT_MS = 15_000;

const GEMINI_RESERVED_IDS = new Set([
  "new",
  "download",
  "extensions",
  "gems",
  "settings",
  "mystuff",
  "saved-info",
  "updates",
  "faq",
]);
const GEMINI_CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{6,128}$/;
const GEMINI_CONVERSATION_PATH_PATTERN = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/i;

export function normalizeGeminiConversationId(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || GEMINI_RESERVED_IDS.has(trimmed.toLowerCase())) {
    return undefined;
  }
  return GEMINI_CONVERSATION_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function buildGeminiConversationUrl(conversationId: string): string {
  const normalized = normalizeGeminiConversationId(conversationId);
  if (!normalized) {
    throw new Error(
      `Gemini conversation id is invalid: ${String(conversationId)}`,
    );
  }
  return `${GEMINI_ORIGIN}/app/${normalized}`;
}

export function normalizeGeminiConversationUrl(
  rawUrl: unknown,
): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.origin !== GEMINI_ORIGIN || parsed.username || parsed.password) {
    return undefined;
  }
  const conversationId = parseGeminiConversationId(parsed.toString());
  if (!conversationId) return undefined;
  // Giữ nguyên prefix /u/<index>/ nếu có, chuẩn hóa sạch không kèm query/hash
  const userPrefixMatch = /^(\/u\/\d+\/)app\//i.exec(parsed.pathname);
  const prefix = userPrefixMatch ? userPrefixMatch[1] : "/";
  return `${GEMINI_ORIGIN}${prefix}app/${conversationId}`;
}

export function parseGeminiConversationId(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.origin !== GEMINI_ORIGIN || url.username || url.password) {
    return undefined;
  }
  const match = GEMINI_CONVERSATION_PATH_PATTERN.exec(url.pathname);
  return normalizeGeminiConversationId(match?.[1]);
}

export const GEMINI_AUTH_REQUIRED_MESSAGE =
  "[Gemini] Phiên đăng nhập đã hết hạn hoặc bị chuyển sang trang đăng nhập Google. Vui lòng Sign in with Chrome lại trên Launcher.";

export function isGeminiAuthUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  return (
    url.hostname === "accounts.google.com" ||
    url.hostname === "myaccount.google.com" ||
    url.hostname === "gds.google.com" ||
    url.hostname === "consent.google.com"
  );
}

/**
 * Phát hiện trạng thái Guest / đã đăng xuất ngay trên DOM của `gemini.google.com`
 * (Gemini không redirect sang `accounts.google.com` mà giữ nguyên URL `/app` kèm nút `Sign in`).
 */
export async function detectGeminiSignedOutDom(page: Page): Promise<boolean> {
  const currentUrl = typeof page?.url === "function" ? page.url() : "";
  if (isGeminiAuthUrl(currentUrl)) return true;
  if (!page || typeof page.evaluate !== "function") return false;
  try {
    return await page.evaluate(() => {
      const host = location.hostname || "";
      if (
        host === "accounts.google.com" ||
        host === "myaccount.google.com" ||
        host === "gds.google.com" ||
        host === "consent.google.com"
      ) {
        return true;
      }
      if (!host.includes("gemini.google.com")) return false;
      const accountControl = Boolean(
        document.querySelector(
          'a[href*="accounts.google.com/SignOutOptions"], a[aria-label*="Google Account" i], img[alt*="Google Account" i], button[aria-label*="Google Account" i]',
        ),
      );
      const hasGuestPromptText = Array.from(
        document.querySelectorAll("a, button, span, div, p"),
      ).some((el) => /sign in to save activity/i.test((el.textContent || "").trim()));
      const signInButton = Boolean(
        document.querySelector(
          'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/InteractiveLogin"], a[href*="accounts.google.com/v3/signin"], a[aria-label*="Sign in" i], button[aria-label*="Sign in" i]',
        ) ||
          hasGuestPromptText ||
          Array.from(
            document.querySelectorAll(
              'a[href*="accounts.google.com"]:not([href*="SignOutOptions"]), button',
            ),
          ).some((el) =>
            /^(?:sign in|log in|đăng nhập)$/i.test((el.textContent || "").trim()),
          ),
      );
      return Boolean(signInButton && !accountControl);
    });
  } catch {
    return false;
  }
}

export async function assertGeminiPageAuthenticated(page: Page): Promise<void> {
  const currentUrl = typeof page?.url === "function" ? page.url() : "";
  if (isGeminiAuthUrl(currentUrl) || (await detectGeminiSignedOutDom(page))) {
    throw new Error(GEMINI_AUTH_REQUIRED_MESSAGE);
  }
}

export async function waitForGeminiConversationId(
  page: Page,
  timeoutMs = GEMINI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (signal?.aborted) return undefined;
    const conversationId = parseGeminiConversationId(page.url());
    if (conversationId) return conversationId;
    await new Promise((resolve) => setTimeout(resolve, 120));
  } while (Date.now() < deadline);
  return undefined;
}
