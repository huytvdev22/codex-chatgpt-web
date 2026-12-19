import type { Locator, Page } from "playwright-core";
import { PerformanceTurnContext } from "../web/execution/performance-turn-context";
import {
  BaseWebBrowserWorker,
  BrowserHardTimeoutError,
  BrowserIdleTimeoutError,
  GenerationNetworkTracker,
  type BaseBrowserRunOptions,
  type BaseBrowserTurnResult,
  type BrowserCompletionContext,
} from "../web/browser";
import type {
  NormalizedDocumentAttachment,
  NormalizedImageAttachment,
} from "../web/normalization/canonical-types";
import { GeminiAttachments } from "./attachments";
import { GeminiCapabilityPicker } from "./capability-picker";
import {
  dismissGeminiDiscoveryDialogIfVisible,
  findVisibleGeminiLocator,
  geminiHumanDriver,
  insertGeminiPrompt,
  submitGeminiPrompt,
  waitForVisibleGeminiComposer,
} from "./composer-input";
import {
  GeminiClipboardSalvage,
  selectPreferredGeminiResponse,
} from "./gemini-clipboard-salvage";
import {
  GeminiDomObserver,
  type GeminiObserverRuntimeState,
  type GeminiResponseBaseline,
  type GeminiResponseObservation,
} from "./gemini-dom-observer";
import {
  assertGeminiPageAuthenticated,
  buildGeminiConversationUrl,
  detectGeminiSignedOutDom,
  GEMINI_AUTH_REQUIRED_MESSAGE,
  GEMINI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  GEMINI_HOME_URL,
  GEMINI_ORIGIN,
  isGeminiAuthUrl,
  parseGeminiConversationId,
  waitForGeminiConversationId,
} from "./conversation-url";
import {
  GEMINI_DEFAULT_MODEL_SLUG,
  GeminiModelProvider,
} from "./model-provider";
import { buildGeminiDiscoveredModels } from "./model-discovery";
import { ModelConfigStore } from "../../models/model-config-store";
import { ModelRegistry } from "../../models/model-registry";
import { GEMINI_SELECTORS } from "./selectors";

export interface GeminiBrowserRunOptions extends BaseBrowserRunOptions {
  conversationKey?: string;
  existingConversationId?: string;
  launcherReused?: boolean;
  forceReloadConversation?: boolean;
  skipReusedCooldown?: boolean;
  profileId?: string;
  attempt?: number;
  modelSlug?: string;
  reasoning?: string;
  images?: NormalizedImageAttachment[];
  documents?: NormalizedDocumentAttachment[];
  fallbackPromptWithoutDocuments?: string;
}

export interface GeminiTurnResult extends BaseBrowserTurnResult {
  rawResponse: string;
  conversationId?: string;
}

const GEMINI_STALL_FINISHED_NETWORK_MS = 45_000;
const GEMINI_STALL_NO_ACTIVITY_MS = 120_000;
const GEMINI_STALL_ACTIVE_MS = 180_000;
const GEMINI_STALL_DEEP_THINKING_MS = 300_000;
const GEMINI_STALL_IN_FLIGHT_DEEP_THINKING_MS = 360_000;
const GEMINI_LONG_PROMPT_THRESHOLD_CHARS = 8_000;

export function isGeminiGenerationRequest(url: string, method: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  return /BardFrontendService\/StreamGenerate|\/StreamGenerate(?:\?|$)/i.test(
    url,
  );
}
const GEMINI_REUSED_COOLDOWN_MAX_ENTRIES = 200;
const GEMINI_REUSED_SHORT_COOLDOWN_MS: readonly [number, number] = [1_200, 2_000];
const GEMINI_REUSED_LONG_COOLDOWN_MS: readonly [number, number] = [2_000, 3_200];
const GEMINI_REUSED_LONG_PROMPT_CHARS = 5_000;

/**
 * Worker Playwright điều khiển giao diện Gemini Web (`gemini.google.com`)
 * kế thừa khung Template Method từ `BaseWebBrowserWorker`.
 */
export class GeminiBrowserWorker extends BaseWebBrowserWorker<
  GeminiBrowserRunOptions,
  GeminiTurnResult,
  GeminiResponseBaseline,
  GeminiResponseObservation
> {
  protected readonly logPrefix = "gemini-worker";
  protected readonly defaultHardTimeoutMs = 20 * 60_000;
  protected readonly defaultIdleTimeoutMs = 180_000;
  protected readonly defaultNoStartTimeoutMs = 45_000;
  protected readonly defaultFinishedNetworkIdleTimeoutMs = 45_000;
  protected readonly defaultPollingIntervalMs = 250;
  protected readonly defaultHeartbeatIntervalMs = 10_000;

  private readonly domObserver = new GeminiDomObserver();
  private readonly clipboardSalvage = new GeminiClipboardSalvage();
  private readonly capabilityPicker = new GeminiCapabilityPicker();
  private readonly attachments = new GeminiAttachments();
  private readonly networkTracker = new GenerationNetworkTracker(
    isGeminiGenerationRequest,
  );
  private readonly runtimeStates = new WeakMap<
    Page,
    GeminiObserverRuntimeState
  >();
  private readonly retainedConversationIds = new WeakMap<Page, string>();
  private readonly extractionSources = new WeakMap<Page, "clipboard" | "dom">();
  // Lưu theo key hội thoại thay vì WeakMap<Page> vì mỗi turn CDP tạo Page wrapper mới dù tái dùng tab.
  private readonly lastTurnCompletedAt = new Map<string, number>();

  protected override async initializeTurnState(
    page: Page,
    _options: GeminiBrowserRunOptions,
  ): Promise<void> {
    this.extractionSources.delete(page);
    this.runtimeStates.set(page, this.domObserver.createRuntimeState());
    this.networkTracker.attach(page);
  }

  protected override async cleanupTurnState(
    page: Page,
    _options: GeminiBrowserRunOptions,
  ): Promise<void> {
    this.networkTracker.cleanup(page);
    this.runtimeStates.delete(page);
    this.extractionSources.delete(page);
  }

  private async findVisibleLocator(
    page: Page,
    selector: string,
  ): Promise<Locator | undefined> {
    return await findVisibleGeminiLocator(page, selector);
  }

  private assertNotAuthRedirect(url: string): void {
    if (isGeminiAuthUrl(url)) {
      throw new Error(
        "[Gemini] Phiên đăng nhập đã hết hạn hoặc bị chuyển sang trang đăng nhập Google. Vui lòng Sign in with Chrome lại trên Launcher.",
      );
    }
  }

  private async assertNotAtUsageLimit(page: Page): Promise<void> {
    const limitError = await this.domObserver.detectVisibleLimitError(page);
    if (!limitError) return;
    await this.capabilityPicker.invalidateDocumentCache(page).catch(() => {});
    throw new Error(`[Gemini Web Error] ${limitError}`);
  }

  protected override async navigate(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    const initialUrl = page.url();
    this.assertNotAuthRedirect(initialUrl);
    const currentConversationId = parseGeminiConversationId(initialUrl);

    if (options.forceReloadConversation === true) {
      const convId =
        options.existingConversationId ||
        this.retainedConversationIds.get(page) ||
        currentConversationId;
      const targetUrl = convId
        ? buildGeminiConversationUrl(convId)
        : GEMINI_HOME_URL;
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
          `Gemini retained conversation mismatch: expected ${options.existingConversationId}, current URL is ${initialUrl}`,
        );
      }

      if (currentConversationId !== options.existingConversationId) {
        this.capabilityPicker.clearCache(page);
        await page.goto(
          buildGeminiConversationUrl(options.existingConversationId),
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
      if (initialUrl.startsWith(GEMINI_ORIGIN)) {
        return;
      }
    }

    if (options.isNewConversation) {
      if (!initialUrl.startsWith(GEMINI_ORIGIN) || currentConversationId) {
        this.capabilityPicker.clearCache(page);
        await page.goto(GEMINI_HOME_URL, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }
      this.assertNotAuthRedirect(page.url());
      return;
    }

    if (!initialUrl.startsWith(GEMINI_ORIGIN)) {
      this.capabilityPicker.clearCache(page);
      await page.goto(GEMINI_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      this.assertNotAuthRedirect(page.url());
    }
  }

  protected override async prepareProvider(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    const metrics = PerformanceTurnContext.get(page);
    const measure = <T>(field: string, operation: () => Promise<T>): Promise<T> =>
      metrics ? metrics.measure(field, operation) : operation();
    this.assertNotAuthRedirect(page.url());
    await measure("composerReadyMs", () =>
      this.waitForVisibleComposer(page, 20_000, options.signal),
    );
    await assertGeminiPageAuthenticated(page);
    await dismissGeminiDiscoveryDialogIfVisible(page, options.signal);

    await measure("clipboardSetupMs", () => this.clipboardSalvage.setupHook(page));
    await measure("composerIdleMs", () =>
      this.waitForComposerIdle(page, options.signal),
    );

    if (options.retain === false && options.isNewConversation) {
      await this.capabilityPicker
        .ensureTemporaryChat(page)
        .catch(() => false);
    }

    const target = GeminiModelProvider.getInstance().resolveCapabilityTarget(
      options.modelSlug || GEMINI_DEFAULT_MODEL_SLUG,
      options.reasoning,
      options.profileId,
    );
    if (target.skipCapabilitySelection) {
      metrics?.setCapabilityCacheOutcome("not-applicable");
    } else {
      const profileId = options.profileId?.trim().toLowerCase() || undefined;
      const capabilityResult = await measure("modelSelectionMs", () =>
        this.capabilityPicker.ensureCapabilityDetailed(
          page,
          target,
          {
            readyTimeoutMs: 10_000,
            signal: options.signal,
            ...(options.conversationKey && options.retain !== false
              ? {
                  cacheScope: {
                    conversationKey: options.conversationKey,
                    existingConversationId: options.existingConversationId,
                    launcherReused: options.launcherReused === true,
                    ...(options.forceReloadConversation !== true &&
                    (options.attempt ?? 0) > 0
                      ? { allowInTurnReuse: true }
                      : {}),
                  },
                }
              : {}),
            ...(profileId
              ? {
                  onObservedMenuModels: (entries, hasThinkingSubmenu) => {
                    const normalized = buildGeminiDiscoveredModels(
                      entries,
                      hasThinkingSubmenu,
                    );
                    if (normalized.length === 0) return;
                    try {
                      ModelConfigStore.getInstance().reconcileProfileRuntimeModels(
                        ModelRegistry.getInstance().listProviders(),
                        "gemini",
                        profileId,
                        normalized,
                      );
                    } catch {
                      // Self-healing chỉ best-effort.
                    }
                  },
                }
              : {}),
          },
        ),
      );
      if (!capabilityResult.modelSelected) {
        if (capabilityResult.quotaLimited) {
          throw new Error(
            `[Gemini Web Error] ${capabilityResult.reason || `Limit reached for model '${target.modelLabel || target.modelSlug}'.`}`,
          );
        }
        if (await detectGeminiSignedOutDom(page)) {
          throw new Error(GEMINI_AUTH_REQUIRED_MESSAGE);
        }
        throw new Error(
          `[Gemini] Không thể chuyển sang model '${target.modelLabel || target.modelSlug}' trên cuộc trò chuyện hiện tại: ${capabilityResult.reason || "không tìm thấy hoặc model bị giới hạn trên tài khoản này."}`,
        );
      }
      if (!capabilityResult.thinkingSelected) {
        console.warn(
          `[gemini-worker] Không thể đồng bộ Thinking level '${target.thinkingEffort}' cho model '${target.modelSlug}' (giữ best-effort).`,
        );
      }
    }
    await this.assertNotAtUsageLimit(page);
  }

  protected override async captureResponseBaseline(
    page: Page,
  ): Promise<GeminiResponseBaseline> {
    return await this.domObserver.captureBaseline(page);
  }

  protected override async insertPrompt(
    page: Page,
    promptText: string,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    await this.waitBeforeReusedPromptInsert(page, promptText, options);

    if (options.images && options.images.length > 0) {
      await this.attachments.attachImages(
        page,
        options.images.slice(0, 3),
        options.signal,
      );
    }

    let effectivePromptText = promptText;
    if (options.documents && options.documents.length > 0) {
      try {
        await this.attachments.attachDocuments(
          page,
          options.documents,
          options.signal,
        );
        console.log(
          `[${this.logPrefix}] Đã đính kèm ${options.documents.map((d) => `${d.name}(${d.buffer.length}B)`).join(", ")} vào Gemini.`,
        );
      } catch (error) {
        if (options.signal?.aborted) throw error;
        console.warn(
          `[${this.logPrefix}] Không thể đính kèm tệp lịch sử lên Gemini, chuyển sang prompt rút gọn dự phòng:`,
          error instanceof Error ? error.message : String(error),
        );
        effectivePromptText = options.fallbackPromptWithoutDocuments ?? promptText;
      }
    }

    await insertGeminiPrompt(page, effectivePromptText, {
      logPrefix: this.logPrefix,
      signal: options.signal,
    });
  }

  protected override async submitPrompt(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    try {
      await submitGeminiPrompt(page, {
        logPrefix: this.logPrefix,
        signal: options.signal,
        onBeforeSubmit: () => this.networkTracker.reset(page),
        isNetworkSubmitted: () =>
          this.networkTracker.hasInFlight(page) ||
          this.networkTracker.hasSeenRequest(page),
      });
    } catch (error) {
      if (!options.signal?.aborted) {
        await this.assertNotAtUsageLimit(page);
      }
      throw error;
    }
  }

  protected override shouldDelayFirstObservation(): boolean {
    return true;
  }

  protected override shouldEmitObservationDelta(
    _observation: GeminiResponseObservation,
    options: GeminiBrowserRunOptions,
  ): boolean {
    return options.streamIncremental === true;
  }

  protected override resolveNextPollDelayMs(
    observation: GeminiResponseObservation,
    defaultDelayMs: number,
    options: GeminiBrowserRunOptions,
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
    observation: GeminiResponseObservation,
  ): boolean {
    return !observation.isGenerating && !observation.networkInFlight;
  }

  protected override resolveGeneratingStallTimeoutMs(
    observation: GeminiResponseObservation,
    options?: GeminiBrowserRunOptions,
  ): number | undefined {
    return this.computeTieredGeneratingStallTimeoutMs(observation, options, {
      finishedNetworkMs: GEMINI_STALL_FINISHED_NETWORK_MS,
      noActivityMs: GEMINI_STALL_NO_ACTIVITY_MS,
      activeMs: GEMINI_STALL_ACTIVE_MS,
      deepThinkingMs: GEMINI_STALL_DEEP_THINKING_MS,
      inFlightDeepThinkingMs: GEMINI_STALL_IN_FLIGHT_DEEP_THINKING_MS,
      longPromptThresholdChars: GEMINI_LONG_PROMPT_THRESHOLD_CHARS,
      reasoning: options?.reasoning,
    });
  }

  protected override async captureFinalObservationOnTimeout(
    page: Page,
    baseline: GeminiResponseBaseline,
    lastObservation: GeminiResponseObservation | undefined,
  ): Promise<GeminiResponseObservation | undefined> {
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
    lastObservation: GeminiResponseObservation | undefined,
  ): GeminiResponseObservation | undefined {
    if (lastObservation?.text.trim()) {
      return { ...lastObservation, timedOut: true };
    }
    return undefined;
  }

  protected override async beforeObserveResponse(
    page: Page,
    baseline: GeminiResponseBaseline,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    await dismissGeminiDiscoveryDialogIfVisible(page, options.signal);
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
    baseline: GeminiResponseBaseline,
  ): Promise<GeminiResponseObservation> {
    const state = this.getRuntimeState(page);
    const pending = state.pendingStatus;
    if (!pending) {
      throw new Error("Gemini observeResponse missing captured status");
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
      GeminiResponseBaseline,
      GeminiResponseObservation
    >,
    options: GeminiBrowserRunOptions,
  ): Promise<string> {
    const copied = await this.clipboardSalvage
      .extractCopiedResponse(page, context.baseline)
      .catch(() => null);
    const domMarkdown = context.observation.text.trim();
    const { rawResponse, source } = selectPreferredGeminiResponse(
      copied,
      domMarkdown,
    );
    this.extractionSources.set(page, source);

    const state = this.runtimeStates.get(page);
    console.log(
      `[gemini-worker] [extract] source=${source} len=${rawResponse.length} copiedLen=${copied?.length ?? 0} domLen=${domMarkdown.length} attempts=${state?.attempts ?? 0}`,
    );

    if (!rawResponse) {
      throw new Error(
        "[Gemini] Không nhận được nội dung phản hồi từ Gemini Web.",
      );
    }

    if (options.signal?.aborted) {
      throw new DOMException("Gemini turn aborted", "AbortError");
    }

    this.recordTurnCompletedAt(this.resolveCooldownKeys(options));
    return rawResponse;
  }

  protected override async resolveConversationId(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<string | undefined> {
    const immediateId = parseGeminiConversationId(page.url());
    if (options.retain === false) {
      await this.capabilityPicker.invalidateDocumentCache(page);
      const retainedOrExisting =
        immediateId ||
        this.retainedConversationIds.get(page) ||
        options.existingConversationId;
      this.recordTurnCompletedAt(
        this.resolveCooldownKeys(options, retainedOrExisting),
      );
      return retainedOrExisting;
    }

    const knownId =
      immediateId ||
      this.retainedConversationIds.get(page) ||
      options.existingConversationId;
    const resolved =
      knownId ||
      (await waitForGeminiConversationId(
        page,
        GEMINI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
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
        "[gemini-worker] Gemini did not expose /app/{id} URL yet; keeping launcher tab retained in-session.",
      );
    }
    this.recordTurnCompletedAt(this.resolveCooldownKeys(options, resolved));
    return resolved;
  }

  protected override createResult(
    result: BaseBrowserTurnResult,
    _options?: GeminiBrowserRunOptions,
    page?: Page,
  ): GeminiTurnResult {
    const responseSource = page ? this.extractionSources.get(page) : undefined;
    if (page) {
      this.extractionSources.delete(page);
    }
    return {
      ...result,
      ...(responseSource ? { responseSource } : {}),
    };
  }

  protected override async stopGeneration(page: Page): Promise<boolean> {
    const stopBtn = await this.findVisibleLocator(
      page,
      GEMINI_SELECTORS.stopButton,
    );
    if (!stopBtn) return false;
    return await geminiHumanDriver
      .click(page, stopBtn, {
        timeoutMs: 1_500,
        allowForceFallback: true,
        allowDomClickFallback: false,
      })
      .then(() => true)
      .catch(() => false);
  }

  protected resolveReusedTurnCooldownTargetMs(promptLength: number): number {
    const [minMs, maxMs] =
      promptLength >= GEMINI_REUSED_LONG_PROMPT_CHARS
        ? GEMINI_REUSED_LONG_COOLDOWN_MS
        : GEMINI_REUSED_SHORT_COOLDOWN_MS;
    if (maxMs <= minMs) return minMs;
    return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  }

  private resolveCooldownKeys(
    options: GeminiBrowserRunOptions,
    resolvedConversationId?: string,
  ): string[] {
    const keys: string[] = [];
    for (const candidate of [
      options.conversationKey,
      options.existingConversationId,
      resolvedConversationId,
    ]) {
      const normalized = candidate?.trim();
      if (normalized && !keys.includes(normalized)) {
        keys.push(normalized);
      }
    }
    return keys;
  }

  private recordTurnCompletedAt(
    keys: readonly string[],
    timestamp = Date.now(),
  ): void {
    for (const key of keys) {
      if (this.lastTurnCompletedAt.has(key)) {
        this.lastTurnCompletedAt.delete(key);
      }
      this.lastTurnCompletedAt.set(key, timestamp);
      while (this.lastTurnCompletedAt.size > GEMINI_REUSED_COOLDOWN_MAX_ENTRIES) {
        const oldestKey = this.lastTurnCompletedAt.keys().next().value;
        if (oldestKey === undefined) break;
        this.lastTurnCompletedAt.delete(oldestKey);
      }
    }
  }

  private getLatestTurnCompletedAt(keys: readonly string[]): number | undefined {
    let latest: number | undefined;
    for (const key of keys) {
      const value = this.lastTurnCompletedAt.get(key);
      if (value !== undefined && (latest === undefined || value > latest)) {
        latest = value;
      }
    }
    return latest;
  }

  private async waitBeforeReusedPromptInsert(
    page: Page,
    promptText: string,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    if (
      options.launcherReused !== true ||
      options.forceReloadConversation === true ||
      options.skipReusedCooldown === true
    ) {
      return;
    }
    if (options.signal?.aborted) {
      throw new DOMException("Gemini turn aborted", "AbortError");
    }

    const keys = this.resolveCooldownKeys(options);
    const lastEndedAt = this.getLatestTurnCompletedAt(keys);
    if (lastEndedAt === undefined) {
      return;
    }

    const elapsedMs = Date.now() - lastEndedAt;
    const targetMs = this.resolveReusedTurnCooldownTargetMs(promptText.length);
    const remainingMs = targetMs - elapsedMs;
    if (remainingMs <= 0) {
      return;
    }

    console.log(
      `[${this.logPrefix}] Nghỉ tự nhiên ${remainingMs}ms trước khi chèn prompt (${promptText.length} ký tự) trên tab tái dùng.`,
    );
    await this.waitAbortableTimeout(page, remainingMs, options.signal);
  }

  private async waitAbortableTimeout(
    page: Page,
    durationMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new DOMException("Gemini turn aborted", "AbortError");
    }
    if (durationMs <= 0) return;

    const waitPromise =
      typeof page.waitForTimeout === "function"
        ? page.waitForTimeout(durationMs)
        : new Promise<void>((resolve) => setTimeout(resolve, durationMs));

    if (!signal) {
      await waitPromise;
      return;
    }

    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        waitPromise,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(new DOMException("Gemini turn aborted", "AbortError"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
    if (signal.aborted) {
      throw new DOMException("Gemini turn aborted", "AbortError");
    }
  }

  private getRuntimeState(page: Page): GeminiObserverRuntimeState {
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
    await waitForVisibleGeminiComposer(page, timeoutMs, this.logPrefix, signal);
  }

  private async waitForComposerIdle(
    page: Page,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.ensureComposerIdle(page, {
      isBusy: async () =>
        Boolean(
          await this.findVisibleLocator(page, GEMINI_SELECTORS.stopButton),
        ),
      signal,
      providerLabel: "Gemini",
    });
  }
}
