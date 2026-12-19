import type { Locator, Page } from "playwright-core";
import { PerformanceTurnContext } from "../web/execution/performance-turn-context";
import {
  clickWithVerifiedCdpFallback,
  type VerifiedClickState,
} from "../web/browser/verified-cdp-click";
import {
  ClaudeCapabilityDocumentCache,
  type ClaudeCapabilityCacheScope,
} from "./capability-document-cache";
import type {
  ClaudeCapabilityTarget,
  ClaudeEffortLevel,
} from "./model-provider";
import { CLAUDE_SELECTORS } from "./selectors";

const DEFAULT_SELECTOR_READY_TIMEOUT_MS = 10_000;
const SELECTOR_READY_POLL_MS = 150;
const MAX_INSTANT_MOCK_POLLS = 5;
const PICKER_READ_TIMEOUT_MS = 1_500;

const EFFORT_LABELS: Record<ClaudeEffortLevel, RegExp> = {
  low: /^low\b/i,
  medium: /^medium\b/i,
  high: /^high\b/i,
  extra: /^extra\b/i,
};
const EFFORT_TRIGGER_REGEX = /^\s*effort(?:\b|(?=[A-Z]))/i;
const MORE_MODELS_TRIGGER_REGEX = /^\s*more\s+models(?:\b|(?=[A-Z]))/i;

export interface ClaudeCapabilityResult {
  readonly modelSelected: boolean;
  readonly effortAdjusted: boolean;
  readonly reason?: string;
}

export interface ClaudeCapabilityEnsureOptions {
  readonly readyTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly cacheScope?: ClaudeCapabilityCacheScope;
}

export interface ClaudeTriggerState {
  readonly rawLabel: string;
  readonly modelText: string;
  readonly effort?: ClaudeEffortLevel;
}

export function parseClaudeTriggerLabel(rawLabel: string): ClaudeTriggerState {
  const cleaned = rawLabel.replace(/\s+/g, " ").trim();
  const withoutPrefix = cleaned.replace(/^model:\s*/i, "").trim();
  const effortMatch = /\b(low|medium|high|extra|max)\s*$/i.exec(withoutPrefix);
  let effort: ClaudeEffortLevel | undefined;
  let modelText = withoutPrefix;
  if (effortMatch?.[1]) {
    const token = effortMatch[1].toLowerCase();
    if (token === "low" || token === "medium" || token === "high" || token === "extra") {
      effort = token;
    }
    modelText = withoutPrefix.slice(0, effortMatch.index).trim();
  }
  return { rawLabel: cleaned, modelText, effort };
}

function modelMatchesLabel(candidateText: string, targetLabel: string): boolean {
  const normalizedCandidate = candidateText.replace(/\s+/g, " ").trim().toLowerCase();
  const normalizedTarget = targetLabel.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalizedCandidate || !normalizedTarget) return false;
  if (normalizedCandidate === normalizedTarget) return true;
  if (normalizedCandidate.startsWith(`${normalizedTarget} `)) return true;
  const firstLine = candidateText.split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim().toLowerCase() ?? "";
  return firstLine === normalizedTarget;
}

/**
 * Điều khiển dropdown chọn Model và submenu Effort trên Claude Web (`claude.ai`).
 */
export class ClaudeCapabilityPicker {
  private readonly appliedByPage = new WeakMap<Page, string>();
  private readonly documentCache = new ClaudeCapabilityDocumentCache();

  public clearCache(page: Page): void {
    this.appliedByPage.delete(page);
  }

  public async invalidateDocumentCache(page: Page): Promise<void> {
    this.clearCache(page);
    await this.documentCache.clear(page);
  }

  public async commitDocumentCache(
    page: Page,
    conversationKey: string,
    conversationId: string,
  ): Promise<void> {
    const committed = await this.documentCache.commit(page, conversationKey, conversationId);
    PerformanceTurnContext.get(page)?.setCapabilityCacheCommitted(committed);
  }

  public async ensureCapability(
    page: Page,
    target: ClaudeCapabilityTarget,
    options?: ClaudeCapabilityEnsureOptions,
  ): Promise<boolean> {
    const result = await this.ensureCapabilityDetailed(page, target, options);
    return result.modelSelected && result.effortAdjusted;
  }

  public async ensureCapabilityDetailed(
    page: Page,
    target: ClaudeCapabilityTarget,
    options?: ClaudeCapabilityEnsureOptions,
  ): Promise<ClaudeCapabilityResult> {
    const metrics = PerformanceTurnContext.get(page);
    if (target.skipCapabilitySelection) {
      metrics?.setCapabilityCacheOutcome("not-applicable");
      return { modelSelected: true, effortAdjusted: true };
    }

    const scope = options?.cacheScope;
    const trigger = await this.waitForTriggerReady(page, options);
    if (!trigger) {
      metrics?.setCapabilityCacheOutcome(
        scope ? "miss" : "not-applicable",
        scope ? "picker-unavailable" : "unmanaged",
      );
      if (scope) await this.invalidateDocumentCache(page);
      return {
        modelSelected: false,
        effortAdjusted: false,
        reason: `Không tìm thấy Model Selector trên Claude Web để chuyển sang '${target.modelLabel}'.`,
      };
    }

    const cacheKey = `${target.modelSlug}:${target.effort}`;
    const triggerState = await this.readTriggerState(trigger);
    if (scope) {
      if (
        triggerState.effort === target.effort &&
        modelMatchesLabel(triggerState.modelText, target.modelLabel) &&
        await this.documentCache.consume(page, scope, cacheKey, target.effort)
      ) {
        metrics?.setCapabilityCacheOutcome("hit");
        return { modelSelected: true, effortAdjusted: true };
      }
      metrics?.setCapabilityCacheOutcome(
        "miss",
        !scope.launcherReused
          ? "cold-allocation"
          : !scope.existingConversationId
            ? "missing-conversation"
            : triggerState.effort !== target.effort
              ? "effort-mismatch"
              : "document-guard-rejected",
      );
      await this.invalidateDocumentCache(page);
    } else if (
      this.appliedByPage.get(page) === cacheKey &&
      triggerState.effort === target.effort &&
      modelMatchesLabel(triggerState.modelText, target.modelLabel)
    ) {
      metrics?.setCapabilityCacheOutcome("hit");
      return { modelSelected: true, effortAdjusted: true };
    }

    if (
      modelMatchesLabel(triggerState.modelText, target.modelLabel) &&
      triggerState.effort === target.effort
    ) {
      this.appliedByPage.set(page, cacheKey);
      if (scope) {
        const armed = await this.documentCache.arm(page, scope, cacheKey, target.effort);
        metrics?.setCapabilityCacheArmed(armed);
      }
      return { modelSelected: true, effortAdjusted: true };
    }

    const modelAlreadySelected = modelMatchesLabel(triggerState.modelText, target.modelLabel);
    let modelSelected = modelAlreadySelected;

    try {
      if (!modelAlreadySelected) {
        const selectRes = await this.selectModel(page, trigger, target.modelLabel, options?.signal);
        if (!selectRes.selected) {
          return {
            modelSelected: false,
            effortAdjusted: false,
            reason: selectRes.reason,
          };
        }
        modelSelected = true;
      }

      let effortAdjusted = triggerState.effort === target.effort;
      if (!effortAdjusted || !modelAlreadySelected) {
        effortAdjusted = await this.selectEffort(page, trigger, target.effort, options?.signal);
      }

      await this.closeMenusIfOpen(page);

      if (modelSelected && effortAdjusted) {
        this.appliedByPage.set(page, cacheKey);
        if (scope) {
          const armed = await this.documentCache.arm(page, scope, cacheKey, target.effort);
          metrics?.setCapabilityCacheArmed(armed);
        }
      } else if (!effortAdjusted) {
        this.appliedByPage.delete(page);
      }
      return { modelSelected, effortAdjusted };
    } finally {
      await this.closeMenusIfOpen(page);
    }
  }

  private async waitForTriggerReady(
    page: Page,
    options?: ClaudeCapabilityEnsureOptions,
  ): Promise<Locator | null> {
    const timeoutMs = options?.readyTimeoutMs ?? DEFAULT_SELECTOR_READY_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let instantPolls = 0;

    while (Date.now() < deadline) {
      if (options?.signal?.aborted) {
        throw new DOMException("Claude capability selection aborted", "AbortError");
      }
      const trigger = page.locator(CLAUDE_SELECTORS.modelSelectorTrigger).first();
      const visible = await trigger.isVisible().catch(() => false);
      if (visible) {
        const disabled = await trigger
          .evaluate(
            (el) => (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true",
            undefined,
            { timeout: PICKER_READ_TIMEOUT_MS },
          )
          .catch(() => true);
        if (!disabled) return trigger;
      }
      const t0 = Date.now();
      await page.waitForTimeout(SELECTOR_READY_POLL_MS);
      if (Date.now() - t0 < 10) {
        instantPolls += 1;
        if (instantPolls >= MAX_INSTANT_MOCK_POLLS) break;
      }
    }
    return null;
  }

  private async readTriggerState(trigger: Locator): Promise<ClaudeTriggerState> {
    const aria = await trigger
      .getAttribute("aria-label", { timeout: PICKER_READ_TIMEOUT_MS })
      .catch(() => null);
    if (aria?.trim()) return parseClaudeTriggerLabel(aria);
    const text = await trigger
      .innerText({ timeout: PICKER_READ_TIMEOUT_MS })
      .catch(() => "");
    return parseClaudeTriggerLabel(text || "");
  }

  private async openPickerMenu(page: Page, trigger: Locator, signal?: AbortSignal): Promise<boolean> {
    const isExpanded = await trigger
      .getAttribute("aria-expanded", { timeout: PICKER_READ_TIMEOUT_MS })
      .catch(() => null);
    if (isExpanded === "true") {
      const menuVisible = await page.locator(CLAUDE_SELECTORS.openMenu).first().isVisible().catch(() => false);
      if (menuVisible) return true;
    }

    try {
      await clickWithVerifiedCdpFallback(page, trigger, {
        timeoutMs: 3_000,
        fallbackTimeoutMs: 4_000,
        signal,
        verifyPlaywright: () =>
          page
            .locator(CLAUDE_SELECTORS.openMenu)
            .first()
            .waitFor({ state: "visible", timeout: 2_500 }),
        readState: async (): Promise<VerifiedClickState> => {
          const visible = await trigger.isVisible().catch(() => false);
          if (!visible) return "unsafe";
          const expanded = await trigger
            .getAttribute("aria-expanded", { timeout: PICKER_READ_TIMEOUT_MS })
            .catch(() => null);
          const menuVisible = await page
            .locator(CLAUDE_SELECTORS.openMenu)
            .first()
            .isVisible()
            .catch(() => false);
          if (expanded === "true" && menuVisible) return "satisfied";
          if (!menuVisible) return "ready";
          return "unsafe";
        },
      });
      return true;
    } catch {
      return await page.locator(CLAUDE_SELECTORS.openMenu).first().isVisible().catch(() => false);
    }
  }

  private async selectModel(
    page: Page,
    trigger: Locator,
    modelLabel: string,
    signal?: AbortSignal,
  ): Promise<{ selected: boolean; reason?: string }> {
    const opened = await this.openPickerMenu(page, trigger, signal);
    if (!opened) {
      return { selected: false, reason: "Không mở được menu chọn model trên Claude Web." };
    }

    const directHit = await this.findAndClickModelRadio(page, modelLabel);
    if (directHit.status === "selected") return { selected: true };
    if (directHit.status === "locked") {
      return {
        selected: false,
        reason: `Model '${modelLabel}' bị khóa theo gói tài khoản Claude hiện tại (cần Upgrade).`,
      };
    }

    const moreModels = await this.findSubmenuTrigger(page, MORE_MODELS_TRIGGER_REGEX);
    if (moreModels) {
      await this.openSubmenu(page, moreModels, signal);
      const subHit = await this.findAndClickModelRadio(page, modelLabel);
      if (subHit.status === "selected") return { selected: true };
      if (subHit.status === "locked") {
        return {
          selected: false,
          reason: `Model '${modelLabel}' bị khóa theo gói tài khoản Claude hiện tại (cần Upgrade).`,
        };
      }
    }

    return {
      selected: false,
      reason: `Không tìm thấy model '${modelLabel}' khả dụng trong menu Claude Web.`,
    };
  }

  private async findAndClickModelRadio(
    page: Page,
    modelLabel: string,
  ): Promise<{ status: "selected" | "locked" | "not_found" }> {
    const menus = page.locator(CLAUDE_SELECTORS.openMenu);
    const menuCount = await menus.count().catch(() => 0);

    for (let m = menuCount - 1; m >= 0; m -= 1) {
      const menu = menus.nth(m);
      const radios = menu.locator('[role="menuitemradio"]');
      const radioCount = await radios.count().catch(() => 0);
      for (let i = 0; i < radioCount; i += 1) {
        const item = radios.nth(i);
        const text =
          (await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "";
        if (modelMatchesLabel(text, modelLabel)) {
          await item.click({ timeout: 2_500 });
          await page.waitForTimeout(120);
          return { status: "selected" };
        }
      }

      const regularItems = menu.locator('[role="menuitem"]');
      const itemCount = await regularItems.count().catch(() => 0);
      for (let i = 0; i < itemCount; i += 1) {
        const item = regularItems.nth(i);
        const text =
          (await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "";
        if (modelMatchesLabel(text, modelLabel) && /\bupgrade\b/i.test(text)) {
          return { status: "locked" };
        }
      }
    }
    return { status: "not_found" };
  }

  private createTimeoutError(message: string): Error {
    const err = new Error(message);
    err.name = "TimeoutError";
    return err;
  }

  private async waitBriefly(page: Page, ms: number): Promise<void> {
    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(ms).catch(() => {});
    }
  }

  /**
   * Tìm menu item mở submenu bằng `innerText` (fallback `textContent`)
   * để tránh lỗi `.filter({ hasText: /\beffort\b/i })` khi Base UI nối sát span (`"EffortMedium"`).
   */
  private async findSubmenuTrigger(page: Page, pattern: RegExp): Promise<Locator | null> {
    const candidates = page.locator(
      `${CLAUDE_SELECTORS.openMenu} [role="menuitem"][aria-haspopup="menu"]`,
    );
    const count =
      typeof candidates.count === "function" ? await candidates.count().catch(() => 0) : 0;
    if (count > 0 && typeof candidates.nth === "function") {
      for (let i = 0; i < count; i += 1) {
        const item = candidates.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        const inner =
          typeof item.innerText === "function"
            ? await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")
            : "";
        const rawText =
          inner?.trim() ||
          (typeof item.textContent === "function"
            ? (await item.textContent({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || ""
            : "");
        if (pattern.test(rawText.replace(/\s+/g, " ").trim())) {
          return item;
        }
      }
      return null;
    }

    const filtered = candidates.filter?.({ hasText: pattern }).first?.();
    if (filtered && (await filtered.isVisible().catch(() => false))) {
      return filtered;
    }
    return null;
  }

  private async resolveSubmenu(page: Page): Promise<Locator | null> {
    const nested = page.locator(`${CLAUDE_SELECTORS.openMenu}[data-nested]`).first();
    if (await nested.isVisible().catch(() => false)) {
      return nested;
    }
    const menus = page.locator(CLAUDE_SELECTORS.openMenu);
    const menuCount = typeof menus.count === "function" ? await menus.count().catch(() => 0) : 0;
    if (menuCount >= 2 && typeof menus.nth === "function") {
      for (let i = menuCount - 1; i >= 1; i -= 1) {
        const candidate = menus.nth(i);
        if (await candidate.isVisible().catch(() => false)) {
          return candidate;
        }
      }
    }
    return null;
  }

  private async openSubmenu(
    page: Page,
    triggerItem: Locator,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (await this.resolveSubmenu(page)) return true;

    if (typeof triggerItem.hover === "function") {
      await triggerItem.hover({ timeout: 1_000 }).catch(() => {});
      await this.waitBriefly(page, 150);
      if (await this.resolveSubmenu(page)) return true;
    }

    try {
      await clickWithVerifiedCdpFallback(page, triggerItem, {
        timeoutMs: 2_000,
        fallbackTimeoutMs: 4_000,
        signal,
        verifyPlaywright: async () => {
          const deadline = Date.now() + 1_500;
          while (Date.now() < deadline) {
            signal?.throwIfAborted();
            if (await this.resolveSubmenu(page)) return;
            await this.waitBriefly(page, 80);
          }
          if (!(await this.resolveSubmenu(page))) {
            throw this.createTimeoutError("Claude submenu did not open");
          }
        },
        readState: async (): Promise<VerifiedClickState> => {
          if (typeof page.evaluate === "function") {
            return await page.evaluate((menuSel): VerifiedClickState => {
              const visible = (el: Element) => {
                const r = el.getBoundingClientRect();
                const s = getComputedStyle(el);
                return (
                  r.width > 0 &&
                  r.height > 0 &&
                  s.display !== "none" &&
                  s.visibility !== "hidden" &&
                  s.opacity !== "0"
                );
              };
              const visibleMenus = Array.from(document.querySelectorAll(menuSel)).filter(visible);
              if (visibleMenus.some((el) => el.hasAttribute("data-nested")) || visibleMenus.length >= 2) {
                return "satisfied";
              }
              if (visibleMenus.length === 1) return "ready";
              return "unsafe";
            }, CLAUDE_SELECTORS.openMenu);
          }
          if (await this.resolveSubmenu(page)) return "satisfied";
          const mainVisible = await page
            .locator(CLAUDE_SELECTORS.openMenu)
            .first()
            .isVisible()
            .catch(() => false);
          return mainVisible ? "ready" : "unsafe";
        },
      });
    } catch {
      // Kiểm tra trực tiếp trạng thái submenu bên dưới
    }

    await this.waitBriefly(page, 120);
    return Boolean(await this.resolveSubmenu(page));
  }

  private async clickEffortRadio(
    page: Page,
    trigger: Locator,
    item: Locator,
    effort: ClaudeEffortLevel,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const isEffortApplied = async (): Promise<boolean> => {
      if (typeof page.evaluate === "function") {
        return await page.evaluate(
          (sel) => {
            const visible = (el: Element) => {
              const r = el.getBoundingClientRect();
              const s = getComputedStyle(el);
              return (
                r.width > 0 &&
                r.height > 0 &&
                s.display !== "none" &&
                s.visibility !== "hidden" &&
                s.opacity !== "0"
              );
            };
            const triggerEl = document.querySelector(sel.trigger);
            const triggerText = (
              triggerEl?.getAttribute("aria-label") ||
              triggerEl?.textContent ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim();
            const match = /\b(low|medium|high|extra|max)\s*$/i.exec(triggerText);
            const currentEffort =
              match?.[1]?.toLowerCase() === "max" ? "extra" : match?.[1]?.toLowerCase();
            if (currentEffort === sel.effort) return true;

            const visibleMenus = Array.from(document.querySelectorAll(sel.menu)).filter(visible);
            if (visibleMenus.length === 0) {
              return !currentEffort;
            }
            return false;
          },
          {
            trigger: CLAUDE_SELECTORS.modelSelectorTrigger,
            menu: CLAUDE_SELECTORS.openMenu,
            effort,
          },
        );
      }

      const submenuVisible = Boolean(await this.resolveSubmenu(page));
      if (submenuVisible) {
        const checked =
          typeof item.getAttribute === "function"
            ? await item
                .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
                .catch(() => null)
            : null;
        return checked === "true";
      }

      const mainMenuVisible = await page
        .locator(CLAUDE_SELECTORS.openMenu)
        .first()
        .isVisible()
        .catch(() => false);
      if (mainMenuVisible) return false;

      const after = await this.readTriggerState(trigger);
      return after.effort === effort || !after.effort;
    };

    try {
      await clickWithVerifiedCdpFallback(page, item, {
        timeoutMs: 2_000,
        fallbackTimeoutMs: 4_000,
        signal,
        verifyPlaywright: async () => {
          const deadline = Date.now() + 1_500;
          while (Date.now() < deadline) {
            signal?.throwIfAborted();
            if (await isEffortApplied()) return;
            await this.waitBriefly(page, 80);
          }
          if (!(await isEffortApplied())) {
            throw this.createTimeoutError(`Claude effort '${effort}' postcondition timed out`);
          }
        },
        readState: async (): Promise<VerifiedClickState> => {
          if (typeof page.evaluate === "function") {
            return await page.evaluate(
              (sel): VerifiedClickState => {
                const visible = (el: Element) => {
                  const r = el.getBoundingClientRect();
                  const s = getComputedStyle(el);
                  return (
                    r.width > 0 &&
                    r.height > 0 &&
                    s.display !== "none" &&
                    s.visibility !== "hidden" &&
                    s.opacity !== "0"
                  );
                };
                const triggerEl = document.querySelector(sel.trigger);
                const triggerText = (
                  triggerEl?.getAttribute("aria-label") ||
                  triggerEl?.textContent ||
                  ""
                )
                  .replace(/\s+/g, " ")
                  .trim();
                const match = /\b(low|medium|high|extra|max)\s*$/i.exec(triggerText);
                const currentEffort =
                  match?.[1]?.toLowerCase() === "max" ? "extra" : match?.[1]?.toLowerCase();
                if (currentEffort === sel.effort) return "satisfied";

                const visibleMenus = Array.from(document.querySelectorAll(sel.menu)).filter(visible);
                if (visibleMenus.length === 0) {
                  return currentEffort && currentEffort !== sel.effort ? "unsafe" : "satisfied";
                }
                const nested = visibleMenus.filter((m) => m.hasAttribute("data-nested"));
                const submenus =
                  nested.length > 0
                    ? nested
                    : visibleMenus.length >= 2
                      ? [visibleMenus[visibleMenus.length - 1]!]
                      : [];
                if (submenus.length === 0) {
                  return "unsafe";
                }
                const submenuEl = submenus[submenus.length - 1]!;
                const targetRe = new RegExp(`^${sel.effort}\\b`, "i");
                const radios = Array.from(
                  submenuEl.querySelectorAll('[role="menuitemradio"]'),
                ).filter(visible);
                const targetRadio = radios.find((el) =>
                  targetRe.test(((el as HTMLElement).innerText || el.textContent || "").trim()),
                );
                if (!targetRadio) return "unsafe";
                if (targetRadio.getAttribute("aria-checked") === "true") return "satisfied";
                if (targetRadio.closest(':disabled, [aria-disabled="true"], [inert]')) {
                  return "unsafe";
                }
                return "ready";
              },
              {
                trigger: CLAUDE_SELECTORS.modelSelectorTrigger,
                menu: CLAUDE_SELECTORS.openMenu,
                effort,
              },
            );
          }

          if (await isEffortApplied()) return "satisfied";
          const submenu = await this.resolveSubmenu(page);
          return submenu ? "ready" : "unsafe";
        },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      return false;
    }

    await this.waitBriefly(page, 120);
    const after = await this.readTriggerState(trigger);
    if (after.effort && after.effort !== effort) {
      return false;
    }
    return true;
  }

  private async selectEffort(
    page: Page,
    trigger: Locator,
    effort: ClaudeEffortLevel,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const targetRegex = EFFORT_LABELS[effort];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const opened = await this.openPickerMenu(page, trigger, signal);
      if (!opened) return false;

      const effortMenuItem = await this.findSubmenuTrigger(page, EFFORT_TRIGGER_REGEX);
      if (!effortMenuItem) {
        return false;
      }

      const submenuOpened = await this.openSubmenu(page, effortMenuItem, signal);
      if (!submenuOpened) {
        await this.closeMenusIfOpen(page);
        continue;
      }

      const submenu = await this.resolveSubmenu(page);
      if (!submenu) {
        await this.closeMenusIfOpen(page);
        continue;
      }

      const radios = submenu.locator('[role="menuitemradio"]');
      const radioCount = await radios.count().catch(() => 0);
      let matchedItem: Locator | null = null;
      for (let i = 0; i < radioCount; i += 1) {
        const candidate = radios.nth(i);
        const text = (
          (await candidate.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || ""
        ).trim();
        if (targetRegex.test(text)) {
          matchedItem = candidate;
          break;
        }
      }
      if (!matchedItem) {
        return false;
      }

      const alreadyChecked = await matchedItem
        .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
        .catch(() => null);
      if (alreadyChecked === "true") {
        return true;
      }

      const clicked = await this.clickEffortRadio(page, trigger, matchedItem, effort, signal);
      if (clicked) {
        return true;
      }
      await this.closeMenusIfOpen(page);
    }
    return false;
  }

  private async closeMenusIfOpen(page: Page): Promise<void> {
    const open = await page.locator(CLAUDE_SELECTORS.openMenu).first().isVisible().catch(() => false);
    if (open) {
      await page.keyboard?.press("Escape").catch(() => {});
      await page.waitForTimeout(80).catch(() => {});
    }
  }
}
