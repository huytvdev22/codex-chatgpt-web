import type { Page } from "playwright-core";
import type { DiscoveredModelEntry } from "../../models/types";
import { CLAUDE_HOME_URL, isClaudeAuthUrl } from "./conversation-url";
import { CLAUDE_SELECTORS } from "./selectors";

const MODEL_DISCOVERY_SELECTOR_READY_TIMEOUT_MS = 12_000;

export interface RawClaudeDomModelItem {
  readonly uiLabel: string;
  readonly description?: string;
  readonly isChecked?: boolean;
  readonly isAccountDefault?: boolean;
  readonly remoteModelId?: string;
}

const KNOWN_CLAUDE_UI_SLUGS: Record<string, string> = {
  "sonnet 5.5": "claude/sonnet-5.5",
  "haiku 5.5": "claude/haiku-5.5",
  "opus 5.5": "claude/opus-5.5",
  "sonnet 5": "claude/sonnet-5",
  "opus 5": "claude/opus-5",
  "fable 5.2": "claude/fable-5.2",
  "fable 5.1": "claude/fable-5.1",
  "fable 5": "claude/fable-5",
  "opus 4.8": "claude/opus-4.8",
  "opus 4.7": "claude/opus-4.7",
  "opus 4.6": "claude/opus-4.6",
  "opus 3": "claude/opus-3",
};

/**
 * Chuẩn hóa tên model trên dropdown Claude (`Sonnet 5.5`, `Haiku 5.5`, `Opus 5.5`...)
 * thành slug `claude/...`.
 */
export function normalizeClaudeSlugFromLabel(
  uiLabel: string,
  remoteModelId?: string,
): string {
  const cleanedRemote = (remoteModelId ?? "").trim().replace(/^claude\//i, "");
  if (cleanedRemote && /^[a-z0-9][a-z0-9._-]{1,}$/i.test(cleanedRemote)) {
    return `claude/${cleanedRemote.toLowerCase()}`;
  }
  const normalizedLabel = uiLabel.replace(/\s+/g, " ").trim().toLowerCase();
  if (KNOWN_CLAUDE_UI_SLUGS[normalizedLabel]) {
    return KNOWN_CLAUDE_UI_SLUGS[normalizedLabel];
  }
  const slugPart = normalizedLabel
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `claude/${slugPart || "default"}`;
}

/**
 * Chuẩn hóa danh sách item đọc được từ menu Claude Model Selector thành `DiscoveredModelEntry[]`.
 */
export function buildClaudeDiscoveredModels(
  rawItems: readonly RawClaudeDomModelItem[],
): DiscoveredModelEntry[] {
  const results: DiscoveredModelEntry[] = [];
  const seen = new Set<string>();

  for (const item of rawItems) {
    const uiLabel = item.uiLabel.replace(/\s+/g, " ").trim();
    if (!uiLabel) continue;
    const slug = normalizeClaudeSlugFromLabel(uiLabel, item.remoteModelId);
    if (seen.has(slug)) continue;
    seen.add(slug);

    results.push({
      slug,
      providerId: "claude",
      displayName: uiLabel.toLowerCase().startsWith("claude")
        ? uiLabel
        : `Claude Web - ${uiLabel}`,
      description: item.description?.trim() || `${uiLabel} qua Claude Web`,
      uiLabel,
      ...(item.isAccountDefault !== undefined
        ? { isAccountDefault: item.isAccountDefault }
        : item.isChecked
          ? { isAccountDefault: true }
          : {}),
      ...(item.remoteModelId?.trim()
        ? { remoteModelId: item.remoteModelId.trim() }
        : {}),
      contextWindow: 200_000,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
    });
  }

  return results;
}

/**
 * Logic Auto-Discovery quét các model khả dụng trên tài khoản Claude Web (`claude.ai`).
 */
export class ClaudeModelDiscovery {
  private async isCloudflareChallenge(page: Page): Promise<boolean> {
    return await page
      .evaluate((selector) => {
        const title = (document.title || "").toLowerCase();
        if (title.includes("just a moment")) return true;
        return Boolean(document.querySelector(selector));
      }, CLAUDE_SELECTORS.cloudflareChallenge)
      .catch(() => false);
  }

  public async discoverModels(
    page: Page,
    abortSignal?: AbortSignal,
    options?: { readonly readyTimeoutMs?: number },
  ): Promise<DiscoveredModelEntry[]> {
    if (abortSignal?.aborted) {
      throw new DOMException("Claude model refresh aborted", "AbortError");
    }

    const initialUrl = typeof page.url === "function" ? page.url() : "";
    if (!initialUrl || !initialUrl.startsWith("https://claude.ai")) {
      await page.goto(CLAUDE_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
    }

    if (isClaudeAuthUrl(page.url()) || (await this.isCloudflareChallenge(page))) {
      throw new Error(
        "[Claude] Chưa đăng nhập hoặc đang gặp xác minh bảo mật. Vui lòng đăng nhập Claude trên Launcher trước khi refresh models.",
      );
    }

    const trigger = page.locator(CLAUDE_SELECTORS.modelSelectorTrigger).first();
    const readyTimeout = options?.readyTimeoutMs ?? MODEL_DISCOVERY_SELECTOR_READY_TIMEOUT_MS;
    await trigger.waitFor({ state: "visible", timeout: readyTimeout }).catch(() => {});
    if (!(await trigger.isVisible().catch(() => false))) {
      throw new Error("[Claude] Không tìm thấy nút Model Selector để quét danh sách model.");
    }

    try {
      await trigger.click({ timeout: 3_000 });
      await page.locator(CLAUDE_SELECTORS.openMenu).first().waitFor({ state: "visible", timeout: 3_000 });

      const readVisibleRadios = async (): Promise<RawClaudeDomModelItem[]> =>
        await page.evaluate((menuSelector) => {
          const menus = Array.from(document.querySelectorAll<HTMLElement>(menuSelector));
          const items: Array<{
            uiLabel: string;
            description?: string;
            isChecked?: boolean;
          }> = [];
          for (const menu of menus) {
            const label = menu.getAttribute("aria-label") || "";
            if (/^effort\b/i.test(label)) continue;
            for (const radio of menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')) {
              const lines = (radio.innerText || "")
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean);
              const uiLabel = lines[0] || "";
              if (!uiLabel || /^(?:low|medium|high|extra|max)$/i.test(uiLabel)) continue;
              const description = lines.slice(1).join(" — ").trim() || undefined;
              const isChecked = radio.getAttribute("aria-checked") === "true";
              items.push({ uiLabel, description, isChecked });
            }
          }
          return items;
        }, CLAUDE_SELECTORS.openMenu);

      const collected = await readVisibleRadios();

      const moreModels = page
        .locator(`${CLAUDE_SELECTORS.openMenu} [role="menuitem"][aria-haspopup="menu"]`)
        .filter({ hasText: /more models/i })
        .first();
      if (await moreModels.isVisible().catch(() => false)) {
        await moreModels.click({ timeout: 2_000 }).catch(() => {});
        await page.waitForTimeout(180);
        const extraItems = await readVisibleRadios();
        collected.push(...extraItems);
      }

      if (collected.length === 0) {
        const triggerText = ((await trigger.getAttribute("aria-label").catch(() => null)) || "").trim();
        const fallbackLabel = triggerText
          .replace(/^model:\s*/i, "")
          .replace(/\b(low|medium|high|extra|max)\s*$/i, "")
          .trim();
        if (fallbackLabel) {
          collected.push({ uiLabel: fallbackLabel, isAccountDefault: true });
        }
      }

      return buildClaudeDiscoveredModels(collected);
    } finally {
      await page.keyboard?.press("Escape").catch(() => {});
    }
  }
}
