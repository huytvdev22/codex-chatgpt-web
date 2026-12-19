import type { Locator, Page } from "playwright-core";
import { PerformanceTurnContext } from "../web/execution/performance-turn-context";
import {
  clickWithVerifiedCdpFallback,
  type VerifiedClickState,
} from "../web/browser/verified-cdp-click";
import {
  GeminiCapabilityDocumentCache,
  type GeminiCapabilityCacheScope,
} from "./capability-document-cache";
import {
  dismissGeminiDiscoveryDialogIfVisible,
  geminiHumanDriver,
} from "./composer-input";
import { GEMINI_SELECTORS, stripGeminiUiIconTokens as stripUiIconTokens } from "./selectors";
import type { RawGeminiDomModeItem } from "./model-discovery";
import type {
  GeminiCapabilityTarget,
  GeminiThinkingEffort,
} from "./model-provider";

const EFFORT_LABELS: Record<GeminiThinkingEffort, RegExp> = {
  low: /^(?:low|fast|thấp|nhanh)\b/i,
  medium: /^(?:medium|thinking|trung\s*bình)\b/i,
  high: /^(?:high|pro|cao)\b/i,
};

const THINKING_TRIGGER_LABEL_REGEX = /(?:thinking|tư\s*duy|suy\s*luận)/i;
const THINKING_EFFORT_IN_TEXT_REGEX =
  /\b(low|fast|medium|high|thấp|nhanh|trung\s*bình|cao)\b/i;

function parseEffortFromUiText(rawText: string): GeminiThinkingEffort | undefined {
  const cleaned = stripUiIconTokens(rawText).toLowerCase();
  if (!cleaned) return undefined;
  const match = THINKING_EFFORT_IN_TEXT_REGEX.exec(cleaned);
  if (!match?.[1]) return undefined;
  const token = match[1];
  if (token === "low" || token === "fast" || token === "thấp" || token === "nhanh") {
    return "low";
  }
  if (token === "medium" || token === "trung bình") {
    return "medium";
  }
  if (token === "high" || token === "cao") {
    return "high";
  }
  return undefined;
}

function stripTriggerPrefix(rawText: string): string {
  return stripUiIconTokens(
    rawText.replace(
      /\b(?:open\s+mode\s+picker,?\s*currently|mở\s+(?:bộ|công\s+cụ)\s+chọn\s+chế\s+độ,?\s*hiện\s+tại\s+là|selected\s+model:|mô\s+hình\s+đã\s+chọn:)\b/gi,
      " ",
    ),
  );
}

interface GeminiTriggerSnapshot {
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly expanded: boolean;
  readonly primaryText: string;
  readonly secondaryText: string;
  readonly ariaLabel: string;
  readonly rawText: string;
  readonly parsedModelLabel: string;
  readonly parsedEffort?: GeminiThinkingEffort;
}

const AUTO_MODE_LABEL_REGEX =
  /(?:^|[\s\n])(?:auto|tự\s+động)(?:$|[\s\n])|adapts\s+to\s+your\s+needs|thích\s+ứng\s+với\s+nhu\s+cầu/i;

const DEFAULT_SELECTOR_READY_TIMEOUT_MS = 10_000;
const SELECTOR_READY_POLL_MS = 150;
const MAX_INSTANT_MOCK_POLLS = 5;
const PICKER_READ_TIMEOUT_MS = 1_500;
const THINKING_HOVER_TIMEOUT_MS = 450;
const MODE_PICKER_OPEN_TIMEOUT_MS = 1_500;
const SUBMENU_FALLBACK_SELECTOR =
  '.submenu-container gem-menu, [role="menu"][data-nested][data-open]';

export interface GeminiCapabilityResult {
  readonly modelSelected: boolean;
  readonly thinkingSelected: boolean;
  readonly quotaLimited?: boolean;
  readonly reason?: string;
}

export interface GeminiCapabilityEnsureOptions {
  readonly readyTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly cacheScope?: GeminiCapabilityCacheScope;
  readonly onObservedMenuModels?: (
    entries: readonly RawGeminiDomModeItem[],
    hasThinkingSubmenu: boolean,
  ) => void | Promise<void>;
}

/**
 * Điều khiển Mode Picker, Thinking level submenu và Temporary Chat trên Gemini Web (`gemini.google.com`).
 */
export class GeminiCapabilityPicker {
  private readonly appliedByPage = new WeakMap<Page, string>();
  private readonly documentCache = new GeminiCapabilityDocumentCache();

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

  /**
   * Bật Temporary Chat (best-effort) cho các lượt ephemeral (`retain: false`)
   * để không lưu rác vào lịch sử hội thoại Gemini.
   */
  public async ensureTemporaryChat(page: Page): Promise<boolean> {
    const alreadyOff = await page
      .locator(GEMINI_SELECTORS.tempChatOffButton)
      .first()
      .isVisible()
      .catch(() => false);
    if (alreadyOff) return true;

    const turnOnBtn = page.locator(GEMINI_SELECTORS.tempChatOnButton).first();
    if (!(await turnOnBtn.isVisible().catch(() => false))) {
      return false;
    }

    await geminiHumanDriver
      .click(page, turnOnBtn, {
        timeoutMs: 2_000,
        allowForceFallback: false,
        allowDomClickFallback: false,
      })
      .catch(() => {});
    const confirmed = await page
      .locator(GEMINI_SELECTORS.tempChatOffButton)
      .first()
      .waitFor({ state: "visible", timeout: 2_000 })
      .then(() => true)
      .catch(() => false);
    return confirmed;
  }

  public async ensureCapability(
    page: Page,
    target: GeminiCapabilityTarget,
    options?: GeminiCapabilityEnsureOptions,
  ): Promise<boolean> {
    const result = await this.ensureCapabilityDetailed(page, target, options);
    return result.modelSelected && result.thinkingSelected;
  }

  public async ensureCapabilityDetailed(
    page: Page,
    target: GeminiCapabilityTarget,
    options?: GeminiCapabilityEnsureOptions,
  ): Promise<GeminiCapabilityResult> {
    const metrics = PerformanceTurnContext.get(page);
    if (target.skipCapabilitySelection) {
      metrics?.setCapabilityCacheOutcome("not-applicable");
      return { modelSelected: true, thinkingSelected: true };
    }
    const scope = options?.cacheScope;
    let readiness = await this.waitForTriggerReady(page, options);
    if (
      !readiness.trigger &&
      (options?.readyTimeoutMs ?? DEFAULT_SELECTOR_READY_TIMEOUT_MS) > 0
    ) {
      await dismissGeminiDiscoveryDialogIfVisible(page, options?.signal).catch(
        () => false,
      );
      readiness = await this.waitForTriggerReady(page, {
        ...options,
        readyTimeoutMs: Math.min(
          2_500,
          options?.readyTimeoutMs ?? DEFAULT_SELECTOR_READY_TIMEOUT_MS,
        ),
      });
    }
    if (!readiness.trigger) {
      metrics?.setCapabilityCacheOutcome(
        scope ? "miss" : "not-applicable",
        scope ? "picker-unavailable" : "unmanaged",
      );
      if (scope) {
        await this.invalidateDocumentCache(page);
      } else {
        this.clearCache(page);
      }
      if (target.isAccountDefault && !target.remoteModelId) {
        return { modelSelected: true, thinkingSelected: false };
      }
      return {
        modelSelected: false,
        thinkingSelected: false,
        reason: `Không tìm thấy nút Mode Picker trên giao diện Gemini để chọn '${target.modelLabel || target.modelSlug}'.`,
      };
    }

    if (readiness.disabled) {
      metrics?.setCapabilityCacheOutcome(
        scope ? "miss" : "not-applicable",
        scope ? "picker-disabled" : "unmanaged",
      );
      if (scope) {
        await this.invalidateDocumentCache(page);
      } else {
        this.clearCache(page);
      }
      return {
        modelSelected: false,
        thinkingSelected: false,
        reason: `Mode Picker của Gemini chưa sẵn sàng hoặc đang bị vô hiệu hóa để chọn '${target.modelLabel || target.modelSlug}'.`,
      };
    }

    const cacheKey = `${target.modelSlug}:${target.remoteModelId ?? ""}:${target.thinkingEffort}`;
    const expectedLabel = target.modelLabel || "";
    if (scope) {
      metrics?.setCapabilityCacheOutcome(
        "miss",
        !scope.launcherReused
          ? "cold-allocation"
          : !scope.existingConversationId
            ? "missing-conversation"
            : "document-guard-rejected",
      );
      if (await this.documentCache.consume(page, scope, cacheKey, expectedLabel)) {
        if (options?.signal?.aborted) {
          await this.invalidateDocumentCache(page);
          throw new DOMException("Gemini capability selection aborted", "AbortError");
        }
        console.debug("[gemini-capability] document cache hit; picker skipped");
        metrics?.setCapabilityCacheOutcome("hit");
        return { modelSelected: true, thinkingSelected: true };
      }
      await this.invalidateDocumentCache(page);
      console.debug("[gemini-capability] document cache miss; verifying picker");
      metrics?.setCapabilityCacheArmed(false);
    } else {
      metrics?.setCapabilityCacheOutcome("not-applicable", "unmanaged");
    }

    if (!scope && this.appliedByPage.get(page) === cacheKey) {
      return { modelSelected: true, thinkingSelected: true };
    }

    // Fast-path 0-click TRƯỚC khi mở menu:
    // - Nếu là chế độ Auto/skipThinkingSelection và trigger đã hiện Auto/Tự động -> bỏ qua mở menu.
    // - Nếu giao diện Angular cũ hiển thị đủ cả model (primaryText) và thinking level (secondaryText)
    //   khớp target -> bỏ qua mở menu ngay cả ở Turn 1!
    const preSnapshot = await this.readTriggerSnapshot(page);
    if (preSnapshot?.visible && !preSnapshot.disabled && !preSnapshot.expanded) {
      const modelAlreadyMatches = this.doesTriggerMatchTarget(preSnapshot, target);
      const thinkingSatisfiedByTrigger =
        Boolean(target.skipThinkingSelection) ||
        (preSnapshot.parsedEffort !== undefined &&
          preSnapshot.parsedEffort === target.thinkingEffort);
      if (modelAlreadyMatches && thinkingSatisfiedByTrigger) {
        const armLabel = preSnapshot.parsedModelLabel || expectedLabel;
        if (scope) {
          const armed = await this.documentCache.arm(page, scope, cacheKey, armLabel);
          metrics?.setCapabilityCacheArmed(armed);
        } else {
          this.appliedByPage.set(page, cacheKey);
        }
        return { modelSelected: true, thinkingSelected: true };
      }
    }

    try {
      await this.openPicker(
        page,
        readiness.trigger,
        MODE_PICKER_OPEN_TIMEOUT_MS,
        options?.signal,
      );

      const modelOutcome = await this.ensureModelOrModeSelected(
        page,
        target,
        options?.signal,
        options?.onObservedMenuModels,
      );
      const thinkingSelected = modelOutcome.selected
        ? target.skipThinkingSelection || modelOutcome.skipThinkingAfterModelSwitch
          ? true
          : await this.ensureThinkingLevel(
              page,
              target.thinkingEffort,
              options?.signal,
              modelOutcome.modelSwitched === true,
            ).catch((error) => {
              if (options?.signal?.aborted) throw error;
              return false;
            })
        : false;

      await this.closePickerIfOpen(page);
      if (modelOutcome.selected && thinkingSelected && modelOutcome.verifiedModel) {
        const postSnapshot = await this.readTriggerSnapshot(page);
        const armLabel = postSnapshot?.parsedModelLabel || expectedLabel;
        if (scope) {
          const armed = await this.documentCache.arm(page, scope, cacheKey, armLabel);
          metrics?.setCapabilityCacheArmed(armed);
        } else {
          this.appliedByPage.set(page, cacheKey);
        }
      } else if (!modelOutcome.selected) {
        if (scope) {
          await this.invalidateDocumentCache(page);
        } else {
          this.clearCache(page);
        }
      } else {
        this.clearCache(page);
      }
      return {
        modelSelected: modelOutcome.selected,
        thinkingSelected,
        ...(modelOutcome.quotaLimited ? { quotaLimited: true } : {}),
        ...(modelOutcome.reason ? { reason: modelOutcome.reason } : {}),
      };
    } catch (error) {
      if (scope) {
        await this.invalidateDocumentCache(page);
      } else {
        this.clearCache(page);
      }
      await this.closePickerIfOpen(page);
      if (options?.signal?.aborted) {
        throw new DOMException("Gemini capability selection aborted", "AbortError");
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[gemini-capability] Không thể chuyển model='${target.modelSlug}' effort='${target.thinkingEffort}':`,
        error,
      );
      return {
        modelSelected: false,
        thinkingSelected: false,
        reason: message,
      };
    }
  }

  private async waitBriefly(page: Page, ms: number): Promise<number> {
    if (typeof page.waitForTimeout !== "function") {
      return -1;
    }
    const before = Date.now();
    await page.waitForTimeout(ms);
    return Date.now() - before;
  }

  private async findVisibleTrigger(page: Page): Promise<Locator | undefined> {
    const loc = page.locator(GEMINI_SELECTORS.modePickerTrigger);
    const first = loc.first?.();
    if (first && (await first.isVisible().catch(() => false))) {
      return first;
    }
    if (typeof loc.count === "function") {
      const count = await loc.count().catch(() => 0);
      for (let index = 1; index < count; index += 1) {
        const candidate = loc.nth(index);
        if (await candidate.isVisible().catch(() => false)) {
          return candidate;
        }
      }
    }
    return undefined;
  }

  private async waitForTriggerReady(
    page: Page,
    options?: GeminiCapabilityEnsureOptions,
  ): Promise<{ trigger?: Locator; disabled: boolean }> {
    const timeoutMs = options?.readyTimeoutMs ?? DEFAULT_SELECTOR_READY_TIMEOUT_MS;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let instantPolls = 0;
    let lastDisabledTrigger: Locator | undefined;

    while (true) {
      if (options?.signal?.aborted) {
        throw new DOMException("Gemini capability selection aborted", "AbortError");
      }

      const trigger = await this.findVisibleTrigger(page);
      if (trigger) {
        const disabled = await this.isItemDisabled(trigger);
        if (!disabled) {
          return { trigger, disabled: false };
        }
        lastDisabledTrigger = trigger;
      }

      if (timeoutMs <= 0 || Date.now() >= deadline) {
        break;
      }

      const elapsed = await this.waitBriefly(page, SELECTOR_READY_POLL_MS);
      if (elapsed < 0) {
        break;
      }
      if (elapsed < 15) {
        instantPolls += 1;
        if (instantPolls >= MAX_INSTANT_MOCK_POLLS) {
          break;
        }
      } else {
        instantPolls = 0;
      }
    }

    if (lastDisabledTrigger && (await lastDisabledTrigger.isVisible().catch(() => false))) {
      return {
        trigger: lastDisabledTrigger,
        disabled: await this.isItemDisabled(lastDisabledTrigger),
      };
    }

    return { disabled: false };
  }

  private async openPicker(
    page: Page,
    trigger: Locator,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const menu = page.locator(GEMINI_SELECTORS.modeMenu).first();
    // Nếu menu đã mở sẵn thì không click lại trigger (tránh click đóng menu rồi chờ timeout fallback).
    if (await menu.isVisible().catch(() => false)) {
      return;
    }
    const { position } = await geminiHumanDriver.moveMouseToLocator(
      page,
      trigger,
      { signal },
    );
    if (position) {
      await geminiHumanDriver.pause(page, 40, 90, signal);
    }
    const canPageEval = typeof (page as { evaluate?: unknown }).evaluate === "function";
    const result = await clickWithVerifiedCdpFallback(page, trigger, {
      timeoutMs,
      fallbackTimeoutMs: 4_000,
      signal,
      ...(position ? { clickPosition: position } : {}),
      verifyPlaywright: () => menu.waitFor({ state: "visible", timeout: timeoutMs }),
      readState: () => {
        const inspectDom = (selectors: { trigger: string; menu: string }): VerifiedClickState => {
          const visible = (el: Element) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              style.display !== "none" &&
              style.visibility === "visible" &&
              style.opacity !== "0"
            );
          };
          const triggers = Array.from(document.querySelectorAll(selectors.trigger)).filter(visible);
          if (triggers.length !== 1) return "unsafe";
          const element = triggers[0]!;
          if (!element.isConnected) return "unsafe";
          const controls = element.getAttribute("aria-controls");
          const controlled = controls ? document.getElementById(controls) : null;
          const rawMenus = Array.from(document.querySelectorAll(selectors.menu)).filter(visible);
          const triggerId = element.id;
          const matchedMenus =
            controlled && visible(controlled)
              ? [controlled]
              : rawMenus.length > 1 && triggerId
                ? rawMenus.filter((candidate) => candidate.getAttribute("aria-labelledby") === triggerId)
                : rawMenus;
          const expanded = element.getAttribute("aria-expanded");
          if (matchedMenus.length === 1 && (expanded === null || expanded === "true")) {
            if (controls && matchedMenus[0]?.id && matchedMenus[0].id !== controls) return "unsafe";
            return "satisfied";
          }
          if (
            expanded === "true" ||
            rawMenus.length !== 0 ||
            element.closest(':disabled, [aria-disabled="true"], [inert]')
          ) {
            return "unsafe";
          }
          return "ready";
        };
        const selectors = {
          trigger: GEMINI_SELECTORS.modePickerTrigger,
          menu: GEMINI_SELECTORS.modeMenu,
        };
        if (canPageEval) {
          return page.evaluate(inspectDom, selectors);
        }
        return trigger.evaluate(
          (_el, sel): VerifiedClickState => {
            const visible = (el: Element) => {
              const rect = el.getBoundingClientRect();
              const style = getComputedStyle(el);
              return (
                rect.width > 0 &&
                rect.height > 0 &&
                style.display !== "none" &&
                style.visibility === "visible" &&
                style.opacity !== "0"
              );
            };
            const triggers = Array.from(document.querySelectorAll(sel.trigger)).filter(visible);
            if (triggers.length !== 1 || !triggers[0]!.isConnected) return "unsafe";
            const element = triggers[0]!;
            const controls = element.getAttribute("aria-controls");
            const controlled = controls ? document.getElementById(controls) : null;
            const rawMenus = Array.from(document.querySelectorAll(sel.menu)).filter(visible);
            const triggerId = element.id;
            const matchedMenus =
              controlled && visible(controlled)
                ? [controlled]
                : rawMenus.length > 1 && triggerId
                  ? rawMenus.filter((candidate) => candidate.getAttribute("aria-labelledby") === triggerId)
                  : rawMenus;
            const expanded = element.getAttribute("aria-expanded");
            if (matchedMenus.length === 1 && (expanded === null || expanded === "true")) {
              if (controls && matchedMenus[0]?.id && matchedMenus[0].id !== controls) return "unsafe";
              return "satisfied";
            }
            if (
              expanded === "true" ||
              rawMenus.length !== 0 ||
              element.closest(':disabled, [aria-disabled="true"], [inert]')
            ) {
              return "unsafe";
            }
            return "ready";
          },
          selectors,
          { timeout: 2_500 },
        );
      },
    });
    if (result !== "playwright") {
      console.debug(`[gemini-capability] picker open recovered via ${result}`);
    }
  }

  private createTimeoutError(message: string): Error {
    const err = new Error(message);
    err.name = "TimeoutError";
    return err;
  }

  private async clickMenuItemWithFallback(
    page: Page,
    item: Locator,
    options: {
      readonly menuSelector: string;
      readonly parentMenuSelector?: string;
      readonly skipMouseMove?: boolean;
      readonly signal?: AbortSignal;
      readonly expectChecked?: boolean;
    },
  ): Promise<void> {
    const rawMenu = page.locator(options.menuSelector);
    const menu = typeof rawMenu.first === "function" ? rawMenu.first() : rawMenu;
    const rawParentMenu = options.parentMenuSelector
      ? page.locator(options.parentMenuSelector)
      : undefined;
    const parentMenu = rawParentMenu
      ? typeof rawParentMenu.first === "function"
        ? rawParentMenu.first()
        : rawParentMenu
      : undefined;
    const canEvaluate = typeof item.evaluate === "function";

    const isMenuClosedSatisfied = async (): Promise<boolean> => {
      if (options.expectChecked === true) return false;
      const subVisible = await menu.isVisible().catch(() => false);
      if (subVisible) return false;
      if (parentMenu && typeof parentMenu.isVisible === "function") {
        const parentVisible = await parentMenu.isVisible().catch(() => false);
        if (parentVisible) return false;
      }
      return true;
    };

    const isSatisfied = async (): Promise<boolean> => {
      const checked =
        typeof item.getAttribute === "function"
          ? await item
              .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
              .catch(() => null)
          : null;
      if (checked === "true") return true;
      return await isMenuClosedSatisfied();
    };

    let position: { x: number; y: number } | undefined;
    if (options.skipMouseMove !== true) {
      ({ position } = await geminiHumanDriver.moveMouseToLocator(
        page,
        item,
        { signal: options.signal },
      ));
      if (position) {
        await geminiHumanDriver.pause(page, 40, 90, options.signal);
      }
    }

    await clickWithVerifiedCdpFallback(page, item, {
      timeoutMs: 2_000,
      fallbackTimeoutMs: 4_000,
      signal: options.signal,
      ...(position ? { clickPosition: position } : {}),
      verifyPlaywright: async () => {
        if (!canEvaluate) return;
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline) {
          options.signal?.throwIfAborted();
          if (await isSatisfied()) return;
          const elapsed = await this.waitBriefly(page, 100);
          if (elapsed < 0) return;
        }
        if (!(await isSatisfied())) {
          throw this.createTimeoutError("Gemini menu item postcondition timed out");
        }
      },
      readState: async (): Promise<VerifiedClickState> => {
        if (await isMenuClosedSatisfied()) {
          return "satisfied";
        }
        if (!canEvaluate) {
          return options.parentMenuSelector ? "unsafe" : "satisfied";
        }
        try {
          return await item.evaluate(
            (element, selectors): VerifiedClickState => {
              const visible = (el: Element) => {
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                return (
                  rect.width > 0 &&
                  rect.height > 0 &&
                  style.display !== "none" &&
                  style.visibility === "visible" &&
                  style.opacity !== "0"
                );
              };
              const menus = Array.from(document.querySelectorAll(selectors.menu)).filter(visible);
              const parentMenus = selectors.parentMenu
                ? Array.from(document.querySelectorAll(selectors.parentMenu)).filter(visible)
                : [];
              if (element.getAttribute("aria-checked") === "true") {
                return "satisfied";
              }
              if (!selectors.expectChecked && menus.length === 0 && parentMenus.length === 0) {
                return "satisfied";
              }
              if (
                !element.isConnected ||
                !visible(element) ||
                menus.length !== 1 ||
                element.closest(':disabled, [aria-disabled="true"], [inert]')
              ) {
                return "unsafe";
              }
              return "ready";
            },
            {
              menu: options.menuSelector,
              parentMenu: options.parentMenuSelector ?? "",
              expectChecked: options.expectChecked === true,
            },
            { timeout: 2_500 },
          );
        } catch {
          if (options.signal?.aborted) {
            throw new DOMException("Gemini capability selection aborted", "AbortError");
          }
          if (await isMenuClosedSatisfied()) {
            return "satisfied";
          }
          return "unsafe";
        }
      },
    });
  }

  private async isItemDisabled(item: Locator): Promise<boolean> {
    if (typeof item.getAttribute === "function") {
      const ariaDisabled = await item
        .getAttribute("aria-disabled", { timeout: PICKER_READ_TIMEOUT_MS })
        .catch(() => null);
      if (ariaDisabled === "true") return true;
      const disabledAttr = await item
        .getAttribute("disabled", { timeout: PICKER_READ_TIMEOUT_MS })
        .catch(() => null);
      if (disabledAttr !== null && disabledAttr !== "false") return true;
    }
    if (typeof item.isDisabled === "function") {
      return await item.isDisabled({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => false);
    }
    return false;
  }

  private async readItemLimitReason(
    item: Locator,
    modelName: string,
  ): Promise<{ quotaLimited: boolean; reason: string }> {
    const rawText =
      typeof item.innerText === "function"
        ? ((await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "")
            .replace(/\s+/g, " ")
            .trim()
        : "";
    const limitMatch =
      /(?:limit\s+resets?[^|•\n]*|limit\s+reached[^|•\n]*|resets?\s+at\s+[^|•\n]*|đạt\s+đến\s+giới\s+hạn[^|•\n]*|đặt\s+lại\s+lúc\s+[^|•\n]*)/i.exec(
        rawText,
      );
    if (limitMatch) {
      return {
        quotaLimited: true,
        reason: `Limit reached for Gemini model '${modelName}' (${limitMatch[0].trim()}).`,
      };
    }
    return {
      quotaLimited: false,
      reason: `Model '${modelName}' đang bị khóa/vô hiệu hóa trên tài khoản Gemini.`,
    };
  }

  private async resolveActiveModeMenu(page: Page): Promise<Locator> {
    const trigger = await this.findVisibleTrigger(page);
    const controls =
      trigger && typeof trigger.getAttribute === "function"
        ? await trigger.getAttribute("aria-controls", { timeout: PICKER_READ_TIMEOUT_MS }).catch(() => null)
        : null;
    if (controls) {
      const controlled = page.locator(`#${controls}`).first();
      if (controlled && (await controlled.isVisible().catch(() => false))) {
        return controlled;
      }
    }
    return page.locator(GEMINI_SELECTORS.modeMenu).first();
  }

  private doesTriggerLabelMatchTarget(triggerLabel: string, targetLabel: string): boolean {
    const cleanTarget = targetLabel.replace(/\s+/g, " ").trim().toLowerCase();
    if (!cleanTarget) return false;
    const cleanTrigger = stripTriggerPrefix(triggerLabel).toLowerCase();
    if (!cleanTrigger) return false;
    if (cleanTrigger === cleanTarget) return true;
    if ((cleanTarget === "auto" || cleanTarget === "tự động") && AUTO_MODE_LABEL_REGEX.test(cleanTrigger)) {
      return true;
    }
    const shorter = cleanTrigger.length <= cleanTarget.length ? cleanTrigger : cleanTarget;
    if (shorter.length >= 3 && (cleanTrigger.includes(cleanTarget) || cleanTarget.includes(cleanTrigger))) {
      return true;
    }
    const baseModelToken = cleanTarget.replace(/^\d+(?:\.\d+)?\s+/, "").trim();
    return (
      baseModelToken.length >= 3 &&
      (cleanTrigger === baseModelToken || cleanTrigger.startsWith(`${baseModelToken} `))
    );
  }

  private doesTriggerMatchTarget(
    snapshot: GeminiTriggerSnapshot,
    target: GeminiCapabilityTarget,
  ): boolean {
    const targetLabel = (target.modelLabel || "").trim();
    if (!targetLabel && target.isAutoOption) {
      return AUTO_MODE_LABEL_REGEX.test(snapshot.parsedModelLabel || snapshot.rawText);
    }
    if (!targetLabel) return false;
    if (target.isAutoOption || targetLabel.toLowerCase() === "auto") {
      return (
        AUTO_MODE_LABEL_REGEX.test(snapshot.parsedModelLabel) ||
        AUTO_MODE_LABEL_REGEX.test(snapshot.rawText) ||
        AUTO_MODE_LABEL_REGEX.test(snapshot.ariaLabel)
      );
    }
    return (
      this.doesTriggerLabelMatchTarget(snapshot.parsedModelLabel, targetLabel) ||
      this.doesTriggerLabelMatchTarget(snapshot.ariaLabel, targetLabel)
    );
  }

  private async readTriggerSnapshot(page: Page): Promise<GeminiTriggerSnapshot | null> {
    if (typeof (page as { evaluate?: unknown }).evaluate === "function") {
      const raw = await page
        .evaluate(
          (selectors) => {
            const visible = (el: Element) => {
              const rect = el.getBoundingClientRect();
              const style = getComputedStyle(el);
              return (
                rect.width > 0 &&
                rect.height > 0 &&
                style.display !== "none" &&
                style.visibility === "visible" &&
                style.opacity !== "0"
              );
            };
            const triggers = Array.from(
              document.querySelectorAll<HTMLButtonElement>(selectors.trigger),
            ).filter(visible);
            if (triggers.length === 0) return null;
            const el = triggers[0]!;
            const primaryEl = el.querySelector<HTMLElement>(selectors.primaryText);
            const secondaryEl = el.querySelector<HTMLElement>(selectors.secondaryText);
            return {
              visible: true,
              disabled:
                el.disabled ||
                el.getAttribute("aria-disabled") === "true" ||
                Boolean(el.closest(':disabled, [aria-disabled="true"], [inert]')),
              expanded: el.getAttribute("aria-expanded") === "true",
              primaryText: primaryEl ? (primaryEl.innerText || primaryEl.textContent || "").trim() : "",
              secondaryText: secondaryEl
                ? (secondaryEl.innerText || secondaryEl.textContent || "").trim()
                : "",
              ariaLabel: (el.getAttribute("aria-label") || "").trim(),
              rawText: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim(),
            };
          },
          {
            trigger: GEMINI_SELECTORS.modePickerTrigger,
            primaryText: GEMINI_SELECTORS.modePickerPrimaryText,
            secondaryText: GEMINI_SELECTORS.modePickerSecondaryText,
          },
        )
        .catch(() => null);
      if (raw) {
        const cleanedPrimary = stripTriggerPrefix(raw.primaryText);
        const cleanedRaw = stripTriggerPrefix(raw.rawText);
        const cleanedAria = stripTriggerPrefix(raw.ariaLabel);
        const parsedEffort =
          parseEffortFromUiText(raw.secondaryText) ??
          (raw.primaryText ? undefined : parseEffortFromUiText(cleanedAria));
        const parsedModelLabel = cleanedPrimary || cleanedRaw || cleanedAria;
        return {
          ...raw,
          parsedModelLabel,
          ...(parsedEffort ? { parsedEffort } : {}),
        };
      }
    }

    // Fallback cho unit test mock không có `page.evaluate`.
    const trigger = await this.findVisibleTrigger(page);
    if (!trigger) return null;
    const rawText =
      typeof trigger.innerText === "function"
        ? ((await trigger.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "").trim()
        : "";
    const ariaLabel =
      typeof trigger.getAttribute === "function"
        ? ((await trigger.getAttribute("aria-label", { timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "").trim()
        : "";
    const cleaned = stripTriggerPrefix(rawText || ariaLabel);
    if (!cleaned) return null;
    return {
      visible: true,
      disabled: await this.isItemDisabled(trigger),
      expanded:
        typeof trigger.getAttribute === "function"
          ? (await trigger.getAttribute("aria-expanded", { timeout: PICKER_READ_TIMEOUT_MS }).catch(() => null)) === "true"
          : false,
      primaryText: "",
      secondaryText: "",
      ariaLabel,
      rawText,
      parsedModelLabel: cleaned,
      ...(parseEffortFromUiText(ariaLabel) ? { parsedEffort: parseEffortFromUiText(ariaLabel) } : {}),
    };
  }

  private async readModeTriggerLabel(page: Page): Promise<string> {
    const snap = await this.readTriggerSnapshot(page);
    return snap?.parsedModelLabel || "";
  }

  private async findCheckedRadioItem(items: Locator, count: number): Promise<Locator | undefined> {
    for (let i = 0; i < count; i += 1) {
      const candidate = items.nth(i);
      const checked =
        typeof candidate.getAttribute === "function"
          ? await candidate
              .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
              .catch(() => "")
          : "";
      if (checked === "true") return candidate;
    }
    return undefined;
  }

  private async observeMenuModelsBestEffort(
    page: Page,
    menu: Locator,
    hasThinkingSubmenu: boolean,
    callback?: GeminiCapabilityEnsureOptions["onObservedMenuModels"],
  ): Promise<void> {
    if (!callback || typeof (page as { evaluate?: unknown }).evaluate !== "function") return;
    if (typeof menu.evaluate !== "function") return;
    try {
      const observed = await menu.evaluate(
        (menuEl, selectors) => {
          return Array.from(menuEl.querySelectorAll<HTMLElement>(selectors.modeRadioItem))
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
              return {
                label,
                ...(sublabel ? { sublabel } : {}),
                ...(modeId ? { modeId } : {}),
                isChecked: el.getAttribute("aria-checked") === "true",
                isDisabled: el.getAttribute("aria-disabled") === "true",
              };
            });
        },
        { modeRadioItem: GEMINI_SELECTORS.modeRadioItem },
        { timeout: PICKER_READ_TIMEOUT_MS },
      );
      if (Array.isArray(observed) && observed.length > 0) {
        await Promise.resolve(callback(observed, hasThinkingSubmenu)).catch(() => {});
      }
    } catch {
      // Self-healing chỉ best-effort, không được làm hỏng turn chính.
    }
  }

  private async ensureModelOrModeSelected(
    page: Page,
    target: GeminiCapabilityTarget,
    signal?: AbortSignal,
    onObservedMenuModels?: GeminiCapabilityEnsureOptions["onObservedMenuModels"],
  ): Promise<{
    selected: boolean;
    verifiedModel: boolean;
    modelSwitched?: boolean;
    skipThinkingAfterModelSwitch?: boolean;
    quotaLimited?: boolean;
    reason?: string;
  }> {
    const menu = await this.resolveActiveModeMenu(page);
    const hasThinkingSubmenu = await menu
      .locator(GEMINI_SELECTORS.thinkingLevelTrigger)
      .first()
      .isVisible()
      .catch(() => false);

    // Self-healing best-effort: cập nhật model list thực tế cho profile khi menu đang mở.
    await this.observeMenuModelsBestEffort(page, menu, hasThinkingSubmenu, onObservedMenuModels);

    const items = menu.locator(GEMINI_SELECTORS.modeRadioItem);
    const count = await items.count();

    // Helper xử lý sau khi click đổi model: đọc lại trigger trước khi quyết định có mở lại menu để chọn Thinking level không.
    const finalizeAfterModelClick = async (
      alreadyChecked: boolean,
    ): Promise<{
      selected: boolean;
      verifiedModel: boolean;
      modelSwitched?: boolean;
      skipThinkingAfterModelSwitch?: boolean;
    }> => {
      if (!alreadyChecked) {
        await this.waitBriefly(page, 120);
        if (!target.skipThinkingSelection) {
          const postSnap = await this.readTriggerSnapshot(page);
          if (
            postSnap?.parsedEffort !== undefined &&
            postSnap.parsedEffort === target.thinkingEffort
          ) {
            return {
              selected: true,
              verifiedModel: true,
              modelSwitched: true,
              skipThinkingAfterModelSwitch: true,
            };
          }
          await this.reopenMenuIfClosed(page, signal);
        }
        return { selected: true, verifiedModel: true, modelSwitched: true };
      }
      return { selected: true, verifiedModel: true };
    };

    // Nếu dùng slug mặc định `gemini` trên giao diện có submenu Thinking level,
    // kiểm tra trước xem item đang tick có bị disable/limit không; nếu không thì giữ model hiện tại.
    if (
      target.isAccountDefault &&
      !target.remoteModelId &&
      !target.modelLabel &&
      hasThinkingSubmenu
    ) {
      const checkedItem = await this.findCheckedRadioItem(items, count);
      if (checkedItem && (await this.isItemDisabled(checkedItem))) {
        const outcome = await this.readItemLimitReason(
          checkedItem,
          target.modelLabel || target.modelSlug,
        );
        return {
          selected: false,
          verifiedModel: false,
          quotaLimited: outcome.quotaLimited,
          reason: outcome.reason,
        };
      }
      return { selected: true, verifiedModel: true };
    }

    if (count === 0) {
      if ((target.isAccountDefault || target.isAutoOption) && !target.remoteModelId) {
        return { selected: true, verifiedModel: true };
      }
      return {
        selected: false,
        verifiedModel: false,
        reason: "Menu Mode Picker của Gemini không có lựa chọn model nào.",
      };
    }

    // Nếu có remoteModelId (data-mode-id ở UI cũ hoặc data-test-id="bard-mode-option-<id>" ở UI mới), ưu tiên khớp chính xác.
    if (target.remoteModelId) {
      const byId = menu
        .locator(
          `gem-menu-item[data-mode-id="${target.remoteModelId}"], [data-test-id="bard-mode-option-${target.remoteModelId}"]`,
        )
        .first();
      if (await byId.isVisible().catch(() => false)) {
        if (await this.isItemDisabled(byId)) {
          const outcome = await this.readItemLimitReason(
            byId,
            target.modelLabel || target.modelSlug,
          );
          return {
            selected: false,
            verifiedModel: false,
            quotaLimited: outcome.quotaLimited,
            reason: outcome.reason,
          };
        }
        const checked = await byId
          .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
          .catch(() => "");
        if (checked !== "true") {
          await this.clickMenuItemWithFallback(page, byId, {
            menuSelector: GEMINI_SELECTORS.modeMenu,
            signal,
          });
        }
        return await finalizeAfterModelClick(checked === "true");
      }
    }

    // Nếu có modelLabel cụ thể (vd "Auto", "Helium", "Heli", "Neon", "4 Hydrogen", ...)
    const normalizedLabel = target.modelLabel?.trim().toLowerCase();
    const baseModelToken = normalizedLabel
      ? normalizedLabel.replace(/^\d+(?:\.\d+)?\s+/, "").trim()
      : "";
    const isAutoLabel =
      target.isAutoOption === true ||
      normalizedLabel === "auto" ||
      normalizedLabel === "tự động";
    if (normalizedLabel) {
      for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        const rawText =
          (await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "";
        const text = stripUiIconTokens(rawText).toLowerCase();
        const matchesItem = isAutoLabel
          ? AUTO_MODE_LABEL_REGEX.test(text)
          : text.includes(normalizedLabel) ||
            (baseModelToken.length >= 3 &&
              new RegExp(`(?:^|[\\s\\n])${baseModelToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[\\s\\n])`, "i").test(text));
        if (matchesItem) {
          if (await this.isItemDisabled(item)) {
            const outcome = await this.readItemLimitReason(
              item,
              target.modelLabel || target.modelSlug,
            );
            return {
              selected: false,
              verifiedModel: false,
              quotaLimited: outcome.quotaLimited,
              reason: outcome.reason,
            };
          }
          const checked = await item
            .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
            .catch(() => "");
          if (checked !== "true") {
            await this.clickMenuItemWithFallback(page, item, {
              menuSelector: GEMINI_SELECTORS.modeMenu,
              signal,
            });
          }
          return await finalizeAfterModelClick(checked === "true");
        }
      }

      // Ngữ nghĩa kép: nếu là `gemini/auto` mà giao diện tài khoản này không có mục Auto thật
      // -> giữ nguyên model mặc định hiện tại (không fail, không mở lại menu).
      if (isAutoLabel) {
        return {
          selected: true,
          verifiedModel: true,
          skipThinkingAfterModelSwitch: true,
        };
      }

      // Khi model hiện tại bị limit, Gemini ghi đè sublabel (vd "Hydrogen" -> "Limit resets 7 Dec, 14:36"),
      // nên dựa vào trigger label + item đang tick (`aria-checked="true"`) + disabled để nhận diện chính xác.
      const triggerLabel = await this.readModeTriggerLabel(page);
      if (this.doesTriggerLabelMatchTarget(triggerLabel, normalizedLabel)) {
        const checkedItem = await this.findCheckedRadioItem(items, count);
        if (checkedItem && (await this.isItemDisabled(checkedItem))) {
          const outcome = await this.readItemLimitReason(
            checkedItem,
            target.modelLabel || target.modelSlug,
          );
          return {
            selected: false,
            verifiedModel: false,
            quotaLimited: outcome.quotaLimited,
            reason: outcome.reason,
          };
        }
      }
    }

    // Fallback UI Gemini dạng Fast / Thinking / Pro (không có submenu thinking_level)
    if (!hasThinkingSubmenu) {
      const effortRegex = EFFORT_LABELS[target.thinkingEffort];
      for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        const text = stripUiIconTokens(
          (await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "",
        );
        if (effortRegex.test(text)) {
          if (await this.isItemDisabled(item)) {
            const outcome = await this.readItemLimitReason(item, text);
            return {
              selected: false,
              verifiedModel: false,
              quotaLimited: outcome.quotaLimited,
              reason: outcome.reason,
            };
          }
          const checked = await item
            .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
            .catch(() => "");
          if (checked !== "true") {
            await this.clickMenuItemWithFallback(page, item, {
              menuSelector: GEMINI_SELECTORS.modeMenu,
              signal,
            });
            await this.waitBriefly(page, 120);
          }
          return { selected: true, verifiedModel: true };
        }
      }
    }

    return {
      selected: false,
      verifiedModel: false,
      reason: `Không tìm thấy model '${target.modelLabel || target.modelSlug}' trong menu Gemini Web.`,
    };
  }

  private async resolveThinkingSubmenu(
    page: Page,
    thinkingTrigger: Locator,
  ): Promise<{ submenu: Locator; submenuSelector: string }> {
    const submenuId =
      typeof thinkingTrigger.getAttribute === "function"
        ? await thinkingTrigger
            .getAttribute("aria-controls", { timeout: PICKER_READ_TIMEOUT_MS })
            .catch(() => null)
        : null;
    if (submenuId) {
      const byId = page.locator(`#${submenuId}`);
      return {
        submenu: typeof byId.first === "function" ? byId.first() : byId,
        submenuSelector: `#${submenuId}`,
      };
    }
    const fallback = page.locator(SUBMENU_FALLBACK_SELECTOR);
    return {
      submenu:
        typeof fallback.last === "function"
          ? fallback.last()
          : typeof fallback.first === "function"
            ? fallback.first()
            : fallback,
      submenuSelector: SUBMENU_FALLBACK_SELECTOR,
    };
  }

  private async ensureThinkingLevel(
    page: Page,
    effort: GeminiThinkingEffort,
    signal?: AbortSignal,
    modelSwitched = false,
  ): Promise<boolean> {
    const matcher = EFFORT_LABELS[effort];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let menu = await this.resolveActiveModeMenu(page);
      if (!(await menu.isVisible().catch(() => false))) {
        await this.reopenMenuIfClosed(page, signal);
        menu = await this.resolveActiveModeMenu(page);
      }
      const findThinkingTrigger = async (): Promise<Locator> => {
        const thinkingCandidates = menu.locator(GEMINI_SELECTORS.thinkingLevelTrigger);
        let picked = thinkingCandidates.first();
        if (typeof thinkingCandidates.count === "function") {
          const candidateCount = await thinkingCandidates.count().catch(() => 0);
          if (candidateCount > 1) {
            for (let idx = 0; idx < candidateCount; idx += 1) {
              const candidate = thinkingCandidates.nth(idx);
              const candidateText =
                typeof candidate.innerText === "function"
                  ? ((await candidate.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "")
                  : "";
              if (THINKING_TRIGGER_LABEL_REGEX.test(candidateText)) {
                picked = candidate;
                break;
              }
            }
          }
        }
        return picked;
      };
      let thinkingTrigger = await findThinkingTrigger();
      let triggerVisible = await thinkingTrigger.isVisible().catch(() => false);
      // Tránh race condition khi vừa đổi từ Auto sang model có Thinking level mà submenu chưa kịp render.
      if (!triggerVisible && modelSwitched && attempt === 0) {
        const deadline = Date.now() + 500;
        let instantPolls = 0;
        while (!triggerVisible && Date.now() < deadline && !signal?.aborted) {
          const elapsed = await this.waitBriefly(page, 100);
          if (elapsed < 0) break;
          if (elapsed < 15) {
            instantPolls += 1;
            if (instantPolls >= MAX_INSTANT_MOCK_POLLS) break;
          } else {
            instantPolls = 0;
          }
          thinkingTrigger = await findThinkingTrigger();
          triggerVisible = await thinkingTrigger.isVisible().catch(() => false);
        }
      }
      if (!triggerVisible) {
        return true;
      }

      // Đọc trực tiếp nhãn mức hiện tại ngay trên dòng cấp 1 (vd "Cấp độ tư duy Thấp" / "Thinking level High"):
      // nếu đã khớp effort mục tiêu -> trả true NGAY, KHÔNG hover mở submenu!
      if (typeof thinkingTrigger.innerText === "function") {
        const triggerRowText =
          (await thinkingTrigger.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "";
        const currentEffortOnRow = parseEffortFromUiText(triggerRowText);
        if (currentEffortOnRow === effort) {
          return true;
        }
      }

      // Cập nhật tọa độ chuột về đúng hàng Thinking level trước khi mở hover submenu
      // để tránh đường chuột cũ từ ngoài menu làm Base UI tự đóng submenu.
      await geminiHumanDriver.moveMouseToLocator(page, thinkingTrigger, { signal });

      let { submenu, submenuSelector } = await this.resolveThinkingSubmenu(page, thinkingTrigger);

      if (await menu.isVisible().catch(() => false)) {
        await thinkingTrigger.hover({ timeout: THINKING_HOVER_TIMEOUT_MS }).catch(() => {});
        // UI Base UI mới chỉ gán aria-controls sau khi hover mở nested submenu.
        ({ submenu, submenuSelector } = await this.resolveThinkingSubmenu(page, thinkingTrigger));
        if (typeof submenu.waitFor === "function") {
          await submenu.waitFor({ state: "visible", timeout: 300 }).catch(() => {});
        } else {
          await this.waitBriefly(page, 120);
        }
        ({ submenu, submenuSelector } = await this.resolveThinkingSubmenu(page, thinkingTrigger));
      }

      if (!(await submenu.isVisible().catch(() => false))) {
        const { position: triggerPos } = await geminiHumanDriver.moveMouseToLocator(
          page,
          thinkingTrigger,
          { signal },
        );
        if (triggerPos) {
          await geminiHumanDriver.pause(page, 40, 90, signal);
        }
        await clickWithVerifiedCdpFallback(page, thinkingTrigger, {
          timeoutMs: 1_500,
          fallbackTimeoutMs: 3_000,
          signal,
          ...(triggerPos ? { clickPosition: triggerPos } : {}),
          verifyPlaywright: async () => {
            const refreshed = await this.resolveThinkingSubmenu(page, thinkingTrigger);
            await refreshed.submenu.waitFor({ state: "visible", timeout: 1_500 });
          },
          readState: () =>
            thinkingTrigger.evaluate(
              (element, subSel): VerifiedClickState => {
                const visible = (el: Element) => {
                  const rect = el.getBoundingClientRect();
                  const style = getComputedStyle(el);
                  return (
                    rect.width > 0 &&
                    rect.height > 0 &&
                    style.display !== "none" &&
                    style.visibility === "visible"
                  );
                };
                const controls = element.getAttribute("aria-controls");
                const controlled = controls ? document.getElementById(controls) : null;
                if (controlled && visible(controlled)) return "satisfied";
                const sub = Array.from(document.querySelectorAll(subSel)).find(visible);
                if (sub) return "satisfied";
                if (
                  !element.isConnected ||
                  !visible(element) ||
                  element.closest(':disabled, [aria-disabled="true"], [inert]')
                ) {
                  return "unsafe";
                }
                return "ready";
              },
              submenuSelector,
              { timeout: 2_500 },
            ),
        }).catch(() => {});
        await this.waitBriefly(page, 100);
        ({ submenu, submenuSelector } = await this.resolveThinkingSubmenu(page, thinkingTrigger));
      }

      if (!(await submenu.isVisible().catch(() => false))) {
        if (attempt === 0 && !signal?.aborted) {
          await this.waitBriefly(page, 100);
          continue;
        }
        return false;
      }

      const subItems = submenu.locator(GEMINI_SELECTORS.modeRadioItem);
      const subCount = await subItems.count();
      let matchedItem: Locator | undefined;
      for (let i = 0; i < subCount; i += 1) {
        const item = subItems.nth(i);
        const rawText = (await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "";
        const text = stripUiIconTokens(rawText);
        if (matcher.test(text)) {
          matchedItem = item;
          break;
        }
      }

      if (!matchedItem) {
        return false;
      }

      const checked = await matchedItem
        .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
        .catch(() => "");
      if (checked === "true") {
        return true;
      }
      if (await this.isItemDisabled(matchedItem)) {
        return false;
      }

      try {
        await this.clickMenuItemWithFallback(page, matchedItem, {
          menuSelector: submenuSelector,
          parentMenuSelector: GEMINI_SELECTORS.modeMenu,
          skipMouseMove: true,
          signal,
        });
        await this.waitBriefly(page, 100);
        return true;
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        if (attempt === 0) {
          await this.waitBriefly(page, 100);
          continue;
        }
        return false;
      }
    }

    return false;
  }

  private async reopenMenuIfClosed(page: Page, signal?: AbortSignal): Promise<void> {
    const menu = await this.resolveActiveModeMenu(page);
    if (await menu.isVisible().catch(() => false)) return;
    const trigger = await this.findVisibleTrigger(page);
    if (trigger && !(await this.isItemDisabled(trigger))) {
      await this.openPicker(page, trigger, MODE_PICKER_OPEN_TIMEOUT_MS, signal).catch(() => {});
    }
  }

  private async closePickerIfOpen(page: Page): Promise<void> {
    const menu = await this.resolveActiveModeMenu(page);
    if (await menu.isVisible().catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
      // Chờ menu đóng hẳn (tối đa 400ms) để animation đóng không tự làm chết document cache khi arm().
      const deadline = Date.now() + 400;
      while (Date.now() < deadline) {
        const stillOpen = await menu.isVisible().catch(() => false);
        if (!stillOpen) break;
        const elapsed = await this.waitBriefly(page, 60);
        if (elapsed < 0) break;
      }
      await this.waitBriefly(page, 60);
    }
  }
}
