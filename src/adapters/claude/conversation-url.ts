import type { Page } from "playwright-core";

export const CLAUDE_ORIGIN = "https://claude.ai";
export const CLAUDE_HOME_URL = `${CLAUDE_ORIGIN}/new`;
export const CLAUDE_CONVERSATION_ID_WAIT_TIMEOUT_MS = 15_000;

const CLAUDE_RESERVED_IDS = new Set([
  "new",
  "login",
  "auth",
  "chat",
  "chats",
  "projects",
  "artifacts",
  "settings",
  "upgrade",
  "explore",
  "plugins",
  "downloads",
  "api",
  "claudeai-rpc",
]);
const CLAUDE_CONVERSATION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{7,128}$/i;
const CLAUDE_CONVERSATION_PATH_PATTERN = /^\/chat\/([^/]+)\/?$/i;

export function normalizeClaudeConversationId(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || CLAUDE_RESERVED_IDS.has(trimmed.toLowerCase())) {
    return undefined;
  }
  return CLAUDE_CONVERSATION_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function buildClaudeConversationUrl(conversationId: string): string {
  const normalized = normalizeClaudeConversationId(conversationId);
  if (!normalized) {
    throw new Error(`Claude conversation id is invalid: ${String(conversationId)}`);
  }
  return `${CLAUDE_ORIGIN}/chat/${normalized}`;
}

export function parseClaudeConversationId(
  rawUrl: string,
): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.origin !== CLAUDE_ORIGIN || url.username || url.password) {
    return undefined;
  }
  const match = CLAUDE_CONVERSATION_PATH_PATTERN.exec(url.pathname);
  return normalizeClaudeConversationId(match?.[1]);
}

export function isClaudeAuthUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (
    url.hostname === "accounts.google.com" ||
    url.hostname === "appleid.apple.com" ||
    url.hostname === "challenges.cloudflare.com"
  ) {
    return true;
  }
  return (
    url.origin === CLAUDE_ORIGIN &&
    /^\/(?:login|auth|oauth|magic-link)(?:\/|$)/i.test(url.pathname)
  );
}

export async function waitForClaudeConversationId(
  page: Page,
  timeoutMs = CLAUDE_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (signal?.aborted) return undefined;
    const conversationId = parseClaudeConversationId(page.url());
    if (conversationId) return conversationId;
    await new Promise((resolve) => setTimeout(resolve, 120));
  } while (Date.now() < deadline);
  return undefined;
}
