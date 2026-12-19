import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { GEMINI_SELECTORS } from "./selectors";

const CACHE_EPOCH = randomUUID();

export interface GeminiCapabilityCacheScope {
  readonly conversationKey: string;
  readonly existingConversationId?: string;
  readonly launcherReused: boolean;
  readonly allowInTurnReuse?: boolean;
}

type CacheOperation = "read" | "arm" | "commit" | "clear";

interface CacheCommand {
  operation: CacheOperation;
  epoch: string;
  scope: string;
  key: string;
  modelLabel: string;
  conversationId: string;
  allowInTurnReuse?: boolean;
  triggerSelector: string;
  primaryTextSelector: string;
  menuSelector: string;
}

/**
 * Lưu trạng thái xác minh capability gắn với vòng đời browser document trên Gemini Web,
 * sống xuyên suốt các HTTP request và CDP reconnect chừng nào tab/hội thoại chưa đổi.
 */
export class GeminiCapabilityDocumentCache {
  public async consume(
    page: Page,
    scope: GeminiCapabilityCacheScope,
    key: string,
    modelLabel: string,
  ): Promise<boolean> {
    const canReuseCrossTurn = Boolean(scope.launcherReused && scope.existingConversationId);
    const canReuseInTurn = scope.allowInTurnReuse === true;
    if (!canReuseCrossTurn && !canReuseInTurn) return false;
    return this.run(
      page,
      "read",
      scope.conversationKey,
      key,
      modelLabel,
      canReuseCrossTurn ? scope.existingConversationId! : "",
      canReuseInTurn,
    );
  }

  public async arm(
    page: Page,
    scope: GeminiCapabilityCacheScope,
    key: string,
    modelLabel: string,
  ): Promise<boolean> {
    if (!scope.conversationKey) return false;
    return this.run(page, "arm", scope.conversationKey, key, modelLabel);
  }

  public async commit(
    page: Page,
    conversationKey: string,
    conversationId: string,
  ): Promise<boolean> {
    if (!conversationKey || !conversationId) return false;
    return this.run(page, "commit", conversationKey, "", "", conversationId);
  }

  public async clear(page: Page): Promise<void> {
    await this.run(page, "clear");
  }

  private async run(
    page: Page,
    operation: CacheOperation,
    scope = "",
    key = "",
    modelLabel = "",
    conversationId = "",
    allowInTurnReuse = false,
  ): Promise<boolean> {
    if (typeof page.evaluate !== "function") return false;
    const command: CacheCommand = {
      operation,
      epoch: CACHE_EPOCH,
      scope,
      key,
      modelLabel,
      conversationId,
      ...(allowInTurnReuse ? { allowInTurnReuse: true } : {}),
      triggerSelector: GEMINI_SELECTORS.modePickerTrigger,
      primaryTextSelector: GEMINI_SELECTORS.modePickerPrimaryText,
      menuSelector: GEMINI_SELECTORS.modeMenu,
    };
    return page
      .evaluate(executeGeminiCapabilityCacheCommand, command)
      .then((result) => result === true)
      .catch(() => false);
  }
}

/**
 * Chạy trực tiếp bên trong document Gemini qua CDP. Phải tự khép kín không import ngoài.
 */
export function executeGeminiCapabilityCacheCommand(command: CacheCommand): boolean {
  interface Guard {
    epoch: string;
    scope: string;
    key: string;
    modelLabel: string;
    pathname: string;
    committed: boolean;
    invalidated: boolean;
    dispose(): void;
  }

  const slot = "__codexGeminiCapabilityGuardV1";
  const host = window as Window & {
    [slot]?: Guard;
    navigation?: EventTarget;
  };
  const clear = (): void => {
    host[slot]?.dispose();
    delete host[slot];
  };
  const currentPath = (): string => location.pathname.replace(/\/+$/, "") || "/";
  const matchesConversationId = (pathname: string, id: string): boolean => {
    const match = /^\/(?:u\/\d+\/)?app\/([^/]+)$/i.exec(pathname);
    return Boolean(match && match[1] === id);
  };
  const isHomePath = (pathname: string): boolean =>
    pathname === "/" || /^\/(?:u\/\d+\/)?app$/i.test(pathname);
  const isConversationPath = (pathname: string): boolean =>
    /^\/(?:u\/\d+\/)?app\/[^/]+$/i.test(pathname);
  const isVisible = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      style.visibility === "visible" &&
      style.display !== "none"
    );
  };
  const normalizeLabelText = (raw: string): string =>
    raw
      .replace(
        /\b(?:check_small|check|done|auto_awesome|keyboard_arrow_down|keyboard_arrow_up|keyboard_arrow_right|expand_more|open\s+mode\s+picker,?\s*currently|mở\s+(?:bộ|công\s+cụ)\s+chọn\s+chế\s+độ,?\s*hiện\s+tại\s+là|selected\s+model:|mô\s+hình\s+đã\s+chọn:)\b/gi,
        " ",
      )
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const readTriggerLabel = (trigger: Element): string => {
    const labelEl = trigger.querySelector<HTMLElement>(command.primaryTextSelector);
    const source = labelEl && isVisible(labelEl) ? labelEl : trigger;
    const aria = (trigger.getAttribute("aria-label") || "").trim();
    const text = (
      (source as HTMLElement).innerText ||
      source.textContent ||
      ""
    ).trim();
    return normalizeLabelText(text || aria);
  };
  const isModePickerMenuElement = (el: Element): boolean => {
    if (
      el.matches?.(
        'gem-menu[data-test-id="gem-mode-menu"], [data-test-id="bard-mode-desktop-gem-menu"] gem-menu, gem-menu[role="menu"]',
      )
    ) {
      return true;
    }
    const trigger = document.querySelector<Element>(command.triggerSelector);
    if (!trigger) return false;
    const controls = trigger.getAttribute("aria-controls");
    if (controls && el.id === controls) return true;
    const triggerId = trigger.id;
    const labelledBy = el.getAttribute("aria-labelledby");
    if (triggerId && labelledBy === triggerId) return true;
    if (el.querySelector?.('[data-test-id^="bard-mode-option-"], [data-mode-id]')) {
      return true;
    }
    return false;
  };
  const pickerMatches = (expectedLabel: string): boolean => {
    const triggers = [...document.querySelectorAll<HTMLButtonElement>(command.triggerSelector)].filter(
      isVisible,
    );
    if (triggers.length !== 1) return false;
    const trigger = triggers[0]!;
    if (
      trigger.disabled ||
      trigger.getAttribute("aria-disabled") === "true" ||
      trigger.getAttribute("aria-expanded") === "true"
    ) {
      return false;
    }
    if (
      [...document.querySelectorAll(command.menuSelector)].some(
        (menu) => isVisible(menu) && isModePickerMenuElement(menu),
      )
    ) {
      return false;
    }
    const normalizedExpected = normalizeLabelText(expectedLabel);
    if (normalizedExpected) {
      const currentLabel = readTriggerLabel(trigger);
      const baseModelToken = normalizedExpected.replace(/^\d+(?:\.\d+)?\s+/, "").trim();
      const matchesAutoAlias =
        (normalizedExpected === "auto" || normalizedExpected === "tự động") &&
        /(?:^|\s)(?:auto|tự\s+động)(?:$|\s)/i.test(currentLabel);
      const matchesLabel =
        matchesAutoAlias ||
        currentLabel === normalizedExpected ||
        currentLabel.includes(normalizedExpected) ||
        normalizedExpected.includes(currentLabel) ||
        (baseModelToken.length >= 3 &&
          (currentLabel === baseModelToken || currentLabel.startsWith(`${baseModelToken} `)));
      if (currentLabel && !matchesLabel) {
        return false;
      }
    }
    return true;
  };

  if (command.operation === "clear") {
    clear();
    return true;
  }
  if (location.origin !== "https://gemini.google.com") return false;

  if (command.operation === "read" || command.operation === "commit") {
    const guard = host[slot];
    const conversationMatches =
      command.allowInTurnReuse === true
        ? currentPath() === guard?.pathname
        : Boolean(
            guard &&
              matchesConversationId(guard.pathname, command.conversationId) &&
              currentPath() === guard.pathname,
          );
    const valid =
      guard &&
      !guard.invalidated &&
      guard.epoch === command.epoch &&
      guard.scope === command.scope &&
      conversationMatches &&
      pickerMatches(guard.modelLabel);
    if (!valid || !guard) {
      clear();
      return false;
    }
    if (command.operation === "commit") {
      guard.committed = true;
      return true;
    }
    if (guard.key !== command.key) {
      clear();
      return false;
    }
    if (command.allowInTurnReuse === true) {
      return true;
    }
    if (!guard.committed) {
      clear();
      return false;
    }
    // Tiêu thụ 1 lần cho mỗi turn để turn lỗi/hủy không để lại cache cũ.
    guard.committed = false;
    return true;
  }

  clear();
  const navigation = host.navigation;
  if (!navigation || !pickerMatches(command.modelLabel)) return false;
  const pathname = currentPath();
  if (!isHomePath(pathname) && !isConversationPath(pathname)) return false;

  const triggerForLabel = document.querySelector<Element>(command.triggerSelector);
  const actualDomLabel = triggerForLabel ? readTriggerLabel(triggerForLabel) : "";
  const storedModelLabel = actualDomLabel || normalizeLabelText(command.modelLabel);

  const guard: Guard = {
    epoch: command.epoch,
    scope: command.scope,
    key: command.key,
    modelLabel: storedModelLabel,
    pathname,
    committed: false,
    invalidated: false,
    dispose: () => {
      observer.disconnect();
      navigation.removeEventListener("navigate", onNavigate);
      window.removeEventListener("pagehide", invalidate);
      window.removeEventListener("popstate", invalidate);
      document.removeEventListener("pointerdown", onInteraction, true);
      document.removeEventListener("click", onInteraction, true);
      document.removeEventListener("keydown", onInteraction, true);
    },
  };
  const invalidate = (): void => {
    guard.invalidated = true;
    guard.committed = false;
  };
  const onNavigate = (event: Event): void => {
    const destination = (event as Event & { destination?: { url: string } }).destination;
    if (!destination) return invalidate();
    try {
      const url = new URL(destination.url);
      const next = url.pathname.replace(/\/+$/, "") || "/";
      if (url.origin !== location.origin) return invalidate();
      if (next === guard.pathname) return;
      if (!guard.committed && isHomePath(guard.pathname) && isConversationPath(next)) {
        guard.pathname = next;
        return;
      }
      invalidate();
    } catch {
      invalidate();
    }
  };
  const onInteraction = (event: Event): void => {
    const element = event.target instanceof Element ? event.target : null;
    if (!element) return;
    if (element.closest(command.triggerSelector)) {
      invalidate();
      return;
    }
    const enclosingMenu = element.closest(
      'gem-menu, [role="menu"]',
    );
    if (enclosingMenu && isModePickerMenuElement(enclosingMenu)) {
      invalidate();
    }
  };
  const observer = new MutationObserver((records) => {
    if (guard.invalidated) return;
    for (const record of records) {
      if (record.type !== "attributes" || !(record.target instanceof Element)) continue;
      const element = record.target;
      if (element.matches(command.triggerSelector)) {
        if (
          record.attributeName === "aria-expanded" &&
          element.getAttribute("aria-expanded") === "true"
        ) {
          return invalidate();
        }
      }
      if (
        element.matches("gem-menu") &&
        record.attributeName === "data-visible" &&
        element.getAttribute("data-visible") === "true" &&
        isModePickerMenuElement(element)
      ) {
        return invalidate();
      }
      if (
        element.matches('[role="menu"]') &&
        record.attributeName === "data-open" &&
        element.hasAttribute("data-open") &&
        isModePickerMenuElement(element)
      ) {
        return invalidate();
      }
    }
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ["aria-expanded", "data-visible", "data-open"],
  });
  navigation.addEventListener("navigate", onNavigate);
  window.addEventListener("pagehide", invalidate);
  window.addEventListener("popstate", invalidate);
  document.addEventListener("pointerdown", onInteraction, true);
  document.addEventListener("click", onInteraction, true);
  document.addEventListener("keydown", onInteraction, true);
  host[slot] = guard;
  return true;
}
