import type {
  CDPSession,
  Download,
  Locator,
  Page,
  Response as PlaywrightResponse,
} from "playwright-core";
import type {
  ImageAspectRatio,
  ImageTurnResult,
  RawTurnImageInput,
} from "../base";
import { withPageFocusEmulation } from "../web/browser/cdp-focus-emulation";
import type { VerifiedClickState } from "../web/browser/verified-cdp-click";
import type { NormalizedImageAttachment } from "../web/normalization/canonical-types";
import { GeminiAttachments } from "./attachments";
import { GeminiCapabilityPicker } from "./capability-picker";
import { GeminiDomObserver } from "./gemini-dom-observer";
import {
  dismissGeminiDiscoveryDialogIfVisible,
  findVisibleGeminiLocator,
  geminiImageHumanDriver,
  insertGeminiPrompt,
  submitGeminiPrompt,
  waitForGeminiComposerIdle,
  waitForVisibleGeminiComposer,
} from "./composer-input";
import {
  assertGeminiPageAuthenticated,
  buildGeminiConversationUrl,
  GEMINI_HOME_URL,
  GEMINI_ORIGIN,
  isGeminiAuthUrl,
  normalizeGeminiConversationUrl,
  parseGeminiConversationId,
  waitForGeminiConversationId,
} from "./conversation-url";
import {
  GEMINI_DEFAULT_MODEL_SLUG,
  GeminiModelProvider,
} from "./model-provider";
import { GEMINI_SELECTORS, stripGeminiUiIconTokens } from "./selectors";

export interface GeminiImageRunOptions {
  modelSlug?: string;
  profileId?: string;
  reasoning?: string;
  prompt: string;
  aspectRatio?: ImageAspectRatio;
  images?: RawTurnImageInput[];
  outputFormat?: "png" | "jpeg" | "webp";
  existingConversationId?: string;
  conversationUrl?: string;
  signal?: AbortSignal;
  heartbeat?: () => Promise<void>;
  hardTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/**
 * Lỗi chuyên biệt khi Gemini Web từ chối tạo ảnh (policy/safety) hoặc chỉ trả về phản hồi văn bản.
 */
export class GeminiImageRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiImageRefusalError";
  }
}

const OPEN_MENU_OVERLAY_SELECTOR =
  '.cdk-overlay-pane [role="menu"], .cdk-overlay-pane gem-menu, [role="menu"][data-open]';
const CREATE_IMAGE_ITEM_REGEX = /create\s+image|tạo\s+hình\s+ảnh/i;

const GEMINI_WEB_ERROR_REGEX =
  /something went wrong|limit reached|limit resets|you['’]ve reached.*limit|rate limit|too many requests|try again later|network error|session has expired|couldn['’]t generate|unavailable|đạt đến giới hạn|đã đạt giới hạn|hết hạn mức/i;

const GEMINI_IMAGE_REFUSAL_REGEX =
  /cannot\s+(?:generate|create|make)|can['’]t\s+(?:generate|create|make)|unable\s+to\s+(?:generate|create|make)|against\s+(?:my|our)\s+(?:policy|policies|guidelines)|safety\s+(?:policy|guidelines)|không\s+thể\s+(?:tạo|vẽ|sinh)\s+(?:hình|ảnh)|vi\s+phạm\s+chính\s+sách/i;

/**
 * Worker Playwright điều khiển chế độ `Create image` trên Gemini Web (`gemini.google.com`)
 * thông qua tab Launcher độc lập: bật mode `Images`, chọn tỉ lệ khung hình, đính kèm ảnh sửa,
 * gửi prompt, phát hiện lỗi/từ chối và ưu tiên tải ảnh độ phân giải đầy đủ qua nút Download
 * (fallback sang `<canvas>` / `page.request.get`).
 */
export class GeminiImageWorker {
  private readonly logPrefix = "gemini-image-worker";
  private readonly defaultHardTimeoutMs = 5 * 60_000;
  private readonly defaultIdleTimeoutMs = 120_000;
  private readonly defaultHeartbeatIntervalMs = 10_000;
  private readonly fullSizeDownloadTimeoutMs = 15_000;
  private readonly capabilityPicker = new GeminiCapabilityPicker();
  private readonly attachments = new GeminiAttachments();
  private readonly domObserver = new GeminiDomObserver();

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new DOMException("Gemini image turn aborted", "AbortError");
    }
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

  private async findVisibleLocator(
    page: Page,
    selector: string,
  ): Promise<Locator | undefined> {
    return await findVisibleGeminiLocator(page, selector);
  }

  public async executeImageTurn(
    page: Page,
    options: GeminiImageRunOptions,
  ): Promise<ImageTurnResult> {
    this.throwIfAborted(options.signal);
    return await withPageFocusEmulation(page, () =>
      this.runImageTurnInternal(page, options),
    );
  }

  private async runImageTurnInternal(
    page: Page,
    options: GeminiImageRunOptions,
  ): Promise<ImageTurnResult> {
    this.throwIfAborted(options.signal);

    const currentUrl = page.url();
    this.assertNotAuthRedirect(currentUrl);
    const currentConversationId = parseGeminiConversationId(currentUrl);
    const normalizedRequestedUrl = normalizeGeminiConversationUrl(
      options.conversationUrl,
    );
    const requestedConversationId =
      options.existingConversationId ||
      (normalizedRequestedUrl
        ? parseGeminiConversationId(normalizedRequestedUrl)
        : undefined);
    const targetConversationUrl =
      normalizedRequestedUrl ||
      (requestedConversationId
        ? buildGeminiConversationUrl(requestedConversationId)
        : undefined);

    if (targetConversationUrl) {
      const normalizedCurrentUrl = normalizeGeminiConversationUrl(currentUrl);
      if (
        normalizedCurrentUrl !== targetConversationUrl &&
        (!requestedConversationId || currentConversationId !== requestedConversationId)
      ) {
        this.capabilityPicker.clearCache(page);
        await page.goto(targetConversationUrl, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }
    } else if (!currentUrl.startsWith(GEMINI_ORIGIN) || currentConversationId) {
      this.capabilityPicker.clearCache(page);
      await page.goto(GEMINI_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    }
    this.assertNotAuthRedirect(page.url());

    await this.waitForVisibleComposer(page, 20_000, options.signal);
    await assertGeminiPageAuthenticated(page);
    await dismissGeminiDiscoveryDialogIfVisible(
      page,
      options.signal,
      geminiImageHumanDriver,
    );
    await this.waitForComposerIdle(page);

    // Đồng bộ model & thinking effort khớp với phiên Gemini đang chat, KHÔNG bật Temporary Chat
    // để người dùng vẫn giữ lại lịch sử ảnh trên tài khoản Gemini.
    const target = GeminiModelProvider.getInstance().resolveCapabilityTarget(
      options.modelSlug || GEMINI_DEFAULT_MODEL_SLUG,
      options.reasoning,
      options.profileId,
    );
    if (!target.skipCapabilitySelection) {
      const capabilityResult = await this.capabilityPicker
        .ensureCapabilityDetailed(page, target, {
          signal: options.signal,
        })
        .catch((error) => {
          if (options.signal?.aborted) throw error;
          console.warn(
            "[gemini-image-worker] Không thể đồng bộ Mode/Thinking level:",
            error,
          );
          return null;
        });
      if (capabilityResult && !capabilityResult.modelSelected && capabilityResult.quotaLimited) {
        throw new Error(
          `[Gemini Web Error] ${capabilityResult.reason || `Limit reached for model '${target.modelLabel || target.modelSlug}'.`}`,
        );
      }
    }
    await this.assertNotAtUsageLimit(page);

    await this.ensureImageCreationMode(page, options.signal);
    await this.ensureImageFormat(page, options.signal);

    if (options.images && options.images.length > 0) {
      const normalizedImages: NormalizedImageAttachment[] = options.images
        .slice(0, 3)
        .map((image, index) => ({
          ref: `gemini-edit-img-${index}`,
          name: image.name || `image-${index + 1}.png`,
          mimeType: image.mimeType,
          dataUrl: image.dataUrl,
          buffer: image.buffer,
        }));
      await this.attachments.attachImages(
        page,
        normalizedImages,
        options.signal,
        geminiImageHumanDriver,
      );
    }

    const baselineResponseCount = await page
      .locator(GEMINI_SELECTORS.assistantResponse)
      .count()
      .catch(() => 0);

    const promptToSend = this.buildPromptWithAspectRatioHint(
      options.prompt,
      options.aspectRatio,
    );
    await insertGeminiPrompt(page, promptToSend, {
      logPrefix: this.logPrefix,
      signal: options.signal,
      driver: geminiImageHumanDriver,
      postInsertPauseMs: [450, 820],
    });
    try {
      await submitGeminiPrompt(page, {
        logPrefix: this.logPrefix,
        signal: options.signal,
        driver: geminiImageHumanDriver,
      });
    } catch (error) {
      if (!options.signal?.aborted) {
        await this.assertNotAtUsageLimit(page);
      }
      throw error;
    }

    const imageResult = await this.waitForGeneratedImage(
      page,
      baselineResponseCount,
      options,
    );
    const resolvedConversationId =
      requestedConversationId ||
      parseGeminiConversationId(page.url()) ||
      (await waitForGeminiConversationId(page, 6_000, options.signal));
    const resolvedConversationUrl =
      normalizeGeminiConversationUrl(page.url()) ||
      targetConversationUrl ||
      (resolvedConversationId
        ? buildGeminiConversationUrl(resolvedConversationId)
        : undefined);

    return {
      ...imageResult,
      ...(resolvedConversationId ? { conversationId: resolvedConversationId } : {}),
      ...(resolvedConversationUrl ? { conversationUrl: resolvedConversationUrl } : {}),
    };
  }

  private async ensureImageCreationMode(
    page: Page,
    signal?: AbortSignal,
  ): Promise<void> {
    this.throwIfAborted(signal);
    const alreadyActive = await page
      .locator(GEMINI_SELECTORS.deselectImagesChip)
      .first()
      .isVisible()
      .catch(() => false);
    if (alreadyActive) return;

    const uploadBtn = page.locator(GEMINI_SELECTORS.uploadAndToolsButton).first();
    await uploadBtn.waitFor({ state: "visible", timeout: 4_000 }).catch(() => {});
    if (!(await uploadBtn.isVisible().catch(() => false))) {
      throw new Error(
        "[gemini-image-worker] Không tìm thấy nút Upload & tools để bật chế độ tạo ảnh.",
      );
    }

    const createImageItem = page
      .locator(GEMINI_SELECTORS.createImageMenuItem)
      .filter({ hasText: CREATE_IMAGE_ITEM_REGEX })
      .first();

    const canEvaluateMenu = typeof (uploadBtn as { evaluate?: unknown }).evaluate === "function";
    await geminiImageHumanDriver.click(page, uploadBtn, {
      timeoutMs: 3_000,
      signal,
      allowForceFallback: false,
      allowDomClickFallback: false,
      ...(canEvaluateMenu
        ? {
            verifiedCdp: {
              fallbackTimeoutMs: 4_000,
              verifyPlaywright: () =>
                createImageItem.waitFor({ state: "visible", timeout: 2_500 }),
              readState: () =>
                uploadBtn.evaluate(
                  (el, menuSel): VerifiedClickState => {
                    const visible = (node: Element) => {
                      const rect = node.getBoundingClientRect();
                      const style = getComputedStyle(node);
                      return (
                        rect.width > 0 &&
                        rect.height > 0 &&
                        style.display !== "none" &&
                        style.visibility === "visible"
                      );
                    };
                    const menus = Array.from(document.querySelectorAll(menuSel)).filter(visible);
                    if (menus.length > 0) return "satisfied";
                    if (!el.isConnected || !visible(el) || el.closest(':disabled, [aria-disabled="true"], [inert]')) {
                      return "unsafe";
                    }
                    return "ready";
                  },
                  OPEN_MENU_OVERLAY_SELECTOR,
                  { timeout: 1_000 },
                ),
            },
          }
        : {}),
    });
    await geminiImageHumanDriver.pause(page, 300, 520, signal);

    if (!(await createImageItem.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(
        "[gemini-image-worker] Không tìm thấy tùy chọn 'Create image' trong menu Upload & tools.",
      );
    }

    const checked = await createImageItem.getAttribute("aria-checked").catch(() => "");
    if (checked !== "true") {
      const canEvalItem = typeof (createImageItem as { evaluate?: unknown }).evaluate === "function";
      try {
        await geminiImageHumanDriver.click(page, createImageItem, {
          timeoutMs: 3_000,
          signal,
          allowForceFallback: false,
          allowDomClickFallback: false,
          ...(canEvalItem
            ? {
                verifiedCdp: {
                  fallbackTimeoutMs: 4_000,
                  verifyPlaywright: () =>
                    page
                      .locator(GEMINI_SELECTORS.deselectImagesChip)
                      .first()
                      .waitFor({ state: "visible", timeout: 3_000 }),
                  // Bấm Create image đóng menu ngay và detach item khỏi DOM, nên evaluate trên page
                  // để không bị locator.evaluate() đợi 1000ms rồi timeout trên item đã detach.
                  readState: () =>
                    page.evaluate(
                      ({ chipSel, menuSel, itemSel }): VerifiedClickState => {
                        const visible = (node: Element) => {
                          const rect = node.getBoundingClientRect();
                          const style = getComputedStyle(node);
                          return (
                            rect.width > 0 &&
                            rect.height > 0 &&
                            style.display !== "none" &&
                            style.visibility === "visible"
                          );
                        };
                        const chips = Array.from(document.querySelectorAll(chipSel)).filter(visible);
                        if (chips.length > 0) {
                          return "satisfied";
                        }
                        const openMenus = Array.from(document.querySelectorAll(menuSel)).filter(visible);
                        for (const menu of openMenus) {
                          const item = Array.from(menu.querySelectorAll(itemSel)).find(
                            (candidate) =>
                              visible(candidate) &&
                              /create\s+image|tạo\s+hình\s+ảnh/i.test(candidate.textContent || ""),
                          );
                          if (!item) continue;
                          if (item.getAttribute("aria-checked") === "true") {
                            return "satisfied";
                          }
                          if (item.closest(':disabled, [aria-disabled="true"], [inert]')) {
                            return "unsafe";
                          }
                          return "ready";
                        }
                        return "unsafe";
                      },
                      {
                        chipSel: GEMINI_SELECTORS.deselectImagesChip,
                        menuSel: OPEN_MENU_OVERLAY_SELECTOR,
                        itemSel: GEMINI_SELECTORS.createImageMenuItem,
                      },
                    ),
                },
              }
            : {}),
        });
      } catch (error) {
        const chipMountedAfterTimeout = await page
          .locator(GEMINI_SELECTORS.deselectImagesChip)
          .first()
          .isVisible()
          .catch(() => false);
        if (!chipMountedAfterTimeout) {
          throw error;
        }
      }
      await geminiImageHumanDriver.pause(page, 260, 440, signal);
    } else {
      await page.keyboard.press("Escape").catch(() => {});
    }

    await page
      .locator(GEMINI_SELECTORS.deselectImagesChip)
      .first()
      .waitFor({ state: "visible", timeout: 5_000 });
  }

  private async findCompanionChipButton(
    page: Page,
    kind: "aspectRatio" | "format",
  ): Promise<Locator | undefined> {
    const primarySelector =
      kind === "aspectRatio"
        ? GEMINI_SELECTORS.aspectRatioChipButton
        : GEMINI_SELECTORS.formatChipButton;
    const byAria = await this.findVisibleLocator(page, primarySelector);
    if (byAria) return byAria;

    const textMatcher =
      kind === "aspectRatio"
        ? /^(?:aspect\s*ratio|t[iỷ]\s*lệ(?:\s*khung\s*hình)?|1:1|16:9|9:16|4:3|3:4)$/i
        : /^(?:format|định\s*dạng|image|gif)$/i;

    const candidates = page.locator(GEMINI_SELECTORS.companionChipButtons);
    const count = await candidates.count().catch(() => 0);
    for (let index = 0; index < count; index += 1) {
      const btn = candidates.nth(index);
      if (!(await btn.isVisible().catch(() => false))) continue;
      const aria = ((await btn.getAttribute("aria-label").catch(() => "")) || "").trim();
      const rawText = (await btn.innerText().catch(() => "")) || "";
      const text = stripGeminiUiIconTokens(rawText);
      if (
        (kind === "aspectRatio" && /^(?:aspect\s*ratio|t[iỷ]\s*lệ)/i.test(aria)) ||
        (kind === "format" && /^(?:format|định\s*dạng)/i.test(aria)) ||
        textMatcher.test(text)
      ) {
        return btn;
      }
    }
    return undefined;
  }

  private async ensureImageFormat(
    page: Page,
    signal?: AbortSignal,
  ): Promise<void> {
    const formatBtn = await this.findCompanionChipButton(page, "format");
    if (!formatBtn) return;

    const aria = ((await formatBtn.getAttribute("aria-label").catch(() => "")) || "").trim();
    const text = stripGeminiUiIconTokens((await formatBtn.innerText().catch(() => "")) || "");
    if (/^(?:format|định\s*dạng),\s*image$/i.test(aria) || /^image$/i.test(text)) {
      return;
    }
    // Khi mới bật Create image lần đầu, button hiển thị "Format" và Gemini mặc định chọn sẵn Image;
    // chỉ mở menu nếu hiện đang bị chuyển sang GIF để tránh thao tác thừa.
    if (!/gif/i.test(aria) && !/^gif$/i.test(text)) {
      return;
    }

    const imageOption = page
      .locator(GEMINI_SELECTORS.companionMenuRadioItem)
      .filter({ hasText: /^\s*(?:image\s+)?(?:image|hình\s*ảnh)\s*$/i })
      .first();

    const canEvalFormat = typeof (formatBtn as { evaluate?: unknown }).evaluate === "function";
    await geminiImageHumanDriver
      .click(page, formatBtn, {
        timeoutMs: 2_500,
        signal,
        allowForceFallback: false,
        allowDomClickFallback: false,
        ...(canEvalFormat
          ? {
              verifiedCdp: {
                fallbackTimeoutMs: 3_000,
                verifyPlaywright: () =>
                  imageOption.waitFor({ state: "visible", timeout: 2_000 }),
                readState: () =>
                  formatBtn.evaluate(
                    (el, menuSel): VerifiedClickState => {
                      const visible = (node: Element) => {
                        const rect = node.getBoundingClientRect();
                        const style = getComputedStyle(node);
                        return (
                          rect.width > 0 &&
                          rect.height > 0 &&
                          style.display !== "none" &&
                          style.visibility === "visible"
                        );
                      };
                      const menus = Array.from(document.querySelectorAll(menuSel)).filter(visible);
                      if (menus.length > 0) return "satisfied";
                      if (!el.isConnected || !visible(el) || el.closest(':disabled, [aria-disabled="true"], [inert]')) {
                        return "unsafe";
                      }
                      return "ready";
                    },
                    OPEN_MENU_OVERLAY_SELECTOR,
                    { timeout: 1_000 },
                  ),
              },
            }
          : {}),
      })
      .catch(() => {});
    await geminiImageHumanDriver.pause(page, 220, 380, signal);
    if (await imageOption.isVisible().catch(() => false)) {
      await geminiImageHumanDriver
        .click(page, imageOption, {
          timeoutMs: 2_000,
          signal,
          allowForceFallback: false,
          allowDomClickFallback: false,
        })
        .catch(() => {});
      await geminiImageHumanDriver.pause(page, 220, 380, signal);
    } else {
      await page.keyboard.press("Escape").catch(() => {});
    }
  }

  /**
   * Thay vì bấm mở popup chip `Aspect ratio` trên UI (dễ bấm nhầm hoặc kẹt overlay),
   * giữ nguyên mặc định chip và chỉ bổ sung gợi ý tỉ lệ vào prompt khi `aspectRatio`
   * khác `1:1` mà prompt gốc chưa ghi tỉ lệ đó.
   */
  private buildPromptWithAspectRatioHint(
    prompt: string,
    aspectRatio?: ImageAspectRatio,
  ): string {
    const trimmed = prompt.trim();
    if (!aspectRatio || aspectRatio === "1:1") {
      return trimmed;
    }
    const escapedRatio = aspectRatio.replace(":", "\\:");
    const hasExplicitRatio = new RegExp(
      `(?:^|[\\s(,;\\[])${escapedRatio}(?=$|[\\s),.;\\]!?])`,
      "i",
    ).test(trimmed);
    if (hasExplicitRatio) {
      return trimmed;
    }
    return `${trimmed}\n\nPreferred aspect ratio: ${aspectRatio}.`;
  }

  private async waitForGeneratedImage(
    page: Page,
    baselineResponseCount: number,
    options: GeminiImageRunOptions,
  ): Promise<ImageTurnResult> {
    const hardTimeoutMs = options.hardTimeoutMs ?? this.defaultHardTimeoutMs;
    const idleTimeoutMs = options.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
    const deadline = Date.now() + hardTimeoutMs;
    let lastHeartbeatAt = Date.now();
    let lastActivityAt = Date.now();
    let lastActivityKey = "";
    let seenGenerating = false;
    let lastResponseText = "";
    let textOnlyStableCycles = 0;

    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        await this.stopGeneration(page).catch(() => {});
        throw new DOMException("Gemini image turn aborted", "AbortError");
      }

      if (
        options.heartbeat &&
        Date.now() - lastHeartbeatAt >= this.defaultHeartbeatIntervalMs
      ) {
        lastHeartbeatAt = Date.now();
        await options.heartbeat().catch(() => {});
      }

      const snapshot = await page.evaluate(
        ({
          responseSel,
          stopSel,
          errorSel,
          usageLimitBannerSel,
          usageLimitBannerSrSel,
          usageLimitBannerTextSel,
          copyBtnSel,
          redoBtnSel,
          thinkingSel,
          baselineCount,
        }) => {
          const isVisible = (el: Element): boolean => {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== "none" && style.visibility !== "hidden";
          };

          const stopVisible = Array.from(
            document.querySelectorAll(stopSel),
          ).some(isVisible);

          const readUsageBannerText = (banner: HTMLElement): string => {
            const sr = banner
              .querySelector<HTMLElement>(usageLimitBannerSrSel)
              ?.textContent?.trim();
            if (sr) return sr;
            const visual = banner
              .querySelector<HTMLElement>(usageLimitBannerTextSel)
              ?.textContent?.trim();
            if (visual) return visual;
            return (banner.innerText || banner.textContent || "").trim();
          };

          let detectedWebError = "";
          for (const banner of document.querySelectorAll<HTMLElement>(
            usageLimitBannerSel,
          )) {
            if (!isVisible(banner)) continue;
            const txt = readUsageBannerText(banner).replace(/\s+/g, " ").trim();
            if (
              txt &&
              /\blimit\s+reached\b|\blimit\s+resets\b|you['’]ve\s+reached.*limit|đạt\s+đến\s+giới\s+hạn|đã\s+đạt\s+giới\s+hạn|hết\s+hạn\s+mức/i.test(
                txt,
              )
            ) {
              detectedWebError = txt.slice(0, 300);
              break;
            }
          }

          if (!detectedWebError) {
            for (const banner of document.querySelectorAll<HTMLElement>(errorSel)) {
              if (banner.closest(responseSel)) continue;
              if (!isVisible(banner)) continue;
              const txt = (banner.innerText || banner.textContent || "").trim();
              if (
                txt &&
                /something went wrong|limit|error|expired|too many|try again|unavailable|đạt đến giới hạn|đã đạt giới hạn|hết hạn mức/i.test(
                  txt,
                )
              ) {
                detectedWebError = txt.replace(/\s+/g, " ").slice(0, 300);
                break;
              }
            }
          }

          const responses = Array.from(
            document.querySelectorAll<HTMLElement>(responseSel),
          );
          if (responses.length <= baselineCount) {
            return {
              hasNewResponse: false,
              isGenerating: stopVisible,
              detectedWebError,
              hasPendingImage: false,
              hasReadyImage: false,
              imageSrc: "",
              hasCopyControl: false,
              responseText: "",
            };
          }

          const latest = responses[responses.length - 1]!;
          const panel =
            latest.querySelector<HTMLElement>(
              "message-content .markdown-main-panel",
            ) ||
            latest.querySelector<HTMLElement>("message-content") ||
            latest.querySelector<HTMLElement>("[data-model-response-turn-id]") ||
            latest;
          const turnStatus = latest.getAttribute("data-turn-status");
          const isBusy =
            panel.getAttribute("aria-busy") === "true" ||
            (turnStatus !== null && turnStatus !== "settled");
          const isGenerating = stopVisible || isBusy;

          const scopedImages = Array.from(
            latest.querySelectorAll<HTMLImageElement>(
              'generated-image img, single-image img, img.image, [data-testid="image-media-container"] img, [data-stream-block*="ImageGenerationOutput"] img',
            ),
          );
          const fallbackImages =
            scopedImages.length > 0
              ? scopedImages
              : Array.from(latest.querySelectorAll<HTMLImageElement>("img")).filter(
                  (img) =>
                    !img.closest(thinkingSel) &&
                    !img.closest("button") &&
                    ((!img.complete && Boolean(img.src)) ||
                      (img.naturalWidth > 180 && img.naturalHeight > 180)),
                );

          const readyImg = fallbackImages.find(
            (img) =>
              Boolean(img.src) &&
              img.complete &&
              img.naturalWidth > 100 &&
              img.naturalHeight > 100,
          );

          const hasPendingImage =
            !readyImg &&
            (Boolean(
              latest.querySelector(
                'generated-image, single-image, .generated-image-container, [data-test-id*="generated-image" i], [data-testid="image-media-container"], [data-stream-block*="ImageGenerationOutput"]',
              ),
            ) ||
              fallbackImages.some((img) => !img.complete || img.naturalWidth === 0));

          const hasCopyControl = Boolean(
            latest.querySelector(copyBtnSel) ||
              latest.querySelector(redoBtnSel),
          );

          const clone = panel.cloneNode(true) as HTMLElement;
          for (const noise of clone.querySelectorAll(`${thinkingSel}, button`)) {
            noise.remove();
          }
          const responseText = (clone.textContent || "").trim();

          return {
            hasNewResponse: true,
            isGenerating,
            detectedWebError,
            hasPendingImage,
            hasReadyImage: Boolean(readyImg),
            imageSrc: readyImg?.src || "",
            hasCopyControl,
            responseText,
          };
        },
        {
          responseSel: GEMINI_SELECTORS.assistantResponse,
          stopSel: GEMINI_SELECTORS.stopButton,
          errorSel: GEMINI_SELECTORS.errorBanner,
          usageLimitBannerSel: GEMINI_SELECTORS.usageLimitBanner,
          usageLimitBannerSrSel: GEMINI_SELECTORS.usageLimitBannerSrText,
          usageLimitBannerTextSel: GEMINI_SELECTORS.usageLimitBannerText,
          copyBtnSel: GEMINI_SELECTORS.copyAssistantResponseButton,
          redoBtnSel: GEMINI_SELECTORS.redoButton,
          thinkingSel: GEMINI_SELECTORS.thinkingContainers,
          baselineCount: baselineResponseCount,
        },
      );

      if (
        snapshot.detectedWebError &&
        GEMINI_WEB_ERROR_REGEX.test(snapshot.detectedWebError)
      ) {
        throw new Error(`[Gemini Web Error] ${snapshot.detectedWebError}`);
      }

      if (snapshot.isGenerating) {
        seenGenerating = true;
      }

      const activityKey = `${snapshot.hasNewResponse}:${snapshot.isGenerating}:${snapshot.hasPendingImage}:${snapshot.hasReadyImage}:${snapshot.responseText.length}`;
      if (activityKey !== lastActivityKey) {
        lastActivityKey = activityKey;
        lastActivityAt = Date.now();
      }

      if (snapshot.hasReadyImage && !snapshot.isGenerating) {
        lastActivityAt = Date.now();
        const extracted = await this.extractLatestImage(
          page,
          baselineResponseCount,
          snapshot.imageSrc,
          options.signal,
        );
        if (extracted) {
          return {
            ...extracted,
            ...(snapshot.responseText ? { revisedPrompt: snapshot.responseText } : {}),
          };
        }
      }

      if (
        snapshot.hasNewResponse &&
        !snapshot.isGenerating &&
        !snapshot.hasReadyImage &&
        !snapshot.hasPendingImage &&
        snapshot.responseText
      ) {
        if (snapshot.responseText !== lastResponseText) {
          lastResponseText = snapshot.responseText;
          textOnlyStableCycles = 0;
        } else {
          textOnlyStableCycles += 1;
        }

        const looksLikeExplicitRefusal = GEMINI_IMAGE_REFUSAL_REGEX.test(
          snapshot.responseText,
        );
        const refusalThreshold = looksLikeExplicitRefusal
          ? snapshot.hasCopyControl
            ? 2
            : seenGenerating
              ? 4
              : 8
          : 50; // ~15s (50 * 300ms) chờ Gemini mount <generated-image> sau khi stream xong câu text mở đầu

        if (textOnlyStableCycles >= refusalThreshold) {
          throw new GeminiImageRefusalError(
            `Gemini Web không trả về hình ảnh: ${snapshot.responseText.slice(0, 400)}`,
          );
        }
      } else {
        lastResponseText = "";
        textOnlyStableCycles = 0;
      }

      if (Date.now() - lastActivityAt >= idleTimeoutMs) {
        await this.stopGeneration(page).catch(() => {});
        throw new Error(
          `Gemini Web image generation stalled with no progress for ${idleTimeoutMs}ms`,
        );
      }

      await page.waitForTimeout(300);
    }

    throw new Error(
      `Gemini Web image generation timed out after ${hardTimeoutMs}ms`,
    );
  }

  private async extractLatestImage(
    page: Page,
    baselineResponseCount: number,
    imageSrc: string,
    signal?: AbortSignal,
  ): Promise<ImageTurnResult | null> {
    const fullSize = await this.downloadFullSizeImageViaButton(
      page,
      baselineResponseCount,
      signal,
    );
    if (fullSize) {
      return fullSize;
    }
    this.throwIfAborted(signal);
    return await this.extractLatestImageAsPng(
      page,
      baselineResponseCount,
      imageSrc,
    );
  }

  private isFullSizeGeneratedImageResponse(resp: PlaywrightResponse): boolean {
    if (resp.status() !== 200) return false;
    const headers = resp.headers();
    const contentType = (headers["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("image/")) return false;
    const contentDisposition = (headers["content-disposition"] || "").toLowerCase();
    const url = resp.url();
    return (
      contentDisposition.includes("attachment") ||
      /\/(?:rd-gg|rd-gg-dl|gg-dl)\/|upsampled_img/i.test(url)
    );
  }

  private async setCdpDownloadBehavior(
    cdp: CDPSession | null,
    behavior: "deny" | "default",
    browserContextId?: string,
  ): Promise<void> {
    if (!cdp) return;
    const params = browserContextId
      ? { behavior, browserContextId }
      : { behavior };
    try {
      await cdp.send("Browser.setDownloadBehavior", params);
    } catch {
      if (browserContextId) {
        await cdp.send("Browser.setDownloadBehavior", { behavior }).catch(() => {});
      }
    }
  }

  private async downloadFullSizeImageViaButton(
    page: Page,
    baselineResponseCount: number,
    signal?: AbortSignal,
  ): Promise<ImageTurnResult | null> {
    this.throwIfAborted(signal);
    if (typeof page.waitForResponse !== "function") {
      return null;
    }

    const responses = page.locator(GEMINI_SELECTORS.assistantResponse);
    const responseCount = await responses.count().catch(() => 0);
    if (responseCount <= baselineResponseCount) {
      return null;
    }
    const latestResponse = responses.nth(responseCount - 1);
    const downloadBtn = latestResponse
      .locator(GEMINI_SELECTORS.generatedImageDownloadButton)
      .first();

    let btnVisible = await downloadBtn.isVisible().catch(() => false);
    if (!btnVisible) {
      const previewImg = latestResponse
        .locator("generated-image img, single-image img, img.image")
        .first();
      if (typeof previewImg.hover === "function") {
        await previewImg.hover({ force: true, timeout: 1_200 }).catch(() => {});
        await page.waitForTimeout(220);
        btnVisible = await downloadBtn.isVisible().catch(() => false);
      }
    }
    if (!btnVisible) {
      return null;
    }

    let cdp: CDPSession | null = null;
    let browserContextId: string | undefined;
    let downloadDenied = false;

    const onDownload = (download: Download) => {
      void download.cancel().catch(() => {});
    };

    try {
      if (typeof page.context === "function") {
        const ctx = page.context();
        if (ctx && typeof ctx.newCDPSession === "function") {
          cdp = await ctx.newCDPSession(page).catch(() => null);
          if (cdp) {
            const targetInfo = await cdp
              .send("Target.getTargetInfo")
              .catch(() => null);
            const rawCtxId = (
              targetInfo as { targetInfo?: { browserContextId?: unknown } } | null
            )?.targetInfo?.browserContextId;
            if (typeof rawCtxId === "string" && rawCtxId.trim()) {
              browserContextId = rawCtxId.trim();
            }
            await this.setCdpDownloadBehavior(cdp, "deny", browserContextId);
            downloadDenied = true;
          }
        }
      }

      if (typeof page.on === "function") {
        page.on("download", onDownload);
      }

      const responsePromise = page
        .waitForResponse(
          (resp) => this.isFullSizeGeneratedImageResponse(resp),
          { timeout: this.fullSizeDownloadTimeoutMs },
        )
        .catch(() => null);

      await geminiImageHumanDriver.click(page, downloadBtn, {
        timeoutMs: 4_000,
        signal,
        allowForceFallback: true,
        allowDomClickFallback: true,
      });

      let abortRejectTimer: (() => void) | undefined;
      const resp = await (signal
        ? Promise.race([
            responsePromise,
            new Promise<null>((resolve) => {
              if (signal.aborted) {
                resolve(null);
                return;
              }
              const onAbort = () => resolve(null);
              signal.addEventListener("abort", onAbort, { once: true });
              abortRejectTimer = () => signal.removeEventListener("abort", onAbort);
            }),
          ])
        : responsePromise);
      abortRejectTimer?.();
      this.throwIfAborted(signal);

      if (!resp) {
        console.warn(
          "[gemini-image-worker] Không bắt được response ảnh full-size từ nút Download, lùi về fallback <canvas>.",
        );
        return null;
      }

      const body = await resp.body().catch(() => null);
      if (!body || body.length === 0) {
        console.warn(
          "[gemini-image-worker] Response ảnh full-size rỗng, lùi về fallback <canvas>.",
        );
        return null;
      }

      const mimeType =
        resp.headers()["content-type"]?.split(";")[0]?.trim() || "image/png";
      return {
        imageBase64: body.toString("base64"),
        mimeType,
      };
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
      console.warn(
        `[gemini-image-worker] Tải ảnh full-size qua nút Download thất bại, lùi về fallback <canvas>: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    } finally {
      if (typeof page.off === "function") {
        page.off("download", onDownload);
      }
      if (downloadDenied) {
        await this.setCdpDownloadBehavior(cdp, "default", browserContextId);
      }
      if (cdp) {
        await cdp.detach().catch(() => {});
      }
    }
  }

  private async extractLatestImageAsPng(
    page: Page,
    baselineResponseCount: number,
    imageSrc: string,
  ): Promise<ImageTurnResult | null> {
    const canvasDataUrl = await page
      .evaluate(
        ({ responseSel, baselineCount }) => {
          const responses = Array.from(
            document.querySelectorAll<HTMLElement>(responseSel),
          );
          if (responses.length <= baselineCount) return null;
          const latest = responses[responses.length - 1]!;
          const scopedImages = Array.from(
            latest.querySelectorAll<HTMLImageElement>(
              'generated-image img, single-image img, img.image, [data-testid="image-media-container"] img, [data-stream-block*="ImageGenerationOutput"] img',
            ),
          );
          const candidateImages =
            scopedImages.length > 0
              ? scopedImages
              : Array.from(latest.querySelectorAll<HTMLImageElement>("img")).filter(
                  (img) =>
                    !img.closest("thinking-overlay, model-thoughts, .thoughts-container") &&
                    !img.closest("button") &&
                    img.naturalWidth > 180 &&
                    img.naturalHeight > 180,
                );
          const readyImg = candidateImages.find(
            (img) =>
              Boolean(img.src) &&
              img.complete &&
              img.naturalWidth > 100 &&
              img.naturalHeight > 100,
          );
          if (!readyImg) return null;
          try {
            const canvas = document.createElement("canvas");
            canvas.width = readyImg.naturalWidth;
            canvas.height = readyImg.naturalHeight;
            const ctx = canvas.getContext("2d");
            if (!ctx) return null;
            ctx.drawImage(readyImg, 0, 0);
            const dataUrl = canvas.toDataURL("image/png");
            return dataUrl.startsWith("data:image/png;base64,") ? dataUrl : null;
          } catch {
            return null;
          }
        },
        {
          responseSel: GEMINI_SELECTORS.assistantResponse,
          baselineCount: baselineResponseCount,
        },
      )
      .catch(() => null);

    if (canvasDataUrl) {
      const base64 = canvasDataUrl.slice("data:image/png;base64,".length);
      if (base64.length > 0) {
        return {
          imageBase64: base64,
          mimeType: "image/png",
        };
      }
    }

    if (imageSrc && /^https?:\/\//i.test(imageSrc)) {
      const candidateUrls = /\/gg-dl\/.*=s\d+-rw$/i.test(imageSrc)
        ? [imageSrc.replace(/=s\d+-rw$/i, "=s0"), imageSrc]
        : [imageSrc];
      for (const targetUrl of candidateUrls) {
        if (typeof page.request?.get === "function") {
          const response = await page.request.get(targetUrl).catch(() => null);
          if (response && response.ok()) {
            const body = await response.body();
            const contentType =
              response.headers()["content-type"]?.split(";")[0]?.trim() ||
              "image/png";
            if (body.length > 0 && contentType.startsWith("image/")) {
              return {
                imageBase64: body.toString("base64"),
                mimeType: contentType,
              };
            }
          }
        }
        const cdpImage = await this.fetchImageWithCdpCookies(page, targetUrl);
        if (cdpImage) {
          return cdpImage;
        }
      }
    }

    return null;
  }

  private async fetchImageWithCdpCookies(
    page: Page,
    targetUrl: string,
  ): Promise<ImageTurnResult | null> {
    if (typeof page.context !== "function") return null;
    const ctx = page.context();
    if (!ctx || typeof ctx.newCDPSession !== "function") return null;

    let cdp: CDPSession | null = null;
    try {
      cdp = await ctx.newCDPSession(page).catch(() => null);
      if (!cdp) return null;
      const cookiePayload = (await cdp
        .send("Network.getCookies", { urls: [targetUrl] })
        .catch(() => null)) as { cookies?: Array<{ name: string; value: string }> } | null;
      const cookies = cookiePayload?.cookies ?? [];
      if (cookies.length === 0) return null;

      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      const res = await fetch(targetUrl, {
        headers: { Cookie: cookieHeader },
      }).catch(() => null);
      if (!res || !res.ok) return null;

      const mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
      if (!mimeType.startsWith("image/")) return null;

      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.length === 0) return null;

      return {
        imageBase64: buffer.toString("base64"),
        mimeType,
      };
    } catch {
      return null;
    } finally {
      if (cdp) {
        await cdp.detach().catch(() => {});
      }
    }
  }

  private async stopGeneration(page: Page): Promise<boolean> {
    const stopBtn = await this.findVisibleLocator(
      page,
      GEMINI_SELECTORS.stopButton,
    );
    if (!stopBtn) return false;
    return await stopBtn
      .click({ timeout: 1_500 })
      .then(() => true)
      .catch(() => false);
  }

  private async waitForVisibleComposer(
    page: Page,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await waitForVisibleGeminiComposer(page, timeoutMs, this.logPrefix, signal);
  }

  private async waitForComposerIdle(page: Page): Promise<void> {
    await waitForGeminiComposerIdle(page);
  }
}
