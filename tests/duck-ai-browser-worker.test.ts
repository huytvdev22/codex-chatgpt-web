import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  clampDuckAiPromptLength,
  DUCK_AI_COMPOSER_SAFE_MAX_CHARS,
  DUCK_AI_SELECTORS,
  DuckAiBrowserWorker,
  DuckAiDomObserver,
  parseDuckAiConversationLimitPercent,
  type DuckAiResponseBaseline,
} from "../src/adapters/duck-ai";
import { BaseWebBrowserWorker } from "../src/adapters/web/browser";

class TestableDuckAiWorker extends DuckAiBrowserWorker {
  public async callNavigate(
    page: Page,
    options: Parameters<DuckAiBrowserWorker["navigate"]>[1],
  ): Promise<void> {
    return this.navigate(page, options);
  }

  public async callInsertPrompt(
    page: Page,
    promptText: string,
    options: Parameters<DuckAiBrowserWorker["insertPrompt"]>[2],
  ): Promise<void> {
    return this.insertPrompt(page, promptText, options);
  }

  public async callSubmitPrompt(
    page: Page,
    options: Parameters<DuckAiBrowserWorker["submitPrompt"]>[1],
  ): Promise<void> {
    return this.submitPrompt(page, options);
  }

  public async callResolveConversationId(
    page: Page,
    options: Parameters<DuckAiBrowserWorker["resolveConversationId"]>[1],
  ): Promise<string | undefined> {
    return this.resolveConversationId(page, options);
  }

  public async callExtractCompletedResponse(
    page: Page,
    context: Parameters<DuckAiBrowserWorker["extractCompletedResponse"]>[1],
    options: Parameters<DuckAiBrowserWorker["extractCompletedResponse"]>[2],
  ): Promise<string> {
    return this.extractCompletedResponse(page, context, options);
  }

  public callCreateResult(
    result: Parameters<DuckAiBrowserWorker["createResult"]>[0],
    options?: Parameters<DuckAiBrowserWorker["createResult"]>[1],
  ): ReturnType<DuckAiBrowserWorker["createResult"]> {
    return this.createResult(result, options);
  }
}

describe("DuckAiBrowserWorker & DuckAiDomObserver", () => {
  test("DuckAiBrowserWorker kế thừa BaseWebBrowserWorker", () => {
    const worker = new DuckAiBrowserWorker();
    expect(worker).toBeInstanceOf(BaseWebBrowserWorker);
  });

  test("DuckAiDomObserver nhận diện stream, hoàn tất khi có Copy control và phát hiện rate limit", () => {
    const observer = new DuckAiDomObserver();
    const state = observer.createRuntimeState();
    const baseline: DuckAiResponseBaseline = {
      responseCount: 1,
      initialLatestText: "Old response",
      previousLatestText: "Old response",
      hasSeenGenerating: false,
      stableCount: 0,
    };

    const streaming = observer.applyStatus(state, baseline, {
      isGenerating: true,
      hasNewResponse: true,
      hasCopyControl: false,
      responseCompleteAnnouncement: false,
      rawHtml: "",
      rawText: "",
      singleCodeBlockText: null,
      lightweightLength: 24,
    });
    expect(streaming.isGenerating).toBe(true);
    expect(streaming.isCompleted).toBe(false);
    expect(baseline.hasSeenGenerating).toBe(true);

    const completedWithLiveRegion = observer.applyStatus(state, baseline, {
      isGenerating: false,
      hasNewResponse: true,
      hasCopyControl: true,
      responseCompleteAnnouncement: true,
      rawHtml: "<p>READY</p>",
      rawText: "READY",
      singleCodeBlockText: null,
    });
    expect(completedWithLiveRegion.isGenerating).toBe(false);
    expect(completedWithLiveRegion.isCompleted).toBe(true);
    expect(completedWithLiveRegion.text).toBe("READY");

    expect(() =>
      observer.applyStatus(state, baseline, {
        isGenerating: false,
        hasNewResponse: false,
        hasCopyControl: false,
        responseCompleteAnnouncement: false,
        rawHtml: "",
        rawText: "",
        singleCodeBlockText: null,
        detectedWebError: "Daily rate limit reached. Try again later.",
      }),
    ).toThrow(/Duck\.ai Web Error/);
  });

  test("navigate điều hướng đúng sang ?chatID= khi có existingConversationId và về trang chủ khi isNewConversation=true", async () => {
    const worker = new TestableDuckAiWorker();
    const gotoCalls: string[] = [];
    let currentUrl = "https://duck.ai/";

    const fakePage = {
      url: () => currentUrl,
      goto: async (url: string) => {
        gotoCalls.push(url);
        currentUrl = url;
      },
    } as unknown as Page;

    await worker.callNavigate(fakePage, {
      prompt: "hi",
      existingConversationId: "b8a9eafb-a89c-4ad2-b617-2637dfbb244c",
    });
    expect(gotoCalls).toEqual([
      "https://duck.ai/?chatID=b8a9eafb-a89c-4ad2-b617-2637dfbb244c",
    ]);

    await worker.callNavigate(fakePage, {
      prompt: "new chat",
      isNewConversation: true,
    });
    expect(gotoCalls[1]).toBe("https://duck.ai/");
  });

  test("resolveConversationId trích xuất ?chatID= từ URL và bỏ qua chờ khi retain=false", async () => {
    const worker = new TestableDuckAiWorker();
    let currentUrl = "https://duck.ai/";
    const fakePage = {
      url: () => currentUrl,
    } as unknown as Page;

    const ephemeralId = await worker.callResolveConversationId(fakePage, {
      prompt: "json",
      retain: false,
    });
    expect(ephemeralId).toBeUndefined();

    currentUrl = "https://duck.ai/?chatID=6739567d-f3a9-470c-964f-891cc8454e41";
    const resolvedId = await worker.callResolveConversationId(fakePage, {
      prompt: "hello",
      retain: true,
    });
    expect(resolvedId).toBe("6739567d-f3a9-470c-964f-891cc8454e41");
  });

  test("insertPrompt và submitPrompt điền textarea và click Send thành công", async () => {
    const worker = new TestableDuckAiWorker();
    let composerValue = "";
    let sendClicked = false;

    const makeLocator = (kind: "composer" | "send" | "stop") => {
      const item = {
        isVisible: async () => {
          if (kind === "stop") return false;
          if (kind === "send") return composerValue.length > 0;
          return true;
        },
        isEnabled: async () => kind === "send" && composerValue.length > 0,
        focus: async () => {},
        fill: async (val: string) => {
          composerValue = val;
        },
        inputValue: async () => composerValue,
        click: async () => {
          if (kind === "send") {
            sendClicked = true;
            composerValue = "";
          }
        },
        press: async () => {},
        waitFor: async () => {},
      };
      return {
        count: async () => (kind === "stop" ? 0 : 1),
        nth: () => item,
        first: () => item,
      };
    };

    const fakePage = {
      locator: (selector: string) => {
        if (selector.includes("Stop")) return makeLocator("stop");
        if (selector.includes("Send") || selector.includes("submit")) {
          return makeLocator("send");
        }
        return makeLocator("composer");
      },
      waitForTimeout: async () => {},
    } as unknown as Page;

    await worker.callInsertPrompt(fakePage, "Xin chào Duck.ai", {
      prompt: "Xin chào Duck.ai",
    });
    expect(composerValue).toBe("Xin chào Duck.ai");

    await worker.callSubmitPrompt(fakePage, { prompt: "Xin chào Duck.ai" });
    expect(sendClicked).toBe(true);
    expect(composerValue).toBe("");
  });

  test("clampDuckAiPromptLength & insertPrompt tự rút gọn prompt > 15.800 ký tự để không vượt giới hạn 16.000 ký tự của Duck.ai", async () => {
    const oversized = `${"HEAD_".repeat(1200)}${"MID_".repeat(3000)}${"TAIL_".repeat(1200)}`;
    expect(oversized.length).toBeGreaterThan(20_000);

    const clamped = clampDuckAiPromptLength(oversized);
    expect(clamped.length).toBeLessThanOrEqual(DUCK_AI_COMPOSER_SAFE_MAX_CHARS);
    expect(clamped.startsWith("HEAD_")).toBe(true);
    expect(clamped.endsWith("TAIL_")).toBe(true);

    const worker = new TestableDuckAiWorker();
    let filledValue = "";
    const item = {
      isVisible: async () => true,
      focus: async () => {},
      fill: async (val: string) => {
        filledValue = val;
      },
      inputValue: async () => filledValue,
    };
    const fakePage = {
      locator: () => ({
        count: async () => 1,
        nth: () => item,
        first: () => item,
      }),
      waitForTimeout: async () => {},
    } as unknown as Page;

    await worker.callInsertPrompt(fakePage, oversized, { prompt: oversized });
    expect(filledValue.length).toBeLessThanOrEqual(DUCK_AI_COMPOSER_SAFE_MAX_CHARS);
    expect(filledValue.endsWith("TAIL_")).toBe(true);
  });

  test("parseDuckAiConversationLimitPercent và createResult đồng bộ Conversation limit % thành contextTokens cho Codex", async () => {
    expect(parseDuckAiConversationLimitPercent("Conversation limit: 74%")).toBe(74);
    expect(parseDuckAiConversationLimitPercent("Conversation limit: 100%")).toBe(100);
    expect(parseDuckAiConversationLimitPercent("Conversation limit: 120%")).toBeUndefined();
    expect(parseDuckAiConversationLimitPercent("No limit info")).toBeUndefined();

    const worker = new TestableDuckAiWorker();
    const runOptions = {
      prompt: "hi",
      modelSlug: "duck-ai/gpt-6-luna",
    };

    const fakePage = {
      evaluate: async (_fn: unknown, arg?: unknown) => {
        if (arg === '[data-message-actions="true"]') {
          return "Conversation limit: 74%";
        }
        return { marked: false, singleCodeBlock: false };
      },
    } as unknown as Page;

    const baseline: DuckAiResponseBaseline = {
      responseCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: true,
      stableCount: 1,
    };

    const rawResponse = await worker.callExtractCompletedResponse(
      fakePage,
      {
        baseline,
        observation: {
          text: "Hello!",
          isGenerating: false,
          isCompleted: true,
          hasCopyControl: true,
          timedOut: false,
        },
      },
      runOptions,
    );
    expect(rawResponse).toBe("Hello!");

    const result = worker.callCreateResult({ rawResponse }, runOptions);
    expect(result.providerReportedTokens).toEqual({
      contextTokens: 94_720,
      source: "duck-ai-dom",
    });
  });

  test("ensureChatNotAtMaxLength tự bấm Summarize and Continue và chờ composer mở khóa", async () => {
    const worker = new DuckAiBrowserWorker();
    let clicks = 0;
    let pollStep = 0;

    const createFakePage = (hasSummarizeButton: boolean) =>
      ({
        locator: (selector: string) => ({
          count: async () => 1,
          nth: () => ({
            isVisible: async () => {
              if (!hasSummarizeButton) return false;
              if (selector === DUCK_AI_SELECTORS.summarizeAndContinueButton) {
                return clicks === 0;
              }
              if (selector.includes("Stop")) {
                pollStep += 1;
                return clicks > 0 && pollStep === 1;
              }
              if (selector === DUCK_AI_SELECTORS.composer) {
                return true;
              }
              return false;
            },
            isEnabled: async () => {
              if (selector === DUCK_AI_SELECTORS.composer) {
                return clicks > 0 && pollStep >= 2;
              }
              return true;
            },
            click: async () => {
              clicks += 1;
            },
          }),
        }),
      }) as unknown as Page;

    // 1. Khi không chạm trần -> bỏ qua ngay, không click
    const normalResult = await worker.ensureChatNotAtMaxLength(createFakePage(false));
    expect(normalResult).toBe(false);
    expect(clicks).toBe(0);

    // 2. Khi hiện nút Summarize and Continue -> bấm 1 lần và đợi mở khóa ô nhập liệu
    const compactedResult = await worker.ensureChatNotAtMaxLength(
      createFakePage(true),
      undefined,
      5_000,
    );
    expect(compactedResult).toBe(true);
    expect(clicks).toBe(1);
  });
});
