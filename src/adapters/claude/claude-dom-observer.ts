import type { Page } from "playwright-core";
import type {
  BrowserGenerationNetworkState,
  BrowserObservation,
} from "../web/browser";
import { webHtmlToMarkdown } from "../web/protocol";
import { isClaudeAuthUrl } from "./conversation-url";
import { CLAUDE_SELECTORS } from "./selectors";

export function normalizeCopiedClaudeSnippet(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\\`{4}markdown\b/i.test(trimmed) || /\\<\/?webResponse>/i.test(trimmed)) {
    trimmed = trimmed
      .replace(/\\`/g, "`")
      .replace(/\\(<\/?webResponse>)/gi, "$1");
  }
  const strippedLangHeader =
    /^markdown\r?\n(<webResponse\b[\s\S]*<\/webResponse>)$/i.exec(trimmed)?.[1]?.trim() ||
    trimmed;
  if (/^`{4}markdown\b/i.test(strippedLangHeader)) return strippedLangHeader;
  if (/^<webResponse\b/i.test(strippedLangHeader)) {
    return `\`\`\`\`markdown\n${strippedLangHeader}\n\`\`\`\``;
  }
  return strippedLangHeader;
}

export interface ClaudeResponseBaseline {
  assistantCount: number;
  userCount: number;
  initialLatestText: string;
  previousLatestText: string;
  hasSeenGenerating: boolean;
  stableCount: number;
}

export interface ClaudeDomStatus {
  url: string;
  isGenerating: boolean;
  isStreamingAttr: boolean;
  hasNewResponse: boolean;
  turnStatusText: string;
  hasCopyControl: boolean;
  rawHtml: string;
  rawText: string;
  singleCodeBlockText: string | null;
  lightweightLength: number;
  detectedWebError: string;
  hasCloudflareChallenge: boolean;
}

export interface ClaudeResponseObservation extends BrowserObservation {
  hasCopyControl: boolean;
  networkInFlight: boolean;
  timedOut: boolean;
}

export interface ClaudeObserverRuntimeState {
  stableCycles: number;
  attempts: number;
  lastObservedText: string;
  lastHtml: string;
  lastStreamSnapshotAt: number;
  pendingStatus: ClaudeDomStatus | null;
}

const CLAUDE_USAGE_LIMIT_REGEX =
  /usage limit|reached your (?:[\w-]+\s+){0,3}limit|hit your (?:[\w-]+\s+){0,3}limit|message limit|limit resets|limit reached|out of (?:free )?messages|too many requests|rate limit|hết lượt|đạt giới hạn|giới hạn (?:sử dụng|tin nhắn)|hết tin nhắn/i;

const CLAUDE_SAFEGUARD_PAUSED_REGEX =
  /(?:safeguards?\s+flagged(?:\s+this\s+message)?|reasoning_extraction|edit and retry with\b)/i;

const CLAUDE_WEB_ERROR_REGEX =
  /usage limit|reached your (?:[\w-]+\s+){0,3}limit|hit your (?:[\w-]+\s+){0,3}limit|message limit|limit resets|limit reached|out of (?:free )?messages|too many requests|rate limit|overloaded|try again later|something went wrong|session has expired|unable to|error generating|safeguards?\s+flagged|reasoning_extraction|edit and retry with|hết lượt|đạt giới hạn|giới hạn (?:sử dụng|tin nhắn)|hết tin nhắn/i;

/**
 * Chuẩn hóa và kiểm tra thông báo hộp `Paused` do safeguard của Claude Web
 * (ví dụ `Sonnet 5.5's safeguards flagged this message... Details: [reasoning_extraction]`).
 */
export function detectClaudeSafeguardPausedError(rawText: string): string {
  const normalized = (rawText || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!normalized) return "";
  if (
    CLAUDE_SAFEGUARD_PAUSED_REGEX.test(normalized) ||
    (/\bpaused\b/i.test(normalized) && /details:\s*\[/i.test(normalized))
  ) {
    return normalized;
  }
  return "";
}

/**
 * Chuẩn hóa và kiểm tra thông báo dính limit của Claude Web (bao gồm banner
 * `You are out of free messages until 4:00 PM` / `[data-composer-send-blocked]`).
 */
export function detectClaudeUsageLimitError(
  rawText: string,
  options?: { forceUsageLimit?: boolean },
): string {
  const normalized = (rawText || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (options?.forceUsageLimit) {
    if (!normalized) return "Claude composer send blocked (usage limit)";
    return CLAUDE_USAGE_LIMIT_REGEX.test(normalized)
      ? normalized
      : `${normalized} (usage limit)`;
  }
  if (!normalized) return "";
  return CLAUDE_USAGE_LIMIT_REGEX.test(normalized) ? normalized : "";
}

/**
 * Quan sát DOM câu trả lời trên Claude Web (`claude.ai`):
 * - Dựa vào `[data-testid="assistant-message"]` và thuộc tính `data-is-streaming`.
 * - Đưa `[data-testid="TurnStatus"]` vào `activityKey` để tránh idle timeout khi Claude đang suy nghĩ,
 *   nhưng loại bỏ sạch khỏi DOM trước khi chuyển HTML sang Markdown.
 */
export class ClaudeDomObserver {
  public createRuntimeState(): ClaudeObserverRuntimeState {
    return {
      stableCycles: 0,
      attempts: 0,
      lastObservedText: "",
      lastHtml: "",
      lastStreamSnapshotAt: 0,
      pendingStatus: null,
    };
  }

  /**
   * Kiểm tra sớm banner dính hạn mức đang hiển thị trên trang Claude.ai
   * (ví dụ `[data-cds="Banner"]` chứa `[data-composer-send-blocked]` / `from=ratelimit` /
   * `You are out of free messages until ...`) để dừng trước khi submit và kích hoạt failover.
   */
  public async detectVisibleLimitError(page: Page): Promise<string> {
    if (typeof page.evaluate !== "function") return "";
    const found = await page
      .evaluate((selectors) => {
        const isElementVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };
        const readText = (el: Element): string => {
          const htmlEl = el as HTMLElement;
          const raw =
            typeof htmlEl.innerText === "string" && htmlEl.innerText.trim()
              ? htmlEl.innerText
              : el.textContent || "";
          return raw.replace(/\s+/g, " ").trim().slice(0, 300);
        };

        for (const el of document.querySelectorAll<HTMLElement>(selectors.usageLimitBanner)) {
          if (el.closest(selectors.assistantMessage)) continue;
          if (!isElementVisible(el)) continue;
          const container =
            el.closest('[data-cds="Banner"], [data-composer-send-blocked], [role="alert"]') ?? el;
          const target = isElementVisible(container) ? container : el;
          return { text: readText(target) || readText(el), isHardLimit: true as const };
        }

        const noticeTexts: string[] = [];
        for (const notice of document.querySelectorAll<HTMLElement>(selectors.notices)) {
          if (notice.closest(selectors.assistantMessage)) continue;
          if (!isElementVisible(notice)) continue;
          const text = readText(notice);
          if (text) {
            noticeTexts.push(text);
          }
        }

        for (const dialog of document.querySelectorAll<HTMLElement>(selectors.blockingDialog)) {
          if (!isElementVisible(dialog)) continue;
          const text = readText(dialog);
          if (text) {
            noticeTexts.push(text);
          }
        }

        return noticeTexts.length > 0 ? { noticeTexts, isHardLimit: false as const } : null;
      }, CLAUDE_SELECTORS)
      .catch(() => null);

    if (!found) return "";
    if ("text" in found && found.isHardLimit) {
      return detectClaudeUsageLimitError(found.text, {
        forceUsageLimit: true,
      });
    }
    if ("noticeTexts" in found) {
      for (const text of found.noticeTexts) {
        const matched = detectClaudeUsageLimitError(text);
        if (matched) return matched;
      }
    }
    return "";
  }

  /**
   * Kiểm tra sớm hộp `Paused` / `safeguards flagged` / `[reasoning_extraction]`
   * đang hiển thị thay thế ô nhập liệu trên Claude.ai.
   */
  public async detectVisibleSafeguardError(page: Page): Promise<string> {
    if (typeof page.evaluate !== "function") return "";
    const found = await page
      .evaluate((selectors) => {
        const isElementVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };
        const readText = (el: Element): string => {
          const htmlEl = el as HTMLElement;
          const raw =
            typeof htmlEl.innerText === "string" && htmlEl.innerText.trim()
              ? htmlEl.innerText
              : el.textContent || "";
          return raw.replace(/\s+/g, " ").trim();
        };
        const isIgnoredRegion = (el: Element): boolean =>
          Boolean(
            el.closest(
              `${selectors.assistantMessage}, ${selectors.userMessage}, nav, aside, script, style`,
            ),
          );
        const matchesSafeguard = (text: string): boolean =>
          /safeguards?\s+flagged/i.test(text) ||
          /\breasoning_extraction\b/i.test(text) ||
          (/\bpaused\b/i.test(text) &&
            (/details:\s*\[/i.test(text) || /edit and retry/i.test(text)));

        for (const notice of document.querySelectorAll<HTMLElement>(selectors.notices)) {
          if (isIgnoredRegion(notice)) continue;
          if (!isElementVisible(notice)) continue;
          const text = readText(notice);
          if (text && matchesSafeguard(text)) {
            return text.slice(0, 300);
          }
        }

        if (typeof document.createTreeWalker === "function" && document.body) {
          const walker = document.createTreeWalker(
            document.body,
            NodeFilter.SHOW_TEXT,
          );
          let node: Node | null;
          while ((node = walker.nextNode())) {
            const raw = (node.textContent || "").trim();
            if (
              !raw ||
              !/safeguards?\s+flagged|reasoning_extraction|edit and retry with/i.test(
                raw,
              )
            ) {
              continue;
            }
            const parent = node.parentElement;
            if (!parent || isIgnoredRegion(parent) || !isElementVisible(parent)) {
              continue;
            }
            let container: HTMLElement = parent;
            let cursor: HTMLElement | null = parent.parentElement;
            for (let depth = 0; depth < 4 && cursor; depth += 1) {
              if (
                isIgnoredRegion(cursor) ||
                cursor.querySelector(
                  `${selectors.assistantMessage}, ${selectors.userMessage}`,
                )
              ) {
                break;
              }
              const candidateText = readText(cursor);
              if (candidateText.length > 600) break;
              container = cursor;
              cursor = cursor.parentElement;
            }
            const containerText = readText(container);
            if (containerText && matchesSafeguard(containerText)) {
              return containerText.slice(0, 300);
            }
          }
        }

        return "";
      }, CLAUDE_SELECTORS)
      .catch(() => "");

    return detectClaudeSafeguardPausedError(found || "");
  }

  public async captureBaseline(page: Page): Promise<ClaudeResponseBaseline> {
    const baseline = await page.evaluate(
      ({ assistantSelector, userSelector }) => {
        const assistants = Array.from(
          document.querySelectorAll<HTMLElement>(assistantSelector),
        );
        const users = Array.from(
          document.querySelectorAll<HTMLElement>(userSelector),
        );
        const latestMessage = assistants[assistants.length - 1];
        return {
          assistantCount: assistants.length,
          userCount: users.length,
          initialLatestText: (latestMessage?.textContent || "").trim(),
        };
      },
      {
        assistantSelector: CLAUDE_SELECTORS.assistantMessage,
        userSelector: CLAUDE_SELECTORS.userMessage,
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
    baseline: ClaudeResponseBaseline,
    options?: { captureFullWhileGenerating?: boolean },
  ): Promise<ClaudeDomStatus> {
    const captureFullWhileGenerating = options?.captureFullWhileGenerating === true;
    return await page.evaluate(
      ({ selectors, baselineCount, baselineLatestText, captureFullWhileGenerating }) => {
        const isElementVisible = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };

        const titleLower = (document.title || "").toLowerCase();
        const hasCloudflareChallenge =
          titleLower.includes("just a moment") ||
          Boolean(document.querySelector(selectors.cloudflareChallenge));

        const hasStopButton = Array.from(
          document.querySelectorAll(selectors.stopButton),
        ).some(isElementVisible);

        const messages = Array.from(
          document.querySelectorAll<HTMLElement>(selectors.assistantMessage),
        );
        let latestMessage =
          messages.length > baselineCount
            ? messages[messages.length - 1]
            : undefined;
        if (!latestMessage && messages.length > 0) {
          const candidate = messages[messages.length - 1];
          const text = (candidate?.textContent || "").trim();
          if (text && text !== baselineLatestText) {
            latestMessage = candidate;
          }
        }

        let detectedWebError = "";
        for (const limitEl of document.querySelectorAll<HTMLElement>(selectors.usageLimitBanner)) {
          if (limitEl.closest(selectors.assistantMessage)) continue;
          if (!isElementVisible(limitEl)) continue;
          const container =
            limitEl.closest('[data-cds="Banner"], [data-composer-send-blocked], [role="alert"]') ??
            limitEl;
          const target = isElementVisible(container) ? container : limitEl;
          const rawText = (
            (target as HTMLElement).innerText ||
            target.textContent ||
            limitEl.innerText ||
            limitEl.textContent ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 300);
          detectedWebError = rawText
            ? /limit|out of (?:free )?messages|hết lượt|hết tin nhắn|giới hạn/i.test(rawText)
              ? rawText
              : `${rawText} (usage limit)`
            : "Claude composer send blocked (usage limit)";
          break;
        }
        if (!detectedWebError) {
          for (const notice of document.querySelectorAll<HTMLElement>(selectors.notices)) {
            if (
              notice.closest(
                `${selectors.assistantMessage}, ${selectors.userMessage}, nav, aside`,
              )
            ) {
              continue;
            }
            if (!isElementVisible(notice)) continue;
            const text = (notice.innerText || notice.textContent || "").trim();
            if (
              text &&
              /limit|resets|out of (?:free )?messages|too many|overloaded|try again|something went wrong|expired|error|safeguards?\s+flagged|reasoning_extraction|edit and retry with|hết lượt|đạt giới hạn|giới hạn|hết tin nhắn/i.test(
                text,
              )
            ) {
              detectedWebError = text.replace(/\s+/g, " ").slice(0, 300);
              break;
            }
          }
        }
        if (
          !detectedWebError &&
          typeof document.createTreeWalker === "function" &&
          document.body
        ) {
          const isIgnoredSafeguardRegion = (el: Element): boolean =>
            Boolean(
              el.closest(
                `${selectors.assistantMessage}, ${selectors.userMessage}, nav, aside, script, style`,
              ),
            );
          const readCleanText = (el: Element): string =>
            ((el as HTMLElement).innerText || el.textContent || "")
              .replace(/\s+/g, " ")
              .trim();
          const walker = document.createTreeWalker(
            document.body,
            NodeFilter.SHOW_TEXT,
          );
          let textNode: Node | null;
          while ((textNode = walker.nextNode())) {
            const raw = (textNode.textContent || "").trim();
            if (
              !raw ||
              !/safeguards?\s+flagged|reasoning_extraction|edit and retry with/i.test(
                raw,
              )
            ) {
              continue;
            }
            const parent = textNode.parentElement;
            if (
              !parent ||
              isIgnoredSafeguardRegion(parent) ||
              !isElementVisible(parent)
            ) {
              continue;
            }
            let container: HTMLElement = parent;
            let cursor: HTMLElement | null = parent.parentElement;
            for (let depth = 0; depth < 4 && cursor; depth += 1) {
              if (
                isIgnoredSafeguardRegion(cursor) ||
                cursor.querySelector(
                  `${selectors.assistantMessage}, ${selectors.userMessage}`,
                )
              ) {
                break;
              }
              const candidateText = readCleanText(cursor);
              if (candidateText.length > 600) break;
              container = cursor;
              cursor = cursor.parentElement;
            }
            const containerText = readCleanText(container);
            if (
              containerText &&
              (/safeguards?\s+flagged/i.test(containerText) ||
                /\breasoning_extraction\b/i.test(containerText) ||
                (/\bpaused\b/i.test(containerText) &&
                  (/details:\s*\[/i.test(containerText) ||
                    /edit and retry/i.test(containerText))))
            ) {
              detectedWebError = containerText.slice(0, 300);
              break;
            }
          }
        }

        if (!latestMessage) {
          return {
            url: location.href,
            isGenerating: hasStopButton,
            isStreamingAttr: false,
            hasNewResponse: false,
            turnStatusText: "",
            hasCopyControl: false,
            rawHtml: "",
            rawText: "",
            singleCodeBlockText: null,
            lightweightLength: 0,
            detectedWebError,
            hasCloudflareChallenge,
          };
        }

        const isStreamingAttr =
          latestMessage.getAttribute("data-is-streaming") === "true";
        const isGenerating = isStreamingAttr || hasStopButton;
        const turnStatusEl = latestMessage.querySelector<HTMLElement>(
          selectors.turnStatus,
        );
        const turnStatusText = (turnStatusEl?.textContent || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 200);

        const hasExternalActionCopy = (() => {
          if (latestMessage.querySelector(selectors.actionBarCopy)) return true;
          const sibling = latestMessage.nextElementSibling;
          if (
            sibling &&
            !sibling.matches(selectors.assistantMessage) &&
            !sibling.querySelector(selectors.assistantMessage) &&
            (sibling.matches(selectors.actionBarCopy) ||
              Boolean(sibling.querySelector(selectors.actionBarCopy)))
          ) {
            return true;
          }
          let cur = latestMessage.parentElement;
          for (let depth = 0; depth < 5 && cur; depth += 1) {
            if (
              cur.querySelectorAll(selectors.assistantMessage).length !== 1
            ) {
              break;
            }
            if (cur.querySelector(selectors.actionBarCopy)) {
              return true;
            }
            cur = cur.parentElement;
          }
          return false;
        })();

        const hasCopyControl = Boolean(
          hasExternalActionCopy ||
            latestMessage.querySelector(selectors.codeBlockCopy),
        );

        const lightweightLength = (latestMessage.textContent || "").trim().length;
        if (isGenerating && !captureFullWhileGenerating) {
          return {
            url: location.href,
            isGenerating: true,
            isStreamingAttr,
            hasNewResponse: true,
            turnStatusText,
            hasCopyControl,
            rawHtml: "",
            rawText: "",
            singleCodeBlockText: null,
            lightweightLength,
            detectedWebError,
            hasCloudflareChallenge,
          };
        }

        const clone = latestMessage.cloneNode(true) as HTMLElement;
        for (const noise of clone.querySelectorAll(
          `h3.sr-only, ${selectors.turnStatus}, ${selectors.messageActions}, button, [role="status"], .sr-only`,
        )) {
          noise.remove();
        }

        let singleCodeBlockText: string | null = null;
        const codeBlocks = Array.from(
          clone.querySelectorAll<HTMLElement>(selectors.codeBlock),
        );
        if (codeBlocks.length === 1) {
          const singleBlock = codeBlocks[0]!;
          const codeEl =
            singleBlock.querySelector("code") || singleBlock;
          const extractedCode = (codeEl.textContent || "").trim();

          const outsideClone = clone.cloneNode(true) as HTMLElement;
          for (const blk of outsideClone.querySelectorAll(selectors.codeBlock)) {
            blk.parentElement?.removeChild(blk);
          }
          const outsideText = (outsideClone.textContent || "")
            .replace(/\bmarkdown\b/gi, "")
            .trim();
          if (!outsideText && extractedCode) {
            singleCodeBlockText = extractedCode;
          }
        }

        const rawHtml = clone.innerHTML.trim();
        const rawText = (clone.textContent || "").trim();

        return {
          url: location.href,
          isGenerating,
          isStreamingAttr,
          hasNewResponse: true,
          turnStatusText,
          hasCopyControl,
          rawHtml,
          rawText,
          singleCodeBlockText,
          lightweightLength,
          detectedWebError,
          hasCloudflareChallenge,
        };
      },
      {
        selectors: CLAUDE_SELECTORS,
        baselineCount: baseline.assistantCount,
        baselineLatestText: baseline.initialLatestText,
        captureFullWhileGenerating,
      },
    );
  }

  public applyStatus(
    state: ClaudeObserverRuntimeState,
    baseline: ClaudeResponseBaseline,
    status: ClaudeDomStatus,
    networkInFlight = false,
    networkState?: BrowserGenerationNetworkState,
  ): ClaudeResponseObservation {
    if (status.hasCloudflareChallenge) {
      throw new Error(
        "[Claude] Phát hiện màn hình xác minh Cloudflare. Vui lòng mở tab Browser trên Launcher để xác minh.",
      );
    }
    if (status.url && isClaudeAuthUrl(status.url)) {
      throw new Error(
        "[Claude] Phiên đăng nhập đã hết hạn hoặc bị chuyển hướng sang trang đăng nhập. Vui lòng Sign in with Chrome lại trên Launcher.",
      );
    }
    if (
      status.detectedWebError &&
      CLAUDE_WEB_ERROR_REGEX.test(status.detectedWebError)
    ) {
      throw new Error(`[Claude Web Error] ${status.detectedWebError}`);
    }

    if (status.isGenerating || networkInFlight) {
      baseline.hasSeenGenerating = true;
    }

    let normalizedText = "";
    if (status.singleCodeBlockText) {
      normalizedText = normalizeCopiedClaudeSnippet(status.singleCodeBlockText);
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
      normalizedText = normalizeCopiedClaudeSnippet(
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

    const effectiveGenerating = status.isGenerating || networkInFlight;
    const completedWithCopy =
      status.hasNewResponse &&
      !effectiveGenerating &&
      status.hasCopyControl &&
      normalizedText.length > 0 &&
      !hasUnclosedWebEnvelope &&
      state.stableCycles >= 2;

    const completedByStability =
      status.hasNewResponse &&
      !effectiveGenerating &&
      normalizedText.length > 0 &&
      !hasUnclosedWebEnvelope &&
      baseline.stableCount >= (baseline.hasSeenGenerating ? 4 : 8);

    const completedWithCopyDespitePersistentStream =
      status.hasNewResponse &&
      !status.isGenerating &&
      status.hasCopyControl &&
      normalizedText.length > 0 &&
      !hasUnclosedWebEnvelope &&
      state.stableCycles >= 4;

    const observedLen = normalizedText.length || status.lightweightLength || 0;
    const isThinking = Boolean(
      effectiveGenerating &&
        (status.turnStatusText.length > 0 ||
          (observedLen === 0 && status.isStreamingAttr)),
    );

    return {
      text: normalizedText,
      isGenerating: effectiveGenerating,
      domGenerating: status.isGenerating,
      isCompleted:
        completedWithCopy ||
        completedByStability ||
        completedWithCopyDespitePersistentStream,
      hasNewResponse: status.hasNewResponse,
      observedTextLength: observedLen,
      isThinking,
      hasCopyControl: status.hasCopyControl,
      networkInFlight,
      ...(networkState !== undefined ? { networkState } : {}),
      timedOut: false,
      activityKey: [
        status.hasNewResponse ? "has-response" : "waiting-response",
        effectiveGenerating,
        ...(networkState && networkState !== "unknown"
          ? [`net:${networkState}`]
          : []),
        status.isStreamingAttr,
        status.hasCopyControl,
        status.turnStatusText,
        observedLen,
      ].join(":"),
    };
  }
}
