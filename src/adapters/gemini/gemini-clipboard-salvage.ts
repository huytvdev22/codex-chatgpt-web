import type { Page } from "playwright-core";
import { installInPageClipboardHook } from "../web/browser/in-page-clipboard-hook";
import { geminiHumanDriver } from "./composer-input";
import {
  normalizeCopiedGeminiSnippet,
  type GeminiResponseBaseline,
} from "./gemini-dom-observer";
import { GEMINI_SELECTORS } from "./selectors";

export { normalizeCopiedGeminiSnippet };

export function selectPreferredGeminiResponse(
  copiedMarkdown: string | null,
  domMarkdown: string,
): { rawResponse: string; source: "clipboard" | "dom" } {
  const cleanCopied = copiedMarkdown
    ? normalizeCopiedGeminiSnippet(copiedMarkdown)
    : "";
  const cleanDom = normalizeCopiedGeminiSnippet(domMarkdown);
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
 * Trích xuất câu trả lời hoàn chỉnh qua clipboard hook nội bộ trang trên Gemini Web
 * (`gem-copy-button` ở code block ngoài cùng hoặc `button[aria-label="Copy"]` ở footer).
 */
export class GeminiClipboardSalvage {
  public async setupHook(page: Page): Promise<void> {
    await installInPageClipboardHook(page, {
      resultKey: "__gemini_last_copied_code",
      suppressOsClipboardNow: false,
    });
  }

  public async extractCopiedResponse(
    page: Page,
    baseline: GeminiResponseBaseline,
  ): Promise<string | null> {
    const targetToken = `codex-gemini-copy-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    try {
      const markInfo = await page.evaluate(
        ({ selectors, baselineIds, baselineCount, baselineLatestText, token }) => {
          const win = window as unknown as Record<string, unknown>;
          win.__gemini_last_copied_code = null;
          win.__codex_suppress_os_clipboard_write = true;

          const getResponseId = (resp: HTMLElement): string | undefined =>
            resp.querySelector<HTMLElement>(".markdown-main-panel")?.id ||
            resp
              .querySelector<HTMLElement>("[data-model-response-turn-id]")
              ?.getAttribute("data-model-response-turn-id") ||
            resp.closest<HTMLElement>('[data-testid="latest-turn-exchange"]')?.id ||
            undefined;
          const getAnswerPanel = (resp: HTMLElement): HTMLElement =>
            resp.querySelector<HTMLElement>("message-content .markdown-main-panel") ||
            resp.querySelector<HTMLElement>("message-content") ||
            resp.querySelector<HTMLElement>("[data-model-response-turn-id]") ||
            resp;

          const knownIds = new Set(baselineIds);
          const responses = Array.from(
            document.querySelectorAll<HTMLElement>(selectors.assistantResponse),
          );
          const newResponses = responses.filter((resp, index) => {
            const respId = getResponseId(resp);
            return respId ? !knownIds.has(respId) : index >= baselineCount;
          });

          let latestResp = newResponses[newResponses.length - 1];
          if (!latestResp && responses.length > 0) {
            const latestExisting = responses[responses.length - 1]!;
            const panel = getAnswerPanel(latestExisting);
            const text = (panel.textContent || "").trim();
            if (text && text !== baselineLatestText) {
              latestResp = latestExisting;
            }
          }
          if (!latestResp) {
            return { marked: false, singleTransportBlock: false };
          }

          latestResp.setAttribute("data-codex-gemini-target", token);
          const panel = getAnswerPanel(latestResp);
          const clone = panel.cloneNode(true) as HTMLElement;
          for (const noise of clone.querySelectorAll(
            'button, [role="status"], .sr-only, .code-block-decoration',
          )) {
            noise.remove();
          }
          const codeBlocks = Array.from(
            clone.querySelectorAll<HTMLElement>(selectors.codeBlock),
          ).filter((el) => !el.parentElement?.closest('code-block, div[data-testid="code-block"]'));
          let singleTransportBlock = false;
          if (codeBlocks.length === 1) {
            const block = codeBlocks[0]!;
            const codeEl =
              block.querySelector("pre code") ||
              block.querySelector("code") ||
              block.querySelector("pre") ||
              block;
            const codeText = (codeEl.textContent || "").trim();
            block.remove();
            const outsideText = (clone.textContent || "").trim();
            singleTransportBlock =
              !outsideText &&
              /^(?:markdown\s+)?<webResponse\b[\s\S]*<\/webResponse>$/i.test(codeText);
          }
          return {
            marked: true,
            singleTransportBlock,
          };
        },
        {
          selectors: GEMINI_SELECTORS,
          baselineIds: baseline.responseIds,
          baselineCount: baseline.responseCount,
          baselineLatestText: baseline.initialLatestText,
          token: targetToken,
        },
      );

      if (!markInfo.marked) return null;

      const targetResp = page.locator(
        `[data-codex-gemini-target="${targetToken}"]`,
      );
      const codeCopyBtn = targetResp
        .locator(GEMINI_SELECTORS.copyCodeButton)
        .last();
      const footerCopyBtn = targetResp
        .locator(GEMINI_SELECTORS.copyAssistantResponseButton)
        .last();

      let usedCodeCopy = false;
      let copyButton = undefined;
      if (
        markInfo.singleTransportBlock &&
        (await codeCopyBtn.isVisible().catch(() => false))
      ) {
        copyButton = codeCopyBtn;
        usedCodeCopy = true;
      } else if (await footerCopyBtn.isVisible().catch(() => false)) {
        copyButton = footerCopyBtn;
      } else if (
        markInfo.singleTransportBlock &&
        (await codeCopyBtn.isVisible().catch(() => false))
      ) {
        copyButton = codeCopyBtn;
        usedCodeCopy = true;
      }

      if (!copyButton) return null;

      const clicked = await geminiHumanDriver
        .click(page, copyButton, {
          timeoutMs: 2_000,
          allowForceFallback: false,
          allowDomClickFallback: false,
        })
        .then(() => true)
        .catch(() => false);
      if (!clicked) return null;

      // Chỉ đọc từ in-page clipboard hook của chính tab này; không fallback `navigator.clipboard.readText()`.
      const readDeadline = Date.now() + 2_200;
      while (Date.now() < readDeadline) {
        await page.waitForTimeout(100);
        const copied = await page
          .evaluate(() => {
            const win = window as unknown as Record<string, unknown>;
            if (
              typeof win.__gemini_last_copied_code === "string" &&
              win.__gemini_last_copied_code.trim().length > 0
            ) {
              return win.__gemini_last_copied_code.trim();
            }
            return null;
          })
          .catch(() => null);

        if (copied) {
          return usedCodeCopy ? normalizeCopiedGeminiSnippet(copied) : copied;
        }
      }
      return null;
    } finally {
      await page
        .evaluate((token) => {
          const win = window as unknown as Record<string, unknown>;
          win.__codex_suppress_os_clipboard_write = false;
          document
            .querySelector(`[data-codex-gemini-target="${token}"]`)
            ?.removeAttribute("data-codex-gemini-target");
        }, targetToken)
        .catch(() => {});
    }
  }
}
