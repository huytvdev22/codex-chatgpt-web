import type { Locator, Page } from "playwright-core";
import { PerformanceTurnContext } from "../web/execution/performance-turn-context";
import {
  BaseWebBrowserWorker,
  BrowserComposerBusyError,
  BrowserHardTimeoutError,
  BrowserIdleTimeoutError,
  GenerationNetworkTracker,
  clickWithVerifiedCdpFallback,
  type BaseBrowserRunOptions,
  type BaseBrowserTurnResult,
  type BrowserCompletionContext,
  type VerifiedClickState,
} from "../web/browser";
import type {
  NormalizedDocumentAttachment,
  NormalizedImageAttachment,
} from "../web/normalization/canonical-types";
import { ClaudeAttachments } from "./attachments";
import { ClaudeCapabilityPicker } from "./capability-picker";
import {
  ClaudeClipboardSalvage,
  selectPreferredClaudeResponse,
} from "./claude-clipboard-salvage";
import {
  ClaudeDomObserver,
  type ClaudeObserverRuntimeState,
  type ClaudeResponseBaseline,
  type ClaudeResponseObservation,
} from "./claude-dom-observer";
import {
  buildClaudeConversationUrl,
  CLAUDE_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  CLAUDE_HOME_URL,
  CLAUDE_ORIGIN,
  isClaudeAuthUrl,
  parseClaudeConversationId,
  waitForClaudeConversationId,
} from "./conversation-url";
import {
  CLAUDE_DEFAULT_MODEL_SLUG,
  ClaudeModelProvider,
} from "./model-provider";
import { CLAUDE_SELECTORS } from "./selectors";

export interface ClaudeBrowserRunOptions extends BaseBrowserRunOptions {
  conversationKey?: string;
  existingConversationId?: string;
  launcherReused?: boolean;
  forceReloadConversation?: boolean;
  modelSlug?: string;
  reasoning?: string;
  images?: NormalizedImageAttachment[];
  documents?: NormalizedDocumentAttachment[];
  fallbackPromptWithoutDocuments?: string;
}

export interface ClaudeTurnResult extends BaseBrowserTurnResult {
  rawResponse: string;
  conversationId?: string;
}

const CLAUDE_STALL_FINISHED_NETWORK_MS = 60_000;
const CLAUDE_STALL_NO_ACTIVITY_MS = 120_000;
const CLAUDE_STALL_ACTIVE_MS = 180_000;
const CLAUDE_STALL_DEEP_THINKING_MS = 300_000;
const CLAUDE_STALL_IN_FLIGHT_DEEP_THINKING_MS = 360_000;
const CLAUDE_LONG_PROMPT_THRESHOLD_CHARS = 8_000;

export function isClaudeGenerationRequest(
  url: string,
  method: string,
): boolean {
  if (method.toUpperCase() !== "POST") return false;
  return (
    /\/claudeai-rpc\/.*ConversationService\/StreamTimeline(?:\?|$)/i.test(url) ||
    /\/api\/organizations\/[^/]+\/chat_conversations\/[^/]+\/completion(?:\?|$)/i.test(url) ||
    /\/chat_completions(?:\?|$)/i.test(url)
  );
}

/**
 * Worker Playwright điều khiển giao diện Claude Web (`claude.ai`)
 * kế thừa khung Template Method từ `BaseWebBrowserWorker`.
 */
export class ClaudeBrowserWorker extends BaseWebBrowserWorker<
  ClaudeBrowserRunOptions,
  ClaudeTurnResult,
  ClaudeResponseBaseline,
  ClaudeResponseObservation
> {
  protected readonly logPrefix = "claude-worker";
  protected readonly defaultHardTimeoutMs = 20 * 60_000;
  protected readonly defaultIdleTimeoutMs = 180_000;
  protected readonly defaultNoStartTimeoutMs = 45_000;
  protected readonly defaultFinishedNetworkIdleTimeoutMs = 60_000;
  protected readonly defaultPollingIntervalMs = 250;
  protected readonly defaultHeartbeatIntervalMs = 10_000;

  private readonly domObserver = new ClaudeDomObserver();
  private readonly clipboardSalvage = new ClaudeClipboardSalvage();
  private readonly capabilityPicker = new ClaudeCapabilityPicker();
  private readonly attachments = new ClaudeAttachments();
  private readonly networkTracker = new GenerationNetworkTracker(
    isClaudeGenerationRequest,
  );
  private readonly runtimeStates = new WeakMap<
    Page,
    ClaudeObserverRuntimeState
  >();
  private readonly retainedConversationIds = new WeakMap<Page, string>();
  private readonly extractionSources = new WeakMap<Page, "clipboard" | "dom">();

  protected override async initializeTurnState(
    page: Page,
    _options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    this.extractionSources.delete(page);
    this.runtimeStates.set(page, this.domObserver.createRuntimeState());
    this.networkTracker.attach(page);
  }

  protected override async cleanupTurnState(
    page: Page,
    _options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    this.networkTracker.cleanup(page);
    this.runtimeStates.delete(page);
    this.extractionSources.delete(page);
  }

  protected override async handleExecutionError(
    _error: unknown,
    page: Page,
    _options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    await this.capabilityPicker.invalidateDocumentCache(page);
  }

  private hasInFlightGeneration(page: Page): boolean {
    return this.networkTracker.hasInFlight(page);
  }

  private async findVisibleLocator(
    page: Page,
    selector: string,
  ): Promise<Locator | undefined> {
    const locators = page.locator(selector);
    const count = await locators.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locators.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        return candidate;
      }
    }
    return undefined;
  }

  private assertNotAuthRedirect(url: string): void {
    if (isClaudeAuthUrl(url)) {
      throw new Error(
        "[Claude] Phiên đăng nhập đã hết hạn hoặc bị chuyển sang trang xác thực. Vui lòng Sign in with Chrome lại trên Launcher.",
      );
    }
  }

  /**
   * Phát hiện sớm banner dính hạn mức trên Claude.ai (ví dụ `[data-cds="Banner"]` chứa
   * `[data-composer-send-blocked]` / `You are out of free messages until ...`) để ném
   * `[Claude Web Error]` ngay lập tức và kích hoạt cooldown/failover.
   */
  public async assertNotAtUsageLimit(page: Page): Promise<void> {
    const limitError = await this.domObserver
      .detectVisibleLimitError(page)
      .catch(() => "");
    if (!limitError) return;
    await this.dismissBlockingDialogs(page).catch(() => false);
    throw new Error(`[Claude Web Error] ${limitError}`);
  }

  /**
   * Phát hiện sớm hộp `Paused` / `safeguards flagged` / `[reasoning_extraction]`
   * thay thế ô nhập liệu trên Claude.ai để fail-fast thay vì chờ timeout composer.
   */
  public async assertNotSafeguardPaused(page: Page): Promise<void> {
    const safeguardError = await this.domObserver
      .detectVisibleSafeguardError(page)
      .catch(() => "");
    if (!safeguardError) return;
    throw new Error(`[Claude Web Error] ${safeguardError}`);
  }

  /**
   * Đóng các popup/dialog chặn màn hình trên Claude.ai (ví dụ modal
   * `Upgrade to keep chatting` với nút `Not now` hoặc nút `Close` / phím `Escape`).
   */
  public async dismissBlockingDialogs(
    page: Page,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted || typeof page.evaluate !== "function") {
      return false;
    }
    const result = await page
      .evaluate((selectors) => {
        const isVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };
        const DISMISS_TEXT_RE =
          /^(?:not now|dismiss|close|maybe later|no thanks|skip|got it|để sau|không phải bây giờ|đóng|bỏ qua)$/i;

        const findDismissButton = (root: ParentNode): HTMLElement | null => {
          for (const btn of root.querySelectorAll<HTMLElement>(
            selectors.blockingDialogDismissButton,
          )) {
            if (isVisible(btn)) return btn;
          }
          for (const btn of root.querySelectorAll<HTMLElement>("button")) {
            if (!isVisible(btn)) continue;
            const label = (
              btn.innerText ||
              btn.textContent ||
              btn.getAttribute("aria-label") ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim();
            if (DISMISS_TEXT_RE.test(label)) {
              return btn;
            }
          }
          return null;
        };

        const dialogs = Array.from(
          document.querySelectorAll<HTMLElement>(selectors.blockingDialog),
        ).filter(isVisible);

        if (dialogs.length > 0) {
          for (const dialog of dialogs) {
            const dismissBtn = findDismissButton(dialog);
            if (dismissBtn) {
              dismissBtn.click();
              return { found: true, clicked: true };
            }
          }
          return { found: true, clicked: false };
        }

        // Fallback cho modal Base UI (`Upgrade to keep chatting` / `#rate-limit-risk-reversal`)
        // nếu không gắn role="dialog" trên container cha.
        const riskReversal = document.getElementById("rate-limit-risk-reversal");
        const fallbackContainer =
          riskReversal?.closest<HTMLElement>("div.p-6, div[class*='overflow-y-auto']") ??
          riskReversal?.parentElement?.parentElement ??
          null;
        if (fallbackContainer && isVisible(fallbackContainer)) {
          const dismissBtn = findDismissButton(fallbackContainer);
          if (dismissBtn) {
            dismissBtn.click();
            return { found: true, clicked: true };
          }
          return { found: true, clicked: false };
        }

        return { found: false, clicked: false };
      }, CLAUDE_SELECTORS)
      .catch(() => ({ found: false, clicked: false }));

    if (!result.found) return false;
    if (!result.clicked && typeof page.keyboard?.press === "function") {
      await page.keyboard.press("Escape").catch(() => {});
    }
    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(150).catch(() => {});
    }
    return true;
  }

  protected override async navigate(
    page: Page,
    options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    const initialUrl = page.url();
    this.assertNotAuthRedirect(initialUrl);
    const currentConversationId = parseClaudeConversationId(initialUrl);

    if (options.forceReloadConversation === true) {
      const convId =
        options.existingConversationId ||
        this.retainedConversationIds.get(page) ||
        currentConversationId;
      const targetUrl = convId
        ? buildClaudeConversationUrl(convId)
        : CLAUDE_HOME_URL;
      this.capabilityPicker.clearCache(page);
      await this.capabilityPicker.invalidateDocumentCache(page).catch(() => {});
      await this.reloadOrGotoUrl(page, targetUrl, 30_000);
      this.assertNotAuthRedirect(page.url());
      if (convId) {
        this.retainedConversationIds.set(page, convId);
      }
      return;
    }

    if (options.existingConversationId) {
      if (
        currentConversationId &&
        currentConversationId !== options.existingConversationId &&
        options.launcherReused
      ) {
        throw new Error(
          `Claude retained conversation mismatch: expected ${options.existingConversationId}, current URL is ${initialUrl}`,
        );
      }

      if (currentConversationId !== options.existingConversationId) {
        this.capabilityPicker.clearCache(page);
        await page.goto(
          buildClaudeConversationUrl(options.existingConversationId),
          {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          },
        );
      }
      this.assertNotAuthRedirect(page.url());
      this.retainedConversationIds.set(page, options.existingConversationId);
      return;
    }

    if (
      options.launcherReused &&
      (currentConversationId || options.isNewConversation === false)
    ) {
      if (currentConversationId) {
        this.retainedConversationIds.set(page, currentConversationId);
      }
      if (initialUrl.startsWith(CLAUDE_ORIGIN)) {
        return;
      }
    }

    if (options.isNewConversation) {
      if (!initialUrl.startsWith(CLAUDE_ORIGIN) || currentConversationId) {
        this.capabilityPicker.clearCache(page);
        await page.goto(CLAUDE_HOME_URL, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }
      this.assertNotAuthRedirect(page.url());
      return;
    }

    if (!initialUrl.startsWith(CLAUDE_ORIGIN)) {
      this.capabilityPicker.clearCache(page);
      await page.goto(CLAUDE_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      this.assertNotAuthRedirect(page.url());
    }
  }

  protected override async prepareProvider(
    page: Page,
    options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    const metrics = PerformanceTurnContext.get(page);
    const measure = <T>(field: string, operation: () => Promise<T>): Promise<T> =>
      metrics ? metrics.measure(field, operation) : operation();
    this.assertNotAuthRedirect(page.url());
    await this.assertNotAtUsageLimit(page);
    await this.assertNotSafeguardPaused(page);
    await this.dismissBlockingDialogs(page, options.signal).catch(() => false);
    await measure("composerReadyMs", () =>
      this.waitForVisibleComposer(page, 20_000, options.signal),
    );

    await measure("clipboardSetupMs", () => this.clipboardSalvage.setupHook(page));
    await measure("composerIdleMs", () => this.waitForComposerIdle(page, options.signal));

    const target = ClaudeModelProvider.getInstance().resolveCapabilityTarget(
      options.modelSlug || CLAUDE_DEFAULT_MODEL_SLUG,
      options.reasoning,
    );
    if (target.skipCapabilitySelection) {
      metrics?.setCapabilityCacheOutcome("not-applicable");
    } else {
      const capabilityResult = await measure("modelSelectionMs", () =>
        this.capabilityPicker.ensureCapabilityDetailed(page, target, {
          readyTimeoutMs: 10_000,
          signal: options.signal,
          ...(options.conversationKey && options.retain !== false
            ? {
                cacheScope: {
                  conversationKey: options.conversationKey,
                  existingConversationId: options.existingConversationId,
                  launcherReused: options.launcherReused === true,
                },
              }
            : {}),
        }),
      );
      if (!capabilityResult.modelSelected) {
        throw new Error(
          `[Claude] Không thể chuyển sang model '${target.modelLabel}' trên cuộc trò chuyện hiện tại: ${capabilityResult.reason || "không tìm thấy hoặc model bị giới hạn trên tài khoản này."}`,
        );
      }
      if (!capabilityResult.effortAdjusted) {
        console.warn(
          `[claude-worker] Không thể đồng bộ Effort '${target.effort}' cho model '${target.modelLabel}' (giữ best-effort).`,
        );
      }
      await this.assertNotAtUsageLimit(page);
    }
  }

  protected override async captureResponseBaseline(
    page: Page,
  ): Promise<ClaudeResponseBaseline> {
    return await this.domObserver.captureBaseline(page);
  }

  protected override async insertPrompt(
    page: Page,
    promptText: string,
    options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    if (options.images && options.images.length > 0) {
      await this.attachments.attachImages(
        page,
        options.images.slice(0, 3),
        options.signal,
      );
    }

    if (options.documents && options.documents.length > 0) {
      try {
        await this.attachments.attachDocuments(
          page,
          options.documents,
          options.signal,
        );
        console.log(
          `[claude-worker] Đã đính kèm ${options.documents.map((d) => `${d.name}(${d.buffer.length}B)`).join(", ")} vào Claude.`,
        );
      } catch (error) {
        if (options.signal?.aborted) throw error;
        console.warn(
          "[claude-worker] Không thể đính kèm tệp lịch sử lên Claude, chuyển sang prompt rút gọn dự phòng:",
          error instanceof Error ? error.message : String(error),
        );
        promptText = options.fallbackPromptWithoutDocuments ?? promptText;
      }
    }

    await this.waitForVisibleComposer(page, 15_000, options.signal);

    const composerLocator = await this.findVisibleLocator(
      page,
      CLAUDE_SELECTORS.composer,
    );
    if (!composerLocator) {
      throw new Error(
        "[claude-worker] Không tìm thấy ô nhập liệu đang hiển thị để chèn prompt.",
      );
    }

    options.signal?.throwIfAborted();
    await composerLocator.focus({ timeout: 2_000 });
    const normalize = (text: string): string => text.replace(/\s/g, "");
    const expected = normalize(promptText);

    // Dùng execCommand("insertText") cho prompt dài trên TipTap/ProseMirror để tránh timeout
    // và tránh synthetic paste tự động chuyển thành file đính kèm PASTED.
    let fillSuccess = false;
    if (promptText.length <= 1_500) {
      try {
        await composerLocator.fill(promptText, { timeout: 3_000 });
        fillSuccess = true;
      } catch {
        fillSuccess = false;
      }
    }

    const actual = fillSuccess
      ? await composerLocator.textContent({ timeout: 2_000 }).catch(() => null)
      : null;
    if (!fillSuccess || actual === null || normalize(actual) !== expected) {
      options.signal?.throwIfAborted();
      await composerLocator.evaluate(
        (element, text) => {
          const editor = element as HTMLElement;
          if (!editor.isConnected || !editor.isContentEditable) {
            throw new Error("Composer is detached or not editable");
          }
          editor.focus();
          if (document.activeElement !== editor) {
            throw new Error("Composer focus could not be verified");
          }
          const selection = window.getSelection();
          if (!selection) throw new Error("Composer selection unavailable");
          const range = document.createRange();
          range.selectNodeContents(editor);
          selection.removeAllRanges();
          selection.addRange(range);
          document.execCommand("delete", false, undefined);
          if (!editor.isConnected || document.activeElement !== editor) {
            throw new Error("Composer changed during replacement");
          }
          document.execCommand("insertText", false, text);
          editor.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              inputType: "insertText",
              data: text,
            }),
          );
          editor.dispatchEvent(new Event("input", { bubbles: true }));
          editor.dispatchEvent(new Event("change", { bubbles: true }));
        },
        promptText,
        { timeout: 3_000 },
      );
      await page.waitForTimeout(250);
    }

    for (let poll = 0; poll < 6; poll += 1) {
      options.signal?.throwIfAborted();
      const current = await this.findVisibleLocator(page, CLAUDE_SELECTORS.composer);
      const text = current
        ? await current.textContent({ timeout: 500 }).catch(() => null)
        : null;
      if (text !== null && normalize(text) === expected && expected.length > 0) {
        return;
      }
      const sendBtn = await this.findVisibleLocator(page, CLAUDE_SELECTORS.sendButton);
      const sendEnabled = sendBtn
        ? await sendBtn.isEnabled({ timeout: 300 }).catch(() => false)
        : false;
      const hasPastedChip = await page
        .locator(CLAUDE_SELECTORS.pastedChip)
        .first()
        .isVisible()
        .catch(() => false);
      if (hasPastedChip && sendEnabled) {
        return;
      }
      await page.waitForTimeout(150);
    }

    throw new Error(
      `[claude-worker] Không xác minh được nội dung composer sau khi chèn prompt (expectedLength=${promptText.length}).`,
    );
  }

  private async dismissBlockingDialogIfObstructingSend(
    page: Page,
    sendLocator: Locator,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted || typeof sendLocator.evaluate !== "function") {
      return false;
    }
    const probe = await sendLocator
      .evaluate(
        (el, selectors) => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) {
            return { obstructed: false, clickedDismiss: false };
          }
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          if (!hit || hit === el || el.contains(hit)) {
            return { obstructed: false, clickedDismiss: false };
          }
          const dialog = hit.closest<HTMLElement>(selectors.blockingDialog);
          if (!dialog) {
            return { obstructed: false, clickedDismiss: false };
          }
          const dismissBtn = dialog.querySelector<HTMLElement>(
            selectors.blockingDialogDismissButton,
          );
          const fallbackTextBtn =
            dismissBtn ??
            Array.from(dialog.querySelectorAll<HTMLElement>("button")).find(
              (btn) => {
                const text = (btn.innerText || btn.textContent || "")
                  .replace(/\s+/g, " ")
                  .trim();
                return /^(?:not now|dismiss|close|maybe later|no thanks|để sau|không phải bây giờ|đóng)$/i.test(
                  text,
                );
              },
            ) ??
            null;
          if (fallbackTextBtn) {
            const btnRect = fallbackTextBtn.getBoundingClientRect();
            const btnStyle = getComputedStyle(fallbackTextBtn);
            if (
              btnRect.width > 0 &&
              btnRect.height > 0 &&
              btnStyle.display !== "none" &&
              btnStyle.visibility !== "hidden"
            ) {
              fallbackTextBtn.click();
              return { obstructed: true, clickedDismiss: true };
            }
          }
          return { obstructed: true, clickedDismiss: false };
        },
        {
          blockingDialog: CLAUDE_SELECTORS.blockingDialog,
          blockingDialogDismissButton:
            CLAUDE_SELECTORS.blockingDialogDismissButton,
        },
      )
      .catch(() => ({ obstructed: false, clickedDismiss: false }));

    if (!probe.obstructed) return false;
    if (!probe.clickedDismiss && typeof page.keyboard?.press === "function") {
      await page.keyboard.press("Escape").catch(() => {});
    }
    await page.waitForTimeout(150).catch(() => {});
    return true;
  }

  protected override async submitPrompt(
    page: Page,
    options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    this.networkTracker.reset(page);

    const submitDeadline = Date.now() + 15_000;
    const expectedPrompt = options.prompt.replace(/\s/g, "");
    const readUserMessageCount = async (fallback: number): Promise<number> => {
      const userLocator = page.locator(CLAUDE_SELECTORS.userMessage);
      if (typeof userLocator?.count !== "function") return fallback;
      return await userLocator.count().catch(() => fallback);
    };
    const initialUserCount = await readUserMessageCount(0);
    await this.assertNotAtUsageLimit(page);
    let clickAttempted = false;
    let firstClickAt: number | undefined;
    let enterFallbackTried = false;
    let trialFailures = 0;
    let clickOutcome = "not-attempted";
    let lastComposerLength: number | null = null;
    let lastDomBusy = false;
    let lastErrorDetail = "";

    const readComposerState = async () => {
      const composerLocator = await this.findVisibleLocator(
        page,
        CLAUDE_SELECTORS.composer,
      );
      const composerText = composerLocator
        ? await composerLocator.textContent({ timeout: 500 }).catch(() => null)
        : null;
      lastComposerLength =
        composerText === null ? null : composerText.trim().length;
      const hasPastedChip = await page
        .locator(CLAUDE_SELECTORS.pastedChip)
        .first()
        .isVisible()
        .catch(() => false);
      const hasReadyInput =
        (composerText !== null &&
          expectedPrompt.length > 0 &&
          composerText.replace(/\s/g, "") === expectedPrompt) ||
        hasPastedChip;
      return { composerLocator, hasPastedChip, hasReadyInput };
    };

    const isSubmissionConfirmed = async (snapshot?: {
      hasPastedChip: boolean;
    }): Promise<boolean> => {
      const stopVisible = await this.findVisibleLocator(
        page,
        CLAUDE_SELECTORS.stopButton,
      );
      const streamingEl = await this.findVisibleLocator(
        page,
        CLAUDE_SELECTORS.assistantStreaming,
      );
      if (
        Boolean(stopVisible) ||
        Boolean(streamingEl) ||
        this.hasInFlightGeneration(page) ||
        this.networkTracker.hasSeenRequest(page)
      ) {
        return true;
      }
      if (!clickAttempted || lastComposerLength !== 0 || snapshot?.hasPastedChip) {
        return false;
      }
      const currentUserCount = await readUserMessageCount(initialUserCount);
      return currentUserCount > initialUserCount;
    };

    const triggerEnterFallback = async (composerLocator?: Locator) => {
      enterFallbackTried = true;
      clickAttempted = true;
      firstClickAt = firstClickAt ?? Date.now();
      clickOutcome = "enter-fallback";
      if (!composerLocator) return;
      if (typeof composerLocator.focus === "function") {
        await composerLocator.focus({ timeout: 1_000 }).catch(() => {});
      }
      if (typeof composerLocator.press === "function") {
        await composerLocator.press("Enter").catch(() => {});
      }
    };

    while (Date.now() < submitDeadline) {
      if (options.signal?.aborted) {
        throw new DOMException(
          "Claude turn aborted during submit",
          "AbortError",
        );
      }

      const stopVisible = await this.findVisibleLocator(
        page,
        CLAUDE_SELECTORS.stopButton,
      );
      const streamingEl = await this.findVisibleLocator(
        page,
        CLAUDE_SELECTORS.assistantStreaming,
      );
      const domBusy = Boolean(stopVisible) || Boolean(streamingEl);
      lastDomBusy = domBusy;
      const hasSubmissionSignal =
        domBusy ||
        this.hasInFlightGeneration(page) ||
        this.networkTracker.hasSeenRequest(page);

      if (clickAttempted && hasSubmissionSignal) {
        return;
      }

      if (!clickAttempted && domBusy) {
        await page.waitForTimeout(150);
        continue;
      }

      const composerState = await readComposerState();
      if (clickAttempted) {
        if (await isSubmissionConfirmed(composerState)) {
          return;
        }
        if (
          !enterFallbackTried &&
          firstClickAt !== undefined &&
          Date.now() - firstClickAt >= 4_000 &&
          composerState.hasReadyInput
        ) {
          await triggerEnterFallback(composerState.composerLocator);
        }
        await page.waitForTimeout(150);
        continue;
      }

      if (!composerState.hasReadyInput) {
        await page.waitForTimeout(150);
        continue;
      }

      const sendLocator = await this.findVisibleLocator(
        page,
        CLAUDE_SELECTORS.sendButton,
      );
      const canClickSend = sendLocator
        ? await sendLocator.isEnabled({ timeout: 300 }).catch(() => false)
        : false;

      if (sendLocator && canClickSend) {
        options.signal?.throwIfAborted();
        if (trialFailures < 2) {
          try {
            await sendLocator.click({
              trial: true,
              timeout: Math.max(1, Math.min(2_000, submitDeadline - Date.now())),
            });
          } catch (error) {
            trialFailures += 1;
            lastErrorDetail =
              error instanceof Error ? error.message : String(error);
            options.signal?.throwIfAborted();
            await this.dismissBlockingDialogIfObstructingSend(
              page,
              sendLocator,
              options.signal,
            );
            await page.waitForTimeout(150);
            continue;
          }

          options.signal?.throwIfAborted();
          if (Date.now() >= submitDeadline) break;

          this.networkTracker.reset(page);
          clickAttempted = true;
          firstClickAt = Date.now();
          try {
            await sendLocator.click({
              timeout: Math.max(1, Math.min(4_000, submitDeadline - Date.now())),
            });
            clickOutcome = "acknowledged";
          } catch (error) {
            clickOutcome =
              error instanceof Error && error.name === "TimeoutError"
                ? "timeout"
                : "error";
            lastErrorDetail =
              error instanceof Error ? error.message : String(error);
            options.signal?.throwIfAborted();
          }
        } else {
          const remainingMs = Math.max(1, submitDeadline - Date.now());
          const readClickState = async (): Promise<VerifiedClickState> => {
            const state = await readComposerState();
            if (await isSubmissionConfirmed(state)) return "satisfied";
            const currentSend = await this.findVisibleLocator(
              page,
              CLAUDE_SELECTORS.sendButton,
            );
            const enabled = currentSend
              ? await currentSend.isEnabled({ timeout: 300 }).catch(() => false)
              : false;
            return state.hasReadyInput && enabled ? "ready" : "unsafe";
          };

          try {
            this.networkTracker.reset(page);
            const cdpOutcome = await clickWithVerifiedCdpFallback(
              page,
              sendLocator,
              {
                timeoutMs: Math.min(2_000, remainingMs),
                fallbackTimeoutMs: Math.min(3_500, remainingMs),
                signal: options.signal,
                readState: readClickState,
              },
            );
            clickAttempted = true;
            firstClickAt = firstClickAt ?? Date.now();
            clickOutcome = `cdp:${cdpOutcome}`;
          } catch (error) {
            if (
              options.signal?.aborted ||
              (error instanceof Error && error.name === "AbortError")
            ) {
              throw error;
            }
            lastErrorDetail =
              error instanceof Error ? error.message : String(error);
            const afterError = await readComposerState();
            if (await isSubmissionConfirmed(afterError)) {
              return;
            }
            if (afterError.hasReadyInput && !enterFallbackTried) {
              await triggerEnterFallback(afterError.composerLocator);
            }
          }
        }
      }

      await page.waitForTimeout(150);
    }

    await this.assertNotAtUsageLimit(page);
    await this.assertNotSafeguardPaused(page);
    const errorMessage = `[claude-worker] Không thể xác nhận prompt đã được gửi trong 15 giây (clickAttempted=${clickAttempted}, clickOutcome=${clickOutcome}, trialFailures=${trialFailures}, composerLength=${lastComposerLength ?? "unreadable"}, domBusy=${lastDomBusy}, inFlight=${this.hasInFlightGeneration(page)}${lastErrorDetail ? `, detail=${lastErrorDetail}` : ""}).`;
    if (!clickAttempted && lastDomBusy) {
      throw new BrowserComposerBusyError(errorMessage);
    }
    throw new Error(errorMessage);
  }

  protected override shouldDelayFirstObservation(): boolean {
    return true;
  }

  protected override shouldEmitObservationDelta(
    _observation: ClaudeResponseObservation,
    options: ClaudeBrowserRunOptions,
  ): boolean {
    return options.streamIncremental === true;
  }

  protected override resolveNextPollDelayMs(
    observation: ClaudeResponseObservation,
    defaultDelayMs: number,
    options: ClaudeBrowserRunOptions,
  ): number {
    return this.computeAdaptivePollDelayMs(
      observation,
      defaultDelayMs,
      options,
      Boolean(
        observation.hasNewResponse &&
          observation.hasCopyControl &&
          observation.text.length > 0,
      ),
    );
  }

  protected override shouldEnforceIdleTimeout(
    observation: ClaudeResponseObservation,
  ): boolean {
    return !observation.isGenerating && !observation.networkInFlight;
  }

  protected override resolveGeneratingStallTimeoutMs(
    observation: ClaudeResponseObservation,
    options?: ClaudeBrowserRunOptions,
  ): number | undefined {
    return this.computeTieredGeneratingStallTimeoutMs(observation, options, {
      finishedNetworkMs: CLAUDE_STALL_FINISHED_NETWORK_MS,
      noActivityMs: CLAUDE_STALL_NO_ACTIVITY_MS,
      activeMs: CLAUDE_STALL_ACTIVE_MS,
      deepThinkingMs: CLAUDE_STALL_DEEP_THINKING_MS,
      inFlightDeepThinkingMs: CLAUDE_STALL_IN_FLIGHT_DEEP_THINKING_MS,
      longPromptThresholdChars: CLAUDE_LONG_PROMPT_THRESHOLD_CHARS,
      reasoning: options?.reasoning,
    });
  }

  protected override async captureFinalObservationOnTimeout(
    page: Page,
    baseline: ClaudeResponseBaseline,
    lastObservation: ClaudeResponseObservation | undefined,
  ): Promise<ClaudeResponseObservation | undefined> {
    if (lastObservation?.text.trim()) return undefined;
    const hasPotentialContent =
      !lastObservation ||
      (lastObservation.observedTextLength ?? 0) > 0 ||
      lastObservation.hasNewResponse === true;
    if (!hasPotentialContent) return undefined;
    if (typeof (page as { evaluate?: unknown }).evaluate !== "function") {
      return undefined;
    }
    const status = await this.domObserver.captureStatus(page, baseline, {
      captureFullWhileGenerating: true,
    });
    const state = this.getRuntimeState(page);
    const snapshot = this.networkTracker.getSnapshot(page);
    return this.domObserver.applyStatus(
      state,
      baseline,
      status,
      snapshot.inFlight,
      snapshot.state,
    );
  }

  protected override onWaitTimeout(
    _error: BrowserHardTimeoutError | BrowserIdleTimeoutError,
    lastObservation: ClaudeResponseObservation | undefined,
  ): ClaudeResponseObservation | undefined {
    if (lastObservation?.text.trim()) {
      return { ...lastObservation, timedOut: true };
    }
    return undefined;
  }

  protected override async beforeObserveResponse(
    page: Page,
    baseline: ClaudeResponseBaseline,
    options: ClaudeBrowserRunOptions,
  ): Promise<void> {
    const state = this.getRuntimeState(page);
    state.attempts += 1;
    const now = Date.now();
    const captureFullWhileGenerating =
      options.streamIncremental === true &&
      now - state.lastStreamSnapshotAt >= 650;
    const status = await this.domObserver.captureStatus(page, baseline, {
      captureFullWhileGenerating,
    });
    if (captureFullWhileGenerating && status.isGenerating && status.hasNewResponse) {
      state.lastStreamSnapshotAt = now;
    }
    state.pendingStatus = status;
  }

  protected override async observeResponse(
    page: Page,
    baseline: ClaudeResponseBaseline,
  ): Promise<ClaudeResponseObservation> {
    const state = this.getRuntimeState(page);
    const pending = state.pendingStatus;
    if (!pending) {
      throw new Error("Claude observeResponse missing captured status");
    }
    state.pendingStatus = null;
    const snapshot = this.networkTracker.getSnapshot(page);
    return this.domObserver.applyStatus(
      state,
      baseline,
      pending,
      snapshot.inFlight,
      snapshot.state,
    );
  }

  protected override async extractCompletedResponse(
    page: Page,
    context: BrowserCompletionContext<
      ClaudeResponseBaseline,
      ClaudeResponseObservation
    >,
    options: ClaudeBrowserRunOptions,
  ): Promise<string> {
    const copied = await this.clipboardSalvage
      .extractCopiedResponse(page, context.baseline)
      .catch(() => null);
    const domMarkdown = context.observation.text.trim();
    const { rawResponse, source } = selectPreferredClaudeResponse(
      copied,
      domMarkdown,
    );
    this.extractionSources.set(page, source);

    const state = this.runtimeStates.get(page);
    console.log(
      `[claude-worker] [extract] source=${source} len=${rawResponse.length} copiedLen=${copied?.length ?? 0} domLen=${domMarkdown.length} attempts=${state?.attempts ?? 0}`,
    );

    if (!rawResponse) {
      throw new Error(
        "[Claude] Không nhận được nội dung phản hồi từ Claude Web.",
      );
    }

    if (options.signal?.aborted) {
      throw new DOMException("Claude turn aborted", "AbortError");
    }

    return rawResponse;
  }

  protected override async resolveConversationId(
    page: Page,
    options: ClaudeBrowserRunOptions,
  ): Promise<string | undefined> {
    const immediateId = parseClaudeConversationId(page.url());
    if (options.retain === false) {
      await this.capabilityPicker.invalidateDocumentCache(page);
      return (
        immediateId ||
        this.retainedConversationIds.get(page) ||
        options.existingConversationId
      );
    }

    const knownId =
      immediateId ||
      this.retainedConversationIds.get(page) ||
      options.existingConversationId;
    const resolved =
      knownId ||
      (await waitForClaudeConversationId(
        page,
        CLAUDE_CONVERSATION_ID_WAIT_TIMEOUT_MS,
        options.signal,
      ));

    if (resolved) {
      this.retainedConversationIds.set(page, resolved);
      if (options.conversationKey && !options.signal?.aborted) {
        await this.capabilityPicker.commitDocumentCache(
          page,
          options.conversationKey,
          resolved,
        );
      } else {
        await this.capabilityPicker.invalidateDocumentCache(page);
      }
    } else {
      await this.capabilityPicker.invalidateDocumentCache(page);
      console.warn(
        "[claude-worker] Claude did not expose /chat/{id} URL yet; keeping launcher tab retained in-session.",
      );
    }
    return resolved;
  }

  protected override async stopGeneration(page: Page): Promise<boolean> {
    const stopBtn = await this.findVisibleLocator(
      page,
      CLAUDE_SELECTORS.stopButton,
    );
    if (!stopBtn) return false;
    return await stopBtn
      .click({ timeout: 1_500 })
      .then(() => true)
      .catch(async () => {
        return await stopBtn
          .click({ force: true, timeout: 1_000 })
          .then(() => true)
          .catch(() => false);
      });
  }

  protected override createResult(
    result: BaseBrowserTurnResult,
    _options?: ClaudeBrowserRunOptions,
    page?: Page,
  ): ClaudeTurnResult {
    const responseSource = page ? this.extractionSources.get(page) : undefined;
    if (page) {
      this.extractionSources.delete(page);
    }
    return {
      ...result,
      ...(responseSource ? { responseSource } : {}),
    };
  }

  private getRuntimeState(page: Page): ClaudeObserverRuntimeState {
    let state = this.runtimeStates.get(page);
    if (!state) {
      state = this.domObserver.createRuntimeState();
      this.runtimeStates.set(page, state);
    }
    return state;
  }

  private async waitForVisibleComposer(
    page: Page,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let pollCount = 0;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new DOMException("Claude turn aborted", "AbortError");
      }
      const visible = await this.findVisibleLocator(
        page,
        CLAUDE_SELECTORS.composer,
      );
      if (visible) return;
      pollCount += 1;
      if (pollCount % 5 === 0) {
        await this.assertNotSafeguardPaused(page);
      }
      await page.waitForTimeout(100);
    }
    await this.assertNotSafeguardPaused(page);
    throw new Error(
      `[claude-worker] Không tìm thấy ô nhập liệu Claude hiển thị sau ${timeoutMs}ms.`,
    );
  }

  private async waitForComposerIdle(
    page: Page,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.ensureComposerIdle(page, {
      isBusy: async () => {
        const stopBtn = await this.findVisibleLocator(
          page,
          CLAUDE_SELECTORS.stopButton,
        );
        if (stopBtn) return true;
        const streamingEl = await this.findVisibleLocator(
          page,
          CLAUDE_SELECTORS.assistantStreaming,
        );
        return Boolean(streamingEl);
      },
      signal,
      providerLabel: "Claude",
    });
  }
}
