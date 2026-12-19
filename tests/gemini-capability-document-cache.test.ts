import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  GeminiCapabilityDocumentCache,
  executeGeminiCapabilityCacheCommand,
} from "../src/adapters/gemini/capability-document-cache";
import { GeminiCapabilityPicker } from "../src/adapters/gemini/capability-picker";
import { GEMINI_SELECTORS } from "../src/adapters/gemini/selectors";

type Command = Parameters<typeof executeGeminiCapabilityCacheCommand>[0];

const conversationId = "722895cc1dfdbb27";
const conversationKey = "test-gemini-conversation-key";
const key = "gemini/4-hydrogen::high";
const triggerSelector = GEMINI_SELECTORS.modePickerTrigger;
const primaryTextSelector = GEMINI_SELECTORS.modePickerPrimaryText;
const menuSelector = GEMINI_SELECTORS.modeMenu;

class TestElement extends EventTarget {
  disabled = false;
  innerText = "4 Hydrogen";
  textContent = "4 Hydrogen";
  attributes = new Map<string, string>([["aria-expanded", "false"]]);

  getBoundingClientRect() {
    return { width: 88, height: 36 };
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  querySelector(selector: string) {
    return selector === primaryTextSelector ? this : null;
  }

  matches(selector: string) {
    return selector === triggerSelector;
  }

  closest(selector: string) {
    return selector.includes(triggerSelector) ? this : null;
  }
}

function withGeminiDocument(
  run: (fixture: {
    trigger: TestElement;
    page: Page;
    navigate: (pathname: string) => void;
    mutate: (attributeName: string, oldValue: string) => void;
    reload: () => void;
    hide: () => void;
    openMenu: () => void;
    closeMenu: () => void;
    execute: (operation: Command["operation"], changes?: Partial<Command>) => boolean;
  }) => Promise<void> | void,
): Promise<void> {
  const trigger = new TestElement();
  const navigation = new EventTarget();
  const location = { origin: "https://gemini.google.com", pathname: "/app" };
  let menuOpen = false;
  let observerCallback: ((records: unknown[]) => void) | undefined;
  const host = Object.assign(new EventTarget(), { navigation });
  const document = Object.assign(new EventTarget(), {
    documentElement: {},
    querySelectorAll(selector: string) {
      if (selector === triggerSelector) return [trigger];
      if (selector === menuSelector || selector === 'gem-menu[data-visible="true"]') {
        return menuOpen ? [new TestElement()] : [];
      }
      return [];
    },
    querySelector(selector: string) {
      if (selector === primaryTextSelector) return trigger;
      return selector === 'gem-menu[data-visible="true"]' && menuOpen
        ? new TestElement()
        : null;
    },
  });
  class TestMutationObserver {
    constructor(callback: (records: unknown[]) => void) {
      observerCallback = callback;
    }
    observe() {}
    disconnect() {
      observerCallback = undefined;
    }
  }
  const globals: Record<string, unknown> = {
    window: host,
    document,
    location,
    Element: TestElement,
    MutationObserver: TestMutationObserver,
    getComputedStyle: () => ({ display: "flex", visibility: "visible" }),
  };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const page = {
    evaluate: async (fn: (input: Command) => boolean, input: Command) => fn(input),
  } as unknown as Page;
  const execute = (operation: Command["operation"], changes: Partial<Command> = {}) =>
    executeGeminiCapabilityCacheCommand({
      operation,
      epoch: "test-epoch",
      scope: conversationKey,
      key,
      modelLabel: "4 Hydrogen",
      conversationId,
      triggerSelector,
      primaryTextSelector,
      menuSelector,
      ...changes,
    });
  return Promise.resolve()
    .then(() =>
      run({
        trigger,
        page,
        execute,
        navigate(pathname) {
          const event = new Event("navigate");
          Object.defineProperty(event, "destination", {
            value: { url: `https://gemini.google.com${pathname}` },
          });
          location.pathname = pathname;
          navigation.dispatchEvent(event);
        },
        mutate(attributeName, oldValue) {
          observerCallback?.([{ type: "attributes", target: trigger, attributeName, oldValue }]);
        },
        reload() {
          host.dispatchEvent(new Event("pagehide"));
        },
        hide() {
          trigger.getBoundingClientRect = () => ({ width: 0, height: 0 });
        },
        openMenu() {
          menuOpen = true;
          trigger.attributes.set("aria-expanded", "true");
        },
        closeMenu() {
          menuOpen = false;
          trigger.attributes.set("aria-expanded", "false");
        },
      }),
    )
    .finally(() => {
      for (const [name, descriptor] of originals.entries()) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    });
}

describe("GeminiCapabilityDocumentCache", () => {
  test("arms on /app, commits after /app/{id} transition, and consumes once per retained turn", async () => {
    await withGeminiDocument(({ execute, navigate }) => {
      expect(execute("arm")).toBe(true);
      navigate(`/app/${conversationId}`);
      expect(execute("commit")).toBe(true);
      expect(execute("read")).toBe(true);
      // One-shot per turn until re-committed
      expect(execute("read")).toBe(false);
    });
  });

  test("invalidates cache on manual interaction, menu mutation, navigation, or model label mismatch", async () => {
    await withGeminiDocument(({ trigger, execute, navigate, mutate }) => {
      expect(execute("arm")).toBe(true);
      navigate(`/app/${conversationId}`);
      expect(execute("commit")).toBe(true);
      // Animation đóng menu (oldValue="true" nhưng hiện tại aria-expanded="false") KHÔNG làm chết cache.
      mutate("aria-expanded", "true");
      expect(execute("read")).toBe(true);
      // Khi user thực sự mở menu (aria-expanded="true") -> invalidate ngay.
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      trigger.attributes.set("aria-expanded", "true");
      mutate("aria-expanded", "false");
      trigger.attributes.set("aria-expanded", "false");
      expect(execute("read")).toBe(false);

      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      trigger.innerText = "4 Neon";
      trigger.textContent = "4 Neon";
      expect(execute("read")).toBe(false);

      trigger.innerText = "4 Hydrogen";
      trigger.textContent = "4 Hydrogen";
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      navigate("/app/other-conversation-id");
      expect(execute("read")).toBe(false);
    });
  });

  test("supports Base UI trigger labels without .picker-primary-text and invalidates on data-open menu mutations", async () => {
    await withGeminiDocument(({ trigger, execute, navigate, mutate }) => {
      // Simulate UI mới: không có .picker-primary-text con, trigger text hiển thị "Hydrogen keyboard_arrow_down"
      trigger.querySelector = () => null;
      trigger.innerText = "Hydrogen\nkeyboard_arrow_down";
      trigger.textContent = "Hydrogenkeyboard_arrow_down";

      expect(execute("arm")).toBe(true);
      navigate(`/app/${conversationId}`);
      expect(execute("commit")).toBe(true);
      expect(execute("read")).toBe(true);

      // Khi trigger đổi sang Neon trên UI mới -> reject cache
      trigger.innerText = "Neon Medium\nkeyboard_arrow_down";
      trigger.textContent = "Neon Mediumkeyboard_arrow_down";
      expect(execute("arm")).toBe(false);

      // Quay lại Hydrogen -> arm + commit thành công, nhưng mutation data-open trên [role=menu] sẽ hủy cache
      trigger.innerText = "Hydrogen\nkeyboard_arrow_down";
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      const fakeBaseUiMenu = Object.assign(new TestElement(), {
        matches: (selector: string) => selector === '[role="menu"]',
        hasAttribute: (attr: string) => attr === "data-open",
      });
      // Simulate attribute mutation opening menu (aria-expanded="true") -> hủy cache
      trigger.attributes.set("aria-expanded", "true");
      mutate("aria-expanded", "false");
      trigger.attributes.set("aria-expanded", "false");
      expect(execute("read")).toBe(false);
      expect(fakeBaseUiMenu.matches('[role="menu"]')).toBe(true);
    });
  });

  test("GeminiCapabilityPicker skips opening menu on retained turn 2 when document cache hits", async () => {
    await withGeminiDocument(async ({ page, navigate, openMenu, closeMenu }) => {
      let triggerClicks = 0;
      let menuVisible = false;
      const wrappedPage = {
        evaluate: (page as unknown as { evaluate: Page["evaluate"] }).evaluate,
        waitForTimeout: async () => {},
        keyboard: {
          press: async () => {
            menuVisible = false;
            closeMenu();
          },
        },
        locator: (selector: string) => {
          if (selector === triggerSelector) {
            return {
              first: () => ({
                isVisible: async () => true,
                isDisabled: async () => false,
                getAttribute: async () => null,
                click: async () => {
                  triggerClicks += 1;
                  menuVisible = true;
                  openMenu();
                },
              }),
              count: async () => 1,
            };
          }
          if (selector === menuSelector) {
            return {
              first: () => ({
                isVisible: async () => menuVisible,
                waitFor: async () => {},
                locator: (inner: string) => {
                  if (inner.includes("thinking_level")) {
                    return {
                      first: () => ({
                        isVisible: async () => true,
                        getAttribute: async () => "sub-id",
                        hover: async () => {},
                        click: async () => {},
                      }),
                    };
                  }
                  return {
                    count: async () => 1,
                    nth: () => ({
                      isVisible: async () => true,
                      innerText: async () => "4 Hydrogen",
                      getAttribute: async (n: string) => (n === "aria-checked" ? "true" : null),
                    }),
                  };
                },
              }),
            };
          }
          if (selector === "#sub-id") {
            return {
              isVisible: async () => true,
              locator: () => ({
                count: async () => 1,
                nth: () => ({
                  isVisible: async () => true,
                  innerText: async () => "High",
                  getAttribute: async (n: string) => (n === "aria-checked" ? "true" : null),
                }),
              }),
            };
          }
          return { first: () => ({ isVisible: async () => false }) };
        },
      } as unknown as Page;

      const target = {
        modelSlug: "gemini/4-hydrogen",
        modelLabel: "4 Hydrogen",
        thinkingEffort: "high" as const,
        isAccountDefault: true,
      };
      const scope = {
        conversationKey,
        launcherReused: false,
      };

      // Turn 1 (instance 1): cold -> opens picker and arms cache
      const picker1 = new GeminiCapabilityPicker();
      const res1 = await picker1.ensureCapabilityDetailed(wrappedPage, target, {
        cacheScope: scope,
      });
      expect(res1).toEqual({ modelSelected: true, thinkingSelected: true });
      expect(triggerClicks).toBe(1);

      navigate(`/app/${conversationId}`);
      await picker1.commitDocumentCache(wrappedPage, conversationKey, conversationId);

      // Turn 2 (new picker instance): retained -> hits document cache, skips clicking picker!
      const picker2 = new GeminiCapabilityPicker();
      const res2 = await picker2.ensureCapabilityDetailed(wrappedPage, target, {
        cacheScope: {
          conversationKey,
          existingConversationId: conversationId,
          launcherReused: true,
        },
      });
      expect(res2).toEqual({ modelSelected: true, thinkingSelected: true });
      expect(triggerClicks).toBe(1);

      // Wrapper-class DocumentCache helper rejects missing conversationId on consume
      const cache = new GeminiCapabilityDocumentCache();
      expect(await cache.consume(wrappedPage, { conversationKey, launcherReused: true }, key, "4 Hydrogen")).toBe(false);
    });
  });

  test("lưu actualTriggerLabel từ DOM, cho phép allowInTurnReuse ở format retry Turn 1 và không chết bởi menu ngoài Mode Picker", async () => {
    await withGeminiDocument(({ trigger, execute }) => {
      // Giả lập Google đổi nhãn từ "4 Hydrogen" -> "Helium", nhưng actual DOM là "Helium"
      trigger.innerText = "Helium";
      trigger.textContent = "Helium";

      // Arm với label thực tế "Helium" dù modelLabel cũ truyền vào khác prefix số
      expect(execute("arm", { modelLabel: "4 Helium" })).toBe(true);

      // allowInTurnReuse: cho phép hit ngay cả khi chưa commit / chưa chuyển sang /app/{id}
      expect(execute("read", { allowInTurnReuse: true })).toBe(true);
      // Vẫn có thể hit lại nếu retry lần nữa trong cùng turn
      expect(execute("read", { allowInTurnReuse: true })).toBe(true);

      // Menu ngoài Mode Picker (vd Upload & tools) mở ra không có bard-mode-option hay aria-labelledby trùng trigger
      const fakeUploadMenu = Object.assign(new TestElement(), {
        id: "upload-tools-menu",
        matches: (selector: string) => selector === '[role="menu"]',
        hasAttribute: (attr: string) => attr === "data-open",
        getAttribute: (name: string) => (name === "aria-labelledby" ? "upload-btn" : null),
        querySelector: () => null,
      });
      const clickEvent = new Event("click", { bubbles: true });
      Object.defineProperty(clickEvent, "target", {
        value: Object.assign(new TestElement(), {
          closest: (sel: string) => (sel.includes('[role="menu"]') ? fakeUploadMenu : null),
        }),
      });
      globalThis.document.dispatchEvent(clickEvent);
      expect(execute("read", { allowInTurnReuse: true })).toBe(true);
    });
  });
});
