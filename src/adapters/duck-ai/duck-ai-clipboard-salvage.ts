import type { Page } from "playwright-core";
import { installInPageClipboardHook } from "../web/browser/in-page-clipboard-hook";
import {
  normalizeCopiedDuckAiSnippet,
  restoreWebResponseOpeningTagFromCodeHeader,
  type DuckAiResponseBaseline,
} from "./duck-ai-dom-observer";
import { DUCK_AI_SELECTORS } from "./selectors";

export { normalizeCopiedDuckAiSnippet };

export function selectPreferredDuckAiResponse(
  copiedMarkdown: string | null,
  domMarkdown: string,
): { rawResponse: string; source: "clipboard" | "dom" } {
  const cleanCopied = copiedMarkdown
    ? normalizeCopiedDuckAiSnippet(copiedMarkdown)
    : "";
  const cleanDom = normalizeCopiedDuckAiSnippet(domMarkdown);
  if (!cleanCopied) {
    return { rawResponse: cleanDom, source: "dom" };
  }

  const domHasCompleteEnvelope =
    cleanDom.includes("<webResponse>") && cleanDom.includes("</webResponse>");
  const copiedHasCompleteEnvelope =
    cleanCopied.includes("<webResponse>") &&
    cleanCopied.includes("</webResponse>");

  if (domHasCompleteEnvelope && !copiedHasCompleteEnvelope) {
    return { rawResponse: cleanDom, source: "dom" };
  }

  return { rawResponse: cleanCopied, source: "clipboard" };
}

/**
 * Trích xuất câu trả lời hoàn chỉnh qua clipboard hook nội bộ trang trên Duck.ai
 * (`button[aria-label="Copy to clipboard"]` ở khối phản hồi mới nhất).
 */
export class DuckAiClipboardSalvage {
  public async setupHook(page: Page): Promise<void> {
    await installInPageClipboardHook(page, {
      resultKey: "__duck_ai_last_copied_code",
      suppressOsClipboardNow: false,
    });
  }

  public async extractCopiedResponse(
    page: Page,
    baseline: DuckAiResponseBaseline,
  ): Promise<string | null> {
    const targetToken = `codex-duck-ai-copy-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    try {
      const markInfo = await page.evaluate(
        ({ baselineCount, baselineLatestText, token, messageActionsSelector }) => {
          const win = window as unknown as Record<string, unknown>;
          win.__duck_ai_last_copied_code = null;
          win.__codex_suppress_os_clipboard_write = true;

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

          let latestResp: HTMLElement | null = null;
          if (assistantHeadings.length > baselineCount) {
            latestResp = findTurnContainer(
              assistantHeadings[assistantHeadings.length - 1]!,
            );
          } else if (assistantHeadings.length > 0) {
            const candidate = findTurnContainer(
              assistantHeadings[assistantHeadings.length - 1]!,
            );
            const text = (candidate.textContent || "").trim();
            if (text && text !== baselineLatestText) {
              latestResp = candidate;
            }
          }

          if (!latestResp) {
            return {
              marked: false,
              singleCodeBlockOnly: false,
              singleCodeBlockLang: null as string | null,
            };
          }

          latestResp.setAttribute("data-codex-duck-ai-target", token);

          const clone = latestResp.cloneNode(true) as HTMLElement;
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
            }
            btn.remove();
          }
          for (const bar of Array.from(clone.querySelectorAll(messageActionsSelector))) {
            bar.remove();
          }
          for (const hidden of Array.from(clone.querySelectorAll('[aria-hidden="true"]'))) {
            hidden.remove();
          }
          const headerLangByBlock = new Map<HTMLElement, string>();
          for (const header of Array.from(
            clone.querySelectorAll<HTMLElement>(
              '[data-streamdown="code-block-header"]',
            ),
          )) {
            const headerLang = (
              header.getAttribute("data-language") ||
              header.textContent ||
              ""
            ).trim();
            const parentBlock = header.closest<HTMLElement>(
              '[data-streamdown="code-block"]',
            );
            if (headerLang && parentBlock && !headerLangByBlock.has(parentBlock)) {
              headerLangByBlock.set(parentBlock, headerLang);
            }
            header.remove();
          }

          const preBlocks = Array.from(clone.querySelectorAll<HTMLElement>("pre"));
          let singleCodeBlockLang: string | null = null;
          let singlePreText = "";
          if (preBlocks.length === 1) {
            const singlePre = preBlocks[0]!;
            singlePreText = (singlePre.textContent || "").trim();
            const streamdownBlock = singlePre.closest<HTMLElement>(
              '[data-streamdown="code-block"]',
            );
            const rawLang = (
              streamdownBlock?.getAttribute("data-language") ||
              (streamdownBlock ? headerLangByBlock.get(streamdownBlock) : "") ||
              ""
            ).trim();
            singleCodeBlockLang = rawLang || null;
          }
          for (const pre of preBlocks) {
            pre.remove();
          }
          const outsideText = (clone.textContent || "").trim();
          const isTransportBlock =
            /^<webResponse\b/i.test(singlePreText) ||
            (singleCodeBlockLang !== null && /^<?webResponse>?$/i.test(singleCodeBlockLang));

          return {
            marked: true,
            singleCodeBlockOnly:
              preBlocks.length === 1 && outsideText.length === 0 && isTransportBlock,
            singleCodeBlockLang:
              preBlocks.length === 1 && outsideText.length === 0 && isTransportBlock
                ? singleCodeBlockLang
                : null,
          };
        },
        {
          baselineCount: baseline.responseCount,
          baselineLatestText: baseline.initialLatestText,
          token: targetToken,
          messageActionsSelector: DUCK_AI_SELECTORS.messageActions,
        },
      );

      if (!markInfo.marked) return null;

      const targetResp = page.locator(
        `[data-codex-duck-ai-target="${targetToken}"]`,
      );
      const codeCopyBtn = targetResp
        .locator(DUCK_AI_SELECTORS.copyCodeButton)
        .last();
      const footerCopyBtn = targetResp
        .locator(DUCK_AI_SELECTORS.copyButton)
        .last();

      const candidates = markInfo.singleCodeBlockOnly
        ? [
            { button: codeCopyBtn, usedCodeCopy: true, waitMs: 1_200 },
            { button: footerCopyBtn, usedCodeCopy: false, waitMs: 1_500 },
          ]
        : [{ button: footerCopyBtn, usedCodeCopy: false, waitMs: 2_200 }];

      for (const candidate of candidates) {
        const isVisible = await candidate.button.isVisible().catch(() => false);
        if (!isVisible) continue;

        await page
          .evaluate(() => {
            (window as unknown as Record<string, unknown>).__duck_ai_last_copied_code =
              null;
          })
          .catch(() => {});

        const clicked = await (async () => {
          await candidate.button.scrollIntoViewIfNeeded({ timeout: 2_000 });
          await candidate.button.click({ timeout: 2_000 });
          return true;
        })().catch(() => false);
        if (!clicked) continue;

        const readDeadline = Date.now() + candidate.waitMs;
        while (Date.now() < readDeadline) {
          await page.waitForTimeout(100);
          const copied = await page
            .evaluate(() => {
              const win = window as unknown as Record<string, unknown>;
              if (
                typeof win.__duck_ai_last_copied_code === "string" &&
                win.__duck_ai_last_copied_code.trim().length > 0
              ) {
                return win.__duck_ai_last_copied_code.trim();
              }
              return null;
            })
            .catch(() => null);

          if (copied) {
            return candidate.usedCodeCopy
              ? normalizeCopiedDuckAiSnippet(
                  restoreWebResponseOpeningTagFromCodeHeader(
                    copied,
                    (markInfo as { singleCodeBlockLang?: string | null })
                      .singleCodeBlockLang,
                  ),
                )
              : copied;
          }
        }
      }
      return null;
    } finally {
      await page
        .evaluate((token) => {
          const win = window as unknown as Record<string, unknown>;
          win.__codex_suppress_os_clipboard_write = false;
          document
            .querySelector(`[data-codex-duck-ai-target="${token}"]`)
            ?.removeAttribute("data-codex-duck-ai-target");
        }, targetToken)
        .catch(() => {});
    }
  }
}
