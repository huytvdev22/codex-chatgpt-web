import type { Page } from "playwright-core";
import type {
  DuckAiCapabilityTarget,
  DuckAiReasoningMode,
} from "./model-provider";
import { DUCK_AI_SELECTORS } from "./selectors";

export interface DuckAiCapabilityResult {
  readonly modelSelected: boolean;
  readonly reasoningSelected: boolean;
  readonly reason?: string;
}

function normalizeLabel(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Điều khiển Model Picker (`Choose a model` / `Switch model`) và Reasoning Mode
 * (`Fast` / `Reasoning`) trên giao diện Duck.ai (`https://duck.ai/`).
 */
export class DuckAiCapabilityPicker {
  public async ensureCapability(
    page: Page,
    target: DuckAiCapabilityTarget,
    signal?: AbortSignal,
  ): Promise<DuckAiCapabilityResult> {
    if (signal?.aborted) {
      throw new DOMException("Duck.ai capability selection aborted", "AbortError");
    }
    if (target.skipCapabilitySelection) {
      return {
        modelSelected: true,
        reasoningSelected: true,
      };
    }

    const modelOutcome = await this.selectModel(page, target.modelLabel);
    const reasoningSelected = await this.selectReasoningMode(
      page,
      target.reasoningMode,
    );

    return {
      modelSelected: modelOutcome.ok,
      reasoningSelected,
      ...(modelOutcome.reason ? { reason: modelOutcome.reason } : {}),
    };
  }

  private async selectModel(
    page: Page,
    modelLabel: string,
  ): Promise<{ ok: boolean; reason?: string }> {
    const wanted = normalizeLabel(modelLabel);
    if (!wanted) return { ok: true };

    const newChatTriggerInfo = await page.evaluate(() => {
      const form = document.querySelector("form");
      if (!form) return null;
      const buttons = Array.from(
        form.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]'),
      );
      const trigger = buttons.find((btn) => {
        const label = (
          btn.getAttribute("aria-label") ||
          btn.textContent ||
          ""
        ).trim();
        return !/^(?:tools|reasoning mode)$/i.test(label);
      });
      if (!trigger) return null;
      const rect = trigger.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        text: (trigger.textContent || "").trim(),
      };
    });

    if (newChatTriggerInfo) {
      const currentTriggerNorm = normalizeLabel(newChatTriggerInfo.text);
      if (
        currentTriggerNorm === wanted ||
        (currentTriggerNorm.length >= 3 && wanted.includes(currentTriggerNorm))
      ) {
        return { ok: true };
      }

      const opened = await page.evaluate(() => {
        const form = document.querySelector("form");
        if (!form) return false;
        const buttons = Array.from(
          form.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]'),
        );
        const trigger = buttons.find((btn) => {
          const label = (
            btn.getAttribute("aria-label") ||
            btn.textContent ||
            ""
          ).trim();
          return !/^(?:tools|reasoning mode)$/i.test(label);
        });
        if (!trigger) return false;
        trigger.click();
        return true;
      });
      if (!opened) {
        return { ok: false, reason: "missing_model_picker_trigger" };
      }

      const menu = page.locator(DUCK_AI_SELECTORS.modelMenu).first();
      const menuVisible = await menu
        .waitFor({ state: "visible", timeout: 3_000 })
        .then(() => true)
        .catch(() => false);
      if (!menuVisible) {
        return { ok: false, reason: "model_menu_not_opened" };
      }

      try {
        const selection = await menu.evaluate((menuEl, targetLabel) => {
          const items = Array.from(
            menuEl.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
          );
          const match = items.find((el) => {
            const lines = (el.innerText || el.textContent || "")
              .split(/\r?\n/)
              .map((line) => line.trim().toLowerCase().replace(/\s+/g, " "))
              .filter(Boolean);
            const firstLine = lines[0] || "";
            const fullText = lines.join(" ");
            return (
              firstLine === targetLabel ||
              fullText === targetLabel ||
              firstLine.startsWith(`${targetLabel} `) ||
              fullText.startsWith(`${targetLabel} `)
            );
          });
          if (!match) {
            return { found: false, alreadyChecked: false, disabled: false };
          }
          const disabled =
            match.getAttribute("aria-disabled") === "true" ||
            match.hasAttribute("disabled");
          if (disabled) {
            return { found: true, alreadyChecked: false, disabled: true };
          }
          const alreadyChecked = match.getAttribute("aria-checked") === "true";
          if (!alreadyChecked) {
            match.click();
          }
          return { found: true, alreadyChecked, disabled: false };
        }, wanted);

        if (!selection.found) {
          return { ok: false, reason: `model_not_found:${modelLabel}` };
        }
        if (selection.disabled) {
          return { ok: false, reason: `model_disabled:${modelLabel}` };
        }
        await page.waitForTimeout(150);
        return { ok: true };
      } finally {
        if (await menu.isVisible().catch(() => false)) {
          await page.keyboard.press("Escape").catch(() => {});
          await page.waitForTimeout(100);
        }
      }
    }

    // Trong hội thoại đã tồn tại (?chatID=...), nếu có nút "Switch model" thì chuyển qua popover đó
    const switchBtn = page.locator(DUCK_AI_SELECTORS.switchModelButton).last();
    if (!(await switchBtn.isVisible().catch(() => false))) {
      return { ok: true };
    }

    const currentTurnAlreadyMatches = await page
      .evaluate((targetLabel) => {
        const headings = Array.from(document.querySelectorAll("h3")).filter(
          (el) => (el.textContent || "").trim() === "Duck.ai said",
        );
        const lastHeading = headings[headings.length - 1];
        if (!lastHeading) return false;
        const container = lastHeading.parentElement;
        if (!container) return false;
        const headerText = (container.textContent || "")
          .toLowerCase()
          .replace(/\s+/g, " ");
        return headerText.includes(targetLabel);
      }, wanted)
      .catch(() => false);

    if (currentTurnAlreadyMatches) {
      return { ok: true };
    }

    await switchBtn.click({ timeout: 3_000 }).catch(() => {});
    await page.waitForTimeout(200);

    const switched = await page
      .evaluate((targetLabel) => {
        const buttons = Array.from(
          document.querySelectorAll<HTMLButtonElement>("button"),
        );
        const match = buttons.find((btn) => {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const text = (btn.innerText || btn.textContent || "")
            .toLowerCase()
            .replace(/\s+/g, " ")
            .trim();
          return text === targetLabel;
        });
        if (!match) return false;
        match.click();
        return true;
      }, wanted)
      .catch(() => false);

    if (!switched) {
      await page.keyboard.press("Escape").catch(() => {});
    } else {
      await page.waitForTimeout(200);
    }

    return { ok: true };
  }

  private async selectReasoningMode(
    page: Page,
    mode: DuckAiReasoningMode,
  ): Promise<boolean> {
    const trigger = page.locator(DUCK_AI_SELECTORS.reasoningTrigger).first();
    if (!(await trigger.isVisible().catch(() => false))) {
      return true;
    }

    await trigger.click({ timeout: 3_000 }).catch(() => {});
    const menu = page.locator(DUCK_AI_SELECTORS.reasoningMenu).first();
    const visible = await menu
      .waitFor({ state: "visible", timeout: 2_500 })
      .then(() => true)
      .catch(() => false);
    if (!visible) return false;

    try {
      const targetWord = mode === "reasoning" ? "reasoning" : "fast";
      const selected = await menu.evaluate((menuEl, target) => {
        const items = Array.from(
          menuEl.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
        );
        const match = items.find((el) => {
          const firstLine = ((el.innerText || el.textContent || "").split(/\r?\n/)[0] || "")
            .toLowerCase()
            .trim();
          return firstLine === target || firstLine.startsWith(`${target} `);
        });
        if (!match) return false;
        if (match.getAttribute("aria-checked") !== "true") {
          match.click();
        }
        return true;
      }, targetWord);

      await page.waitForTimeout(120);
      return selected;
    } finally {
      if (await menu.isVisible().catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(100);
      }
    }
  }
}
