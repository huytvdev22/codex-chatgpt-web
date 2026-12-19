import type { Page } from "playwright-core";
import type {
  BrowserGenerationNetworkState,
  BrowserObservation,
} from "../web/browser";
import { webHtmlToMarkdown } from "../web/protocol";
import { GEMINI_SELECTORS } from "./selectors";

export function normalizeCopiedGeminiSnippet(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\\`{4}markdown\b/i.test(trimmed) || /\\<\/?webResponse>/i.test(trimmed)) {
    trimmed = trimmed
      .replace(/\\`/g, "`")
      .replace(/\\(<\/?webResponse>)/gi, "$1");
  }
  const strippedLangHeader =
    /^markdown\r?\n(<webResponse\b[\s\S]*<\/webResponse>)$/i
      .exec(trimmed)?.[1]
      ?.trim() || trimmed;
  if (/^`{4}markdown\b/i.test(strippedLangHeader)) return strippedLangHeader;
  if (/^<webResponse\b/i.test(strippedLangHeader)) {
    return `\`\`\`\`markdown\n${strippedLangHeader}\n\`\`\`\``;
  }
  return strippedLangHeader;
}

export interface GeminiResponseBaseline {
  responseIds: string[];
  responseCount: number;
  initialLatestText: string;
  previousLatestText: string;
  hasSeenGenerating: boolean;
  stableCount: number;
}

export interface GeminiDomStatus {
  isGenerating: boolean;
  isBusy: boolean;
  hasNewResponse: boolean;
  responseId?: string;
  hasCopyControl: boolean;
  rawHtml: string;
  rawText: string;
  singleCodeBlockText: string | null;
  lightweightLength?: number;
  isThinking?: boolean;
  thoughtActivitySignature?: string;
  detectedWebError?: string;
}

export interface GeminiResponseObservation extends BrowserObservation {
  responseId?: string;
  hasCopyControl: boolean;
  observedTextLength?: number;
  isThinking?: boolean;
  timedOut: boolean;
}

export interface GeminiObserverRuntimeState {
  stableCycles: number;
  attempts: number;
  lastObservedText: string;
  lastHtml: string;
  lastStreamSnapshotAt: number;
  pendingStatus: GeminiDomStatus | null;
}

const GEMINI_LIMIT_REACHED_REGEX =
  /\blimit\s+reached\b|\blimit\s+resets\b|you['’]ve\s+reached.*limit|đạt\s+đến\s+giới\s+hạn|đã\s+đạt\s+giới\s+hạn|hết\s+hạn\s+mức/i;

/**
 * Nhận diện thông báo hết hạn mức trên Gemini Web (`Limit reached. Resets at 14:36`,
 * `Limit reached · Resets at 14:36`, `Limit resets 7 Dec, 14:36`...).
 * Chỉ khớp văn bản ngắn không chứa code block hay `<webResponse>` / `<tool_call>`.
 */
export function detectGeminiLimitReachedError(rawText: string): string {
  const normalized = rawText
    .replace(/\s+/g, " ")
    .replace(/\s+(?:See\s+usage|Xem\s+mức\s+sử\s+dụng)\.?$/i, "")
    .trim();
  if (
    !normalized ||
    normalized.length > 400 ||
    normalized.includes("<webResponse") ||
    normalized.includes("<tool_call") ||
    normalized.includes("```")
  ) {
    return "";
  }
  return GEMINI_LIMIT_REACHED_REGEX.test(normalized) ? normalized : "";
}

const GEMINI_WEB_ERROR_REGEX =
  /something went wrong|limit reached|limit resets|you['’]ve reached.*limit|rate limit|too many requests|try again later|network error|session has expired|couldn['’]t generate|unavailable|đã xảy ra lỗi|đạt đến giới hạn|đã đạt giới hạn|hết hạn mức|quá nhiều yêu cầu|thử lại sau|lỗi mạng|phiên đã hết hạn|không thể tạo/i;

/**
 * Quan sát DOM câu trả lời trên Gemini Web (`gemini.google.com`):
 * - Loại bỏ triệt để `thinking-overlay`, `model-thoughts` và `.code-block-decoration` khỏi nội dung.
 * - Dựa vào nút `Stop response` + `aria-busy="true"` trên `.markdown-main-panel` + nút `Copy`/`Redo` ở footer.
 */
export class GeminiDomObserver {
  public createRuntimeState(): GeminiObserverRuntimeState {
    return {
      stableCycles: 0,
      attempts: 0,
      lastObservedText: "",
      lastHtml: "",
      lastStreamSnapshotAt: 0,
      pendingStatus: null,
    };
  }

  public async detectVisibleLimitError(page: Page): Promise<string> {
    const candidate = await page
      .evaluate((selectors) => {
        const isElementVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };

        const hashText = (input: string): string => {
          let hash = 0x811c9dc5;
          for (let i = 0; i < input.length; i += 1) {
            hash ^= input.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
          }
          return (hash >>> 0).toString(16);
        };

        const collectThinkingMetrics = (
          root: ParentNode,
          excludedContainers?: Set<HTMLElement>,
          answerRoot?: HTMLElement | null,
        ): { combinedText: string; hasVisibleNode: boolean } => {
          const seenTexts = new Set<string>();
          const parts: string[] = [];
          let hasVisibleNode = false;
          for (const node of root.querySelectorAll<HTMLElement>(
            selectors.thinkingActivity,
          )) {
            if (excludedContainers) {
              const ownerResponse = node.closest<HTMLElement>(
                selectors.assistantResponse,
              );
              if (ownerResponse && excludedContainers.has(ownerResponse)) {
                continue;
              }
            }
            if (
              answerRoot &&
              answerRoot.contains(node) &&
              !node.matches(selectors.thinkingContainers) &&
              !node.closest(selectors.thinkingContainers)
            ) {
              continue;
            }
            if (isElementVisible(node)) {
              hasVisibleNode = true;
            }
            const normalized = (node.textContent || "")
              .replace(/\s+/g, " ")
              .trim();
            if (normalized && !seenTexts.has(normalized)) {
              seenTexts.add(normalized);
              parts.push(normalized);
            }
          }
          return {
            combinedText: parts.join(" | "),
            hasVisibleNode,
          };
        };

        const readBannerText = (banner: HTMLElement): string => {
          const sr = banner
            .querySelector<HTMLElement>(selectors.usageLimitBannerSrText)
            ?.textContent?.trim();
          if (sr) return sr;
          const visual = banner
            .querySelector<HTMLElement>(selectors.usageLimitBannerText)
            ?.textContent?.trim();
          if (visual) return visual;
          return (banner.innerText || banner.textContent || "").trim();
        };

        const limitPattern =
          /\blimit\s+reached\b|\blimit\s+resets\b|you['’]ve\s+reached.*limit|đạt\s+đến\s+giới\s+hạn|đã\s+đạt\s+giới\s+hạn|hết\s+hạn\s+mức/i;

        for (const banner of document.querySelectorAll<HTMLElement>(
          selectors.usageLimitBanner,
        )) {
          if (!isElementVisible(banner)) continue;
          const text = readBannerText(banner).replace(/\s+/g, " ").trim();
          if (text && limitPattern.test(text)) {
            return text.slice(0, 400);
          }
        }

        for (const banner of document.querySelectorAll<HTMLElement>(
          selectors.errorBanner,
        )) {
          if (banner.closest(selectors.assistantResponse)) continue;
          if (!isElementVisible(banner)) continue;
          const text = (banner.innerText || banner.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
          if (text && limitPattern.test(text)) {
            return text.slice(0, 400);
          }
        }

        return "";
      }, GEMINI_SELECTORS)
      .catch(() => "");

    return detectGeminiLimitReachedError(candidate || "");
  }

  public async captureBaseline(page: Page): Promise<GeminiResponseBaseline> {
    const baseline = await page.evaluate(
      ({ responseSel, thinkingSel }) => {
        const getResponseId = (resp: HTMLElement): string | null =>
          resp.querySelector<HTMLElement>(".markdown-main-panel")?.id ||
          resp
            .querySelector<HTMLElement>("[data-model-response-turn-id]")
            ?.getAttribute("data-model-response-turn-id") ||
          resp.closest<HTMLElement>('[data-testid="latest-turn-exchange"]')?.id ||
          null;
        const getAnswerRoot = (resp: HTMLElement): HTMLElement =>
          resp.querySelector<HTMLElement>("message-content .markdown-main-panel") ||
          resp.querySelector<HTMLElement>("message-content") ||
          resp.querySelector<HTMLElement>("[data-model-response-turn-id]") ||
          resp;

        const responses = Array.from(
          document.querySelectorAll<HTMLElement>(responseSel),
        );
        const responseIds = responses
          .map(getResponseId)
          .filter((value): value is string => Boolean(value));

        const latest = responses[responses.length - 1];
        let initialLatestText = "";
        if (latest) {
          const content = getAnswerRoot(latest);
          const clone = content.cloneNode(true) as HTMLElement;
          for (const noise of clone.querySelectorAll(
            `${thinkingSel}, [data-testid="chat-response-action-bar"]`,
          )) {
            noise.remove();
          }
          initialLatestText = (clone.textContent || "").trim();
        }

        return {
          responseIds,
          responseCount: responses.length,
          initialLatestText,
        };
      },
      {
        responseSel: GEMINI_SELECTORS.assistantResponse,
        thinkingSel: GEMINI_SELECTORS.thinkingContainers,
      },
    );

    return {
      ...baseline,
      previousLatestText: baseline.initialLatestText,
      hasSeenGenerating: false,
      stableCount: 0,
    };
  }

  public async captureStatus(
    page: Page,
    baseline: GeminiResponseBaseline,
    options?: { captureFullWhileGenerating?: boolean },
  ): Promise<GeminiDomStatus> {
    const captureFullWhileGenerating = options?.captureFullWhileGenerating === true;
    return await page.evaluate(
      ({ selectors, baselineIds, baselineCount, baselineLatestText, captureFullWhileGenerating }) => {
        const isElementVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };

        const hashText = (input: string): string => {
          let hash = 0x811c9dc5;
          for (let i = 0; i < input.length; i += 1) {
            hash ^= input.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
          }
          return (hash >>> 0).toString(16);
        };

        const collectThinkingMetrics = (
          root: ParentNode,
          excludedContainers?: Set<HTMLElement>,
          answerRoot?: HTMLElement | null,
        ): { combinedText: string; hasVisibleNode: boolean } => {
          const seenTexts = new Set<string>();
          const parts: string[] = [];
          let hasVisibleNode = false;
          for (const node of root.querySelectorAll<HTMLElement>(
            selectors.thinkingActivity,
          )) {
            if (excludedContainers) {
              const ownerResponse = node.closest<HTMLElement>(
                selectors.assistantResponse,
              );
              if (ownerResponse && excludedContainers.has(ownerResponse)) {
                continue;
              }
            }
            if (
              answerRoot &&
              answerRoot.contains(node) &&
              !node.matches(selectors.thinkingContainers) &&
              !node.closest(selectors.thinkingContainers)
            ) {
              continue;
            }
            if (isElementVisible(node)) {
              hasVisibleNode = true;
            }
            const normalized = (node.textContent || "")
              .replace(/\s+/g, " ")
              .trim();
            if (normalized && !seenTexts.has(normalized)) {
              seenTexts.add(normalized);
              parts.push(normalized);
            }
          }
          return {
            combinedText: parts.join(" | "),
            hasVisibleNode,
          };
        };

        const stopVisible = Array.from(
          document.querySelectorAll(selectors.stopButton),
        ).some(isElementVisible);

        const getResponseId = (resp: HTMLElement): string | undefined =>
          resp.querySelector<HTMLElement>(".markdown-main-panel")?.id ||
          resp
            .querySelector<HTMLElement>("[data-model-response-turn-id]")
            ?.getAttribute("data-model-response-turn-id") ||
          resp.closest<HTMLElement>('[data-testid="latest-turn-exchange"]')?.id ||
          undefined;
        const getAnswerPanel = (resp: HTMLElement): HTMLElement | null =>
          resp.querySelector<HTMLElement>("message-content .markdown-main-panel") ||
          resp.querySelector<HTMLElement>("message-content") ||
          resp.querySelector<HTMLElement>("[data-model-response-turn-id]");

        const knownIds = new Set(baselineIds);
        const responses = Array.from(
          document.querySelectorAll<HTMLElement>(selectors.assistantResponse),
        );
        const newResponses = responses.filter((resp, index) => {
          const respId = getResponseId(resp);
          return respId ? !knownIds.has(respId) : index >= baselineCount;
        });

        let latestResponse = newResponses[newResponses.length - 1];
        if (!latestResponse && responses.length > 0) {
          const latestExisting = responses[responses.length - 1]!;
          const existingContent = getAnswerPanel(latestExisting) || latestExisting;
          const existingText = (existingContent.textContent || "").trim();
          if (existingText && existingText !== baselineLatestText) {
            latestResponse = latestExisting;
          }
        }

        const readUsageBannerText = (banner: HTMLElement): string => {
          const sr = banner
            .querySelector<HTMLElement>(selectors.usageLimitBannerSrText)
            ?.textContent?.trim();
          if (sr) return sr;
          const visual = banner
            .querySelector<HTMLElement>(selectors.usageLimitBannerText)
            ?.textContent?.trim();
          if (visual) return visual;
          return (banner.innerText || banner.textContent || "").trim();
        };

        let detectedWebError = "";
        for (const banner of document.querySelectorAll<HTMLElement>(
          selectors.usageLimitBanner,
        )) {
          if (!isElementVisible(banner)) continue;
          const text = readUsageBannerText(banner).replace(/\s+/g, " ").trim();
          if (
            text &&
            /\blimit\s+reached\b|\blimit\s+resets\b|you['’]ve\s+reached.*limit|đạt\s+đến\s+giới\s+hạn|đã\s+đạt\s+giới\s+hạn|hết\s+hạn\s+mức/i.test(
              text,
            )
          ) {
            detectedWebError = text.slice(0, 300);
            break;
          }
        }

        if (!detectedWebError) {
          for (const banner of document.querySelectorAll<HTMLElement>(
            selectors.errorBanner,
          )) {
            if (banner.closest(selectors.assistantResponse)) continue;
            if (!isElementVisible(banner)) continue;
            const text = (banner.innerText || banner.textContent || "").trim();
            if (
              text &&
              /something went wrong|limit|error|expired|too many|try again|unavailable|đã xảy ra lỗi|giới hạn|quá nhiều|thử lại|hết hạn|không thể tạo/i.test(
                text,
              )
            ) {
              detectedWebError = text.replace(/\s+/g, " ").slice(0, 300);
              break;
            }
          }
        }

        if (!latestResponse) {
          let isThinking = false;
          let thoughtActivitySignature = "";
          if (stopVisible) {
            const knownResponses = new Set(
              responses.filter((resp, index) => {
                const respId = getResponseId(resp);
                return respId ? knownIds.has(respId) : index < baselineCount;
              }),
            );
            const thinking = collectThinkingMetrics(document, knownResponses);
            thoughtActivitySignature = thinking.combinedText
              ? `${thinking.combinedText.length}:${hashText(thinking.combinedText)}`
              : "";
            isThinking =
              thinking.hasVisibleNode || thinking.combinedText.length > 0;
          }
          return {
            isGenerating: stopVisible,
            isBusy: false,
            hasNewResponse: false,
            hasCopyControl: false,
            rawHtml: "",
            rawText: "",
            singleCodeBlockText: null,
            lightweightLength: 0,
            isThinking,
            thoughtActivitySignature,
            detectedWebError,
          };
        }

        const answerPanel = getAnswerPanel(latestResponse);
        const panel = answerPanel || latestResponse;
        const responseId = getResponseId(latestResponse);
        const turnStatus = latestResponse.getAttribute("data-turn-status");
        const isBusy =
          panel.getAttribute("aria-busy") === "true" ||
          (turnStatus !== null && turnStatus !== "settled");
        const isGenerating = stopVisible || isBusy;

        const hasCopyControl = Boolean(
          latestResponse.querySelector(selectors.copyAssistantResponseButton) ||
            latestResponse.querySelector(selectors.redoButton) ||
            latestResponse.querySelector(selectors.copyCodeButton),
        );

        const lightweightLength = answerPanel
          ? (answerPanel.textContent || "").trim().length
          : isGenerating
            ? 0
            : (panel.textContent || "").trim().length;

        const thinking = collectThinkingMetrics(
          latestResponse,
          undefined,
          answerPanel,
        );
        let combinedThinkingText = thinking.combinedText;
        if (isGenerating && lightweightLength === 0 && !combinedThinkingText) {
          combinedThinkingText = (latestResponse.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
        }
        const thoughtActivitySignature = combinedThinkingText
          ? `${combinedThinkingText.length}:${hashText(combinedThinkingText)}`
          : "";
        const isThinking = Boolean(
          isGenerating &&
            (thinking.hasVisibleNode ||
              (lightweightLength === 0 && combinedThinkingText.length > 0)),
        );

        if (isGenerating && !captureFullWhileGenerating) {
          return {
            isGenerating: true,
            isBusy,
            hasNewResponse: true,
            responseId,
            hasCopyControl,
            rawHtml: "",
            rawText: "",
            singleCodeBlockText: null,
            lightweightLength,
            isThinking,
            thoughtActivitySignature,
            detectedWebError,
          };
        }

        const clone = panel.cloneNode(true) as HTMLElement;
        for (const noise of clone.querySelectorAll(
          `${selectors.thinkingContainers}, [data-testid="chat-response-action-bar"], button, [aria-hidden="true"]`,
        )) {
          noise.remove();
        }

        // Chuyển các <code-block> (UI cũ) và div[data-testid="code-block"] (UI mới) thành <pre><code> sạch trước khi qua Turndown
        for (const cb of Array.from(clone.querySelectorAll("code-block"))) {
          const headerSpan = cb.querySelector(".code-block-decoration span");
          const lang = (headerSpan?.textContent || "")
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_+-]/g, "");
          for (const dec of cb.querySelectorAll(selectors.codeBlockDecoration)) {
            dec.remove();
          }
          const pre = cb.querySelector("pre");
          if (pre) {
            const code = pre.querySelector("code");
            if (code && lang && !/\blanguage-/.test(code.className)) {
              code.classList.add(`language-${lang}`);
            }
            cb.replaceWith(pre);
          }
        }
        for (const cb of Array.from(
          clone.querySelectorAll<HTMLElement>('div[data-testid="code-block"]'),
        )) {
          const pre = cb.querySelector("pre");
          if (!pre) continue;
          const headerChildren = Array.from(cb.children).filter(
            (child) => !child.contains(pre),
          );
          const rawHeader = headerChildren
            .map((child) => child.textContent || "")
            .join(" ")
            .trim();
          const lang = rawHeader
            .toLowerCase()
            .replace(/[^a-z0-9_+-]/g, "");
          for (const headerChild of headerChildren) {
            headerChild.remove();
          }
          const code = pre.querySelector("code");
          if (code && lang && !/\blanguage-/.test(code.className)) {
            code.classList.add(`language-${lang}`);
          }
          cb.replaceWith(pre);
        }

        let singleCodeBlockText: string | null = null;
        const preBlocks = Array.from(clone.querySelectorAll<HTMLElement>("pre"));
        if (preBlocks.length === 1) {
          const singlePre = preBlocks[0]!;
          const codeEl = singlePre.querySelector("code") || singlePre;
          const extractedCode = (codeEl.textContent || "").trim();

          const outsideClone = clone.cloneNode(true) as HTMLElement;
          for (const blk of outsideClone.querySelectorAll("pre")) {
            blk.remove();
          }
          const outsideText = (outsideClone.textContent || "").trim();
          if (!outsideText && extractedCode) {
            singleCodeBlockText = extractedCode;
          }
        }

        const rawHtml = clone.innerHTML.trim();
        const rawText = (clone.textContent || "").trim();

        return {
          isGenerating,
          isBusy,
          hasNewResponse: true,
          responseId,
          hasCopyControl,
          rawHtml,
          rawText,
          singleCodeBlockText,
          lightweightLength,
          isThinking,
          thoughtActivitySignature,
          detectedWebError,
        };
      },
      {
        selectors: GEMINI_SELECTORS,
        baselineIds: baseline.responseIds,
        baselineCount: baseline.responseCount,
        baselineLatestText: baseline.initialLatestText,
        captureFullWhileGenerating,
      },
    );
  }

  public applyStatus(
    state: GeminiObserverRuntimeState,
    baseline: GeminiResponseBaseline,
    status: GeminiDomStatus,
    network?: {
      inFlight: boolean;
      state: BrowserGenerationNetworkState;
    },
  ): GeminiResponseObservation {
    if (
      status.detectedWebError &&
      GEMINI_WEB_ERROR_REGEX.test(status.detectedWebError)
    ) {
      throw new Error(`[Gemini Web Error] ${status.detectedWebError}`);
    }

    const networkInFlight = network?.inFlight === true;
    const networkState = network?.state;
    if (status.isGenerating || status.isBusy || networkInFlight) {
      baseline.hasSeenGenerating = true;
    }

    let normalizedText = "";
    if (status.singleCodeBlockText) {
      normalizedText = normalizeCopiedGeminiSnippet(status.singleCodeBlockText);
    } else if (
      status.rawHtml &&
      status.rawHtml === state.lastHtml &&
      state.lastObservedText
    ) {
      normalizedText = state.lastObservedText;
    } else {
      const markdown = status.rawHtml
        ? webHtmlToMarkdown(status.rawHtml).trim()
        : "";
      normalizedText = normalizeCopiedGeminiSnippet(
        markdown || status.rawText.trim(),
      );
    }

    if (normalizedText && normalizedText !== baseline.previousLatestText) {
      baseline.previousLatestText = normalizedText;
      baseline.stableCount = 0;
      state.stableCycles = 0;
    } else if (normalizedText) {
      baseline.stableCount += 1;
      state.stableCycles += 1;
    } else {
      baseline.stableCount = 0;
      state.stableCycles = 0;
    }

    state.lastObservedText = normalizedText;
    state.lastHtml = status.rawHtml;

    const hasUnclosedWebEnvelope =
      normalizedText.includes("<webResponse>") &&
      !normalizedText.includes("</webResponse>");

    const effectiveGenerating =
      status.isGenerating || status.isBusy || networkInFlight;
    const completedWithCopy =
      status.hasNewResponse &&
      !effectiveGenerating &&
      status.hasCopyControl &&
      normalizedText.length > 0 &&
      !hasUnclosedWebEnvelope &&
      state.stableCycles >= 1;

    const completedByStability =
      status.hasNewResponse &&
      !effectiveGenerating &&
      normalizedText.length > 0 &&
      baseline.stableCount >= (baseline.hasSeenGenerating ? 4 : 8);

    const completedWithCopyDespiteStream =
      status.hasNewResponse &&
      !status.isGenerating &&
      !status.isBusy &&
      status.hasCopyControl &&
      normalizedText.length > 0 &&
      !hasUnclosedWebEnvelope &&
      state.stableCycles >= 4;

    const observedLen = normalizedText.length || status.lightweightLength || 0;
    const isThinking = Boolean(effectiveGenerating && status.isThinking);
    const thoughtSignature = status.thoughtActivitySignature || "";

    return {
      text: normalizedText,
      isGenerating: effectiveGenerating,
      domGenerating: status.isGenerating || status.isBusy,
      isCompleted:
        completedWithCopy ||
        completedByStability ||
        completedWithCopyDespiteStream,
      hasNewResponse: status.hasNewResponse,
      ...(network !== undefined
        ? { networkInFlight, networkState }
        : {}),
      responseId: status.responseId,
      hasCopyControl: status.hasCopyControl,
      observedTextLength: observedLen,
      isThinking,
      timedOut: false,
      activityKey: [
        status.responseId ||
          (status.hasNewResponse
            ? "new-response-without-id"
            : "no-new-response"),
        effectiveGenerating,
        ...(networkState && networkState !== "unknown" ? [`net:${networkState}`] : []),
        status.hasCopyControl,
        observedLen,
        ...(thoughtSignature ? [`thought:${thoughtSignature}`] : []),
      ].join(":"),
    };
  }
}
