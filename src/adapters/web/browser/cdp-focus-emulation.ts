import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";

const DEFAULT_ACQUIRE_TIMEOUT_MS = 3_000;
const DEFAULT_RELEASE_TIMEOUT_MS = 500;

export interface PageFocusEmulationOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  releaseTimeoutMs?: number;
}

interface FocusEmulationEntry {
  sessionPromise: Promise<CDPSession | null>;
  session: CDPSession | null;
  enableAttempted: boolean;
  refCount: number;
  settled: boolean;
  released: boolean;
}

const activeSessions = new WeakMap<Page, FocusEmulationEntry>();

function safeBrowserFromContext(
  context: BrowserContext | undefined,
): Browser | null {
  if (!context || typeof context.browser !== "function") return null;
  try {
    return context.browser() ?? null;
  } catch {
    return null;
  }
}

function isPageOrBrowserClosed(
  page: Page,
  context: BrowserContext | undefined,
): boolean {
  if (typeof page?.isClosed === "function") {
    try {
      if (page.isClosed()) return true;
    } catch {
      return true;
    }
  }
  const browser = safeBrowserFromContext(context);
  if (browser && typeof browser.isConnected === "function") {
    try {
      if (!browser.isConnected()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Đua một thao tác CDP với timeout, AbortSignal và sự kiện `page.close` / `browser.disconnected`.
 *
 * Trên `playwright-core@1.62.0`, khi WebSocket CDP bị đóng ngang qua `browser.close()`,
 * `CRConnection._onClose()` chỉ dispose `rootSession` mà không đóng child `CDPSession`
 * tạo từ `context.newCDPSession(page)`, khiến `newCDPSession`, `session.send` và `session.detach`
 * có thể treo vĩnh viễn. Race với event đóng kết nối + timeout đảm bảo thoát ngay 0ms.
 */
async function raceCdpOperation<T>(
  task: Promise<T>,
  options: {
    page: Page;
    context: BrowserContext | undefined;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<{ ok: true; value: T } | { ok: false; reason: "timeout" | "aborted" | "closed" | "error" }> {
  // Ngăn unhandled rejection nếu promise thua race và reject muộn.
  task.catch(() => {});

  if (options.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  if (isPageOrBrowserClosed(options.page, options.context)) {
    return { ok: false, reason: "closed" };
  }

  const browser = safeBrowserFromContext(options.context);
  const canListenPage =
    typeof options.page?.once === "function" && typeof options.page?.off === "function";
  const canListenBrowser =
    Boolean(browser) && typeof browser?.once === "function" && typeof browser?.off === "function";

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let onClose: (() => void) | undefined;
  let onDisconnect: (() => void) | undefined;

  try {
    return await new Promise<
      { ok: true; value: T } | { ok: false; reason: "timeout" | "aborted" | "closed" | "error" }
    >((resolve) => {
      let done = false;
      const finish = (
        outcome:
          | { ok: true; value: T }
          | { ok: false; reason: "timeout" | "aborted" | "closed" | "error" },
      ) => {
        if (done) return;
        done = true;
        resolve(outcome);
      };

      if (Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0) {
        timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), options.timeoutMs);
        timer.unref?.();
      }
      if (options.signal) {
        onAbort = () => finish({ ok: false, reason: "aborted" });
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (canListenPage) {
        onClose = () => finish({ ok: false, reason: "closed" });
        options.page.once("close", onClose);
      }
      if (canListenBrowser && browser) {
        onDisconnect = () => finish({ ok: false, reason: "closed" });
        browser.once("disconnected", onDisconnect);
      }

      task.then(
        (value) => finish({ ok: true, value }),
        () => finish({ ok: false, reason: "error" }),
      );
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (options.signal && onAbort) {
      options.signal.removeEventListener("abort", onAbort);
    }
    if (canListenPage && onClose) {
      options.page.off("close", onClose);
    }
    if (canListenBrowser && browser && onDisconnect) {
      browser.off("disconnected", onDisconnect);
    }
  }
}

async function cleanupCdpSession(
  session: CDPSession,
  page: Page,
  context: BrowserContext | undefined,
  options: { disableFocus: boolean; timeoutMs: number },
): Promise<void> {
  if (isPageOrBrowserClosed(page, context)) return;
  const deadline = Date.now() + Math.max(0, options.timeoutMs);
  const remaining = () => Math.max(0, deadline - Date.now());

  if (options.disableFocus) {
    const budget = remaining();
    if (budget <= 0) return;
    const disabled = await raceCdpOperation(
      session.send("Emulation.setFocusEmulationEnabled", { enabled: false }),
      { page, context, timeoutMs: budget },
    );
    if (!disabled.ok && disabled.reason === "closed") return;
  }

  const detachBudget = remaining();
  if (detachBudget <= 0 || isPageOrBrowserClosed(page, context)) return;
  await raceCdpOperation(session.detach(), {
    page,
    context,
    timeoutMs: detachBudget,
  });
}

function normalizeOptions(
  input?: AbortSignal | PageFocusEmulationOptions,
): PageFocusEmulationOptions {
  if (!input) return {};
  if (typeof (input as AbortSignal).aborted === "boolean") {
    return { signal: input as AbortSignal };
  }
  return input as PageFocusEmulationOptions;
}

/**
 * Bật CDP `Emulation.setFocusEmulationEnabled(true)` cho một `Page` chạy nền và giữ
 * phiên CDP sống suốt thời gian thực thi lượt để `document.hasFocus()` luôn trả `true`
 * độc lập giữa các tab song song mà không cần gọi `page.bringToFront()`.
 *
 * Bảo vệ bằng timeout + `AbortSignal` + listener `page.close` / `browser.disconnected`
 * để tránh treo vĩnh viễn khi kết nối CDP bị đóng ngang (bug child `CDPSession` trên `playwright-core@1.62.0`).
 *
 * Trả về hàm `release()` an toàn để giảm refCount và đóng CDP session sau khi xong lượt.
 */
export async function acquirePageFocusEmulation(
  page: Page,
  signalOrOptions?: AbortSignal | PageFocusEmulationOptions,
): Promise<() => Promise<void>> {
  const options = normalizeOptions(signalOrOptions);
  const acquireTimeoutMs = options.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  const releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS;
  const context =
    typeof page?.context === "function" ? page.context() : undefined;
  if (!context || typeof context.newCDPSession !== "function") {
    return async () => {};
  }
  if (options.signal?.aborted || isPageOrBrowserClosed(page, context)) {
    return async () => {};
  }

  let entry = activeSessions.get(page);
  if (!entry) {
    const created: FocusEmulationEntry = {
      sessionPromise: null as unknown as Promise<CDPSession | null>,
      session: null,
      enableAttempted: false,
      refCount: 0,
      settled: false,
      released: false,
    };
    created.sessionPromise = (async (): Promise<CDPSession | null> => {
      try {
        const sessionOutcome = await raceCdpOperation(
          context.newCDPSession(page),
          {
            page,
            context,
            timeoutMs: acquireTimeoutMs,
          },
        );
        if (!sessionOutcome.ok) return null;
        const session = sessionOutcome.value;
        created.session = session;
        if (created.released) {
          await cleanupCdpSession(session, page, context, {
            disableFocus: false,
            timeoutMs: releaseTimeoutMs,
          });
          created.session = null;
          return null;
        }
        created.enableAttempted = true;
        const enableOutcome = await raceCdpOperation(
          session.send("Emulation.setFocusEmulationEnabled", {
            enabled: true,
          }),
          {
            page,
            context,
            timeoutMs: acquireTimeoutMs,
          },
        );
        if (!enableOutcome.ok) {
          created.session = null;
          if (enableOutcome.reason !== "closed") {
            await cleanupCdpSession(session, page, context, {
              disableFocus: false,
              timeoutMs: releaseTimeoutMs,
            });
          }
          return null;
        }
        if (created.released) {
          created.session = null;
          await cleanupCdpSession(session, page, context, {
            disableFocus: true,
            timeoutMs: releaseTimeoutMs,
          });
          return null;
        }
        return session;
      } catch {
        return null;
      } finally {
        created.settled = true;
        if (!created.session && activeSessions.get(page) === created) {
          activeSessions.delete(page);
        }
      }
    })();
    entry = created;
    activeSessions.set(page, entry);
  }

  entry.refCount += 1;
  const activeEntry = entry;

  let released = false;
  const release = async (skipAwaitPending = false): Promise<void> => {
    if (released) return;
    released = true;
    activeEntry.refCount = Math.max(0, activeEntry.refCount - 1);
    if (activeEntry.refCount > 0) return;

    activeEntry.released = true;
    if (activeSessions.get(page) === activeEntry) {
      activeSessions.delete(page);
    }

    if (isPageOrBrowserClosed(page, context)) {
      activeEntry.session = null;
      return;
    }

    let session = activeEntry.session;
    if (!session && !activeEntry.settled && !skipAwaitPending) {
      const awaited = await raceCdpOperation(activeEntry.sessionPromise, {
        page,
        context,
        timeoutMs: releaseTimeoutMs,
      });
      if (!awaited.ok) return;
      session = awaited.value;
    }
    if (!session) return;
    activeEntry.session = null;
    await cleanupCdpSession(session, page, context, {
      disableFocus: activeEntry.enableAttempted,
      timeoutMs: releaseTimeoutMs,
    });
  };

  const waitOutcome = await raceCdpOperation(activeEntry.sessionPromise, {
    page,
    context,
    timeoutMs: acquireTimeoutMs,
    signal: options.signal,
  });
  if (!waitOutcome.ok || !waitOutcome.value) {
    await release(!waitOutcome.ok);
    return async () => {};
  }

  return () => release(false);
}

export async function withPageFocusEmulation<T>(
  page: Page,
  task: () => Promise<T>,
  signalOrOptions?: AbortSignal | PageFocusEmulationOptions,
): Promise<T> {
  const release = await acquirePageFocusEmulation(page, signalOrOptions);
  try {
    return await task();
  } finally {
    await release();
  }
}
