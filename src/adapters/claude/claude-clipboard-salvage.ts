import type { Locator, Page } from "playwright-core";
import { installInPageClipboardHook } from "../web/browser/in-page-clipboard-hook";
import {
  normalizeCopiedClaudeSnippet,
  type ClaudeResponseBaseline,
} from "./claude-dom-observer";
import { CLAUDE_SELECTORS } from "./selectors";

export { normalizeCopiedClaudeSnippet };

export function selectPreferredClaudeResponse(
  copiedMarkdown: string | null,
  domMarkdown: string,
): { rawResponse: string; source: "clipboard" | "dom" } {
  const cleanCopied = copiedMarkdown
    ? normalizeCopiedClaudeSnippet(copiedMarkdown)
    : "";
  const cleanDom = normalizeCopiedClaudeSnippet(domMarkdown);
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
 * Trích xuất câu trả lời hoàn chỉnh trên Claude Web qua clipboard hook nội bộ trang
 * (tuyệt đối không chạm OS clipboard người dùng và không gọi `bringToFront()`).
 */
export class ClaudeClipboardSalvage {
  public async setupHook(page: Page): Promise<void> {
    await installInPageClipboardHook(page, {
      resultKey: "__claude_last_copied_code",
      suppressOsClipboardNow: false,
    });
  }

  public async extractCopiedResponse(
    page: Page,
    baseline: ClaudeResponseBaseline,
  ): Promise<string | null> {
    const targetToken = `codex-claude-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    try {
      const markInfo = await page.evaluate(
        ({ selectors, baselineCount, baselineLatestText, token }) => {
          const win = window as unknown as Record<string, unknown>;
          win.__claude_last_copied_code = null;
          win.__codex_suppress_os_clipboard_write = true;

          const messages = Array.from(
            document.querySelectorAll<HTMLElement>(selectors.assistantMessage),
          );
          let latestMsg =
            messages.length > baselineCount
              ? messages[messages.length - 1]
              : undefined;
          if (!latestMsg && messages.length > 0) {
            const candidate = messages[messages.length - 1];
            const text = (candidate?.textContent || "").trim();
            if (text && text !== baselineLatestText) {
              latestMsg = candidate;
            }
          }
          if (!latestMsg) {
            return {
              marked: false,
              singleTransportBlock: false,
              hasActionCopy: false,
            };
          }

          latestMsg.setAttribute("data-codex-claude-target", token);

          const findActionBarCopy = (msgEl: HTMLElement): HTMLElement | null => {
            const direct = msgEl.querySelector<HTMLElement>(
              selectors.actionBarCopy,
            );
            if (direct) return direct;

            const sibling = msgEl.nextElementSibling as HTMLElement | null;
            if (
              sibling &&
              !sibling.matches(selectors.assistantMessage) &&
              !sibling.querySelector(selectors.assistantMessage)
            ) {
              const sibMatch = sibling.matches(selectors.actionBarCopy)
                ? sibling
                : sibling.querySelector<HTMLElement>(selectors.actionBarCopy);
              if (sibMatch) return sibMatch;
            }

            let cur: HTMLElement | null = msgEl.parentElement;
            for (let depth = 0; depth < 5 && cur; depth += 1) {
              if (
                cur.querySelectorAll(selectors.assistantMessage).length !== 1
              ) {
                break;
              }
              const found = cur.querySelector<HTMLElement>(
                selectors.actionBarCopy,
              );
              if (found) return found;
              cur = cur.parentElement;
            }
            return null;
          };

          const actionCopyEl = findActionBarCopy(latestMsg);
          if (actionCopyEl) {
            actionCopyEl.setAttribute("data-codex-claude-action-copy", token);
          }

          const clone = latestMsg.cloneNode(true) as HTMLElement;
          for (const noise of clone.querySelectorAll(
            `h3.sr-only, ${selectors.turnStatus}, ${selectors.messageActions}, button, [role="status"], .sr-only`,
          )) {
            noise.remove();
          }

          const codeBlocks = Array.from(
            clone.querySelectorAll<HTMLElement>(selectors.codeBlock),
          );
          let singleTransportBlock = false;
          if (codeBlocks.length === 1) {
            const block = codeBlocks[0]!;
            const code = block.querySelector("code") || block;
            const codeText = (code.textContent || "").trim();
            block.parentElement?.removeChild(block);
            const outsideText = (clone.textContent || "")
              .replace(/\bmarkdown\b/gi, "")
              .trim();
            singleTransportBlock =
              !outsideText &&
              /^(?:markdown\s+)?<webResponse\b[\s\S]*<\/webResponse>$/i.test(codeText);
          }

          return {
            marked: true,
            singleTransportBlock,
            hasActionCopy: Boolean(actionCopyEl),
          };
        },
        {
          selectors: CLAUDE_SELECTORS,
          baselineCount: baseline.assistantCount,
          baselineLatestText: baseline.initialLatestText,
          token: targetToken,
        },
      );

      if (!markInfo.marked) return null;

      const targetSelector = `[data-codex-claude-target="${targetToken}"]`;
      const targetLocator = page.locator(targetSelector);
      const codeCopyBtn = targetLocator.locator(CLAUDE_SELECTORS.codeBlockCopy).last();
      const actionCopyBtn = markInfo.hasActionCopy
        ? page.locator(`[data-codex-claude-action-copy="${targetToken}"]`).first()
        : targetLocator.locator(CLAUDE_SELECTORS.actionBarCopy).last();

      let usedCodeCopy = false;
      let copyButton: Locator | null = null;
      if (markInfo.singleTransportBlock) {
        copyButton = await this.resolveVisibleCopyButton(targetLocator, codeCopyBtn);
        if (copyButton) usedCodeCopy = true;
      }
      if (!copyButton) {
        copyButton = await this.resolveVisibleCopyButton(targetLocator, actionCopyBtn);
      }

      if (!copyButton) return null;
      const clicked = await this.clickCopyButton(copyButton);
      if (!clicked) return null;

      const readDeadline = Date.now() + 2_200;
      while (Date.now() < readDeadline) {
        await page.waitForTimeout(100);
        const copied = await page
          .evaluate(() => {
            const win = window as unknown as Record<string, unknown>;
            if (
              typeof win.__claude_last_copied_code === "string" &&
              win.__claude_last_copied_code.trim().length > 0
            ) {
              return win.__claude_last_copied_code.trim();
            }
            return null;
          })
          .catch(() => null);

        if (copied) {
          return usedCodeCopy ? normalizeCopiedClaudeSnippet(copied) : copied;
        }
      }
      return null;
    } finally {
      await page
        .evaluate((token) => {
          const win = window as unknown as Record<string, unknown>;
          win.__codex_suppress_os_clipboard_write = false;
          document
            .querySelector(`[data-codex-claude-target="${token}"]`)
            ?.removeAttribute("data-codex-claude-target");
          document
            .querySelector(`[data-codex-claude-action-copy="${token}"]`)
            ?.removeAttribute("data-codex-claude-action-copy");
        }, targetToken)
        .catch(() => {});
    }
  }

  private async resolveVisibleCopyButton(
    containerLocator: Locator,
    buttonLocator: Locator,
  ): Promise<Locator | null> {
    const count =
      typeof buttonLocator.count === "function"
        ? await buttonLocator.count().catch(() => 0)
        : 1;
    if (count <= 0) return null;
    if (await buttonLocator.isVisible().catch(() => false)) {
      return buttonLocator;
    }
    if (typeof containerLocator.hover === "function") {
      await containerLocator.hover({ force: true, timeout: 1_500 }).catch(() => {});
      if (await buttonLocator.isVisible().catch(() => false)) {
        return buttonLocator;
      }
    }
    return buttonLocator;
  }

  private async clickCopyButton(copyButton: Locator): Promise<boolean> {
    try {
      await copyButton.scrollIntoViewIfNeeded({ timeout: 2_000 });
      await copyButton.click({ timeout: 2_000 });
      return true;
    } catch {
      // Fallback click ở tab nền
    }
    try {
      await copyButton.click({ force: true, timeout: 1_500 });
      return true;
    } catch {
      // Fallback DOM click
    }
    try {
      await copyButton.evaluate((el) => {
        (el as HTMLElement).click();
      });
      return true;
    } catch {
      return false;
    }
  }
}
