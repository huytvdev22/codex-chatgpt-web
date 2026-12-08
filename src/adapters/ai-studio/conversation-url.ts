import type { Frame, Locator, Page } from "playwright-core";

export const AI_STUDIO_ORIGIN = "https://aistudio.google.com";
export const AI_STUDIO_NEW_CHAT_URL = `${AI_STUDIO_ORIGIN}/prompts/new_chat`;
export const AI_STUDIO_CONVERSATION_ID_WAIT_TIMEOUT_MS = 20_000;
export const AI_STUDIO_AUTH_REQUIRED_MESSAGE =
  "[AI Studio] Phiên đăng nhập Google AI Studio đã hết hạn hoặc bị chuyển sang trang đăng nhập Google. Vui lòng Sign in with Chrome lại trên Launcher.";

const AI_STUDIO_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const AI_STUDIO_AUTH_HOSTS = new Set([
  "accounts.google.com",
  "accounts.youtube.com",
  "myaccount.google.com",
  "gds.google.com",
  "consent.google.com",
]);
const DEFAULT_PASSIVE_AUTH_GRACE_MS = 1_500;

export class AiStudioAuthRequiredError extends Error {
  override readonly name = "AiStudioAuthRequiredError";
  readonly authUrl?: string;

  constructor(message = AI_STUDIO_AUTH_REQUIRED_MESSAGE, authUrl?: string) {
    super(message);
    this.authUrl = authUrl;
  }
}

export function isAiStudioAuthRequiredError(error: unknown): boolean {
  return (
    error instanceof AiStudioAuthRequiredError ||
    (error instanceof Error && error.name === "AiStudioAuthRequiredError")
  );
}

export function isAiStudioAuthUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  return AI_STUDIO_AUTH_HOSTS.has(url.hostname);
}

export function isPassiveGoogleAuthUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  return (
    isAiStudioAuthUrl(rawUrl) &&
    url.hostname === "accounts.google.com" &&
    url.searchParams.get("passive") === "true"
  );
}

export function assertAiStudioNotAuthRedirect(rawUrl: string): void {
  if (isAiStudioAuthUrl(rawUrl)) {
    throw new AiStudioAuthRequiredError(AI_STUDIO_AUTH_REQUIRED_MESSAGE, rawUrl);
  }
}

export async function detectAiStudioSignedOutDom(page: Page): Promise<boolean> {
  if (typeof page.evaluate !== "function") {
    return false;
  }
  return await page
    .evaluate(() => {
      const href = typeof location !== "undefined" ? location.href || "" : "";
      try {
        const parsed = new URL(href);
        if (
          parsed.protocol === "https:" &&
          (parsed.hostname === "accounts.google.com" ||
            parsed.hostname === "accounts.youtube.com" ||
            parsed.hostname === "myaccount.google.com" ||
            parsed.hostname === "gds.google.com" ||
            parsed.hostname === "consent.google.com")
        ) {
          return true;
        }
      } catch {
        // Bỏ qua nếu location.href không hợp lệ
      }

      if (typeof document === "undefined" || typeof window === "undefined") {
        return false;
      }

      const isVisible = (el: Element | null): boolean => {
        if (!el || typeof (el as HTMLElement).getBoundingClientRect !== "function") {
          return false;
        }
        const rect = (el as HTMLElement).getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden"
        );
      };

      const workspaceControls = document.querySelectorAll(
        'textarea[aria-label="Enter a prompt"], button.toggle-button[data-value="TEXT"], ms-voice-settings, ms-model-selector, button.model-selector-card',
      );
      for (const control of workspaceControls) {
        if (isVisible(control)) {
          return false;
        }
      }

      const authLinks = document.querySelectorAll(
        'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/InteractiveLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/AccountChooser"]',
      );
      for (const link of authLinks) {
        const hrefAttr = link.getAttribute("href") || "";
        if (hrefAttr.includes("SignOutOptions")) continue;
        if (isVisible(link)) {
          return true;
        }
      }

      const signInPattern =
        /^(?:sign in|sign in to google ai studio|sign in with google|đăng nhập)$/i;
      const buttons = document.querySelectorAll('a, button, [role="button"]');
      for (const btn of buttons) {
        const label = (
          btn.getAttribute("aria-label") ||
          (btn as HTMLElement).innerText ||
          btn.textContent ||
          ""
        ).trim();
        if (signInPattern.test(label) && isVisible(btn)) {
          return true;
        }
      }

      return false;
    })
    .then((res) => res === true)
    .catch(() => false);
}

export async function assertAiStudioPageAuthenticated(
  page: Page,
  options?: {
    signal?: AbortSignal;
    passiveGraceMs?: number;
    checkDomSignIn?: boolean;
  },
): Promise<void> {
  const readUrl = () => (typeof page.url === "function" ? page.url() : "");
  const currentUrl = readUrl();
  if (isAiStudioAuthUrl(currentUrl)) {
    if (!isPassiveGoogleAuthUrl(currentUrl)) {
      throw new AiStudioAuthRequiredError(
        AI_STUDIO_AUTH_REQUIRED_MESSAGE,
        currentUrl,
      );
    }
    const graceMs = options?.passiveGraceMs ?? DEFAULT_PASSIVE_AUTH_GRACE_MS;
    const deadline = Date.now() + Math.max(0, graceMs);
    while (Date.now() < deadline) {
      if (options?.signal?.aborted) {
        throw new DOMException(
          "AI Studio authentication check aborted",
          "AbortError",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      const nextUrl = readUrl();
      if (!isAiStudioAuthUrl(nextUrl)) {
        break;
      }
      if (!isPassiveGoogleAuthUrl(nextUrl)) {
        throw new AiStudioAuthRequiredError(
          AI_STUDIO_AUTH_REQUIRED_MESSAGE,
          nextUrl,
        );
      }
    }
    const afterGraceUrl = readUrl();
    if (isAiStudioAuthUrl(afterGraceUrl)) {
      throw new AiStudioAuthRequiredError(
        AI_STUDIO_AUTH_REQUIRED_MESSAGE,
        afterGraceUrl,
      );
    }
  }

  if (options?.checkDomSignIn === true && (await detectAiStudioSignedOutDom(page))) {
    throw new AiStudioAuthRequiredError(
      AI_STUDIO_AUTH_REQUIRED_MESSAGE,
      readUrl(),
    );
  }
}

export async function waitForLocatorOrAuthRedirect(
  page: Page,
  locator: Locator,
  options: {
    timeout: number;
    signal?: AbortSignal;
    checkDomOnTimeout?: boolean;
    passiveGraceMs?: number;
  },
): Promise<void> {
  await assertAiStudioPageAuthenticated(page, {
    signal: options.signal,
    passiveGraceMs: options.passiveGraceMs,
  });

  const waitPromise = locator.waitFor({
    state: "visible",
    timeout: options.timeout,
  });

  let cleanupWatcher = () => {};
  const authWatchPromise = new Promise<never>((_resolve, reject) => {
    let settled = false;
    let passiveStartedAt: number | null = null;
    const graceMs = options.passiveGraceMs ?? DEFAULT_PASSIVE_AUTH_GRACE_MS;

    const rejectWithAuth = (authUrl: string) => {
      if (settled) return;
      settled = true;
      reject(new AiStudioAuthRequiredError(AI_STUDIO_AUTH_REQUIRED_MESSAGE, authUrl));
    };

    const inspectUrl = (candidateUrl: string) => {
      if (settled || !candidateUrl) return;
      if (!isAiStudioAuthUrl(candidateUrl)) {
        passiveStartedAt = null;
        return;
      }
      if (!isPassiveGoogleAuthUrl(candidateUrl)) {
        rejectWithAuth(candidateUrl);
        return;
      }
      if (passiveStartedAt === null) {
        passiveStartedAt = Date.now();
      } else if (Date.now() - passiveStartedAt >= graceMs) {
        rejectWithAuth(candidateUrl);
      }
    };

    const onFrameNavigated = (frame: Frame) => {
      if (typeof page.mainFrame === "function" && frame !== page.mainFrame()) {
        return;
      }
      const frameUrl = typeof frame?.url === "function" ? frame.url() : "";
      inspectUrl(
        frameUrl || (typeof page.url === "function" ? page.url() : ""),
      );
    };

    const pageEvents = page as unknown as {
      on?: (event: string, listener: (frame: Frame) => void) => void;
      off?: (event: string, listener: (frame: Frame) => void) => void;
    };
    if (typeof pageEvents.on === "function") {
      pageEvents.on("framenavigated", onFrameNavigated);
    }

    const interval = setInterval(() => {
      if (options.signal?.aborted) return;
      const liveUrl = typeof page.url === "function" ? page.url() : "";
      inspectUrl(liveUrl);
    }, 200);

    cleanupWatcher = () => {
      settled = true;
      clearInterval(interval);
      if (typeof pageEvents.off === "function") {
        pageEvents.off("framenavigated", onFrameNavigated);
      }
    };
  });

  try {
    await Promise.race([waitPromise, authWatchPromise]);
  } catch (err) {
    if (isAiStudioAuthRequiredError(err)) {
      throw err;
    }
    const liveUrl = typeof page.url === "function" ? page.url() : "";
    if (isAiStudioAuthUrl(liveUrl)) {
      throw new AiStudioAuthRequiredError(
        AI_STUDIO_AUTH_REQUIRED_MESSAGE,
        liveUrl,
      );
    }
    if (
      options.checkDomOnTimeout !== false &&
      (await detectAiStudioSignedOutDom(page))
    ) {
      throw new AiStudioAuthRequiredError(
        AI_STUDIO_AUTH_REQUIRED_MESSAGE,
        liveUrl,
      );
    }
    throw err;
  } finally {
    cleanupWatcher();
    waitPromise.catch(() => {});
  }
}

/**
 * Chuẩn hóa ID hội thoại AI Studio (giữ nguyên phân biệt hoa/thường của Drive resource ID)
 * và loại bỏ placeholder `"new_chat"`.
 */
export function normalizeAiStudioConversationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "new_chat") return undefined;
  return AI_STUDIO_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

/**
 * Dựng URL tạo chat mới cho Google AI Studio (bỏ `?model=` khi là `auto` hoặc để trống).
 */
export function buildAiStudioNewChatUrl(model?: string): string {
  const cleanModel = (model ?? "").replace(/^ai-studio\//i, "").trim();
  if (!cleanModel || cleanModel.toLowerCase() === "auto") {
    return AI_STUDIO_NEW_CHAT_URL;
  }
  return `${AI_STUDIO_ORIGIN}/prompts/new_chat?model=${encodeURIComponent(cleanModel)}`;
}

/**
 * Dựng URL truy cập trực tiếp một hội thoại AI Studio đã lưu.
 */
export function buildAiStudioConversationUrl(conversationId: string): string {
  const normalized = normalizeAiStudioConversationId(conversationId);
  if (!normalized) {
    throw new Error(`AI Studio conversation id is invalid: ${String(conversationId)}`);
  }
  return `${AI_STUDIO_ORIGIN}/prompts/${normalized}`;
}

/**
 * Tách conversation ID từ URL `https://aistudio.google.com/prompts/<id>`.
 */
export function parseAiStudioConversationId(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.origin !== AI_STUDIO_ORIGIN || url.username || url.password) {
    return undefined;
  }
  const match = /^\/prompts\/([^/]+)\/?$/.exec(url.pathname);
  return normalizeAiStudioConversationId(match?.[1]);
}

async function waitPollIntervalWithAbort(
  page: Page,
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return;
  if (!signal) {
    await page.waitForTimeout(delayMs);
    return;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([
      page.waitForTimeout(delayMs).catch(() => {}),
      abortPromise,
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Chờ URL chuyển từ `/prompts/new_chat` sang `/prompts/<id>` sau khi
 * `MakerSuiteService/CreatePrompt` lưu hội thoại mới bất đồng bộ.
 * Thoát ngay lập tức khi URL có ID hoặc khi `signal` bị hủy.
 */
export async function waitForAiStudioConversationId(
  page: Page,
  timeoutMs = AI_STUDIO_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const conversationId = parseAiStudioConversationId(page.url());
    if (conversationId) return conversationId;
    if (signal?.aborted) return undefined;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return undefined;
    await waitPollIntervalWithAbort(page, Math.min(150, remainingMs), signal);
  }
}
