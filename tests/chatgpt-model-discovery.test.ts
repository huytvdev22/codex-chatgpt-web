import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { ChatGptCapabilityPicker } from "../src/adapters/chatgpt/capability-picker";
import { ChatGptModelDiscovery } from "../src/adapters/chatgpt/model-discovery";
import { ChatGptModelProvider } from "../src/adapters/chatgpt/model-provider";
import {
  ModelConfigStore,
  sanitizeDiscoveryErrorMessage,
} from "../src/models/model-config-store";

function createTimeoutError(message: string): Error {
  const err = new Error(message);
  err.name = "TimeoutError";
  return err;
}

describe("ChatGptModelDiscovery & ANSI Error Sanitization", () => {
  test("chờ trigger thoát disabled trước khi mở picker và thu thập đủ danh sách model", async () => {
    let readinessChecks = 0;
    let triggerClicks = 0;
    let menuOpen = false;
    let viewMode: "simple" | "models" = "simple";
    let escapePresses = 0;

    const makeLocator = (kind: string): any => ({
      first: () => makeLocator(kind),
      last: () => makeLocator(kind),
      nth: (index: number) => makeLocator(`${kind}:${index}`),
      locator: (subSelector: string) => {
        if (subSelector.includes("model-picker-view-toggle")) return makeLocator("viewToggle");
        if (subSelector.includes("menuitemradio")) return makeLocator("radios");
        if (subSelector.includes("Legacy")) return makeLocator("legacy");
        return makeLocator("unknown");
      },
      async count() {
        if (kind === "radios") return 3;
        return 1;
      },
      async isVisible() {
        if (kind === "trigger") return true;
        if (kind === "menu") return menuOpen;
        if (kind === "viewToggle") return menuOpen && viewMode === "simple";
        if (kind === "legacy") return false;
        return menuOpen;
      },
      async isDisabled() {
        if (kind !== "trigger") return false;
        return readinessChecks < 3;
      },
      async getAttribute(name: string) {
        if (kind === "trigger" && name === "aria-disabled") {
          readinessChecks += 1;
          return readinessChecks < 3 ? "true" : "false";
        }
        return null;
      },
      async click() {
        if (kind === "trigger") {
          if (readinessChecks < 3) {
            throw new Error("Should not click disabled trigger");
          }
          triggerClicks += 1;
          menuOpen = true;
        }
        if (kind === "viewToggle") {
          viewMode = "models";
        }
      },
      async waitFor() {},
      async evaluate() {
        if (kind === "menu") {
          return { hasReset: false, toggleFirstLine: "6.2" };
        }
        return "ready";
      },
    });

    const fakePage = {
      url: () => "https://chatgpt.com/",
      locator: (selector: string) => {
        if (selector.includes("Select ChatGPT model")) return makeLocator("trigger");
        if (selector.includes("data-state=\"open\"")) return makeLocator("menu");
        if (selector.includes("ProseMirror")) return makeLocator("composer");
        return makeLocator("other");
      },
      async evaluate(fn: unknown) {
        const fnSrc = String(fn);
        if (fnSrc.includes("just a moment")) return false;
        return [
          { uiLabel: "GPT-6.2", isChecked: true, isAccountDefault: true },
          { uiLabel: "GPT-6", isChecked: false },
          { uiLabel: "GPT-5.6 Sol", isChecked: false },
        ];
      },
      async waitForTimeout(ms: number) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20)));
      },
      keyboard: {
        async press(key: string) {
          if (key === "Escape") {
            escapePresses += 1;
            menuOpen = false;
          }
        },
      },
    } as unknown as Page;

    const discovery = new ChatGptModelDiscovery();
    const models = await discovery.discoverModels(fakePage, undefined, { readyTimeoutMs: 1_000 });

    expect(readinessChecks).toBeGreaterThanOrEqual(3);
    expect(triggerClicks).toBe(1);
    expect(escapePresses).toBeGreaterThanOrEqual(1);
    expect(models.map((item) => item.slug)).toEqual([
      "chatgpt/gpt-6.2",
      "chatgpt/gpt-6",
      "chatgpt/gpt-5.6-sol",
    ]);
  });

  test("tài khoản Free chuyển từ placeholder disabled sang Think toggle (think-only) không bị click timeout", async () => {
    let pollCount = 0;
    let triggerClicks = 0;
    let thinkClicks = 0;

    const makeLocator = (kind: string): any => ({
      first: () => makeLocator(kind),
      last: () => makeLocator(kind),
      nth: (index: number) => makeLocator(`${kind}:${index}`),
      async count() {
        return 1;
      },
      async isVisible() {
        if (kind === "trigger") return pollCount < 2;
        if (kind === "think" || kind === "think:0") return pollCount >= 2;
        if (kind === "composer") return true;
        return false;
      },
      async isDisabled() {
        return kind === "trigger";
      },
      async getAttribute(name: string) {
        if (kind === "trigger" && name === "aria-disabled") return "true";
        if (kind.startsWith("think") && name === "aria-pressed") return "false";
        return null;
      },
      async click() {
        if (kind === "trigger") triggerClicks += 1;
        if (kind.startsWith("think")) thinkClicks += 1;
      },
      async waitFor() {},
    });

    const fakePage = {
      url: () => "https://chatgpt.com/",
      locator: (selector: string) => {
        if (selector.includes("Select ChatGPT model")) return makeLocator("trigger");
        if (selector.includes("Think")) return makeLocator("think");
        if (selector.includes("ProseMirror")) return makeLocator("composer");
        return makeLocator("other");
      },
      async evaluate(fn: unknown) {
        const fnSrc = String(fn);
        if (fnSrc.includes("just a moment")) return false;
        return "GPT-6.2";
      },
      async waitForTimeout() {
        pollCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      keyboard: {
        async press() {},
      },
    } as unknown as Page;

    const discovery = new ChatGptModelDiscovery();
    const models = await discovery.discoverModels(fakePage, undefined, { readyTimeoutMs: 1_000 });

    expect(triggerClicks).toBe(0);
    expect(thinkClicks).toBe(0);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      slug: "chatgpt/gpt-6.2",
      isAccountDefault: true,
    });
  });

  test("báo lỗi rõ ràng khi trigger kẹt disabled suốt thời gian chờ mà không click nhầm", async () => {
    let triggerClicks = 0;

    const makeLocator = (kind: string): any => ({
      first: () => makeLocator(kind),
      last: () => makeLocator(kind),
      nth: (index: number) => makeLocator(`${kind}:${index}`),
      async count() {
        return kind === "trigger" ? 1 : 0;
      },
      async isVisible() {
        return kind === "trigger" || kind === "composer";
      },
      async isDisabled() {
        return kind === "trigger";
      },
      async getAttribute(name: string) {
        if (kind === "trigger" && name === "aria-disabled") return "true";
        return null;
      },
      async click() {
        if (kind === "trigger") triggerClicks += 1;
      },
      async waitFor() {},
    });

    const fakePage = {
      url: () => "https://chatgpt.com/",
      locator: (selector: string) => {
        if (selector.includes("Select ChatGPT model")) return makeLocator("trigger");
        if (selector.includes("Think")) return makeLocator("think");
        if (selector.includes("ProseMirror")) return makeLocator("composer");
        return makeLocator("other");
      },
      async evaluate() {
        return false;
      },
      async waitForTimeout() {
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      keyboard: {
        async press() {},
      },
    } as unknown as Page;

    const discovery = new ChatGptModelDiscovery();
    await expect(
      discovery.discoverModels(fakePage, undefined, { readyTimeoutMs: 80 }),
    ).rejects.toThrow("ChatGPT model picker remained disabled while loading.");
    expect(triggerClicks).toBe(0);
  });

  test("chuyển tiếp abortSignal và phục hồi mở picker qua Verified CDP fallback khi Playwright click timeout", async () => {
    let menuOpen = false;
    let cdpMousePressed = 0;
    const seenSignals: Array<AbortSignal | undefined> = [];

    const picker = new ChatGptCapabilityPicker();
    const originalWaitForSelectorReady = picker.waitForSelectorReady.bind(picker);
    const originalOpenPicker = picker.openPicker.bind(picker);

    picker.waitForSelectorReady = async (page, options) => {
      seenSignals.push(options?.signal);
      return await originalWaitForSelectorReady(page, options);
    };
    picker.openPicker = async (page, trigger, timeoutMs, signal) => {
      seenSignals.push(signal);
      return await originalOpenPicker(page, trigger, timeoutMs, signal);
    };

    const cdpEvents: string[] = [];
    const fakeSession = {
      async send(method: string, params?: { type?: string }) {
        if (method === "Input.dispatchMouseEvent" && params?.type) {
          cdpEvents.push(params.type);
          if (params.type === "mousePressed") {
            cdpMousePressed += 1;
            menuOpen = true;
          }
        }
      },
      async detach() {},
    };

    const fakeHandle = {
      async evaluate() {
        return { x: 120, y: 420 };
      },
      async dispose() {},
    };

    const makeLocator = (kind: string): any => ({
      first: () => makeLocator(kind),
      last: () => makeLocator(kind),
      nth: (index: number) => makeLocator(`${kind}:${index}`),
      locator: (subSelector: string) => {
        if (subSelector.includes("model-picker-view-toggle")) return makeLocator("viewToggle");
        if (subSelector.includes("menuitemradio")) return makeLocator("radios");
        if (subSelector.includes("Legacy")) return makeLocator("legacy");
        return makeLocator("unknown");
      },
      async count() {
        return kind === "radios" ? 2 : 1;
      },
      async isVisible() {
        if (kind === "trigger") return true;
        if (kind === "menu") return menuOpen;
        if (kind === "viewToggle") return false;
        if (kind === "legacy") return false;
        return menuOpen;
      },
      async isDisabled() {
        return false;
      },
      async getAttribute(name: string) {
        if (kind === "trigger" && name === "aria-disabled") return "false";
        return null;
      },
      async click() {
        if (kind === "trigger") {
          throw createTimeoutError("locator.click: Timeout 3000ms exceeded");
        }
      },
      async waitFor() {},
      async elementHandle() {
        return fakeHandle;
      },
      async evaluate() {
        if (kind === "trigger") {
          return menuOpen ? "satisfied" : "ready";
        }
        return { hasReset: false, toggleFirstLine: "6.2" };
      },
    });

    const fakePage = {
      url: () => "https://chatgpt.com/",
      context: () => ({
        async newCDPSession() {
          return fakeSession;
        },
      }),
      locator: (selector: string) => {
        if (selector.includes("Select ChatGPT model")) return makeLocator("trigger");
        if (selector.includes("data-state=\"open\"")) return makeLocator("menu");
        if (selector.includes("ProseMirror")) return makeLocator("composer");
        return makeLocator("other");
      },
      async evaluate(fn: unknown) {
        const fnSrc = String(fn);
        if (fnSrc.includes("just a moment")) return false;
        return [
          { uiLabel: "GPT-6.2", isChecked: true, isAccountDefault: true },
          { uiLabel: "GPT-6", isChecked: false },
        ];
      },
      async waitForTimeout(ms: number) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20)));
      },
      keyboard: {
        async press(key: string) {
          if (key === "Escape") menuOpen = false;
        },
      },
    } as unknown as Page;

    const controller = new AbortController();
    const discovery = new ChatGptModelDiscovery(picker);
    const models = await discovery.discoverModels(fakePage, controller.signal, {
      readyTimeoutMs: 500,
    });

    expect(seenSignals).toEqual([controller.signal, controller.signal]);
    expect(cdpMousePressed).toBe(1);
    expect(cdpEvents).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(models.map((item) => item.slug)).toEqual(["chatgpt/gpt-6.2", "chatgpt/gpt-6"]);
  });

  test("loại bỏ mã màu ANSI khỏi lỗi discovery khi lưu trong ModelConfigStore", () => {
    const rawPlaywrightError =
      "locator.click: Timeout 3000ms exceeded.\nCall log:\n\u001b[2m  - waiting for locator('button[aria-label=\"Select ChatGPT model\"]')\u001b[22m\n\u001b[2m  - element is not stable\u001b[22m";
    const cleaned = sanitizeDiscoveryErrorMessage(rawPlaywrightError);
    expect(cleaned).not.toContain("\u001b");
    expect(cleaned).toContain("Timeout 3000ms exceeded.");
    expect(cleaned).toContain("element is not stable");

    const dir = mkdtempSync(join(tmpdir(), "codex-chatgpt-discovery-err-"));
    try {
      const store = new ModelConfigStore(() => dir);
      const snapshot = store.recordDiscoveryError(
        [ChatGptModelProvider.getInstance()],
        "chatgpt",
        rawPlaywrightError,
      );
      const chatgptGroup = snapshot.providers.find((item) => item.providerId === "chatgpt");
      expect(chatgptGroup?.lastError).toBe(cleaned);
      expect(chatgptGroup?.lastError).not.toContain("\u001b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
