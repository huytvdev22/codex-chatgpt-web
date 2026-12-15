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

const EFFORT_LABELS: Record<ClaudeEffortLevel, RegExp> = {
  low: /^low\b/i,
  medium: /^medium\b/i,
  high: /^high\b/i,
  extra: /^extra\b/i,
};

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

      if (modelSelected) {
        this.appliedByPage.set(page, cacheKey);
        if (scope && effortAdjusted) {
          const armed = await this.documentCache.arm(page, scope, cacheKey, target.effort);
          metrics?.setCapabilityCacheArmed(armed);
        }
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
          .evaluate((el) => (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true")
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
    const aria = await trigger.getAttribute("aria-label").catch(() => null);
    if (aria?.trim()) return parseClaudeTriggerLabel(aria);
    const text = await trigger.innerText().catch(() => "");
    return parseClaudeTriggerLabel(text || "");
  }

  private async openPickerMenu(page: Page, trigger: Locator, signal?: AbortSignal): Promise<boolean> {
    const isExpanded = await trigger.getAttribute("aria-expanded").catch(() => null);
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
          const expanded = await trigger.getAttribute("aria-expanded").catch(() => null);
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

    const moreModels = page
      .locator(`${CLAUDE_SELECTORS.openMenu} [role="menuitem"][aria-haspopup="menu"]`)
      .filter({ hasText: /more models/i })
      .first();
    if (await moreModels.isVisible().catch(() => false)) {
      await moreModels.click({ timeout: 2_000 }).catch(() => {});
      await page.waitForTimeout(150);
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
        const text = (await item.innerText().catch(() => "")) || "";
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
        const text = (await item.innerText().catch(() => "")) || "";
        if (modelMatchesLabel(text, modelLabel) && /\bupgrade\b/i.test(text)) {
          return { status: "locked" };
        }
      }
    }
    return { status: "not_found" };
  }

  private async selectEffort(
    page: Page,
    trigger: Locator,
    effort: ClaudeEffortLevel,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const opened = await this.openPickerMenu(page, trigger, signal);
    if (!opened) return false;

    const effortMenuItem = page
      .locator(`${CLAUDE_SELECTORS.openMenu} [role="menuitem"][aria-haspopup="menu"]`)
      .filter({ hasText: /\beffort\b/i })
      .first();
    if (!(await effortMenuItem.isVisible().catch(() => false))) {
      return false;
    }

    await effortMenuItem.click({ timeout: 2_000 }).catch(() => {});
    await page.waitForTimeout(150);

    const targetRegex = EFFORT_LABELS[effort];
    const menus = page.locator(CLAUDE_SELECTORS.openMenu);
    const menuCount = await menus.count().catch(() => 0);
    for (let m = menuCount - 1; m >= 0; m -= 1) {
      const menu = menus.nth(m);
      const radios = menu.locator('[role="menuitemradio"]');
      const radioCount = await radios.count().catch(() => 0);
      for (let i = 0; i < radioCount; i += 1) {
        const item = radios.nth(i);
        const text = ((await item.innerText().catch(() => "")) || "").trim();
        if (targetRegex.test(text)) {
          await item.click({ timeout: 2_500 });
          await page.waitForTimeout(120);
          return true;
        }
      }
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
