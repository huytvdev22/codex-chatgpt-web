import type { Page } from "playwright-core";
import type { ProviderReportedTokens } from "../../../usage/types";
import { acquirePageFocusEmulation } from "./cdp-focus-emulation";
import type { BrowserGenerationNetworkState } from "./generation-network-tracker";
import { PerformanceTurnContext } from "../execution/performance-turn-context";

export interface BaseBrowserRunOptions {
  prompt: string;
  onChunk?: (text: string) => void;
  onTextSnapshot?: (snapshot: string) => void;
  streamIncremental?: boolean;
  signal?: AbortSignal;
  heartbeat?: () => Promise<void>;
  conversationId?: string;
  isNewConversation?: boolean;
  retain?: boolean;
  hardTimeoutMs?: number;
  idleTimeoutMs?: number;
  pollingIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

export interface BaseBrowserTurnResult {
  rawResponse: string;
  conversationId?: string;
  providerReportedTokens?: ProviderReportedTokens;
  responseSource?: "clipboard" | "dom";
}

export interface BrowserObservation {
  text: string;
  isGenerating: boolean;
  isCompleted: boolean;
  /** Đã xuất hiện response mới trên DOM so với baseline hay chưa. */
  hasNewResponse?: boolean;
  /** Độ dài text quan sát được kể cả khi fast-path non-streaming để `text` rỗng. */
  observedTextLength?: number;
  /** Model có đang ở pha suy nghĩ (thinking/reasoning) hay không. */
  isThinking?: boolean;
  /** Trạng thái nút Stop/generating thuần DOM (tách khỏi networkInFlight). */
  domGenerating?: boolean;
  /** HTTP request generate có đang in-flight hay không. */
  networkInFlight?: boolean;
  /** Trạng thái chi tiết của network tracker: unknown | in_flight | finished. */
  networkState?: BrowserGenerationNetworkState;
  /**
   * Khóa semantic đại diện cho tiến triển của provider. Provider nên đưa vào
   * đây response identity, generation state, phase và text revision nếu có.
   */
  activityKey?: string;
}

export type BrowserTimeoutPhase =
  | "awaiting_start"
  | "generating_stall"
  | "idle";

export interface BrowserIdleTimeoutContext {
  phase: BrowserTimeoutPhase;
  isGenerating: boolean;
  hasNewResponse?: boolean;
  networkInFlight?: boolean;
  networkState?: BrowserGenerationNetworkState;
  isThinking?: boolean;
  observedTextLength?: number;
  activityKey?: string;
  elapsedMs?: number;
  polls?: number;
}

export interface GeneratingStallTierConfig {
  /** Ngưỡng cắt sớm khi HTTP stream đã kết thúc nhưng UI vẫn kẹt nút Stop. */
  finishedNetworkMs?: number;
  /** Ngưỡng khi chưa có chữ, không thinking và prompt ngắn. */
  noActivityMs: number;
  /** Ngưỡng khi đã có chữ, đang thinking hoặc prompt dài. */
  activeMs: number;
  /** Ngưỡng khi thinking sâu / reasoning high (chưa ra chữ). */
  deepThinkingMs?: number;
  /** Ngưỡng khi HTTP stream đang in-flight & thinking sâu / reasoning high. */
  inFlightDeepThinkingMs?: number;
  /** Ngưỡng số ký tự prompt được coi là prompt dài (mặc định 8_000). */
  longPromptThresholdChars?: number;
  /** Mức reasoning hiện tại của turn (vd: "high"). */
  reasoning?: string;
}

export interface BrowserCompletionContext<
  TBaseline,
  TObservation extends BrowserObservation,
> {
  baseline: TBaseline;
  observation: TObservation;
}

function formatBrowserIdleTimeoutMessage(
  timeoutMs: number,
  context?: BrowserIdleTimeoutContext,
): string {
  const base = `Browser turn had no observable activity for ${timeoutMs}ms`;
  if (!context) return base;
  const details: string[] = [
    `phase=${context.phase}`,
    `generating=${context.isGenerating}`,
  ];
  if (context.networkState !== undefined) {
    details.push(`net=${context.networkState}`);
  } else if (context.networkInFlight !== undefined) {
    details.push(`netInFlight=${context.networkInFlight}`);
  }
  if (context.hasNewResponse !== undefined) {
    details.push(`hasNewResponse=${context.hasNewResponse}`);
  }
  if (context.observedTextLength !== undefined) {
    details.push(`observedLen=${context.observedTextLength}`);
  }
  if (context.isThinking !== undefined) {
    details.push(`thinking=${context.isThinking}`);
  }
  return `${base} (${details.join(", ")})`;
}

export class BrowserHardTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Browser turn exceeded hard deadline (${timeoutMs}ms)`);
    this.name = "BrowserHardTimeoutError";
  }
}

export class BrowserIdleTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly context?: BrowserIdleTimeoutContext,
  ) {
    super(formatBrowserIdleTimeoutMessage(timeoutMs, context));
    this.name = "BrowserIdleTimeoutError";
  }
}

export class BrowserComposerBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserComposerBusyError";
  }
}

/**
 * Template Method cho lifecycle của browser worker.
 *
 * Base class chỉ sở hữu thứ tự thực thi, abort, heartbeat và deadline.
 * Mọi quyết định liên quan DOM, selector, capability, response identity,
 * clipboard và conversation ID vẫn thuộc provider worker.
 */
export abstract class BaseWebBrowserWorker<
  TOptions extends BaseBrowserRunOptions,
  TResult extends BaseBrowserTurnResult,
  TBaseline,
  TObservation extends BrowserObservation = BrowserObservation,
> {
  protected readonly defaultHardTimeoutMs = 15 * 60_000;
  protected readonly defaultIdleTimeoutMs = 2 * 60_000;
  protected readonly defaultNoStartTimeoutMs?: number;
  protected readonly defaultFinishedNetworkIdleTimeoutMs?: number;
  protected readonly defaultPollingIntervalMs = 250;
  protected readonly defaultHeartbeatIntervalMs = 10_000;
  private readonly heartbeatStates = new WeakMap<
    BaseBrowserRunOptions,
    { lastSentAt: number; inFlight: boolean }
  >();

  protected abstract readonly logPrefix: string;

  public async executeTurn(
    page: Page,
    options: TOptions,
  ): Promise<TResult> {
    this.throwIfAborted(options.signal, "before start");

    const metrics = PerformanceTurnContext.get(page);
    const measure = <T>(field: string, operation: () => Promise<T>): Promise<T> =>
      metrics ? metrics.measure(field, operation) : operation();

    await measure("workerInitializationMs", () => this.initializeTurnState(page, options));
    const stopHeartbeatLoop = this.startHeartbeatLoop(options);
    let releaseFocusEmulation: () => Promise<void> = async () => {};
    try {
      releaseFocusEmulation = await measure(
        "workerInitializationMs",
        () => acquirePageFocusEmulation(page, options.signal),
      );
      this.throwIfAborted(options.signal, "during initialization");
      await measure("navigationMs", () => this.navigate(page, options));
      await measure("providerPreparationMs", () => this.prepareProvider(page, options));
      await this.sendTrackedHeartbeat(options);

      const baseline = await measure(
        "baselineCaptureMs",
        () => this.captureResponseBaseline(page, options),
      );

      await measure("promptInsertionMs", () => this.insertPrompt(page, options.prompt, options));
      await measure("promptSubmissionMs", () => this.submitPrompt(page, options));
      metrics?.markSubmitted();

      const observation = await measure(
        "responseWaitMs",
        () => this.waitForCompletion(page, baseline, options),
      );
      const rawResponse = await measure(
        "responseExtractionMs",
        () => this.extractCompletedResponse(page, {
          baseline,
          observation,
        }, options),
      );
      const conversationId = await measure(
        "conversationResolutionMs",
        () => this.resolveConversationId(page, options),
      );

      return this.createResult(
        {
          rawResponse: rawResponse || observation.text,
          ...(conversationId ? { conversationId } : {}),
        },
        options,
        page,
      );
    } catch (error) {
      await this.handleExecutionError(error, page, options);
      throw error;
    } finally {
      await measure("cleanupMs", async () => {
        stopHeartbeatLoop();
        await releaseFocusEmulation().catch(() => {});
        await this.cleanupTurnState(page, options);
      });
    }
  }

  protected async initializeTurnState(
    _page: Page,
    _options: TOptions,
  ): Promise<void> {}

  protected async cleanupTurnState(
    _page: Page,
    _options: TOptions,
  ): Promise<void> {}

  protected async handleExecutionError(
    _error: unknown,
    _page: Page,
    _options: TOptions,
  ): Promise<void> {}

  protected shouldStopPolling(
    _observation: TObservation,
    _options: TOptions,
  ): boolean {
    return false;
  }

  protected shouldEmitObservationDelta(
    _observation: TObservation,
    _options: TOptions,
  ): boolean {
    return true;
  }

  protected shouldDelayFirstObservation(
    _options: TOptions,
  ): boolean {
    return false;
  }

  /**
   * Cho phép provider điều chỉnh nhịp polling giữa các chu kỳ (vd: giãn nhịp
   * khi model vẫn đang generating để giảm chi phí CDP/DOM).
   */
  protected resolveNextPollDelayMs(
    _observation: TObservation,
    defaultDelayMs: number,
    _options: TOptions,
  ): number {
    return defaultDelayMs;
  }

  /**
   * Điều chỉnh nhịp polling theo trạng thái DOM thực tế:
   * - Giãn lên `450ms` khi DOM vẫn đang sinh nội dung (`domGenerating`) để giảm chi phí CDP.
   * - Rút xuống tối đa `150ms` khi DOM đã xong (`postDomSettled`) để chốt nhanh `stableCycles`
   *   mà không bị kéo chậm bởi HTTP stream giữ kết nối phía sau.
   */
  protected computeAdaptivePollDelayMs(
    observation: TObservation,
    defaultDelayMs: number,
    options: TOptions,
    postDomSettled: boolean,
  ): number {
    if (options.pollingIntervalMs !== undefined) {
      return defaultDelayMs;
    }
    const domStillGenerating =
      observation.domGenerating ?? observation.isGenerating;
    if (domStillGenerating) {
      return Math.max(defaultDelayMs, 450);
    }
    if (postDomSettled) {
      return Math.min(defaultDelayMs, 150);
    }
    return defaultDelayMs;
  }

  protected async beforeObserveResponse(
    _page: Page,
    _baseline: TBaseline,
    _options: TOptions,
  ): Promise<void> {}

  /**
   * Quyết định có áp dụng idle timeout ở observation hiện tại hay không.
   * Provider có thể tạm hoãn idle timeout trong lúc model đang suy nghĩ/sinh nội dung.
   */
  protected shouldEnforceIdleTimeout(
    _observation: TObservation,
    _options: TOptions,
  ): boolean {
    return true;
  }

  /**
   * Ngưỡng fail-fast cho pha `awaiting_start`: sau khi submit nhưng hoàn toàn không
   * xuất hiện bất kỳ dấu hiệu khởi chạy nào (`isGenerating`, `networkInFlight`,
   * `hasNewResponse`, `observedTextLength > 0`, `isThinking`).
   */
  protected resolveNoStartTimeoutMs(
    _observation: TObservation,
    options: TOptions,
  ): number | undefined {
    const base = this.defaultNoStartTimeoutMs;
    if (base === undefined || !Number.isFinite(base) || base <= 0) {
      return undefined;
    }
    if (
      typeof options.idleTimeoutMs === "number" &&
      Number.isFinite(options.idleTimeoutMs) &&
      options.idleTimeoutMs > base
    ) {
      return undefined;
    }
    return base;
  }

  /**
   * Ngưỡng idle timeout động theo observation hiện tại.
   * Khi HTTP request generate đã kết thúc (`networkState === "finished"`) nhưng không có
   * response mới và nút Stop cũng tắt (`!isGenerating`), rút ngắn về
   * `defaultFinishedNetworkIdleTimeoutMs` thay vì ngồi chờ đủ 180s.
   */
  protected resolveIdleTimeoutMs(
    observation: TObservation,
    options: TOptions,
    defaultIdleTimeoutMs: number,
  ): number {
    if (
      options.idleTimeoutMs === undefined &&
      this.defaultFinishedNetworkIdleTimeoutMs !== undefined &&
      observation.networkState === "finished" &&
      observation.hasNewResponse === false &&
      (observation.observedTextLength ?? observation.text.trim().length) === 0
    ) {
      return Math.min(
        defaultIdleTimeoutMs,
        this.defaultFinishedNetworkIdleTimeoutMs,
      );
    }
    return defaultIdleTimeoutMs;
  }

  /**
   * Helper Template Method tính ngưỡng generating stall phân tầng theo trạng thái
   * HTTP stream (`networkState`), text đã quan sát (`observedTextLength`), `isThinking`,
   * mức `reasoning` và độ dài prompt.
   */
  protected computeTieredGeneratingStallTimeoutMs(
    observation: TObservation,
    options: TOptions | undefined,
    config: GeneratingStallTierConfig,
  ): number | undefined {
    if (!observation.isGenerating && !observation.networkInFlight) {
      return undefined;
    }
    let stallTimeoutMs: number;
    if (
      observation.networkState === "finished" &&
      config.finishedNetworkMs !== undefined
    ) {
      stallTimeoutMs = config.finishedNetworkMs;
    } else {
      const hasAnswerText =
        observation.text.trim().length > 0 ||
        (observation.observedTextLength ?? 0) > 0;
      const isHighReasoning =
        (config.reasoning || "").trim().toLowerCase() === "high";
      const isLongPrompt =
        (options?.prompt?.length ?? 0) >=
        (config.longPromptThresholdChars ?? 8_000);
      const isThinking = observation.isThinking === true;
      const deepThinkingMs = config.deepThinkingMs ?? config.activeMs;
      const inFlightDeepThinkingMs =
        config.inFlightDeepThinkingMs ?? deepThinkingMs;

      stallTimeoutMs = config.noActivityMs;
      if (observation.networkState === "in_flight") {
        if (!hasAnswerText && (isHighReasoning || (isThinking && isLongPrompt))) {
          stallTimeoutMs = inFlightDeepThinkingMs;
        } else if (!hasAnswerText && (isThinking || isLongPrompt)) {
          stallTimeoutMs = deepThinkingMs;
        } else {
          stallTimeoutMs = config.activeMs;
        }
      } else if (
        !hasAnswerText &&
        (isHighReasoning || (isThinking && isLongPrompt))
      ) {
        stallTimeoutMs = deepThinkingMs;
      } else if (hasAnswerText || isThinking || isLongPrompt) {
        stallTimeoutMs = config.activeMs;
      }
    }

    if (
      typeof options?.idleTimeoutMs === "number" &&
      Number.isFinite(options.idleTimeoutMs) &&
      options.idleTimeoutMs > stallTimeoutMs
    ) {
      return options.idleTimeoutMs;
    }
    return stallTimeoutMs;
  }

  /**
   * Reload lại URL hiện tại (nếu đang đứng đúng URL đích) hoặc điều hướng mới sang `targetUrl`.
   * Dùng chung khi `forceReloadConversation === true` để xóa sạch DOM zombie / nút Stop kẹt.
   */
  protected async reloadOrGotoUrl(
    page: Page,
    targetUrl: string,
    timeoutMs = 30_000,
  ): Promise<void> {
    const initialUrl = typeof page.url === "function" ? page.url() : "";
    const initialBase = initialUrl.split("#")[0];
    const targetBase = targetUrl.split("#")[0];
    if (initialBase === targetBase && typeof page.reload === "function") {
      await page.reload({
        waitUntil: "domcontentloaded",
        timeout: timeoutMs,
      });
      return;
    }
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
  }

  /**
   * Trần thời gian đứng im tối đa khi `shouldEnforceIdleTimeout` đang tạm hoãn
   * (ví dụ nút Stop còn hiển thị nhưng model hoàn toàn không sinh thêm token).
   * Trả về `undefined` để giữ nguyên hành vi miễn trừ không giới hạn đến hardTimeoutMs.
   */
  protected resolveGeneratingStallTimeoutMs(
    _observation: TObservation,
    _options: TOptions,
  ): number | undefined {
    return undefined;
  }

  /**
   * Chụp lại đầy đủ DOM lần cuối sau khi `stopGeneration()` khi timeout xảy ra,
   * giúp cứu hộ nội dung đã xuất hiện trên màn hình ở chế độ fast-path non-streaming
   * (khi `lastObservation.text` vẫn rỗng do không capture HTML/text trong lúc generate).
   */
  protected async captureFinalObservationOnTimeout(
    _page: Page,
    _baseline: TBaseline,
    _lastObservation: TObservation | undefined,
    _options: TOptions,
  ): Promise<TObservation | undefined> {
    return undefined;
  }

  /**
   * Cho phép provider xử lý hoặc cứu hộ observation cuối cùng khi hết thời gian chờ.
   * Trả về undefined để ném lỗi timeout chuẩn mặc định.
   */
  protected onWaitTimeout(
    _error: BrowserHardTimeoutError | BrowserIdleTimeoutError,
    _lastObservation: TObservation | undefined,
    _options: TOptions,
  ): Promise<TObservation | undefined> | TObservation | undefined {
    return undefined;
  }

  protected abstract navigate(
    page: Page,
    options: TOptions,
  ): Promise<void>;

  protected async prepareProvider(
    _page: Page,
    _options: TOptions,
  ): Promise<void> {}

  protected abstract captureResponseBaseline(
    page: Page,
    options: TOptions,
  ): Promise<TBaseline>;

  protected abstract insertPrompt(
    page: Page,
    prompt: string,
    options: TOptions,
  ): Promise<void>;

  protected abstract submitPrompt(
    page: Page,
    options: TOptions,
  ): Promise<void>;

  protected abstract observeResponse(
    page: Page,
    baseline: TBaseline,
    options: TOptions,
  ): Promise<TObservation>;

  protected abstract extractCompletedResponse(
    page: Page,
    context: BrowserCompletionContext<TBaseline, TObservation>,
    options: TOptions,
  ): Promise<string>;

  protected abstract resolveConversationId(
    page: Page,
    options: TOptions,
  ): Promise<string | undefined>;

  protected abstract stopGeneration(page: Page): Promise<boolean>;

  /**
   * Đảm bảo composer không còn bị kẹt trạng thái generating từ lượt trước trước khi chèn prompt.
   *
   * - Happy path (không bận): thoát ngay lập tức (`0ms`).
   * - Nếu còn nút Stop: chờ ngắn (`graceWaitMs`), sau đó chủ động gọi `stopGeneration(page)`
   *   tối đa `stopAttempts` lần thay vì âm thầm return.
   * - Nếu vẫn bận cứng đầu: ném `BrowserComposerBusyError` để tầng `WebTurnEngine` reload sạch tab.
   */
  protected async ensureComposerIdle(
    page: Page,
    options: {
      isBusy: () => Promise<boolean>;
      signal?: AbortSignal;
      graceWaitMs?: number;
      stopAttempts?: number;
      afterStopWaitMs?: number;
      pollIntervalMs?: number;
      providerLabel?: string;
    },
  ): Promise<void> {
    const graceWaitMs = options.graceWaitMs ?? 3_500;
    const stopAttempts = options.stopAttempts ?? 2;
    const afterStopWaitMs = options.afterStopWaitMs ?? 3_500;
    const pollIntervalMs = options.pollIntervalMs ?? 250;
    const label = options.providerLabel ?? this.logPrefix;

    const waitUntilIdle = async (budgetMs: number): Promise<boolean> => {
      const deadline = Date.now() + Math.max(0, budgetMs);
      while (true) {
        this.throwIfAborted(options.signal, "while waiting for composer idle");
        const busy = await options.isBusy().catch(() => false);
        if (!busy) return true;
        if (Date.now() >= deadline) return false;
        const sleepMs = Math.min(pollIntervalMs, Math.max(10, deadline - Date.now()));
        if (typeof page.waitForTimeout === "function") {
          await page.waitForTimeout(sleepMs);
        } else {
          await new Promise<void>((resolve) => setTimeout(resolve, sleepMs));
        }
      }
    };

    if (await waitUntilIdle(graceWaitMs)) return;

    for (let attempt = 1; attempt <= stopAttempts; attempt += 1) {
      this.throwIfAborted(options.signal, "while clearing stuck generation");
      console.warn(
        `[${this.logPrefix}] Phát hiện nút Stop từ lượt trước còn kẹt — chủ động bấm Stop (${attempt}/${stopAttempts}).`,
      );
      await this.stopGeneration(page).catch(() => false);
      if (await waitUntilIdle(afterStopWaitMs)) return;
    }

    throw new BrowserComposerBusyError(
      `[${label}] Composer vẫn đang bận (nút Stop từ lượt trước chưa tắt sau ${stopAttempts} lần dừng).`,
    );
  }

  /**
   * Nhận diện các chuỗi placeholder do nền tảng web ghi ra khi bấm Stop (EN/VI).
   * Tuyệt đối không được salvage chuỗi này như một phản hồi thật khi chạm timeout.
   */
  protected isStoppedResponsePlaceholder(text?: string): boolean {
    if (!text) return false;
    const normalized = text.replace(/\s+/g, " ").trim();
    if (!normalized || normalized.length > 160) return false;
    return /^(?:you stopped (?:this response|generating this response)|i'?ve stopped generating(?: the response)?|stopped generating(?: the response)?|response stopped|generation stopped|bạn đã dừng (?:phản hồi|câu trả lời) này|tôi đã dừng tạo (?:phản hồi|câu trả lời)|đã dừng tạo (?:phản hồi|câu trả lời)|đã dừng phản hồi)\.?$/i.test(
      normalized,
    );
  }

  protected createResult(
    result: BaseBrowserTurnResult,
    _options?: TOptions,
    _page?: Page,
  ): TResult {
    return result as TResult;
  }

  /**
   * Shared polling lifecycle cho provider worker.
   *
   * `protected` cho phép các provider phức tạp như M365 chuyển đổi theo từng
   * slice: provider vẫn có thể giữ orchestration đặc thù trong thời gian tạm
   * thời nhưng dùng chung heartbeat, abort, hard deadline và idle deadline.
   */
  protected async waitForCompletion(
    page: Page,
    baseline: TBaseline,
    options: TOptions,
  ): Promise<TObservation> {
    const hardTimeoutMs =
      options.hardTimeoutMs ?? this.defaultHardTimeoutMs;
    const idleTimeoutMs =
      options.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
    const pollingIntervalMs =
      options.pollingIntervalMs ?? this.defaultPollingIntervalMs;
    const heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? this.defaultHeartbeatIntervalMs;

    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let lastActivityKey: string | undefined;
    let lastProgressAt = startedAt;
    let lastProgressKey: string | undefined;
    let lastRenderedText = "";
    let lastObservation: TObservation | undefined;
    let isFirstObservation = true;
    let hasObservedStart = false;
    let polls = 0;
    const heartbeatState = this.getOrCreateHeartbeatState(
      options,
      startedAt - heartbeatIntervalMs,
    );

    while (true) {
      if (options.signal?.aborted) {
        await this.stopGeneration(page).catch(() => false);
        this.throwIfAborted(options.signal, "during execution");
      }

      const now = Date.now();
      if (
        options.heartbeat &&
        !heartbeatState.inFlight &&
        now - heartbeatState.lastSentAt >= heartbeatIntervalMs
      ) {
        await this.sendTrackedHeartbeat(options);
      }

      if (now - startedAt >= hardTimeoutMs) {
        // Chụp DOM cuối TRƯỚC khi bấm Stop để không bị web ghi đè thành "You stopped this response"
        const rawRefreshed = await this.captureFinalObservationOnTimeout(
          page,
          baseline,
          lastObservation,
          options,
        ).catch(() => undefined);
        const refreshed =
          rawRefreshed && !this.isStoppedResponsePlaceholder(rawRefreshed.text)
            ? rawRefreshed
            : undefined;
        await this.stopGeneration(page).catch(() => false);
        const effectiveLast =
          refreshed ??
          (lastObservation && !this.isStoppedResponsePlaceholder(lastObservation.text)
            ? lastObservation
            : undefined);
        const hardTimeoutError = new BrowserHardTimeoutError(hardTimeoutMs);
        const fallback = await this.onWaitTimeout(
          hardTimeoutError,
          effectiveLast,
          options,
        );
        if (fallback && !this.isStoppedResponsePlaceholder(fallback.text)) {
          return fallback;
        }
        console.warn(
          `[${this.logPrefix}] [timeout] ${hardTimeoutError.message} elapsedMs=${now - startedAt} polls=${polls} activityKey=${JSON.stringify(effectiveLast?.activityKey ?? lastActivityKey ?? "")}`,
        );
        throw hardTimeoutError;
      }

      if (
        isFirstObservation &&
        this.shouldDelayFirstObservation(options)
      ) {
        await page.waitForTimeout(pollingIntervalMs);
      }
      isFirstObservation = false;
      polls += 1;

      await this.beforeObserveResponse(page, baseline, options);
      const observation = await this.observeResponse(
        page,
        baseline,
        options,
      );
      lastObservation = observation;
      if (observation.text.trim()) {
        PerformanceTurnContext.get(page)?.markFirstText();
      }

      const observedLen =
        observation.observedTextLength ?? observation.text.trim().length;
      if (
        observation.isGenerating ||
        observation.networkInFlight ||
        observation.hasNewResponse === true ||
        observedLen > 0 ||
        observation.isThinking === true
      ) {
        hasObservedStart = true;
      }

      const activityKey =
        observation.activityKey ??
        `${observation.isGenerating}:${observation.text}`;

      if (activityKey !== lastProgressKey) {
        lastProgressKey = activityKey;
        lastProgressAt = now;
      }

      const enforceIdle = this.shouldEnforceIdleTimeout(observation, options);
      if (activityKey !== lastActivityKey || !enforceIdle) {
        lastActivityKey = activityKey;
        lastActivityAt = now;
      }

      if (observation.text !== lastRenderedText) {
        const delta = observation.text.startsWith(lastRenderedText)
          ? observation.text.slice(lastRenderedText.length)
          : "";
        lastRenderedText = observation.text;
        if (this.shouldEmitObservationDelta(observation, options)) {
          if (observation.text) {
            options.onTextSnapshot?.(observation.text);
          }
          if (delta) {
            options.onChunk?.(delta);
          }
        }
      }

      if (observation.isCompleted) return observation;
      if (this.shouldStopPolling(observation, options)) {
        return observation;
      }

      const noStartTimeoutMs =
        !hasObservedStart && enforceIdle
          ? this.resolveNoStartTimeoutMs(observation, options)
          : undefined;
      const effectiveIdleTimeoutMs = this.resolveIdleTimeoutMs(
        observation,
        options,
        idleTimeoutMs,
      );
      const generatingStallTimeoutMs = this.resolveGeneratingStallTimeoutMs(
        observation,
        options,
      );

      let stalledTimeoutMs: number | undefined;
      let timeoutPhase: BrowserTimeoutPhase | undefined;
      if (
        noStartTimeoutMs !== undefined &&
        now - startedAt >= noStartTimeoutMs
      ) {
        stalledTimeoutMs = noStartTimeoutMs;
        timeoutPhase = "awaiting_start";
      } else if (enforceIdle && now - lastActivityAt >= effectiveIdleTimeoutMs) {
        stalledTimeoutMs = effectiveIdleTimeoutMs;
        timeoutPhase = hasObservedStart ? "idle" : "awaiting_start";
      } else if (
        generatingStallTimeoutMs !== undefined &&
        now - lastProgressAt >= generatingStallTimeoutMs
      ) {
        stalledTimeoutMs = generatingStallTimeoutMs;
        timeoutPhase = "generating_stall";
      }

      if (stalledTimeoutMs !== undefined && timeoutPhase !== undefined) {
        // Chụp DOM cuối TRƯỚC khi bấm Stop để cứu nội dung thật (trước khi web thay bằng "You stopped this response").
        const rawRefreshed = await this.captureFinalObservationOnTimeout(
          page,
          baseline,
          lastObservation,
          options,
        ).catch(() => undefined);
        const refreshed =
          rawRefreshed && !this.isStoppedResponsePlaceholder(rawRefreshed.text)
            ? rawRefreshed
            : undefined;
        await this.stopGeneration(page).catch(() => false);
        const effectiveLast =
          refreshed ??
          (lastObservation && !this.isStoppedResponsePlaceholder(lastObservation.text)
            ? lastObservation
            : undefined);
        const refreshedObservedLen =
          refreshed?.observedTextLength ??
          refreshed?.text.trim().length ??
          0;
        const effectiveObservedLen = Math.max(observedLen, refreshedObservedLen);
        const effectiveHasNewResponse =
          observation.hasNewResponse === true ||
          refreshed?.hasNewResponse === true
            ? true
            : observation.hasNewResponse ?? refreshed?.hasNewResponse;
        // Giữ nguyên trạng thái thực tại thời điểm timeout (trước khi stopGeneration() làm đổi DOM/network).
        const timeoutContext: BrowserIdleTimeoutContext = {
          phase: timeoutPhase,
          isGenerating: observation.isGenerating,
          ...(effectiveHasNewResponse !== undefined
            ? { hasNewResponse: effectiveHasNewResponse }
            : {}),
          ...(observation.networkInFlight !== undefined
            ? { networkInFlight: observation.networkInFlight }
            : {}),
          ...(observation.networkState !== undefined
            ? { networkState: observation.networkState }
            : {}),
          ...(observation.isThinking !== undefined
            ? { isThinking: observation.isThinking }
            : {}),
          observedTextLength: effectiveObservedLen,
          activityKey,
          elapsedMs: now - startedAt,
          polls,
        };
        const idleTimeoutError = new BrowserIdleTimeoutError(
          stalledTimeoutMs,
          timeoutContext,
        );
        const fallback = await this.onWaitTimeout(
          idleTimeoutError,
          effectiveLast,
          options,
        );
        if (fallback && !this.isStoppedResponsePlaceholder(fallback.text)) {
          return fallback;
        }
        console.warn(
          `[${this.logPrefix}] [timeout] ${idleTimeoutError.message} elapsedMs=${now - startedAt} polls=${polls} activityKey=${JSON.stringify(timeoutContext.activityKey ?? "")}`,
        );
        throw idleTimeoutError;
      }

      const nextPollDelayMs = this.resolveNextPollDelayMs(
        observation,
        pollingIntervalMs,
        options,
      );
      await page.waitForTimeout(nextPollDelayMs);
    }
  }

  private getOrCreateHeartbeatState(
    options: TOptions,
    initialLastSentAt = 0,
  ): { lastSentAt: number; inFlight: boolean } {
    let state = this.heartbeatStates.get(options);
    if (!state) {
      state = { lastSentAt: initialLastSentAt, inFlight: false };
      this.heartbeatStates.set(options, state);
    }
    return state;
  }

  private startHeartbeatLoop(options: TOptions): () => void {
    if (!options.heartbeat) return () => {};
    const heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? this.defaultHeartbeatIntervalMs;
    if (!Number.isFinite(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) {
      return () => {};
    }

    const state = this.getOrCreateHeartbeatState(options, Date.now());
    const tickMs = Math.max(10, Math.min(Math.floor(heartbeatIntervalMs / 2), 2_500));
    const timer = setInterval(() => {
      if (options.signal?.aborted || state.inFlight) return;
      if (Date.now() - state.lastSentAt < heartbeatIntervalMs) return;
      void this.sendTrackedHeartbeat(options);
    }, tickMs);
    timer.unref?.();

    const stop = () => {
      clearInterval(timer);
      options.signal?.removeEventListener("abort", stop);
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    return stop;
  }

  private async sendTrackedHeartbeat(options: TOptions): Promise<void> {
    if (!options.heartbeat) return;
    const state = this.getOrCreateHeartbeatState(options, 0);
    if (state.inFlight) return;
    state.inFlight = true;
    state.lastSentAt = Date.now();
    try {
      await this.sendHeartbeat(options);
    } finally {
      state.lastSentAt = Date.now();
      state.inFlight = false;
    }
  }

  /**
   * Gửi heartbeat best-effort tới Launcher để giữ lease tab sống trong các pha chờ.
   */
  protected async sendHeartbeat(options: TOptions): Promise<void> {
    if (!options.heartbeat) return;
    await options.heartbeat().catch(error => {
      console.warn(
        `[${this.logPrefix}] Không thể gửi heartbeat:`,
        error,
      );
    });
  }

  private throwIfAborted(
    signal: AbortSignal | undefined,
    phase: string,
  ): void {
    if (!signal?.aborted) return;
    throw new DOMException(
      `${this.logPrefix} turn aborted ${phase}`,
      "AbortError",
    );
  }
}
