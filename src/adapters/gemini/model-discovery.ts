import type { Page } from "playwright-core";
import type { DiscoveredModelEntry } from "../../models/types";
import { GEMINI_HOME_URL, isGeminiAuthUrl } from "./conversation-url";
import { GEMINI_SELECTORS } from "./selectors";

export interface RawGeminiDomModeItem {
  readonly label: string;
  readonly sublabel?: string;
  readonly modeId?: string;
  readonly isChecked?: boolean;
  readonly isDisabled?: boolean;
}

function cleanGeminiUiLabel(raw: RawGeminiDomModeItem): string {
  const sub = raw.sublabel?.replace(/\b(?:new|beta|default|mới)\b/gi, "").trim();
  const lbl = raw.label.replace(/\b(?:new|beta|default|mới)\b/gi, "").trim();
  if (/^(?:auto|tự động)$/i.test(lbl)) {
    return "Auto";
  }
  if (sub && !/adapts to your needs|thích ứng với nhu cầu/i.test(sub)) {
    return sub;
  }
  return lbl;
}

export function normalizeGeminiSlugFromLabel(uiLabel: string): string {
  const slugPart = uiLabel
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `gemini/${slugPart || "custom"}`;
}

/**
 * Chuẩn hóa danh sách mục đọc được từ Mode Picker của `gemini.google.com`
 * thành `DiscoveredModelEntry[]`:
 * - Giao diện mới (`Auto` / `Tự động`, `Helium` / `Heli`, `Neon`, ...):
 *   chuẩn hóa từng mục kèm `remoteModelId`, `hasThinkingSubmenu`, `isAutoOption`.
 * - Giao diện cổ điển không có submenu Thinking level (`Fast`, `Thinking`, `Pro`):
 *   trả về `gemini/auto` với `isAutoOption: false` (giữ mặc định, không chọn tên model hardcode).
 */
export function buildGeminiDiscoveredModels(
  rawItems: readonly RawGeminiDomModeItem[],
  hasThinkingSubmenu = true,
): DiscoveredModelEntry[] {
  const cleaned = rawItems
    .filter(
      (item) =>
        !item.isDisabled &&
        !(item.modeId && /^upsell_/i.test(item.modeId.trim())) &&
        item.label.trim().length > 0,
    )
    .map((item) => ({
      ...item,
      uiLabel: cleanGeminiUiLabel(item),
    }))
    .filter((item) => item.uiLabel.length > 0);

  if (cleaned.length === 0) {
    return [];
  }

  // Giao diện cổ điển không có submenu Thinking level mà dùng Fast / Thinking / Pro trực tiếp
  const legacyModePattern = /^(?:fast|thinking|pro|flash)\b/i;
  if (
    !hasThinkingSubmenu &&
    cleaned.every((item) => legacyModePattern.test(item.uiLabel))
  ) {
    const modeNames = cleaned.map((item) => item.uiLabel).join(" / ");
    return [
      {
        slug: "gemini/auto",
        providerId: "gemini",
        displayName: "Gemini Web - Auto",
        description: `Gemini Web (${modeNames})`,
        uiLabel: "Auto",
        isAccountDefault: true,
        isAutoOption: false,
        hasThinkingSubmenu: false,
        contextWindow: 1_000_000,
        inputModalities: ["text", "image"],
        defaultReasoningLevel: "medium",
      },
    ];
  }

  // Giao diện có danh sách model cụ thể (vd Auto, Helium/Heli, Neon...): ưu tiên Auto làm mặc định (có ở cả Free lẫn Pro)
  const defaultItem =
    cleaned.find((item) => /^auto$/i.test(item.uiLabel)) ??
    cleaned.find((item) => item.isChecked) ??
    cleaned[0]!;

  const results: DiscoveredModelEntry[] = [];
  const seen = new Set<string>();

  for (const item of cleaned) {
    const isAutoOption = /^auto$/i.test(item.uiLabel);
    const isPrimary = item === defaultItem;
    const slug = isAutoOption
      ? "gemini/auto"
      : normalizeGeminiSlugFromLabel(item.uiLabel);
    if (seen.has(slug)) continue;
    seen.add(slug);

    const displayName = `Gemini Web - ${item.uiLabel}`;
    const descParts = [item.label, item.sublabel]
      .map((part) => part?.trim())
      .filter(Boolean);

    results.push({
      slug,
      providerId: "gemini",
      displayName,
      description: descParts.join(" — ") || `${item.uiLabel} qua Gemini Web`,
      uiLabel: item.uiLabel,
      ...(item.modeId ? { remoteModelId: item.modeId } : {}),
      isAccountDefault: isPrimary,
      isAutoOption,
      hasThinkingSubmenu: isAutoOption ? false : hasThinkingSubmenu,
      contextWindow: 1_000_000,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
    });
  }

  return results;
}

/**
 * Auto-Discovery quét các model/mode hiện có trong Mode Picker của Gemini Web (`gemini.google.com`).
 */
export class GeminiModelDiscovery {
  public async discoverModels(page: Page): Promise<DiscoveredModelEntry[]> {
    const initialUrl = typeof page.url === "function" ? page.url() : "";
    if (!initialUrl || !initialUrl.startsWith("https://gemini.google.com")) {
      await page.goto(GEMINI_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
    }

    await page
      .locator(`${GEMINI_SELECTORS.composer}, ${GEMINI_SELECTORS.modePickerTrigger}`)
      .first()
      .waitFor({ state: "visible", timeout: 15_000 })
      .catch(() => {});

    const currentUrl = typeof page.url === "function" ? page.url() : "";
    if (isGeminiAuthUrl(currentUrl)) {
      throw new Error(
        "Gemini session is signed out. Sign in with Chrome before refreshing models.",
      );
    }

    const trigger = page.locator(GEMINI_SELECTORS.modePickerTrigger).first();
    await trigger.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
    if (!(await trigger.isVisible().catch(() => false))) {
      const composerVisible = await page
        .locator(GEMINI_SELECTORS.composer)
        .first()
        .isVisible()
        .catch(() => false);
      if (!composerVisible) {
        throw new Error(
          "Gemini composer did not become ready during model refresh.",
        );
      }
      return buildGeminiDiscoveredModels([]);
    }

    let menuOpened = false;
    try {
      const menu = page.locator(GEMINI_SELECTORS.modeMenu).first();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await trigger.click({ timeout: 3_000 });
        menuOpened = true;
        const visible = await menu
          .waitFor({ state: "visible", timeout: 2_500 })
          .then(() => true)
          .catch(() => false);
        if (visible) break;
        await page.waitForTimeout(350);
      }
      await menu.waitFor({ state: "visible", timeout: 2_000 });

    const probe = await menu
      .evaluate((menuEl, selectors) => {
        const hasThinkingSubmenu = Boolean(
          menuEl.querySelector(selectors.thinkingLevelTrigger),
        );
        const items = Array.from(
          menuEl.querySelectorAll<HTMLElement>(selectors.modeRadioItem),
        )
          .filter(
            (el) =>
              !el.closest(".submenu-container, [data-nested]") &&
              el.closest('gem-menu[role="menu"], [role="menu"]') === menuEl,
          )
          .map((el) => {
            const labelEl = el.querySelector<HTMLElement>(".label");
            const sublabelEl = el.querySelector<HTMLElement>(".sublabel");
            const spanLines = Array.from(el.querySelectorAll<HTMLElement>("span"))
              .filter((span) => span.getAttribute("aria-hidden") !== "true")
              .map((span) => (span.innerText || span.textContent || "").trim())
              .filter((text) => text.length > 0 && !/^(?:check(?:_small)?|done)$/i.test(text));
            const fallbackLines = (el.innerText || el.textContent || "")
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0 && !/^(?:check(?:_small)?|done)$/i.test(line));
            const textLines = spanLines.length > 0 ? spanLines : fallbackLines;
            const label =
              (labelEl?.innerText || labelEl?.textContent || "").trim() ||
              textLines[0] ||
              "";
            const sublabel =
              (sublabelEl?.innerText || sublabelEl?.textContent || "").trim() ||
              textLines.slice(1).join(" ") ||
              undefined;
            const testId = el.getAttribute("data-test-id") || "";
            const testIdMatch = /^bard-mode-option-(.+)$/i.exec(testId);
            const modeId = el.getAttribute("data-mode-id") || testIdMatch?.[1] || undefined;
            const isUpsell =
              Boolean(modeId && /^upsell_/i.test(modeId)) ||
              Boolean(el.querySelector('[data-test-id*="upsell" i]'));
            return {
              label,
              ...(sublabel ? { sublabel } : {}),
              ...(modeId ? { modeId } : {}),
              isChecked: el.getAttribute("aria-checked") === "true",
              isDisabled: el.getAttribute("aria-disabled") === "true" || isUpsell,
            };
          });
        return { hasThinkingSubmenu, items };
      }, {
        thinkingLevelTrigger: GEMINI_SELECTORS.thinkingLevelTrigger,
        modeRadioItem: GEMINI_SELECTORS.modeRadioItem,
      })
      .catch(() => ({ hasThinkingSubmenu: true, items: [] }));

    return buildGeminiDiscoveredModels(probe.items, probe.hasThinkingSubmenu);
    } finally {
      if (menuOpened) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(100);
      }
    }
  }
}
