import type { Page } from "playwright-core";
import { installInPageClipboardHook } from "../web/browser/in-page-clipboard-hook";
import {
  normalizeCopiedDuckAiSnippet,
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
        ({ baselineCount, baselineLatestText, token }) => {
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
            return { marked: false, singleCodeBlock: false };
          }

          latestResp.setAttribute("data-codex-duck-ai-target", token);
          const preBlocks = latestResp.querySelectorAll("pre");
          return {
            marked: true,
            singleCodeBlock: preBlocks.length === 1,
          };
        },
        {
          baselineCount: baseline.responseCount,
          baselineLatestText: baseline.initialLatestText,
          token: targetToken,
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

      let usedCodeCopy = false;
      let copyButton = undefined;
      if (
        markInfo.singleCodeBlock &&
        (await codeCopyBtn.isVisible().catch(() => false))
      ) {
        copyButton = codeCopyBtn;
        usedCodeCopy = true;
      } else if (await footerCopyBtn.isVisible().catch(() => false)) {
        copyButton = footerCopyBtn;
      } else if (await codeCopyBtn.isVisible().catch(() => false)) {
        copyButton = codeCopyBtn;
        usedCodeCopy = true;
      }

      if (!copyButton) return null;

      const clicked = await (async () => {
        await copyButton.scrollIntoViewIfNeeded({ timeout: 2_000 });
        await copyButton.click({ timeout: 2_000 });
        return true;
      })().catch(() => false);
      if (!clicked) return null;

      const readDeadline = Date.now() + 2_200;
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
          return usedCodeCopy ? normalizeCopiedDuckAiSnippet(copied) : copied;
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
