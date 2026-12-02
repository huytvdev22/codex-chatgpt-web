import type { Page } from "playwright-core";
import type { DiscoveredModelEntry } from "../../models/types";
import { DUCK_AI_HOME_URL, isDuckAiOriginUrl } from "./conversation-url";
import { DUCK_AI_SELECTORS } from "./selectors";

export interface RawDuckAiDomModelItem {
  readonly label: string;
  readonly sublabel?: string;
  readonly isChecked?: boolean;
  readonly isDisabled?: boolean;
}

const KNOWN_BADGE_SUFFIX_PATTERN =
  /\s+(Best for everyday use|Solid but hits limits sooner|Fastest|Reasoning)\s*$/i;

function splitLabelAndSublabel(raw: RawDuckAiDomModelItem): {
  uiLabel: string;
  sublabel?: string;
} {
  let uiLabel = raw.label.replace(/\s+/g, " ").trim();
  let sublabel = raw.sublabel?.replace(/\s+/g, " ").trim();

  if (!sublabel) {
    const suffixMatch = KNOWN_BADGE_SUFFIX_PATTERN.exec(uiLabel);
    if (suffixMatch) {
      sublabel = suffixMatch[1]!.trim();
      uiLabel = uiLabel.slice(0, suffixMatch.index).trim();
    }
  }

  return {
    uiLabel,
    ...(sublabel ? { sublabel } : {}),
  };
}

export function normalizeDuckAiSlugFromLabel(uiLabel: string): string {
  const slugPart = uiLabel
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `duck-ai/${slugPart || "custom"}`;
}

/**
 * Chuẩn hóa danh sách model đọc từ menu `Choose a model` trên `https://duck.ai/`
 * thành `DiscoveredModelEntry[]`.
 */
export function buildDuckAiDiscoveredModels(
  rawItems: readonly RawDuckAiDomModelItem[],
): DiscoveredModelEntry[] {
  const cleaned = rawItems
    .filter((item) => !item.isDisabled && item.label.trim().length > 0)
    .map((item) => {
      const parsed = splitLabelAndSublabel(item);
      return {
        ...item,
        ...parsed,
      };
    })
    .filter((item) => item.uiLabel.length > 0);

  if (cleaned.length === 0) {
    return [
      {
        slug: "duck-ai/gpt-6-luna",
        providerId: "duck-ai",
        displayName: "Duck.ai - GPT-6 Luna",
        description: "Best for everyday use — GPT-6 Luna qua Duck.ai",
        uiLabel: "GPT-6 Luna",
        isAccountDefault: true,
        contextWindow: 128_000,
        inputModalities: ["text", "image"],
        defaultReasoningLevel: "low",
      },
    ];
  }

  const defaultItem = cleaned.find((item) => item.isChecked) ?? cleaned[0]!;
  const results: DiscoveredModelEntry[] = [];
  const seen = new Set<string>();

  for (const item of cleaned) {
    const slug = normalizeDuckAiSlugFromLabel(item.uiLabel);
    if (seen.has(slug)) continue;
    seen.add(slug);

    results.push({
      slug,
      providerId: "duck-ai",
      displayName: `Duck.ai - ${item.uiLabel}`,
      description: item.sublabel
        ? `${item.sublabel} — ${item.uiLabel} qua Duck.ai`
        : `${item.uiLabel} qua Duck.ai`,
      uiLabel: item.uiLabel,
      isAccountDefault: item === defaultItem,
      contextWindow: 128_000,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "low",
    });
  }

  return results;
}

/**
 * Auto-Discovery quét danh sách model hiện có trong menu `Choose a model` của Duck.ai.
 */
export class DuckAiModelDiscovery {
  public async discoverModels(page: Page): Promise<DiscoveredModelEntry[]> {
    const initialUrl = typeof page.url === "function" ? page.url() : "";
    if (!initialUrl || !isDuckAiOriginUrl(initialUrl) || initialUrl.includes("chatID=")) {
      await page.goto(DUCK_AI_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
    }

    await page
      .locator(DUCK_AI_SELECTORS.composer)
      .first()
      .waitFor({ state: "visible", timeout: 15_000 })
      .catch(() => {});

    const triggerReady = await page.evaluate(() => {
      const form = document.querySelector("form");
      if (!form) return false;
      const buttons = Array.from(
        form.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]'),
      );
      const trigger = buttons.find((btn) => {
        const label = (btn.getAttribute("aria-label") || btn.textContent || "").trim();
        return !/^(?:tools|reasoning mode)$/i.test(label);
      });
      if (!trigger) return false;
      trigger.click();
      return true;
    });

    if (!triggerReady) {
      const composerVisible = await page
        .locator(DUCK_AI_SELECTORS.composer)
        .first()
        .isVisible()
        .catch(() => false);
      if (!composerVisible) {
        throw new Error("Duck.ai composer did not become ready during model refresh.");
      }
      return buildDuckAiDiscoveredModels([]);
    }

    try {
      const menu = page.locator(DUCK_AI_SELECTORS.modelMenu).first();
      await menu.waitFor({ state: "visible", timeout: 3_000 });

      const rawItems = await menu
        .evaluate((menuEl) => {
          return Array.from(
            menuEl.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
          ).map((el) => {
            const lines = (el.innerText || el.textContent || "")
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            return {
              label: lines[0] || "",
              ...(lines.length > 1 ? { sublabel: lines.slice(1).join(" ") } : {}),
              isChecked: el.getAttribute("aria-checked") === "true",
              isDisabled:
                el.getAttribute("aria-disabled") === "true" ||
                el.hasAttribute("disabled"),
            };
          });
        })
        .catch(() => []);

      return buildDuckAiDiscoveredModels(rawItems);
    } finally {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(100);
    }
  }
}
