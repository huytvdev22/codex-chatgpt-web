import type { Page } from "playwright-core";
import type {
  BrowserGenerationNetworkState,
  BrowserObservation,
} from "../web/browser";
import { webHtmlToMarkdown } from "../web/protocol";
import { DUCK_AI_SELECTORS } from "./selectors";

export function parseDuckAiConversationLimitPercent(
  text: string,
): number | undefined {
  const match = /conversation\s+limit:\s*(\d+(?:\.\d+)?)\s*%/i.exec(text);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value < 0 || value > 100) return undefined;
  return value;
}

export function restoreWebResponseOpeningTagFromCodeHeader(
  codeText: string,
  headerOrLangLabel?: string | null,
): string {
  if (!codeText) return codeText;
  const label = (headerOrLangLabel || "").trim();
  if (!/^<webResponse>$/i.test(label)) return codeText;
  if (/<webResponse\b/i.test(codeText)) return codeText;
  if (!/<\/webResponse>|<tool_call\b|<custom_tool_call\b/i.test(codeText)) {
    return codeText;
  }
  return `<webResponse>\n${codeText.trimStart()}`;
}

export function normalizeCopiedDuckAiSnippet(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\\`{4}markdown\b/i.test(trimmed) || /\\<\/?webResponse>/i.test(trimmed)) {
    trimmed = trimmed
      .replace(/\\`/g, "`")
      .replace(/\\(<\/?webResponse>)/gi, "$1");
  }
  const strippedLangAndFence =
    /^(?:markdown|md|xml|text|plaintext|txt)[ \t]*\r?\n\s*`{3,4}[\w+-]*[ \t]*\r?\n(<webResponse\b[\s\S]*<\/webResponse>)[ \t]*\r?\n`{3,4}$/i
      .exec(trimmed)?.[1]
      ?.trim();
  const strippedLangHeader =
    strippedLangAndFence ||
    /^(?:markdown|md|xml|text|plaintext|txt)[ \t]*\r?\n(<webResponse\b[\s\S]*<\/webResponse>)$/i
      .exec(trimmed)?.[1]
      ?.trim() ||
    trimmed;
  if (/^`{4}markdown\b/i.test(strippedLangHeader)) return strippedLangHeader;
  if (/^<webResponse\b/i.test(strippedLangHeader)) {
    return `\`\`\`\`markdown\n${strippedLangHeader}\n\`\`\`\``;
  }
  return strippedLangHeader;
}

export interface DuckAiResponseBaseline {
  responseCount: number;
  initialLatestText: string;
  previousLatestText: string;
  hasSeenGenerating: boolean;
  stableCount: number;
}

export interface DuckAiDomStatus {
  isGenerating: boolean;
  hasNewResponse: boolean;
  hasCopyControl: boolean;
  responseCompleteAnnouncement: boolean;
  rawHtml: string;
  rawText: string;
  singleCodeBlockText: string | null;
  lightweightLength?: number;
  detectedWebError?: string;
}

export interface DuckAiResponseObservation extends BrowserObservation {
  hasCopyControl: boolean;
  timedOut: boolean;
}

export interface DuckAiObserverRuntimeState {
  stableCycles: number;
  attempts: number;
  lastObservedText: string;
  lastHtml: string;
  lastStreamSnapshotAt: number;
  pendingStatus: DuckAiDomStatus | null;
}

const DUCK_AI_DAILY_LIMIT_REGEX =
  /daily\s+(?:usage\s+)?limit\s+reached|reached\s+(?:the|your)\s+daily\s+(?:usage\s+)?limit|daily\s+usage\s+limit/i;

/**
 * Nhận diện thông báo hết hạn mức ngày của Duck.ai (banner `Daily limit reached • Resets in ...`
 * hoặc thẻ inline `Oops... Daily usage limit reached. You can continue this chat after ...`).
 * Chỉ khớp văn bản ngắn không chứa code block hay `<webResponse>` / `<tool_call>`.
 */
export function detectDuckAiDailyLimitError(rawText: string): string {
  const normalized = rawText
    .replace(/\s+/g, " ")
    .replace(/^Oops\.\.\.\s*/i, "")
    .replace(/\s*Learn more\.?$/i, "")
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
  return DUCK_AI_DAILY_LIMIT_REGEX.test(normalized) ? normalized : "";
}

const DUCK_AI_WEB_ERROR_REGEX =
  /rate limit|daily limit|daily usage limit|too many requests|something went wrong|error occurred|try again later|temporarily unavailable|blocked|captcha/i;

/**
 * Quan sát DOM câu trả lời trên Duck.ai (`https://duck.ai/`):
 * - Nhận diện lượt trả lời dựa trên heading `h3` có nội dung `"Duck.ai said"`.
 * - Loại bỏ badge model, nút/panel reasoning (`Show reasoning`) và action bar ở footer.
 * - Phát hiện hoàn tất qua nút Stop, nút `Copy to clipboard`, `[aria-live="polite"]` (`Response complete`) và độ ổn định DOM.
 */
export class DuckAiDomObserver {
  public createRuntimeState(): DuckAiObserverRuntimeState {
    return {
      stableCycles: 0,
      attempts: 0,
      lastObservedText: "",
      lastHtml: "",
      lastStreamSnapshotAt: 0,
      pendingStatus: null,
    };
  }

  public async detectVisibleDailyLimitError(page: Page): Promise<string> {
    const candidate = await page
      .evaluate((selectors) => {
        const isElementVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };

        const cleanText = (raw: string): string =>
          raw
            .replace(/\s+/g, " ")
            .replace(/^Oops\.\.\.\s*/i, "")
            .replace(/\s*Learn more\.?$/i, "")
            .trim();

        let bannerText = "";
        for (const banner of document.querySelectorAll<HTMLElement>(
          `${selectors.usageLimitBanner}, ${selectors.errorBanner}`,
        )) {
          if (!isElementVisible(banner)) continue;
          const text = cleanText(banner.innerText || banner.textContent || "");
          if (
            text &&
            text.length <= 320 &&
            !/<webResponse|<tool_call|```/.test(text) &&
            /daily\s+(?:usage\s+)?limit\s+reached|daily\s+usage\s+limit/i.test(text)
          ) {
            bannerText = text;
            break;
          }
        }

        let inlineDetail = "";
        for (const el of document.querySelectorAll<HTMLElement>(
          "main div, main p, [role=\"alert\"], [role=\"status\"]",
        )) {
          if (!isElementVisible(el)) continue;
          if (el.closest("pre, code")) continue;
          const text = cleanText(el.innerText || el.textContent || "");
          if (
            !text ||
            text.length > 320 ||
            /<webResponse|<tool_call|```/.test(text)
          ) {
            continue;
          }
          if (/daily\s+usage\s+limit\s+reached|you can continue this chat after/i.test(text)) {
            if (!inlineDetail || text.length < inlineDetail.length) {
              inlineDetail = text;
            }
          }
        }

        if (inlineDetail && bannerText) {
          const resetsMatch = /resets\s+in\s+[^•\n]+/i.exec(bannerText);
          if (resetsMatch && !/resets\s+in/i.test(inlineDetail)) {
            return `${inlineDetail} (${resetsMatch[0].trim()})`;
          }
          return inlineDetail;
        }
        return inlineDetail || bannerText;
      }, DUCK_AI_SELECTORS)
      .catch(() => "");

    return detectDuckAiDailyLimitError(candidate || "");
  }

  public async captureBaseline(page: Page): Promise<DuckAiResponseBaseline> {
    const baseline = await page.evaluate(() => {
      const assistantHeadings = Array.from(
        document.querySelectorAll<HTMLElement>("h3"),
      ).filter((el) => (el.textContent || "").trim() === "Duck.ai said");

      const findTurnContainer = (heading: HTMLElement): HTMLElement => {
        let current: HTMLElement | null = heading.parentElement;
        while (current && current !== document.body) {
          const allH3 = Array.from(current.querySelectorAll("h3"));
          const hasUserHeading = allH3.some(
            (h) => (h.textContent || "").trim() === "You said",
          );
          const assistantHeadingCount = allH3.filter(
            (h) => (h.textContent || "").trim() === "Duck.ai said",
          ).length;
          if (!hasUserHeading && assistantHeadingCount === 1) {
            if (current.querySelector('button[aria-label="Copy to clipboard"]')) {
              return current;
            }
            if (
              current.parentElement &&
              !Array.from(current.parentElement.querySelectorAll("h3")).some(
                (h) => (h.textContent || "").trim() === "You said",
              ) &&
              Array.from(current.parentElement.querySelectorAll("h3")).filter(
                (h) => (h.textContent || "").trim() === "Duck.ai said",
              ).length === 1
            ) {
              current = current.parentElement;
              continue;
            }
            return current;
          }
          break;
        }
        return heading.parentElement || heading;
      };

      const latestHeading = assistantHeadings[assistantHeadings.length - 1];
      let initialLatestText = "";
      if (latestHeading) {
        const container = findTurnContainer(latestHeading);
        initialLatestText = (container.textContent || "").trim();
      }

      return {
        responseCount: assistantHeadings.length,
        initialLatestText,
      };
    });

    return {
      ...baseline,
      previousLatestText: baseline.initialLatestText,
      hasSeenGenerating: false,
      stableCount: 0,
    };
  }

  public async captureStatus(
    page: Page,
    baseline: DuckAiResponseBaseline,
    options?: { captureFullWhileGenerating?: boolean },
  ): Promise<DuckAiDomStatus> {
    const captureFullWhileGenerating =
      options?.captureFullWhileGenerating === true;

    return await page.evaluate(
      ({ selectors, baselineCount, baselineLatestText, captureFullWhileGenerating }) => {
        const isElementVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };

        const stopVisible = Array.from(
          document.querySelectorAll(selectors.stopButton),
        ).some(isElementVisible);

        const liveText = Array.from(
          document.querySelectorAll(selectors.liveRegion),
        )
          .map((el) => (el.textContent || "").trim())
          .join(" ");
        const responseCompleteAnnouncement = /response complete/i.test(liveText);

        let detectedWebError = "";
        let inlineLimitDetail = "";
        for (const banner of document.querySelectorAll<HTMLElement>(
          `${selectors.usageLimitBanner}, ${selectors.errorBanner}`,
        )) {
          if (!isElementVisible(banner)) continue;
          const text = (banner.innerText || banner.textContent || "").trim();
          if (
            text &&
            /rate limit|daily limit|daily usage limit|too many requests|something went wrong|error occurred|try again later|temporarily unavailable|blocked|captcha/i.test(
              text,
            )
          ) {
            detectedWebError = text.replace(/\s+/g, " ").slice(0, 300);
            break;
          }
        }

        for (const el of document.querySelectorAll<HTMLElement>(
          "main div, main p",
        )) {
          if (!isElementVisible(el)) continue;
          if (el.closest("pre, code")) continue;
          const text = (el.innerText || el.textContent || "")
            .replace(/\s+/g, " ")
            .replace(/^Oops\.\.\.\s*/i, "")
            .replace(/\s*Learn more\.?$/i, "")
            .trim();
          if (
            text &&
            text.length <= 320 &&
            !/<webResponse|<tool_call|```/.test(text) &&
            /daily\s+usage\s+limit\s+reached|you can continue this chat after/i.test(text)
          ) {
            if (!inlineLimitDetail || text.length < inlineLimitDetail.length) {
              inlineLimitDetail = text;
            }
          }
        }

        if (inlineLimitDetail) {
          const resetsMatch = /resets\s+in\s+[^•\n]+/i.exec(detectedWebError);
          detectedWebError =
            resetsMatch && !/resets\s+in/i.test(inlineLimitDetail)
              ? `${inlineLimitDetail} (${resetsMatch[0].trim()})`
              : inlineLimitDetail;
        }

        const assistantHeadings = Array.from(
          document.querySelectorAll<HTMLElement>("h3"),
        ).filter((el) => (el.textContent || "").trim() === "Duck.ai said");

        const findTurnContainer = (heading: HTMLElement): HTMLElement => {
          let current: HTMLElement | null = heading.parentElement;
          let best = current || heading;
          while (current && current !== document.body && current.tagName !== "MAIN") {
            const allH3 = Array.from(current.querySelectorAll("h3"));
            const hasUserHeading = allH3.some(
              (h) => (h.textContent || "").trim() === "You said",
            );
            const assistantCount = allH3.filter(
              (h) => (h.textContent || "").trim() === "Duck.ai said",
            ).length;
            if (hasUserHeading || assistantCount !== 1) break;
            best = current;
            if (current.querySelector('button[aria-label="Copy to clipboard"]')) {
              break;
            }
            current = current.parentElement;
          }
          return best;
        };

        let latestContainer: HTMLElement | null = null;
        if (assistantHeadings.length > baselineCount) {
          latestContainer = findTurnContainer(
            assistantHeadings[assistantHeadings.length - 1]!,
          );
        } else if (assistantHeadings.length > 0) {
          const candidate = findTurnContainer(
            assistantHeadings[assistantHeadings.length - 1]!,
          );
          const candidateText = (candidate.textContent || "").trim();
          if (candidateText && candidateText !== baselineLatestText) {
            latestContainer = candidate;
          }
        }

        if (!latestContainer) {
          return {
            isGenerating: stopVisible,
            hasNewResponse: false,
            hasCopyControl: false,
            responseCompleteAnnouncement,
            rawHtml: "",
            rawText: "",
            singleCodeBlockText: null,
            lightweightLength: 0,
            detectedWebError,
          };
        }

        const hasCopyControl = Boolean(
          latestContainer.querySelector(selectors.copyButton) ||
            latestContainer.querySelector(selectors.copyCodeButton),
        );

        const isGenerating = stopVisible;
        const lightweightLength = (latestContainer.textContent || "").trim().length;

        if (isGenerating && !captureFullWhileGenerating) {
          return {
            isGenerating: true,
            hasNewResponse: true,
            hasCopyControl,
            responseCompleteAnnouncement,
            rawHtml: "",
            rawText: "",
            singleCodeBlockText: null,
            lightweightLength,
            detectedWebError,
          };
        }

        const clone = latestContainer.cloneNode(true) as HTMLElement;

        // Xóa heading "Duck.ai said" và badge tên model ngay sau heading (vd: "GPT-6 Luna")
        for (const h3 of Array.from(clone.querySelectorAll("h3"))) {
          if ((h3.textContent || "").trim() === "Duck.ai said") {
            const next = h3.nextElementSibling;
            if (
              next &&
              next.tagName !== "P" &&
              next.tagName !== "PRE" &&
              next.tagName !== "UL" &&
              next.tagName !== "OL" &&
              (next.textContent || "").trim().length <= 40 &&
              !next.querySelector("p, pre, code")
            ) {
              next.remove();
            }
            h3.remove();
          }
        }

        // Xóa nút Show reasoning + nội dung panel reasoning nếu đang mở
        for (const btn of Array.from(clone.querySelectorAll("button"))) {
          const label = (
            btn.getAttribute("aria-label") ||
            btn.textContent ||
            ""
          ).trim();
          if (/^(?:show|hide)\s+reasoning\b/i.test(label)) {
            const panelId = btn.getAttribute("aria-controls");
            if (panelId) {
              clone.querySelector(`#${CSS.escape(panelId)}`)?.remove();
            }
            btn.remove();
          }
        }

        // Xóa toàn bộ thanh message actions ("Conversation limit: X%", Export, Copy, Switch model...)
        for (const actionsBar of Array.from(
          clone.querySelectorAll(selectors.messageActions),
        )) {
          actionsBar.remove();
        }
        // Xóa toàn bộ action buttons / thanh footer còn sót
        for (const btn of Array.from(clone.querySelectorAll("button"))) {
          btn.remove();
        }
        for (const hidden of Array.from(
          clone.querySelectorAll('[aria-hidden="true"]'),
        )) {
          hidden.remove();
        }
        // Lưu nhãn ngôn ngữ từ Streamdown code-block-header trước khi xóa header
        // (khi model viết ```<webResponse>, Streamdown tách "<webResponse>" ra header/data-language).
        const headerLangByBlock = new Map<HTMLElement, string>();
        for (const codeHeader of Array.from(
          clone.querySelectorAll<HTMLElement>(
            '[data-streamdown="code-block-header"]',
          ),
        )) {
          const headerLang = (
            codeHeader.getAttribute("data-language") ||
            codeHeader.textContent ||
            ""
          ).trim();
          const parentBlock = codeHeader.closest<HTMLElement>(
            '[data-streamdown="code-block"]',
          );
          if (headerLang && parentBlock && !headerLangByBlock.has(parentBlock)) {
            headerLangByBlock.set(parentBlock, headerLang);
          }
          codeHeader.remove();
        }

        // Streamdown render mỗi dòng code bằng <span class="block"> không có text node \n ở giữa;
        // nối lại bằng \n trước khi đọc textContent hoặc chuyển qua Turndown.
        for (const pre of Array.from(clone.querySelectorAll<HTMLElement>("pre"))) {
          const codeEl = pre.querySelector<HTMLElement>("code");
          if (codeEl) {
            const lineSpans = Array.from(codeEl.children).filter(
              (child): child is HTMLElement =>
                child.tagName === "SPAN" && child.classList.contains("block"),
            );
            const hasNewlineBetweenChildren = Array.from(codeEl.childNodes).some(
              (node) => node.nodeType === 3 && (node.textContent || "").includes("\n"),
            );
            if (lineSpans.length >= 2 && !hasNewlineBetweenChildren) {
              codeEl.textContent = lineSpans
                .map((span) => (span.textContent || "").replace(/\r?\n$/, ""))
                .join("\n");
            }
            const streamdownBlock = pre.closest<HTMLElement>(
              '[data-streamdown="code-block"]',
            );
            const lang = (
              streamdownBlock?.getAttribute("data-language") ||
              (streamdownBlock ? headerLangByBlock.get(streamdownBlock) : "") ||
              ""
            ).trim();
            if (/^<webResponse>$/i.test(lang)) {
              const rawCode = codeEl.textContent || "";
              if (
                !/<webResponse\b/i.test(rawCode) &&
                /<\/webResponse>|<tool_call\b|<custom_tool_call\b/i.test(rawCode)
              ) {
                codeEl.textContent = `<webResponse>\n${rawCode.trimStart()}`;
              }
            }
            const effectiveLang = /^<webResponse>$/i.test(lang)
              ? "markdown"
              : lang;
            if (
              effectiveLang &&
              !/\blanguage-/.test(codeEl.className || "")
            ) {
              codeEl.className = `${codeEl.className || ""} language-${effectiveLang}`.trim();
            }
          }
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
          hasNewResponse: true,
          hasCopyControl,
          responseCompleteAnnouncement,
          rawHtml,
          rawText,
          singleCodeBlockText,
          lightweightLength,
          detectedWebError,
        };
      },
      {
        selectors: DUCK_AI_SELECTORS,
        baselineCount: baseline.responseCount,
        baselineLatestText: baseline.initialLatestText,
        captureFullWhileGenerating,
      },
    );
  }

  public applyStatus(
    state: DuckAiObserverRuntimeState,
    baseline: DuckAiResponseBaseline,
    status: DuckAiDomStatus,
    network?: {
      inFlight: boolean;
      state: BrowserGenerationNetworkState;
    },
  ): DuckAiResponseObservation {
    if (
      status.detectedWebError &&
      DUCK_AI_WEB_ERROR_REGEX.test(status.detectedWebError)
    ) {
      throw new Error(`[Duck.ai Web Error] ${status.detectedWebError}`);
    }

    const networkInFlight = network?.inFlight === true;
    const networkState = network?.state;
    const effectiveGenerating = status.isGenerating || networkInFlight;

    if (effectiveGenerating) {
      baseline.hasSeenGenerating = true;
    }

    let normalizedText = "";
    if (status.singleCodeBlockText) {
      normalizedText = normalizeCopiedDuckAiSnippet(status.singleCodeBlockText);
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
      normalizedText = normalizeCopiedDuckAiSnippet(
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

    const completedWithCopy =
      status.hasNewResponse &&
      !effectiveGenerating &&
      status.hasCopyControl &&
      normalizedText.length > 0 &&
      !hasUnclosedWebEnvelope &&
      (status.responseCompleteAnnouncement || state.stableCycles >= 1);

    const completedByStability =
      status.hasNewResponse &&
      !effectiveGenerating &&
      normalizedText.length > 0 &&
      baseline.stableCount >= (baseline.hasSeenGenerating ? 4 : 8);

    const completedWithCopyDespiteStream =
      status.hasNewResponse &&
      !status.isGenerating &&
      status.hasCopyControl &&
      normalizedText.length > 0 &&
      !hasUnclosedWebEnvelope &&
      (status.responseCompleteAnnouncement
        ? state.stableCycles >= 2
        : state.stableCycles >= 4);

    const observedLen = normalizedText.length || status.lightweightLength || 0;

    return {
      text: normalizedText,
      isGenerating: effectiveGenerating,
      domGenerating: status.isGenerating,
      isCompleted:
        completedWithCopy ||
        completedByStability ||
        completedWithCopyDespiteStream,
      hasNewResponse: status.hasNewResponse,
      observedTextLength: observedLen,
      ...(network !== undefined
        ? { networkInFlight, networkState }
        : {}),
      hasCopyControl: status.hasCopyControl,
      timedOut: false,
      activityKey: [
        status.hasNewResponse ? "new-response" : "no-new-response",
        effectiveGenerating,
        ...(networkState && networkState !== "unknown"
          ? [`net:${networkState}`]
          : []),
        status.hasCopyControl,
        status.responseCompleteAnnouncement,
        observedLen,
      ].join(":"),
    };
  }
}
