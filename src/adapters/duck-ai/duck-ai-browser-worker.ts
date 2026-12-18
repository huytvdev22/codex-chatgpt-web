import type { Locator, Page } from "playwright-core";
import type { ProviderReportedTokens } from "../../usage/types";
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
import type { NormalizedImageAttachment } from "../web/normalization/canonical-types";
import type { WebBrowserTurnMode } from "../web/definition";
import { DuckAiAttachments } from "./attachments";
import { DuckAiCapabilityPicker } from "./capability-picker";
import { DuckAiCustomizeResponsesHelper } from "./customize-responses-helper";
import {
  buildDuckAiConversationUrl,
  DUCK_AI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  DUCK_AI_HOME_URL,
  isDuckAiOriginUrl,
  parseDuckAiConversationId,
  waitForDuckAiConversationId,
} from "./conversation-url";
import {
  DuckAiClipboardSalvage,
  selectPreferredDuckAiResponse,
} from "./duck-ai-clipboard-salvage";
import {
  DuckAiDomObserver,
  parseDuckAiConversationLimitPercent,
  type DuckAiObserverRuntimeState,
  type DuckAiResponseBaseline,
  type DuckAiResponseObservation,
} from "./duck-ai-dom-observer";
import {
  DUCK_AI_DEFAULT_MODEL_SLUG,
  DuckAiModelProvider,
} from "./model-provider";
import { DUCK_AI_SELECTORS } from "./selectors";

export const DUCK_AI_COMPOSER_SAFE_MAX_CHARS = 15_800;

/**
 * Duck.ai giới hạn cứng 16.000 ký tự cho mỗi tin nhắn trong composer.
 * Giữ lại 30% phần đầu và phần đuôi (chứa yêu cầu/tool_result và nhắc format) nếu prompt vượt ngưỡng.
 */
export function clampDuckAiPromptLength(
  promptText: string,
  maxChars = DUCK_AI_COMPOSER_SAFE_MAX_CHARS,
): string {
  if (promptText.length <= maxChars) return promptText;
  const marker =
    "\n\n... [Đã rút gọn phần giữa để đáp ứng giới hạn 16.000 ký tự/tin nhắn của Duck.ai] ...\n\n";
  const budget = Math.max(0, maxChars - marker.length);
  const headLimit = Math.floor(budget * 0.3);
  const tailLimit = Math.max(0, budget - headLimit);
  const head = promptText.slice(0, headLimit);
  const tail = tailLimit > 0 ? promptText.slice(-tailLimit) : "";
  return `${head}${marker}${tail}`;
}

export interface DuckAiBrowserRunOptions extends BaseBrowserRunOptions {
  conversationKey?: string;
  existingConversationId?: string;
  launcherReused?: boolean;
  forceReloadConversation?: boolean;
  modelSlug?: string;
  reasoning?: string;
  images?: NormalizedImageAttachment[];
  turnMode?: WebBrowserTurnMode;
}

export interface DuckAiTurnResult extends BaseBrowserTurnResult {
  rawResponse: string;
  conversationId?: string;
  providerReportedTokens?: ProviderReportedTokens;
}

const DUCK_AI_STALL_FINISHED_NETWORK_MS = 45_000;
const DUCK_AI_STALL_NO_ACTIVITY_MS = 120_000;
const DUCK_AI_STALL_ACTIVE_MS = 180_000;
const DUCK_AI_STALL_IN_FLIGHT_LONG_MS = 240_000;
const DUCK_AI_LONG_PROMPT_THRESHOLD_CHARS = 8_000;

export function isDuckAiGenerationRequest(url: string, method: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  return /\/duckchat\/v\d+\/chat(?:\?|$)/i.test(url);
}

/**
 * Worker Playwright điều khiển giao diện Duck.ai (`https://duck.ai/`)
 * kế thừa khung Template Method từ `BaseWebBrowserWorker`.
 */
export class DuckAiBrowserWorker extends BaseWebBrowserWorker<
  DuckAiBrowserRunOptions,
  DuckAiTurnResult,
  DuckAiResponseBaseline,
  DuckAiResponseObservation
> {
  protected readonly logPrefix = "duck-ai-worker";
  protected readonly defaultHardTimeoutMs = 20 * 60_000;
  protected readonly defaultIdleTimeoutMs = 180_000;
  protected readonly defaultNoStartTimeoutMs = 45_000;
  protected readonly defaultFinishedNetworkIdleTimeoutMs = 45_000;
  protected readonly defaultPollingIntervalMs = 250;
  protected readonly defaultHeartbeatIntervalMs = 10_000;

  private readonly domObserver = new DuckAiDomObserver();
  private readonly clipboardSalvage = new DuckAiClipboardSalvage();
  private readonly capabilityPicker = new DuckAiCapabilityPicker();
  private readonly customizeResponses = new DuckAiCustomizeResponsesHelper();
  private readonly attachments = new DuckAiAttachments();
  private readonly networkTracker = new GenerationNetworkTracker(
    isDuckAiGenerationRequest,
  );
  private readonly runtimeStates = new WeakMap<
    Page,
    DuckAiObserverRuntimeState
  >();
  private readonly retainedConversationIds = new WeakMap<Page, string>();
  private readonly beforeConversationLimitPercents = new WeakMap<
    DuckAiBrowserRunOptions,
    number
  >();
  private readonly conversationLimitPercents = new WeakMap<
    DuckAiBrowserRunOptions,
    number
  >();

  protected override async initializeTurnState(
    page: Page,
    options: DuckAiBrowserRunOptions,
  ): Promise<void> {
    this.runtimeStates.set(page, this.domObserver.createRuntimeState());
    this.networkTracker.attach(page);
    this.beforeConversationLimitPercents.delete(options);
    this.conversationLimitPercents.delete(options);
  }

  protected override async cleanupTurnState(
    page: Page,
    options: DuckAiBrowserRunOptions,
  ): Promise<void> {
    this.networkTracker.cleanup(page);
    this.runtimeStates.delete(page);
    this.beforeConversationLimitPercents.delete(options);
    this.conversationLimitPercents.delete(options);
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

  /**
   * Khi hội thoại Duck.ai chạm trần độ dài ("You've reached the maximum length for this chat"),
   * tự động bấm nút "Summarize and Continue" để Duck.ai tạo thẻ Chat Summary ngay trên cùng chatID
   * và mở khóa lại ô nhập liệu trước khi `captureResponseBaseline` chạy.
   */
  public async ensureChatNotAtMaxLength(
    page: Page,
    signal?: AbortSignal,
    timeoutMs = 45_000,
  ): Promise<boolean> {
    const summarizeBtn = await this.findVisibleLocator(
      page,
      DUCK_AI_SELECTORS.summarizeAndContinueButton,
    );
    if (!summarizeBtn) {
      return false;
    }

    console.log(
      `[${this.logPrefix}] Phát hiện hội thoại Duck.ai chạm giới hạn độ dài — tự động bấm "Summarize and Continue".`,
    );
    await summarizeBtn.click({ timeout: 5_000 });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new DOMException("Duck.ai turn aborted", "AbortError");
      }

      const stillShowingSummarize = Boolean(
        await this.findVisibleLocator(
          page,
          DUCK_AI_SELECTORS.summarizeAndContinueButton,
        ),
      );
      const isGenerating = Boolean(
        await this.findVisibleLocator(page, DUCK_AI_SELECTORS.stopButton),
      );
      const composer = await this.findVisibleLocator(
        page,
        DUCK_AI_SELECTORS.composer,
      );
      const composerEnabled = composer
        ? await composer.isEnabled().catch(() => false)
        : false;

      if (!stillShowingSummarize && !isGenerating && composerEnabled) {
        console.log(
          `[${this.logPrefix}] Đã nén xong Chat Summary trên Duck.ai và mở khóa ô nhập liệu.`,
        );
        return true;
      }

      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    throw new Error(
      '[Duck.ai] Đã bấm "Summarize and Continue" nhưng quá thời gian chờ Duck.ai hoàn tất tóm tắt hội thoại.',
    );
  }

  /**
   * Phát hiện sớm trạng thái hết hạn mức ngày trên Duck.ai (banner `Daily limit reached`
   * hoặc thẻ lỗi `Daily usage limit reached...`) để ném lỗi quota và dừng retry ngay lập tức.
   */
  public async assertNotAtDailyLimit(page: Page): Promise<void> {
    const limitError = await this.domObserver
      .detectVisibleDailyLimitError(page)
      .catch(() => "");
    if (!limitError) return;
    console.warn(
      `[${this.logPrefix}] Phát hiện Duck.ai hết hạn mức ngày: ${limitError}`,
    );
    throw new Error(`[Duck.ai Web Error] ${limitError}`);
  }

  /**
   * Khi Duck.ai hiển thị thẻ hỏi vị trí ("Use your approximate location for more accurate results?")
   * và tạm dừng chờ người dùng chọn, tự động bấm "Don't Use" để cuộc hội thoại chạy tiếp.
   */
  public async dismissLocationPromptIfVisible(
    page: Page,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;

    const hasLocationPrompt = await page
      .evaluate(
        ({ useSel, declineSel }) => {
          const declineButtons = Array.from(
            document.querySelectorAll<HTMLButtonElement>(declineSel),
          );
          for (const btn of declineButtons) {
            if (btn.disabled) continue;
            const rect = btn.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const parent = btn.parentElement;
            if (parent && parent.querySelector(useSel)) {
              return true;
            }
          }
          return false;
        },
        {
          useSel: DUCK_AI_SELECTORS.locationUseButton,
          declineSel: DUCK_AI_SELECTORS.locationDeclineButton,
        },
      )
      .catch(() => false);

    if (!hasLocationPrompt) {
      return false;
    }

    const declineBtn = await this.findVisibleLocator(
      page,
      DUCK_AI_SELECTORS.locationDeclineButton,
    );
    if (!declineBtn) {
      return false;
    }

    console.log(
      `[${this.logPrefix}] Phát hiện thẻ hỏi vị trí trên Duck.ai — tự động bấm "Don't Use".`,
    );

    const readDismissedState = async (): Promise<VerifiedClickState> => {
      const stillVisible = await declineBtn.isVisible().catch(() => false);
      return stillVisible ? "ready" : "satisfied";
    };

    try {
      await clickWithVerifiedCdpFallback(page, declineBtn, {
        timeoutMs: 1_500,
        fallbackTimeoutMs: 1_500,
        signal,
        readState: readDismissedState,
      });
    } catch {
      await page
        .evaluate(
          ({ useSel, declineSel }) => {
            const declineButtons = Array.from(
              document.querySelectorAll<HTMLButtonElement>(declineSel),
            );
            for (const btn of declineButtons) {
              if (btn.disabled) continue;
              const rect = btn.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              if (btn.parentElement?.querySelector(useSel)) {
                btn.click();
                return;
              }
            }
          },
          {
            useSel: DUCK_AI_SELECTORS.locationUseButton,
            declineSel: DUCK_AI_SELECTORS.locationDeclineButton,
          },
        )
        .catch(() => {});
    }

    return true;
  }

  protected override async navigate(
    page: Page,
    options: DuckAiBrowserRunOptions,
  ): Promise<void> {
    const initialUrl = page.url();
    const currentConversationId = parseDuckAiConversationId(initialUrl);

    if (options.forceReloadConversation === true) {
      const convId =
        options.existingConversationId ||
        this.retainedConversationIds.get(page) ||
        currentConversationId;
      const targetUrl = convId
        ? buildDuckAiConversationUrl(convId)
        : DUCK_AI_HOME_URL;
      await this.reloadOrGotoUrl(page, targetUrl, 30_000);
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
          `Duck.ai retained conversation mismatch: expected ${options.existingConversationId}, current URL is ${initialUrl}`,
        );
      }

      if (currentConversationId !== options.existingConversationId) {
        await page.goto(
          buildDuckAiConversationUrl(options.existingConversationId),
          {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          },
        );
      }
      this.retainedConversationIds.set(page, options.existingConversationId);
      return;
    }

    if (
      options.isNewConversation !== true &&
      options.launcherReused &&
      (currentConversationId || options.isNewConversation === false)
    ) {
      if (currentConversationId) {
        this.retainedConversationIds.set(page, currentConversationId);
      }
      if (isDuckAiOriginUrl(initialUrl)) {
        return;
      }
    }

    if (options.isNewConversation) {
      if (!isDuckAiOriginUrl(initialUrl) || currentConversationId) {
        await page.goto(DUCK_AI_HOME_URL, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }
      return;
    }

    if (!isDuckAiOriginUrl(initialUrl)) {
      await page.goto(DUCK_AI_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    }
  }

  protected override async prepareProvider(
    page: Page,
    options: DuckAiBrowserRunOptions,
  ): Promise<void> {
    const metrics = PerformanceTurnContext.get(page);
    const measure = <T>(field: string, operation: () => Promise<T>): Promise<T> =>
      metrics ? metrics.measure(field, operation) : operation();

    await measure("composerReadyMs", () =>
      this.waitForVisibleComposer(page, 20_000, options.signal),
    );
    await this.assertNotAtDailyLimit(page);
    await this.dismissLocationPromptIfVisible(page, options.signal);
    await this.ensureChatNotAtMaxLength(page, options.signal);
    const beforePercent = await this.readConversationLimitPercent(page);
    if (beforePercent !== undefined && beforePercent > 0) {
      this.beforeConversationLimitPercents.set(options, beforePercent);
    }
    try {
      const syncResult = await this.customizeResponses.ensureForTurnMode(
        page,
        options.turnMode ?? "codex",
      );
      if (syncResult.reloaded) {
        await this.waitForVisibleComposer(page, 20_000, options.signal);
      }
    } catch (error) {
      console.warn(
        `[duck-ai-worker] Không thể đồng bộ Customize Responses (giữ best-effort): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    await measure("clipboardSetupMs", () =>
      this.clipboardSalvage.setupHook(page),
    );
    await measure("composerIdleMs", () =>
      this.waitForComposerIdle(page, options.signal),
    );

    const target = DuckAiModelProvider.getInstance().resolveCapabilityTarget(
      options.modelSlug || DUCK_AI_DEFAULT_MODEL_SLUG,
      options.reasoning,
    );
    if (!target.skipCapabilitySelection) {
      const capabilityResult = await measure("modelSelectionMs", () =>
        this.capabilityPicker.ensureCapability(page, target, options.signal),
      );
      if (!capabilityResult.modelSelected) {
        throw new Error(
          `[Duck.ai] Không thể chọn model '${target.modelLabel || target.modelSlug}': ${capabilityResult.reason || "không tìm thấy trong danh sách model."}`,
        );
      }
      if (!capabilityResult.reasoningSelected) {
        console.warn(
          `[duck-ai-worker] Không thể đồng bộ Reasoning mode '${target.reasoningMode}' (giữ best-effort).`,
        );
      }
    }
  }

  protected override async captureResponseBaseline(
    page: Page,
  ): Promise<DuckAiResponseBaseline> {
    return await this.domObserver.captureBaseline(page);
  }

  protected override async insertPrompt(
    page: Page,
    promptText: string,
    options: DuckAiBrowserRunOptions,
  ): Promise<void> {
    if (options.images && options.images.length > 0) {
      await this.attachments.attachImages(
        page,
        options.images.slice(0, 3),
        options.signal,
      );
    }

    await this.waitForVisibleComposer(page, 15_000, options.signal);

    const composerLocator = await this.findVisibleLocator(
      page,
      DUCK_AI_SELECTORS.composer,
    );
    if (!composerLocator) {
      throw new Error(
        "[duck-ai-worker] Không tìm thấy ô nhập liệu đang hiển thị để chèn prompt.",
      );
    }

    const safePromptText = clampDuckAiPromptLength(promptText);

    await composerLocator.focus({ timeout: 2_000 }).catch(() => {});
    await composerLocator.fill(safePromptText, { timeout: 5_000 }).catch(() => {});

    const currentVal = await composerLocator
      .inputValue({ timeout: 2_000 })
      .catch(() => "");
    if (currentVal.trim().length < safePromptText.trim().length * 0.9) {
      await page.evaluate(
        ({ selector, text }) => {
          const candidates = Array.from(
            document.querySelectorAll<HTMLTextAreaElement>(selector),
          );
          const textarea =
            candidates.find((el) => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            }) ?? candidates[0];
          if (!textarea) return;
          const nativeSetter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype,
            "value",
          )?.set;
          if (nativeSetter) {
            nativeSetter.call(textarea, text);
          } else {
            textarea.value = text;
          }
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
          textarea.dispatchEvent(new Event("change", { bubbles: true }));
        },
        { selector: DUCK_AI_SELECTORS.composer, text: safePromptText },
      );
      await page.waitForTimeout(150);
    }
  }

  protected override async submitPrompt(
    page: Page,
    options: DuckAiBrowserRunOptions,
  ): Promise<void> {
    const composerLocator = await this.findVisibleLocator(
      page,
      DUCK_AI_SELECTORS.composer,
    );
    if (!composerLocator) {
      throw new Error(
        "[duck-ai-worker] Không tìm thấy composer đang hiển thị để gửi prompt.",
      );
    }

    const submitDeadline = Date.now() + 15_000;
    let clickAttempted = false;
    let clickOutcome = "not-attempted";
    let lastComposerLength: number | null = null;
    let lastStopVisible = false;
    let lastErrorDetail = "";

    const readComposerTrimmed = async (): Promise<string> =>
      (
        (await composerLocator.inputValue({ timeout: 1_500 }).catch(() => "")) ??
        ""
      ).trim();

    const isPromptSubmitted = async (): Promise<{
      stopVisible: boolean;
      submitted: boolean;
      composerLength: number;
    }> => {
      const stopVisible = Boolean(
        await this.findVisibleLocator(page, DUCK_AI_SELECTORS.stopButton),
      );
      lastStopVisible = stopVisible;
      const composerValue = await readComposerTrimmed();
      lastComposerLength = composerValue.length;
      return {
        stopVisible,
        submitted:
          composerValue.length === 0 ||
          this.networkTracker.hasInFlight(page) ||
          this.networkTracker.hasSeenRequest(page) ||
          (clickAttempted && stopVisible),
        composerLength: composerValue.length,
      };
    };

    while (Date.now() < submitDeadline) {
      if (options.signal?.aborted) {
        throw new DOMException(
          "Duck.ai turn aborted during submit",
          "AbortError",
        );
      }

      const state = await isPromptSubmitted();
      if (
        clickAttempted &&
        (state.stopVisible ||
          state.composerLength === 0 ||
          this.networkTracker.hasInFlight(page) ||
          this.networkTracker.hasSeenRequest(page))
      ) {
        return;
      }

      if (!clickAttempted && state.composerLength === 0) {
        throw new Error(
          "[duck-ai-worker] Composer trống trước khi bấm nút Send.",
        );
      }

      // Nếu chưa bấm Send mà nút Stop vẫn hiển thị (từ lượt cũ), tuyệt đối không thoát sớm.
      if (!clickAttempted && state.stopVisible) {
        await page.waitForTimeout(250);
        continue;
      }

      if (clickAttempted) {
        await page.waitForTimeout(250);
        continue;
      }

      const sendLocator = await this.findVisibleLocator(
        page,
        DUCK_AI_SELECTORS.sendButton,
      );
      const canClickSend = sendLocator
        ? await sendLocator.isEnabled({ timeout: 300 }).catch(() => false)
        : false;

      if (sendLocator && canClickSend) {
        const remainingMs = Math.max(1, submitDeadline - Date.now());
        // `readClickState` chỉ chạy sau khi clickWithVerifiedCdpFallback đã dispatch click chính
        // (hoặc ngay trước CDP fallback) → chỉ coi là satisfied khi composer trống, có network request
        // hoặc nút Stop xuất hiện sau khi đã thử click.
        let dispatchedClick = false;
        const readClickState = async (): Promise<VerifiedClickState> => {
          const current = await isPromptSubmitted();
          const satisfied =
            current.composerLength === 0 ||
            this.networkTracker.hasInFlight(page) ||
            this.networkTracker.hasSeenRequest(page) ||
            (dispatchedClick && current.stopVisible);
          if (satisfied) return "satisfied";
          if (!dispatchedClick && current.stopVisible) return "unsafe";
          const currentSend = await this.findVisibleLocator(
            page,
            DUCK_AI_SELECTORS.sendButton,
          );
          const enabled = currentSend
            ? await currentSend.isEnabled({ timeout: 300 }).catch(() => false)
            : false;
          return current.composerLength > 0 && enabled ? "ready" : "unsafe";
        };

        try {
          if (!clickAttempted) {
            this.networkTracker.reset(page);
          }
          dispatchedClick = true;
          clickOutcome = await clickWithVerifiedCdpFallback(page, sendLocator, {
            timeoutMs: Math.min(2_500, remainingMs),
            fallbackTimeoutMs: Math.min(3_500, remainingMs),
            signal: options.signal,
            readState: readClickState,
          });
          clickAttempted = true;
        } catch (error) {
          if (
            options.signal?.aborted ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            throw error;
          }
          lastErrorDetail =
            error instanceof Error ? error.message : String(error);

          const afterError = await isPromptSubmitted();
          const confirmedAfterError =
            afterError.composerLength === 0 ||
            this.networkTracker.hasInFlight(page) ||
            this.networkTracker.hasSeenRequest(page) ||
            (dispatchedClick && afterError.stopVisible);
          if (confirmedAfterError) {
            clickAttempted = true;
            clickOutcome = "already-satisfied";
            return;
          }

          clickOutcome = "enter-fallback";
          clickAttempted = true;
          await composerLocator.focus({ timeout: 1_000 }).catch(() => {});
          await composerLocator.press("Enter").catch(() => {});
        }
      } else {
        const tooLongError = await page
          .evaluate(() => {
            const text = document.body?.innerText || "";
            return /please try a shorter message/i.test(text);
          })
          .catch(() => false);
        if (tooLongError) {
          throw new Error(
            "[Duck.ai] Tin nhắn vượt quá giới hạn 16.000 ký tự của Duck.ai (\"Please try a shorter message.\").",
          );
        }
        await this.assertNotAtDailyLimit(page);
        if (!clickAttempted) {
          this.networkTracker.reset(page);
        }
        clickOutcome = "enter-fallback";
        clickAttempted = true;
        await composerLocator.focus({ timeout: 1_000 }).catch(() => {});
        await composerLocator.press("Enter").catch(() => {});
      }

      await page.waitForTimeout(250);
    }

    const errorMessage = `[duck-ai-worker] Không thể xác nhận prompt đã được gửi trong 15 giây (clickAttempted=${clickAttempted}, clickOutcome=${clickOutcome}, stopVisible=${lastStopVisible}, composerLength=${lastComposerLength ?? "unreadable"}${lastErrorDetail ? `, detail=${lastErrorDetail}` : ""}).`;
    if (!clickAttempted && lastStopVisible) {
      throw new BrowserComposerBusyError(errorMessage);
    }
    throw new Error(errorMessage);
  }

  protected override shouldDelayFirstObservation(): boolean {
    return true;
  }

  protected override shouldEmitObservationDelta(
    _observation: DuckAiResponseObservation,
    options: DuckAiBrowserRunOptions,
  ): boolean {
    return options.streamIncremental === true;
  }

  protected override resolveNextPollDelayMs(
    observation: DuckAiResponseObservation,
    defaultDelayMs: number,
    options: DuckAiBrowserRunOptions,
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
    observation: DuckAiResponseObservation,
  ): boolean {
    return !observation.isGenerating && !observation.networkInFlight;
  }

  protected override resolveGeneratingStallTimeoutMs(
    observation: DuckAiResponseObservation,
    options?: DuckAiBrowserRunOptions,
  ): number | undefined {
    return this.computeTieredGeneratingStallTimeoutMs(observation, options, {
      finishedNetworkMs: DUCK_AI_STALL_FINISHED_NETWORK_MS,
      noActivityMs: DUCK_AI_STALL_NO_ACTIVITY_MS,
      activeMs: DUCK_AI_STALL_ACTIVE_MS,
      deepThinkingMs: DUCK_AI_STALL_IN_FLIGHT_LONG_MS,
      inFlightDeepThinkingMs: DUCK_AI_STALL_IN_FLIGHT_LONG_MS,
      longPromptThresholdChars: DUCK_AI_LONG_PROMPT_THRESHOLD_CHARS,
      reasoning: options?.reasoning,
    });
  }

  protected override async captureFinalObservationOnTimeout(
    page: Page,
    baseline: DuckAiResponseBaseline,
    lastObservation: DuckAiResponseObservation | undefined,
  ): Promise<DuckAiResponseObservation | undefined> {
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
      snapshot.seenGenerationRequest
        ? { inFlight: snapshot.inFlight, state: snapshot.state }
        : undefined,
    );
  }

  protected override onWaitTimeout(
    _error: BrowserHardTimeoutError | BrowserIdleTimeoutError,
    lastObservation: DuckAiResponseObservation | undefined,
  ): DuckAiResponseObservation | undefined {
    if (lastObservation?.text.trim()) {
      return { ...lastObservation, timedOut: true };
    }
    return undefined;
  }

  protected override async beforeObserveResponse(
    page: Page,
    baseline: DuckAiResponseBaseline,
    options: DuckAiBrowserRunOptions,
  ): Promise<void> {
    await this.dismissLocationPromptIfVisible(page, options.signal);
    const state = this.getRuntimeState(page);
    state.attempts += 1;
    const now = Date.now();
    const captureFullWhileGenerating =
      options.streamIncremental === true &&
      now - state.lastStreamSnapshotAt >= 650;
    const status = await this.domObserver.captureStatus(page, baseline, {
      captureFullWhileGenerating,
    });
    if (
      captureFullWhileGenerating &&
      status.isGenerating &&
      status.hasNewResponse
    ) {
      state.lastStreamSnapshotAt = now;
    }
    state.pendingStatus = status;
  }

  protected override async observeResponse(
    page: Page,
    baseline: DuckAiResponseBaseline,
  ): Promise<DuckAiResponseObservation> {
    const state = this.getRuntimeState(page);
    const pending = state.pendingStatus;
    if (!pending) {
      throw new Error("Duck.ai observeResponse missing captured status");
    }
    state.pendingStatus = null;
    const snapshot = this.networkTracker.getSnapshot(page);
    return this.domObserver.applyStatus(
      state,
      baseline,
      pending,
      snapshot.seenGenerationRequest
        ? { inFlight: snapshot.inFlight, state: snapshot.state }
        : undefined,
    );
  }

  protected override async extractCompletedResponse(
    page: Page,
    context: BrowserCompletionContext<
      DuckAiResponseBaseline,
      DuckAiResponseObservation
    >,
    options: DuckAiBrowserRunOptions,
  ): Promise<string> {
    const copied = await this.clipboardSalvage
      .extractCopiedResponse(page, context.baseline)
      .catch(() => null);
    const domMarkdown = context.observation.text.trim();
    const { rawResponse, source } = selectPreferredDuckAiResponse(
      copied,
      domMarkdown,
    );

    const state = this.runtimeStates.get(page);
    console.log(
      `[duck-ai-worker] [extract] source=${source} len=${rawResponse.length} copiedLen=${copied?.length ?? 0} domLen=${domMarkdown.length} attempts=${state?.attempts ?? 0}`,
    );

    if (!rawResponse) {
      throw new Error(
        "[Duck.ai] Không nhận được nội dung phản hồi từ Duck.ai.",
      );
    }

    if (options.signal?.aborted) {
      throw new DOMException("Duck.ai turn aborted", "AbortError");
    }

    const limitPercent = await this.readConversationLimitPercent(page);
    if (limitPercent !== undefined && limitPercent > 0) {
      this.conversationLimitPercents.set(options, limitPercent);
    }

    return rawResponse;
  }

  protected override createResult(
    result: BaseBrowserTurnResult,
    options?: DuckAiBrowserRunOptions,
  ): DuckAiTurnResult {
    const percent = options ? this.conversationLimitPercents.get(options) : undefined;
    if (percent !== undefined && percent > 0) {
      const contextWindow = DuckAiModelProvider.getInstance().resolveContextWindow(
        options?.modelSlug || DUCK_AI_DEFAULT_MODEL_SLUG,
      );
      const contextTokens = Math.round((percent / 100) * contextWindow);
      const beforePercent = options
        ? this.beforeConversationLimitPercents.get(options)
        : undefined;
      const beforeContextTokens =
        beforePercent !== undefined && beforePercent > 0
          ? Math.round((beforePercent / 100) * contextWindow)
          : undefined;
      return {
        ...result,
        providerReportedTokens: {
          ...(beforeContextTokens !== undefined &&
          contextTokens >= beforeContextTokens
            ? { beforeContextTokens }
            : {}),
          contextTokens,
          source: "duck-ai-dom",
        },
      };
    }
    return result as DuckAiTurnResult;
  }

  private async readConversationLimitPercent(
    page: Page,
  ): Promise<number | undefined> {
    try {
      const actionsText = await page.evaluate((selector) => {
        const nodes = Array.from(document.querySelectorAll<HTMLElement>(selector));
        const last = nodes[nodes.length - 1];
        return (last?.innerText || last?.textContent || "").trim();
      }, DUCK_AI_SELECTORS.messageActions);
      return actionsText
        ? parseDuckAiConversationLimitPercent(actionsText)
        : undefined;
    } catch {
      return undefined;
    }
  }

  protected override async resolveConversationId(
    page: Page,
    options: DuckAiBrowserRunOptions,
  ): Promise<string | undefined> {
    const immediateId = parseDuckAiConversationId(page.url());
    if (options.retain === false) {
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
      (await waitForDuckAiConversationId(
        page,
        DUCK_AI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
        options.signal,
      ));

    if (resolved) {
      this.retainedConversationIds.set(page, resolved);
    } else {
      console.warn(
        "[duck-ai-worker] Duck.ai did not expose ?chatID={id} URL yet; keeping launcher tab retained in-session.",
      );
    }
    return resolved;
  }

  protected override async stopGeneration(page: Page): Promise<boolean> {
    const stopBtn = await this.findVisibleLocator(
      page,
      DUCK_AI_SELECTORS.stopButton,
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

  private getRuntimeState(page: Page): DuckAiObserverRuntimeState {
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
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new DOMException("Duck.ai turn aborted", "AbortError");
      }
      const visible = await this.findVisibleLocator(
        page,
        DUCK_AI_SELECTORS.composer,
      );
      if (visible) return;
      await page.waitForTimeout(100);
    }
    throw new Error(
      `[duck-ai-worker] Không tìm thấy ô nhập liệu Duck.ai hiển thị sau ${timeoutMs}ms.`,
    );
  }

  private async waitForComposerIdle(
    page: Page,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.ensureComposerIdle(page, {
      isBusy: async () =>
        Boolean(
          await this.findVisibleLocator(page, DUCK_AI_SELECTORS.stopButton),
        ),
      signal,
      providerLabel: "Duck.ai",
    });
  }
}
