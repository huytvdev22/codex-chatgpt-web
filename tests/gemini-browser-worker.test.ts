import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  GEMINI_SELECTORS,
  GeminiBrowserWorker,
  GeminiCapabilityPicker,
  GeminiClipboardSalvage,
  GeminiDomObserver,
  detectGeminiLimitReachedError,
  isGeminiGenerationRequest,
  normalizeCopiedGeminiSnippet,
  selectPreferredGeminiResponse,
  type GeminiResponseBaseline,
} from "../src/adapters/gemini";
import { BaseWebBrowserWorker } from "../src/adapters/web/browser";
import {
  BrowserComposerBusyError,
  BrowserIdleTimeoutError,
} from "../src/adapters/web/browser/base-browser-worker";
import {
  dismissGeminiDiscoveryDialogIfVisible,
  focusGeminiComposer,
  submitGeminiPrompt,
} from "../src/adapters/gemini/composer-input";

class TestableGeminiWorker extends GeminiBrowserWorker {
  public async callNavigate(
    page: Page,
    options: Parameters<GeminiBrowserWorker["navigate"]>[1],
  ): Promise<void> {
    return this.navigate(page, options);
  }

  public callResolveGeneratingStallTimeoutMs(
    observation: Parameters<GeminiBrowserWorker["resolveGeneratingStallTimeoutMs"]>[0],
    options?: Parameters<GeminiBrowserWorker["resolveGeneratingStallTimeoutMs"]>[1],
  ): number | undefined {
    return this.resolveGeneratingStallTimeoutMs(observation, options);
  }

  public async callWaitForCompletion(
    page: Page,
    baseline: Parameters<GeminiBrowserWorker["waitForCompletion"]>[1],
    options: Parameters<GeminiBrowserWorker["waitForCompletion"]>[2],
  ): Promise<Awaited<ReturnType<GeminiBrowserWorker["waitForCompletion"]>>> {
    return this.waitForCompletion(page, baseline, options);
  }

  public async callResolveConversationId(
    page: Page,
    options: Parameters<GeminiBrowserWorker["resolveConversationId"]>[1],
  ): Promise<string | undefined> {
    return this.resolveConversationId(page, options);
  }

  public async callInsertPrompt(
    page: Page,
    promptText: string,
    options: Parameters<GeminiBrowserWorker["insertPrompt"]>[2],
  ): Promise<void> {
    return this.insertPrompt(page, promptText, options);
  }
}

describe("GeminiBrowserWorker, DomObserver & ClipboardSalvage", () => {
  test("GeminiBrowserWorker kế thừa BaseWebBrowserWorker", () => {
    const worker = new GeminiBrowserWorker();
    expect(worker).toBeInstanceOf(BaseWebBrowserWorker);
  });

  test("GeminiDomObserver chờ hết isBusy/stopButton, hoàn tất khi có Copy control và phát hiện rate limit", () => {
    const observer = new GeminiDomObserver();
    const state = observer.createRuntimeState();
    const baseline: GeminiResponseBaseline = {
      responseIds: ["model-response-message-contentr_old"],
      responseCount: 1,
      initialLatestText: "Old response",
      previousLatestText: "Old response",
      hasSeenGenerating: false,
      stableCount: 0,
    };

    const streaming = observer.applyStatus(state, baseline, {
      isGenerating: true,
      isBusy: true,
      hasNewResponse: true,
      responseId: "model-response-message-contentr_new",
      hasCopyControl: false,
      rawHtml: "",
      rawText: "",
      singleCodeBlockText: null,
      lightweightLength: 24,
    });
    expect(streaming.isGenerating).toBe(true);
    expect(streaming.isCompleted).toBe(false);
    expect(baseline.hasSeenGenerating).toBe(true);

    const firstComplete = observer.applyStatus(state, baseline, {
      isGenerating: false,
      isBusy: false,
      hasNewResponse: true,
      responseId: "model-response-message-contentr_new",
      hasCopyControl: true,
      rawHtml: "<p>READY</p>",
      rawText: "READY",
      singleCodeBlockText: null,
    });
    expect(firstComplete.isGenerating).toBe(false);
    expect(firstComplete.isCompleted).toBe(false);

    const settled = observer.applyStatus(state, baseline, {
      isGenerating: false,
      isBusy: false,
      hasNewResponse: true,
      responseId: "model-response-message-contentr_new",
      hasCopyControl: true,
      rawHtml: "<p>READY</p>",
      rawText: "READY",
      singleCodeBlockText: null,
    });
    expect(settled.isCompleted).toBe(true);
    expect(settled.text).toBe("READY");

    expect(() =>
      observer.applyStatus(state, baseline, {
        isGenerating: false,
        isBusy: false,
        hasNewResponse: false,
        hasCopyControl: false,
        rawHtml: "",
        rawText: "",
        singleCodeBlockText: null,
        detectedWebError: "Something went wrong. Please try again later.",
      }),
    ).toThrow(/\[Gemini Web Error\]/);
  });

  test("GeminiClipboardSalvage chuẩn hóa code block và fallback DOM khi clipboard thiếu </webResponse>", () => {
    expect(
      normalizeCopiedGeminiSnippet("<webResponse><final_answer>OK</final_answer></webResponse>"),
    ).toBe("````markdown\n<webResponse><final_answer>OK</final_answer></webResponse>\n````");
    expect(
      normalizeCopiedGeminiSnippet("markdown\n<webResponse>GEMINI_OK</webResponse>"),
    ).toBe("````markdown\n<webResponse>GEMINI_OK</webResponse>\n````");

    const domFull = "<webResponse><final_answer>Full</final_answer></webResponse>";
    expect(selectPreferredGeminiResponse("partial", domFull)).toEqual({
      rawResponse: `\`\`\`\`markdown\n${domFull}\n\`\`\`\``,
      source: "dom",
    });
  });

  test("TestableGeminiWorker điều hướng về /app/{id} khi có existingConversationId và giữ retain=false không chờ URL", async () => {
    const worker = new TestableGeminiWorker();
    const gotoCalls: string[] = [];
    const fakePage = {
      url: () => "https://gemini.google.com/app",
      goto: async (target: string) => {
        gotoCalls.push(target);
      },
    } as unknown as Page;

    await worker.callNavigate(fakePage, {
      prompt: "hi",
      onChunk: () => {},
      existingConversationId: "722895cc1dfdbb27",
    });
    expect(gotoCalls).toEqual(["https://gemini.google.com/app/722895cc1dfdbb27"]);

    const ephemeralPage = {
      url: () => "https://gemini.google.com/app",
      goto: async () => {},
    } as unknown as Page;
    const ephemeralId = await worker.callResolveConversationId(ephemeralPage, {
      prompt: "hi",
      onChunk: () => {},
      retain: false,
    });
    expect(ephemeralId).toBeUndefined();
  });

  test("focusGeminiComposer thoát .cdk-overlay-container bằng Escape và focus lại khi click thường bị che", async () => {
    const events: string[] = [];
    const fakePage = {
      keyboard: {
        press: async (key: string) => {
          events.push(`key:${key}`);
        },
      },
      waitForTimeout: async () => {},
    } as unknown as Page;
    let clickCount = 0;
    const fakeComposer = {
      click: async (opts?: { force?: boolean }) => {
        clickCount += 1;
        events.push(`click:${opts?.force ? "force" : "normal"}#${clickCount}`);
        if (clickCount === 1) {
          throw new Error("cdk-overlay-container subtree intercepts pointer events");
        }
      },
      focus: async () => {
        events.push("focus");
      },
    } as unknown as Parameters<typeof focusGeminiComposer>[1];

    await focusGeminiComposer(fakePage, fakeComposer);
    expect(events).toEqual(["click:normal#1", "key:Escape", "click:normal#2", "focus"]);
  });

  test("insertPrompt bỏ qua .fill() với prompt dài > 1500 ký tự và chèn thẳng qua DOM Fragment", async () => {
    const worker = new TestableGeminiWorker();
    let fillCalled = false;
    let evaluateCalled = false;
    const longPrompt = "A".repeat(2_000) + "\n" + "B".repeat(500);

    const fakeComposer = {
      isVisible: async () => true,
      click: async () => {},
      focus: async () => {},
      fill: async () => {
        fillCalled = true;
      },
      textContent: async () => "",
    };
    const fakeSend = {
      isVisible: async () => true,
      isEnabled: async () => true,
    };

    const fakePage = {
      bringToFront: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => {
        evaluateCalled = true;
      },
      locator: (selector: string) => {
        const target = selector.includes("Send") ? fakeSend : fakeComposer;
        return {
          count: async () => 1,
          nth: () => target,
        };
      },
    } as unknown as Page;

    await worker.callInsertPrompt(fakePage, longPrompt, {
      prompt: longPrompt,
      onChunk: () => {},
    });

    expect(fillCalled).toBe(false);
    expect(evaluateCalled).toBe(true);
  });

  test("resolveGeneratingStallTimeoutMs phân tầng ngưỡng theo ngữ cảnh text, thinking, reasoning và độ dài prompt", () => {
    const worker = new TestableGeminiWorker();

    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "   \n",
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short prompt", onChunk: () => {} },
      ),
    ).toBe(120_000);

    // Non-stream fast-path: text rỗng nhưng đã có observedTextLength > 0
    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          observedTextLength: 150,
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short prompt", onChunk: () => {} },
      ),
    ).toBe(180_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs({
        isGenerating: true,
        isCompleted: false,
        text: "đoạn mở đầu",
        hasCopyControl: false,
        timedOut: false,
      }),
    ).toBe(180_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          isThinking: true,
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short prompt", onChunk: () => {} },
      ),
    ).toBe(180_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short prompt", reasoning: "high", onChunk: () => {} },
      ),
    ).toBe(300_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          isThinking: true,
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "x".repeat(8_000), onChunk: () => {} },
      ),
    ).toBe(300_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          isThinking: true,
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short prompt", idleTimeoutMs: 420_000, onChunk: () => {} },
      ),
    ).toBe(420_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs({
        isGenerating: false,
        isCompleted: true,
        text: "",
        hasCopyControl: false,
        timedOut: false,
      }),
    ).toBeUndefined();
  });

  test("waitForCompletion tự ngắt sớm sau 120s khi Gemini kẹt isGenerating=true mà không có hoạt động mới", async () => {
    class StalledGeminiWorker extends TestableGeminiWorker {
      protected override async beforeObserveResponse(): Promise<void> {}

      protected override async observeResponse(): Promise<
        Awaited<ReturnType<GeminiBrowserWorker["observeResponse"]>>
      > {
        return {
          isGenerating: true,
          isCompleted: false,
          text: "",
          hasCopyControl: false,
          timedOut: false,
        };
      }

      protected override onWaitTimeout(): undefined {
        return undefined;
      }
    }

    const worker = new StalledGeminiWorker();
    let now = 1_000;
    const realDateNow = Date.now;
    Date.now = () => now;

    const fakePage = {
      waitForTimeout: async () => {
        now += 65_000;
      },
    } as unknown as Page;

    try {
      await expect(
        worker.callWaitForCompletion(
          fakePage,
          {
            responseIds: [],
            responseCount: 1,
            initialLatestText: "",
            previousLatestText: "",
            hasSeenGenerating: true,
            stableCount: 0,
          },
          {
            prompt: "test stall",
            onChunk: () => {},
            idleTimeoutMs: 0,
          },
        ),
      ).rejects.toThrow(BrowserIdleTimeoutError);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("GEMINI_SELECTORS chứa selector cấu trúc độc lập ngôn ngữ và fallback tiếng Việt cho Send/Stop/Copy/Redo", () => {
    expect(GEMINI_SELECTORS.sendButton).toContain("gem-icon-button.send-button.submit button");
    expect(GEMINI_SELECTORS.sendButton).toContain('button[aria-label="Gửi tin nhắn"]');
    expect(GEMINI_SELECTORS.stopButton).toContain("gem-icon-button.send-button.stop button");
    expect(GEMINI_SELECTORS.stopButton).toContain('button[aria-label="Ngừng tạo câu trả lời"]');
    expect(GEMINI_SELECTORS.copyAssistantResponseButton).toContain("copy-button button");
    expect(GEMINI_SELECTORS.redoButton).toContain("regenerate-button button");
    expect(GEMINI_SELECTORS.tempChatOnButton).toContain('button[aria-label="Bật cuộc trò chuyện tạm thời"]');
    expect(GEMINI_SELECTORS.tempChatOffButton).toContain('button[aria-label="Tắt cuộc trò chuyện tạm thời"]');
  });

  test("GeminiCapabilityPicker chọn được mức Thinking level tiếng Việt (Thấp / Trung bình / Cao)", async () => {
    const picker = new GeminiCapabilityPicker();
    let clickedText = "";
    const viSubItems = [
      { text: "Thấp Nhanh và hiệu quả", checked: "true" },
      { text: "Trung bình Độ sâu cân bằng", checked: "false" },
      { text: "Cao Cực kỳ kỹ lưỡng", checked: "false" },
    ];
    const makeItem = (entry: { text: string; checked: string }) => ({
      isVisible: async () => true,
      innerText: async () => entry.text,
      getAttribute: async (name: string) => (name === "aria-checked" ? entry.checked : null),
      click: async () => {
        clickedText = entry.text;
      },
    });
    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return { first: () => ({ isVisible: async () => true, click: async () => {} }) };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => true,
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
                    innerText: async () => "Trợ giúp hằng ngày 4 Hydrogen",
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
              count: async () => viSubItems.length,
              nth: (i: number) => makeItem(viSubItems[i]!),
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      thinkingEffort: "high",
      isAccountDefault: true,
    });
    expect(result.modelSelected).toBe(true);
    expect(result.thinkingSelected).toBe(true);
    expect(clickedText).toBe("Cao Cực kỳ kỹ lưỡng");
  });

  test("GeminiCapabilityPicker dùng CDP fallback khi mở Mode Picker bị Playwright TimeoutError và không lặp khi unsafe", async () => {
    const picker = new GeminiCapabilityPicker();
    let menuVisible = false;
    let triggerReadState: "ready" | "unsafe" = "ready";
    const cdpEvents: string[] = [];

    const timeoutErr = () => {
      const err = new Error("locator.click: Timeout 2500ms exceeded");
      err.name = "TimeoutError";
      return err;
    };

    const makeFakeElementHandle = () => ({
      evaluate: async (fn: (el: unknown) => unknown) => {
        const fakeEl = {
          isConnected: true,
          closest: () => null,
          getBoundingClientRect: () => ({ left: 100, top: 200, width: 80, height: 32 }),
        };
        const origWin = (globalThis as { window?: unknown }).window;
        const origDoc = (globalThis as { document?: unknown }).document;
        const origGetComputed = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
        (globalThis as Record<string, unknown>).window = {
          top: undefined,
          innerWidth: 1280,
          innerHeight: 800,
        };
        ((globalThis as Record<string, unknown>).window as Record<string, unknown>).top =
          (globalThis as Record<string, unknown>).window;
        (globalThis as Record<string, unknown>).document = {
          elementFromPoint: () => fakeEl,
        };
        (globalThis as Record<string, unknown>).getComputedStyle = () => ({
          visibility: "visible",
          display: "block",
          pointerEvents: "auto",
        });
        try {
          return fn(fakeEl);
        } finally {
          (globalThis as Record<string, unknown>).window = origWin;
          (globalThis as Record<string, unknown>).document = origDoc;
          (globalThis as Record<string, unknown>).getComputedStyle = origGetComputed;
        }
      },
      dispose: async () => {},
    });

    const triggerLocator = {
      isVisible: async () => true,
      isDisabled: async () => false,
      getAttribute: async () => null,
      click: async () => {
        throw timeoutErr();
      },
      evaluate: async () => (menuVisible ? "satisfied" : triggerReadState),
      elementHandle: async () => makeFakeElementHandle(),
    };

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {
          menuVisible = false;
        },
      },
      context: () => ({
        newCDPSession: async () => ({
          send: async (_method: string, params: { type: string }) => {
            cdpEvents.push(params.type);
            if (params.type === "mouseReleased") {
              menuVisible = true;
            }
          },
          detach: async () => {},
        }),
      }),
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return { first: () => triggerLocator, count: async () => 1 };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => menuVisible,
              waitFor: async () => {
                if (!menuVisible) throw timeoutErr();
              },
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
                innerText: async () => "Medium",
                getAttribute: async (n: string) => (n === "aria-checked" ? "true" : null),
              }),
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const recovered = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      thinkingEffort: "medium",
      isAccountDefault: true,
    });
    expect(recovered.modelSelected).toBe(true);
    expect(recovered.thinkingSelected).toBe(true);
    expect(cdpEvents).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);

    // Khi state là unsafe, tuyệt đối không dispatch thêm CDP mouse event
    picker.clearCache(fakePage);
    menuVisible = false;
    triggerReadState = "unsafe";
    cdpEvents.length = 0;

    const blocked = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-neon",
      modelLabel: "4 Neon",
      thinkingEffort: "high",
    });
    expect(blocked.modelSelected).toBe(false);
    expect(blocked.reason).toContain("CDP fallback failed");
    expect(cdpEvents).toEqual([]);
  });

  test("GeminiCapabilityPicker không lưu cache nếu thinkingSelected thất bại", async () => {
    const picker = new GeminiCapabilityPicker();
    let triggerClicks = 0;
    let menuOpen = false;
    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {
          menuOpen = false;
        },
      },
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              click: async () => {
                triggerClicks += 1;
                menuOpen = true;
              },
            }),
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => menuOpen,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return {
                    first: () => ({
                      isVisible: async () => true,
                      getAttribute: async () => "sub-missing",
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
        if (selector === "#sub-missing") {
          return {
            isVisible: async () => false,
            waitFor: async () => {
              throw new Error("submenu missing");
            },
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
    const first = await picker.ensureCapabilityDetailed(fakePage, target);
    expect(first.modelSelected).toBe(true);
    expect(first.thinkingSelected).toBe(false);

    // Lần 2 không được hit cache vì lần 1 chưa xác minh xong thinkingSelected
    await picker.ensureCapabilityDetailed(fakePage, target);
    expect(triggerClicks).toBe(2);
  });

  test("bounded hover timeout prevents 30s stall and falls back cleanly to click submenu", async () => {
    const picker = new GeminiCapabilityPicker();
    const hoverTimeouts: Array<number | undefined> = [];
    let submenuOpened = false;
    let mediumSelected = false;

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => false,
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async () => null,
              click: async () => {},
            }),
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return {
                    first: () => ({
                      isVisible: async () => true,
                      getAttribute: async (attr: string) =>
                        attr === "aria-controls" ? "sub-medium" : null,
                      hover: async (opts?: { timeout?: number }) => {
                        hoverTimeouts.push(opts?.timeout);
                        const err = new Error("Hover timed out");
                        err.name = "TimeoutError";
                        throw err;
                      },
                      click: async () => {
                        submenuOpened = true;
                      },
                    }),
                  };
                }
                return {
                  count: async () => 1,
                  nth: () => ({
                    isVisible: async () => true,
                    innerText: async () => "4 Hydrogen",
                    getAttribute: async (attr: string) => (attr === "aria-checked" ? "true" : null),
                  }),
                };
              },
            }),
          };
        }
        if (selector === "#sub-medium") {
          return {
            isVisible: async () => submenuOpened,
            waitFor: async () => {
              if (!submenuOpened) throw new Error("Submenu not open");
            },
            locator: () => ({
              count: async () => 1,
              nth: () => ({
                isVisible: async () => true,
                innerText: async () => "Medium",
                getAttribute: async (attr: string) =>
                  attr === "aria-checked" ? (mediumSelected ? "true" : "false") : null,
                click: async () => {
                  mediumSelected = true;
                },
              }),
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      thinkingEffort: "medium",
      isAccountDefault: false,
    });

    expect(hoverTimeouts.length).toBe(1);
    expect(hoverTimeouts[0]).toBeDefined();
    expect(hoverTimeouts[0]!).toBeLessThanOrEqual(1_500);
    expect(submenuOpened).toBe(true);
    expect(mediumSelected).toBe(true);
    expect(result).toEqual({ modelSelected: true, thinkingSelected: true });
  });

  test("detectGeminiLimitReachedError nhận diện banner Gemini Limit reached và bỏ qua false-positive", () => {
    expect(detectGeminiLimitReachedError("Limit reached. Resets at 14:36")).toBe(
      "Limit reached. Resets at 14:36",
    );
    expect(detectGeminiLimitReachedError("Limit reached · Resets at 14:36 See usage")).toBe(
      "Limit reached · Resets at 14:36",
    );
    expect(detectGeminiLimitReachedError("Everyday help Limit resets 7 Dec, 14:36")).toBe(
      "Everyday help Limit resets 7 Dec, 14:36",
    );
    expect(detectGeminiLimitReachedError("Đã đạt đến giới hạn · Đặt lại lúc 14:36 Xem mức sử dụng")).toBe(
      "Đã đạt đến giới hạn · Đặt lại lúc 14:36",
    );
    expect(detectGeminiLimitReachedError("Upgrade to Gemini Pro for higher limits")).toBe("");
    expect(detectGeminiLimitReachedError("<webResponse><text>Limit reached</text></webResponse>")).toBe("");
    expect(detectGeminiLimitReachedError("```text\nLimit reached\n```")).toBe("");
    expect(detectGeminiLimitReachedError("Limit reached " + "a".repeat(400))).toBe("");
  });

  test("GeminiDomObserver.applyStatus phát hiện Limit reached. Resets at 14:36", () => {
    const observer = new GeminiDomObserver();
    const state = observer.createRuntimeState();
    const baseline: GeminiResponseBaseline = {
      responseIds: [],
      responseCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: false,
      stableCount: 0,
    };

    expect(() =>
      observer.applyStatus(state, baseline, {
        isGenerating: false,
        isBusy: false,
        hasNewResponse: false,
        hasCopyControl: false,
        rawHtml: "",
        rawText: "",
        singleCodeBlockText: null,
        detectedWebError: "Limit reached. Resets at 14:36",
      }),
    ).toThrow(/Limit reached\. Resets at 14:36/);
  });

  test("GeminiCapabilityPicker phát hiện model đang aria-checked=true nhưng aria-disabled=true (Limit resets 7 Dec, 14:36)", async () => {
    const picker = new GeminiCapabilityPicker();
    let clickCount = 0;

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => false,
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async (attr: string) =>
                attr === "aria-label" ? "Open mode picker, currently Hydrogen" : null,
              innerText: async () => "Hydrogen",
              click: async () => {},
            }),
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return { first: () => ({ isVisible: async () => true }) };
                }
                if (inner.startsWith('gem-menu-item[data-mode-id="')) {
                  return {
                    first: () => ({
                      isVisible: async () => true,
                      isDisabled: async () => true,
                      innerText: async () => "Everyday help Limit resets 7 Dec, 14:36",
                      getAttribute: async (attr: string) => {
                        if (attr === "aria-checked") return "true";
                        if (attr === "aria-disabled") return "true";
                        return null;
                      },
                      click: async () => {
                        clickCount += 1;
                      },
                    }),
                  };
                }
                return {
                  count: async () => 2,
                  nth: (idx: number) => ({
                    isVisible: async () => true,
                    isDisabled: async () => idx === 1,
                    innerText: async () =>
                      idx === 0 ? "Auto Adapts to your needs" : "Everyday help Limit resets 7 Dec, 14:36",
                    getAttribute: async (attr: string) => {
                      if (attr === "aria-checked") return idx === 1 ? "true" : "false";
                      if (attr === "aria-disabled") return idx === 1 ? "true" : "false";
                      return null;
                    },
                    click: async () => {
                      clickCount += 1;
                    },
                  }),
                };
              },
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      remoteModelId: "56fdd199312815e2",
      thinkingEffort: "medium",
      isAccountDefault: true,
    });

    expect(clickCount).toBe(0);
    expect(result.modelSelected).toBe(false);
    expect(result.quotaLimited).toBe(true);
    expect(result.reason).toContain("Limit reached");
    expect(result.reason).toContain("Limit resets 7 Dec, 14:36");
  });

  test("GeminiCapabilityPicker dùng trigger label + checked/disabled fallback khi sublabel model bị ghi đè thành Limit resets", async () => {
    const picker = new GeminiCapabilityPicker();

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => false,
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async (attr: string) =>
                attr === "aria-label" ? "Open mode picker, currently Hydrogen" : null,
              innerText: async () => "Hydrogen",
              click: async () => {},
            }),
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return { first: () => ({ isVisible: async () => true }) };
                }
                return {
                  count: async () => 2,
                  nth: (idx: number) => ({
                    isVisible: async () => true,
                    isDisabled: async () => idx === 1,
                    innerText: async () =>
                      idx === 0 ? "Auto Adapts to your needs" : "Everyday help Limit resets 7 Dec, 14:36",
                    getAttribute: async (attr: string) => {
                      if (attr === "aria-checked") return idx === 1 ? "true" : "false";
                      if (attr === "aria-disabled") return idx === 1 ? "true" : "false";
                      return null;
                    },
                  }),
                };
              },
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    // Không truyền remoteModelId, chỉ có modelLabel "4 Hydrogen" trong khi DOM item bị ghi đè sublabel
    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      thinkingEffort: "medium",
      isAccountDefault: false,
    });

    expect(result.modelSelected).toBe(false);
    expect(result.quotaLimited).toBe(true);
    expect(result.reason).toContain("Limit resets 7 Dec, 14:36");
  });

  test("GeminiCapabilityPicker vẫn chuyển sang Auto bình thường khi Hydrogen đang limit", async () => {
    const picker = new GeminiCapabilityPicker();
    let autoSelected = false;

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => false,
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async () => null,
              click: async () => {},
            }),
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return { first: () => ({ isVisible: async () => false }) };
                }
                return {
                  count: async () => 2,
                  nth: (idx: number) => ({
                    isVisible: async () => true,
                    isDisabled: async () => idx === 1,
                    innerText: async () =>
                      idx === 0 ? "Auto Adapts to your needs" : "Everyday help Limit resets 7 Dec, 14:36",
                    getAttribute: async (attr: string) => {
                      if (attr === "aria-checked") {
                        return idx === 0 ? (autoSelected ? "true" : "false") : "true";
                      }
                      if (attr === "aria-disabled") return idx === 1 ? "true" : "false";
                      return null;
                    },
                    click: async () => {
                      if (idx === 0) autoSelected = true;
                    },
                  }),
                };
              },
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/auto",
      modelLabel: "Auto",
      thinkingEffort: "medium",
      isAccountDefault: false,
    });

    expect(autoSelected).toBe(true);
    expect(result.modelSelected).toBe(true);
  });

  test("GeminiBrowserWorker chặn sớm với [Gemini Web Error] khi banner Limit reached hiện trên composer sau bước chọn capability", async () => {
    const worker = new GeminiBrowserWorker();
    let insertedPrompt = false;

    const fakePage = {
      url: () => "https://gemini.google.com/app",
      goto: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      context: () => ({
        grantPermissions: async () => {},
        newCDPSession: async () => ({
          send: async () => ({}),
          detach: async () => {},
        }),
      }),
      evaluate: async (fn: (...args: any[]) => unknown) => {
        const src = fn.toString();
        if (src.includes("usageLimitBanner")) {
          return "Limit reached. Resets at 14:36";
        }
        return false;
      },
      locator: (selector: string) => {
        if (selector === GEMINI_SELECTORS.composer) {
          const loc = {
            count: async () => 1,
            nth: () => loc,
            first: () => loc,
            isVisible: async () => true,
            fill: async () => {
              insertedPrompt = true;
            },
          };
          return loc;
        }
        if (selector === GEMINI_SELECTORS.stopButton) {
          return {
            count: async () => 0,
            first: () => ({ isVisible: async () => false }),
          };
        }
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async () => null,
              click: async () => {},
            }),
            count: async () => 1,
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return { first: () => ({ isVisible: async () => false }) };
                }
                const itemLoc = {
                  isVisible: async () => true,
                  isDisabled: async () => false,
                  innerText: async () => "Auto\nAdapts to your needs",
                  getAttribute: async (attr: string) => (attr === "aria-checked" ? "true" : "false"),
                };
                return {
                  first: () => itemLoc,
                  count: async () => 1,
                  nth: () => itemLoc,
                };
              },
            }),
          };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
    } as unknown as Page;

    await expect(
      worker.executeTurn(fakePage, {
        prompt: "Hello Gemini",
        modelSlug: "gemini",
        onChunk: () => {},
      }),
    ).rejects.toThrow(/\[Gemini Web Error\] Limit reached\. Resets at 14:36/);

    expect(insertedPrompt).toBe(false);
  });

  test("GeminiDomObserver.applyStatus cập nhật activityKey theo thoughtActivitySignature và giữ observedTextLength khi non-stream", () => {
    const observer = new GeminiDomObserver();
    const state = observer.createRuntimeState();
    const baseline: GeminiResponseBaseline = {
      responseIds: [],
      responseCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: false,
      stableCount: 0,
    };

    const step1 = observer.applyStatus(state, baseline, {
      isGenerating: true,
      isBusy: false,
      hasNewResponse: true,
      responseId: "resp-1",
      hasCopyControl: false,
      rawHtml: "",
      rawText: "",
      singleCodeBlockText: null,
      lightweightLength: 0,
      isThinking: true,
      thoughtActivitySignature: "10:aaaa1111",
    });
    expect(step1.isThinking).toBe(true);
    expect(step1.observedTextLength).toBe(0);
    expect(step1.activityKey).toContain("thought:10:aaaa1111");

    // 2 dòng thinking có cùng độ dài (10) nhưng hash nội dung khác nhau vẫn đổi activityKey
    const step2 = observer.applyStatus(state, baseline, {
      isGenerating: true,
      isBusy: false,
      hasNewResponse: true,
      responseId: "resp-1",
      hasCopyControl: false,
      rawHtml: "",
      rawText: "",
      singleCodeBlockText: null,
      lightweightLength: 0,
      isThinking: true,
      thoughtActivitySignature: "10:bbbb2222",
    });
    expect(step2.activityKey).not.toBe(step1.activityKey);

    // Khi non-stream fast-path bắt đầu sinh answer text (rawHtml="", lightweightLength=240)
    const step3 = observer.applyStatus(state, baseline, {
      isGenerating: true,
      isBusy: true,
      hasNewResponse: true,
      responseId: "resp-1",
      hasCopyControl: false,
      rawHtml: "",
      rawText: "",
      singleCodeBlockText: null,
      lightweightLength: 240,
      isThinking: false,
      thoughtActivitySignature: "",
    });
    expect(step3.text).toBe("");
    expect(step3.observedTextLength).toBe(240);
    expect(step3.isThinking).toBe(false);
    expect(step3.activityKey).not.toBe(step2.activityKey);
  });

  test("waitForCompletion không timeout khi Gemini đang thinking kéo dài hơn 120s nhưng cập nhật thoughtActivitySignature liên tục", async () => {
    const observations: Array<Awaited<ReturnType<GeminiBrowserWorker["observeResponse"]>>> = [
      {
        isGenerating: true,
        isCompleted: false,
        text: "",
        observedTextLength: 0,
        isThinking: true,
        hasCopyControl: false,
        timedOut: false,
        activityKey: "new-response:true:false:0:thought:30:1111",
      },
      {
        isGenerating: true,
        isCompleted: false,
        text: "",
        observedTextLength: 0,
        isThinking: true,
        hasCopyControl: false,
        timedOut: false,
        activityKey: "new-response:true:false:0:thought:34:2222",
      },
      {
        isGenerating: true,
        isCompleted: false,
        text: "",
        observedTextLength: 0,
        isThinking: true,
        hasCopyControl: false,
        timedOut: false,
        activityKey: "new-response:true:false:0:thought:41:3333",
      },
      {
        isGenerating: true,
        isCompleted: false,
        text: "",
        observedTextLength: 0,
        isThinking: true,
        hasCopyControl: false,
        timedOut: false,
        activityKey: "new-response:true:false:0:thought:48:4444",
      },
      {
        isGenerating: false,
        isCompleted: true,
        text: "DONE_AFTER_THINKING",
        observedTextLength: 19,
        isThinking: false,
        hasCopyControl: true,
        timedOut: false,
        activityKey: "resp-1:false:true:19",
      },
    ];

    class ThinkingGeminiWorker extends TestableGeminiWorker {
      private idx = 0;
      protected override async beforeObserveResponse(): Promise<void> {}
      protected override async observeResponse() {
        const current = observations[Math.min(this.idx, observations.length - 1)]!;
        this.idx += 1;
        return current;
      }
    }

    const worker = new ThinkingGeminiWorker();
    let now = 1_000;
    const realDateNow = Date.now;
    Date.now = () => now;

    const fakePage = {
      waitForTimeout: async () => {
        // Tổng thời gian thinking = 4 * 50s = 200s (> 120s), mỗi nhịp đổi thought signature
        now += 50_000;
      },
    } as unknown as Page;

    try {
      const result = await worker.callWaitForCompletion(
        fakePage,
        {
          responseIds: [],
          responseCount: 0,
          initialLatestText: "",
          previousLatestText: "",
          hasSeenGenerating: false,
          stableCount: 0,
        },
        {
          prompt: "long prompt",
          reasoning: "high",
          onChunk: () => {},
        },
      );
      expect(result.isCompleted).toBe(true);
      expect(result.text).toBe("DONE_AFTER_THINKING");
    } finally {
      Date.now = realDateNow;
    }
  });

  test("GeminiCapabilityPicker bỏ qua hoàn toàn mode picker & thinking khi target.skipCapabilitySelection=true", async () => {
    const picker = new GeminiCapabilityPicker();
    let touchedDom = false;
    const fakePage = {
      locator: () => {
        touchedDom = true;
        throw new Error("should not query Gemini picker DOM");
      },
      evaluate: async () => {
        touchedDom = true;
        throw new Error("should not evaluate Gemini picker DOM");
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/auto",
      modelLabel: "Auto",
      skipCapabilitySelection: true,
      thinkingEffort: "medium",
    });

    expect(result).toEqual({ modelSelected: true, thinkingSelected: true });
    expect(touchedDom).toBe(false);
  });

  test("GeminiCapabilityPicker click đúng mục Tự động (VI) cho gemini/auto và bỏ qua Thinking Level khi skipThinkingSelection=true", async () => {
    const picker = new GeminiCapabilityPicker();
    let clickedAuto = false;
    let triggerClicks = 0;
    let menuVisible = false;
    let thinkingTouched = false;

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => { menuVisible = false; } },
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          const triggerLoc = {
            isVisible: async () => true,
            isDisabled: async () => false,
            getAttribute: async () => null,
            click: async () => {
              triggerClicks += 1;
              menuVisible = true;
            },
          };
          return {
            first: () => triggerLoc,
            count: async () => 1,
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => menuVisible,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return {
                    first: () => ({
                      isVisible: async () => true,
                      hover: async () => {
                        thinkingTouched = true;
                      },
                      click: async () => {
                        thinkingTouched = true;
                      },
                    }),
                  };
                }
                return {
                  count: async () => 2,
                  nth: (idx: number) => ({
                    isVisible: async () => true,
                    isDisabled: async () => false,
                    innerText: async () =>
                      idx === 0
                        ? "Tự động\nThích ứng với nhu cầu của bạn"
                        : "Trợ giúp hằng ngày\n4 Hydrogen",
                    getAttribute: async (attr: string) => {
                      if (attr === "aria-checked") {
                        return idx === 0 ? (clickedAuto ? "true" : "false") : (clickedAuto ? "false" : "true");
                      }
                      if (attr === "aria-disabled") return "false";
                      return null;
                    },
                    click: async () => {
                      if (idx === 0) {
                        clickedAuto = true;
                        menuVisible = false;
                      }
                    },
                  }),
                };
              },
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/auto",
      modelLabel: "Auto",
      isAccountDefault: true,
      skipThinkingSelection: true,
      thinkingEffort: "medium",
    });

    expect(clickedAuto).toBe(true);
    expect(triggerClicks).toBe(1);
    expect(thinkingTouched).toBe(false);
    expect(result).toEqual({ modelSelected: true, thinkingSelected: true });
  });

  test("dismissGeminiDiscoveryDialogIfVisible trả về false ngay khi không có discovery-card-dialog", async () => {
    let evaluateCalled = false;
    const fakePage = {
      locator: (selector: string) => {
        expect(selector).toBe(GEMINI_SELECTORS.discoveryCardDialog);
        return {
          first: () => ({
            isVisible: async () => false,
          }),
        };
      },
      evaluate: async () => {
        evaluateCalled = true;
        return false;
      },
    } as unknown as Page;

    const dismissed = await dismissGeminiDiscoveryDialogIfVisible(fakePage);
    expect(dismissed).toBe(false);
    expect(evaluateCalled).toBe(false);
  });

  test("dismissGeminiDiscoveryDialogIfVisible tự bấm Not now trên discovery-card-dialog và đóng popup", async () => {
    let dialogVisible = true;
    let dismissClicked = false;

    const fakePage = {
      waitForTimeout: async () => {},
      mouse: { move: async () => {}, click: async () => {} },
      keyboard: { press: async () => {} },
      locator: (selector: string) => {
        if (selector === GEMINI_SELECTORS.discoveryCardDialog) {
          return {
            first: () => ({
              isVisible: async () => dialogVisible,
              waitFor: async () => {
                if (dialogVisible) throw new Error("still visible");
              },
            }),
          };
        }
        if (selector === GEMINI_SELECTORS.discoveryCardDismissButton) {
          const btnLoc = {
            isVisible: async () => dialogVisible,
            getAttribute: async (attr: string) =>
              attr === "aria-disabled" ? "false" : null,
            scrollIntoViewIfNeeded: async () => {},
            boundingBox: async () => ({ x: 100, y: 100, width: 64, height: 32 }),
            hover: async () => {},
            click: async () => {
              dismissClicked = true;
              dialogVisible = false;
            },
          };
          return {
            count: async () => (dialogVisible ? 1 : 0),
            nth: () => btnLoc,
            first: () => btnLoc,
          };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
    } as unknown as Page;

    const dismissed = await dismissGeminiDiscoveryDialogIfVisible(fakePage);
    expect(dismissed).toBe(true);
    expect(dismissClicked).toBe(true);
    expect(dialogVisible).toBe(false);
  });

  test("dismissGeminiDiscoveryDialogIfVisible fallback qua DOM click nếu Playwright click không đóng được popup", async () => {
    let dialogVisible = true;
    let domFallbackCalled = false;

    const fakePage = {
      waitForTimeout: async () => {},
      mouse: { move: async () => {}, click: async () => {} },
      keyboard: { press: async () => {} },
      evaluate: async () => {
        domFallbackCalled = true;
        dialogVisible = false;
        return true;
      },
      locator: (selector: string) => {
        if (selector === GEMINI_SELECTORS.discoveryCardDialog) {
          return {
            first: () => ({
              isVisible: async () => dialogVisible,
              waitFor: async () => {
                if (dialogVisible) throw new Error("still visible");
              },
            }),
          };
        }
        if (selector === GEMINI_SELECTORS.discoveryCardDismissButton) {
          const btnLoc = {
            isVisible: async () => dialogVisible,
            getAttribute: async () => "false",
            scrollIntoViewIfNeeded: async () => {},
            boundingBox: async () => ({ x: 100, y: 100, width: 64, height: 32 }),
            hover: async () => {},
            click: async () => {
              throw new Error("intercepted by overlay");
            },
          };
          return {
            count: async () => (dialogVisible ? 1 : 0),
            nth: () => btnLoc,
            first: () => btnLoc,
          };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
    } as unknown as Page;

    const dismissed = await dismissGeminiDiscoveryDialogIfVisible(fakePage);
    expect(dismissed).toBe(true);
    expect(domFallbackCalled).toBe(true);
    expect(dialogVisible).toBe(false);
  });

  test("prepareProvider phát hiện Gemini Guest mode (nút Sign in, thiếu Google Account) và ném lỗi authentication_error trước khi mở Model Picker", async () => {
    const worker = new TestableGeminiWorker();
    const composerLocator = {
      isVisible: async () => true,
    };
    const fakePage = {
      url: () => "https://gemini.google.com/app",
      evaluate: async () => true,
      locator: () => ({
        count: async () => 1,
        nth: () => composerLocator,
        first: () => composerLocator,
      }),
    } as unknown as Page;

    await expect(
      (worker as unknown as {
        prepareProvider: (page: Page, options: { prompt: string; modelSlug?: string; onChunk: () => void }) => Promise<void>;
      }).prepareProvider(fakePage, {
        prompt: "xin chào",
        modelSlug: "4-hydrogen",
        onChunk: () => {},
      }),
    ).rejects.toThrow("Phiên đăng nhập đã hết hạn");
  });

  test("GeminiBrowserWorker truyền responseSource ('clipboard' hoặc 'dom') vào GeminiTurnResult", async () => {
    const worker = new TestableGeminiWorker();
    const fakePage = {} as Page;

    const extract = (worker as unknown as {
      extractCompletedResponse: (
        page: Page,
        ctx: { baseline: GeminiResponseBaseline; observation: { text: string; isGenerating: boolean; isCompleted: boolean; hasCopyControl: boolean; timedOut: boolean } },
        options: { prompt: string; onChunk: () => void },
      ) => Promise<string>;
      createResult: (
        result: { rawResponse: string; conversationId?: string },
        options?: unknown,
        page?: Page,
      ) => { rawResponse: string; responseSource?: "clipboard" | "dom" };
      clipboardSalvage: {
        extractCopiedResponse: () => Promise<string | null>;
      };
    });

    const baseline: GeminiResponseBaseline = {
      responseIds: [],
      responseCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: false,
      stableCount: 1,
    };

    extract.clipboardSalvage.extractCopiedResponse = async () =>
      "<webResponse>Từ clipboard</webResponse>";
    const clipRaw = await extract.extractCompletedResponse(
      fakePage,
      {
        baseline,
        observation: {
          text: "<webResponse>Từ DOM</webResponse>",
          isGenerating: false,
          isCompleted: true,
          hasCopyControl: true,
          timedOut: false,
        },
      },
      { prompt: "hi", onChunk: () => {} },
    );
    expect(extract.createResult({ rawResponse: clipRaw }, undefined, fakePage).responseSource).toBe("clipboard");

    extract.clipboardSalvage.extractCopiedResponse = async () => null;
    const domRaw = await extract.extractCompletedResponse(
      fakePage,
      {
        baseline,
        observation: {
          text: "<webResponse>Từ DOM</webResponse>",
          isGenerating: false,
          isCompleted: true,
          hasCopyControl: true,
          timedOut: false,
        },
      },
      { prompt: "hi", onChunk: () => {} },
    );
    expect(extract.createResult({ rawResponse: domRaw }, undefined, fakePage).responseSource).toBe("dom");
  });

  test("GeminiCapabilityPicker.clickMenuItemWithFallback hồi phục sạch khi click timeout nhưng menu vừa đóng (tránh evaluate Timeout 1000ms)", async () => {
    const picker = new GeminiCapabilityPicker();
    let menuVisible = true;
    const timeoutErr = () => {
      const err = new Error("click: Timeout 2000ms exceeded");
      err.name = "TimeoutError";
      return err;
    };

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      mouse: { move: async () => {} },
      context: () => ({
        newCDPSession: async () => ({
          send: async () => {},
          detach: async () => {},
        }),
      }),
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async () => null,
              click: async () => {},
            }),
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => menuVisible,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return { first: () => ({ isVisible: async () => false }) };
                }
                return {
                  count: async () => 1,
                  nth: () => ({
                    isVisible: async () => true,
                    innerText: async () => "4 Neon",
                    getAttribute: async () => "false",
                    boundingBox: async () => ({ x: 50, y: 50, width: 120, height: 32 }),
                    click: async () => {
                      menuVisible = false;
                      throw timeoutErr();
                    },
                    evaluate: async () => {
                      throw new Error("evaluate: Timeout 1000ms exceeded.");
                    },
                    elementHandle: async () => {
                      throw new Error("detached");
                    },
                  }),
                };
              },
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-neon",
      modelLabel: "4 Neon",
      thinkingEffort: "medium",
    });

    expect(result.modelSelected).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  test("GeminiCapabilityPicker chọn được model và Thinking level trên giao diện Base UI mới (role=menu data-open, bard-mode-option-*, check_small)", async () => {
    const picker = new GeminiCapabilityPicker();
    let mainMenuOpen = false;
    let submenuOpen = false;
    let selectedModel = "e6fa609c3fa255c0";
    let selectedEffort = "low" as "low" | "medium" | "high";

    const makeSubItem = (effort: "low" | "medium" | "high", label: string) => ({
      isVisible: async () => submenuOpen,
      innerText: async () =>
        selectedEffort === effort ? `check_small\n${label}` : label,
      getAttribute: async (attr: string) => {
        if (attr === "aria-checked") return selectedEffort === effort ? "true" : "false";
        return null;
      },
      click: async () => {
        selectedEffort = effort;
        submenuOpen = false;
        mainMenuOpen = false;
      },
    });

    const subItems = [
      makeSubItem("low", "Thấp\nNhanh và hiệu quả"),
      makeSubItem("medium", "Trung bình\nĐộ sâu cân bằng"),
      makeSubItem("high", "Cao\nCực kỳ kỹ lưỡng"),
    ];

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {
          mainMenuOpen = false;
          submenuOpen = false;
        },
      },
      locator: (selector: string) => {
        if (selector === GEMINI_SELECTORS.modePickerTrigger) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async (attr: string) => {
                if (attr === "aria-controls") return mainMenuOpen ? "_r_2u_" : null;
                if (attr === "aria-expanded") return mainMenuOpen ? "true" : "false";
                return null;
              },
              click: async () => {
                mainMenuOpen = true;
              },
            }),
            count: async () => 1,
          };
        }
        if (selector === "#_r_2u_" || selector === GEMINI_SELECTORS.modeMenu) {
          return {
            first: () => ({
              isVisible: async () => mainMenuOpen,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner === GEMINI_SELECTORS.thinkingLevelTrigger) {
                  return {
                    first: () => ({
                      isVisible: async () => mainMenuOpen,
                      getAttribute: async (attr: string) => {
                        if (attr === "aria-controls") return submenuOpen ? "_r_2g_" : null;
                        return null;
                      },
                      hover: async () => {
                        submenuOpen = true;
                      },
                      click: async () => {
                        submenuOpen = true;
                      },
                    }),
                  };
                }
                if (inner.includes("bard-mode-option-56fdd199312815e2")) {
                  return {
                    first: () => ({
                      isVisible: async () => mainMenuOpen,
                      getAttribute: async (attr: string) =>
                        attr === "aria-checked"
                          ? selectedModel === "56fdd199312815e2"
                            ? "true"
                            : "false"
                          : null,
                      click: async () => {
                        selectedModel = "56fdd199312815e2";
                        mainMenuOpen = false;
                      },
                    }),
                  };
                }
                return {
                  count: async () => 2,
                  nth: (i: number) => ({
                    isVisible: async () => mainMenuOpen,
                    innerText: async () =>
                      i === 0 ? "Trợ giúp hằng ngày\n4 Hydrogen" : "Phân tích sâu hơn\n4 Neon",
                    getAttribute: async (attr: string) =>
                      attr === "aria-checked" ? "false" : null,
                  }),
                };
              },
            }),
          };
        }
        if (selector === "#_r_2g_") {
          return {
            isVisible: async () => submenuOpen,
            waitFor: async () => {},
            locator: () => ({
              count: async () => subItems.length,
              nth: (i: number) => subItems[i]!,
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      remoteModelId: "56fdd199312815e2",
      thinkingEffort: "high",
      isAccountDefault: true,
    });

    expect(result).toEqual({ modelSelected: true, thinkingSelected: true });
    expect(selectedModel).toBe("56fdd199312815e2");
    expect(selectedEffort).toBe("high");
  });

  test("GeminiCapabilityPicker không làm đóng hover submenu Base UI khi chuột di chuyển tới Thinking item", async () => {
    const picker = new GeminiCapabilityPicker();
    let mainMenuOpen = false;
    let submenuOpen = false;
    let selectedEffort = "low" as "low" | "medium" | "high";
    const triggerBox = { x: 896, y: 701, width: 154, height: 36 };
    const thinkingTriggerBox = { x: 783, y: 584, width: 224, height: 50 };
    const submenuBox = { x: 571, y: 584, width: 205, height: 50 };

    const timeoutErr = () => {
      const err = new Error("locator.click: Timeout 2000ms exceeded");
      err.name = "TimeoutError";
      return err;
    };

    const inBox = (x: number, y: number, b: { x: number; y: number; width: number; height: number }) =>
      x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;

    const makeSubItem = (effort: "low" | "medium" | "high", label: string) => ({
      isVisible: async () => submenuOpen,
      boundingBox: async () => (submenuOpen ? submenuBox : null),
      innerText: async () => (selectedEffort === effort ? `check_small\n${label}` : label),
      getAttribute: async (attr: string) =>
        attr === "aria-checked" ? (selectedEffort === effort ? "true" : "false") : null,
      click: async () => {
        if (!submenuOpen) throw timeoutErr();
        selectedEffort = effort;
        submenuOpen = false;
        mainMenuOpen = false;
      },
    });

    const subItems = [
      makeSubItem("low", "Low\nFast and efficient"),
      makeSubItem("medium", "Medium\nBalanced depth"),
      makeSubItem("high", "High\nExtra thorough"),
    ];

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {
          mainMenuOpen = false;
          submenuOpen = false;
        },
      },
      mouse: {
        move: async (x: number, y: number) => {
          // Base UI tự đóng hover submenu ngay nếu chuột di chuyển qua vùng ngoài trigger/submenu
          if (submenuOpen && !inBox(x, y, thinkingTriggerBox) && !inBox(x, y, submenuBox)) {
            submenuOpen = false;
          }
        },
      },
      locator: (selector: string) => {
        if (selector === GEMINI_SELECTORS.modePickerTrigger) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              boundingBox: async () => triggerBox,
              getAttribute: async (attr: string) => {
                if (attr === "aria-controls") return mainMenuOpen ? "_r_54_" : null;
                if (attr === "aria-expanded") return mainMenuOpen ? "true" : "false";
                return null;
              },
              click: async () => {
                mainMenuOpen = true;
              },
            }),
            count: async () => 1,
          };
        }
        if (selector === "#_r_54_" || selector === GEMINI_SELECTORS.modeMenu) {
          return {
            first: () => ({
              isVisible: async () => mainMenuOpen,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner === GEMINI_SELECTORS.thinkingLevelTrigger) {
                  return {
                    first: () => ({
                      isVisible: async () => mainMenuOpen,
                      boundingBox: async () => (mainMenuOpen ? thinkingTriggerBox : null),
                      getAttribute: async (attr: string) =>
                        attr === "aria-controls" ? (submenuOpen ? "_r_gr_" : null) : null,
                      hover: async () => {
                        submenuOpen = true;
                      },
                      click: async () => {
                        submenuOpen = true;
                      },
                    }),
                  };
                }
                if (inner.includes("bard-mode-option-56fdd199312815e2")) {
                  return {
                    first: () => ({
                      isVisible: async () => mainMenuOpen,
                      getAttribute: async (attr: string) =>
                        attr === "aria-checked" ? "true" : null,
                    }),
                  };
                }
                return { count: async () => 1, nth: () => ({ isVisible: async () => false }) };
              },
            }),
          };
        }
        if (selector === "#_r_gr_") {
          return {
            isVisible: async () => submenuOpen,
            waitFor: async () => {},
            locator: () => ({
              count: async () => subItems.length,
              nth: (i: number) => subItems[i]!,
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      remoteModelId: "56fdd199312815e2",
      thinkingEffort: "high",
      isAccountDefault: true,
    });

    expect(result).toEqual({ modelSelected: true, thinkingSelected: true });
    expect(selectedEffort).toBe("high");
  });

  test("GeminiCapabilityPicker không báo nhầm thinkingSelected=true khi submenu đóng sớm nhưng menu chính vẫn mở", async () => {
    const picker = new GeminiCapabilityPicker();
    let mainMenuOpen = false;
    let submenuOpen = false;
    let clickAttempts = 0;

    const timeoutErr = () => {
      const err = new Error("locator.click: Timeout 2000ms exceeded");
      err.name = "TimeoutError";
      return err;
    };

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {
          mainMenuOpen = false;
          submenuOpen = false;
        },
      },
      context: () => ({}),
      locator: (selector: string) => {
        if (selector === GEMINI_SELECTORS.modePickerTrigger) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async (attr: string) => {
                if (attr === "aria-controls") return mainMenuOpen ? "_r_54_" : null;
                if (attr === "aria-expanded") return mainMenuOpen ? "true" : "false";
                return null;
              },
              click: async () => {
                mainMenuOpen = true;
              },
            }),
            count: async () => 1,
          };
        }
        if (selector === "#_r_54_" || selector === GEMINI_SELECTORS.modeMenu) {
          return {
            first: () => ({
              isVisible: async () => mainMenuOpen,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner === GEMINI_SELECTORS.thinkingLevelTrigger) {
                  return {
                    first: () => ({
                      isVisible: async () => mainMenuOpen,
                      getAttribute: async (attr: string) =>
                        attr === "aria-controls" ? (submenuOpen ? "_r_gr_" : null) : null,
                      hover: async () => {
                        submenuOpen = true;
                      },
                      click: async () => {
                        submenuOpen = true;
                      },
                    }),
                  };
                }
                if (inner.includes("bard-mode-option-56fdd199312815e2")) {
                  return {
                    first: () => ({
                      isVisible: async () => mainMenuOpen,
                      getAttribute: async (attr: string) =>
                        attr === "aria-checked" ? "true" : null,
                    }),
                  };
                }
                return { count: async () => 1, nth: () => ({ isVisible: async () => false }) };
              },
            }),
          };
        }
        if (selector === "#_r_gr_") {
          return {
            isVisible: async () => submenuOpen,
            waitFor: async () => {},
            locator: () => ({
              count: async () => 1,
              nth: () => ({
                isVisible: async () => submenuOpen,
                innerText: async () => "High\nExtra thorough",
                getAttribute: async (attr: string) => (attr === "aria-checked" ? "false" : null),
                evaluate: async () => "unsafe" as const,
                click: async () => {
                  clickAttempts += 1;
                  // Giả lập submenu tự đóng trong khi menu chính vẫn mở
                  submenuOpen = false;
                  throw timeoutErr();
                },
              }),
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "gemini/4-hydrogen",
      modelLabel: "4 Hydrogen",
      remoteModelId: "56fdd199312815e2",
      thinkingEffort: "high",
      isAccountDefault: true,
    });

    expect(clickAttempts).toBe(2);
    expect(result).toEqual({ modelSelected: true, thinkingSelected: false });
  });

  test("insertGeminiPrompt dùng .fill() thay vì replaceChildren cho Lexical editor [data-test-id='prompt-input'] khi prompt > 1500 ký tự", async () => {
    const worker = new TestableGeminiWorker();
    const calls: string[] = [];
    const filledTexts: string[] = [];
    const longPrompt = "A".repeat(2_200) + "\n" + "B".repeat(500);
    let currentContent = "";

    const fakeComposer = {
      isVisible: async () => true,
      click: async () => {},
      focus: async () => {},
      fill: async (val: string) => {
        calls.push(val === "" ? "clear-fill" : "insert-fill");
        filledTexts.push(val);
        currentContent = val;
      },
      textContent: async () => currentContent,
    };
    const fakeSend = {
      isVisible: async () => true,
      isEnabled: async () => true,
    };

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => "lexical",
      locator: (selector: string) => {
        const target = selector.includes("send") ? fakeSend : fakeComposer;
        return {
          count: async () => 1,
          nth: () => target,
        };
      },
    } as unknown as Page;

    await worker.callInsertPrompt(fakePage, longPrompt, {
      prompt: longPrompt,
      onChunk: () => {},
    });

    expect(calls).toEqual(["clear-fill", "insert-fill"]);
    expect(filledTexts[1]).toBe(longPrompt);
  });

  test("GEMINI_SELECTORS hỗ trợ đồng thời UI cũ và UI Base UI mới cho response, code block và copy button", () => {
    expect(GEMINI_SELECTORS.modeMenu).toContain('[role="menu"][data-open][aria-labelledby]:not([data-nested])');
    expect(GEMINI_SELECTORS.thinkingLevelTrigger).toContain('[role="menuitem"][aria-haspopup="menu"]');
    expect(GEMINI_SELECTORS.assistantResponse).toContain('section[data-test-id="model-response"]');
    expect(GEMINI_SELECTORS.assistantMessage).toContain("[data-model-response-turn-id]");
    expect(GEMINI_SELECTORS.copyAssistantResponseButton).toContain('button[data-testid="response-copy-button"]');
    expect(GEMINI_SELECTORS.copyCodeButton).toContain('button[data-testid="gem-copy-button"]');
    expect(GEMINI_SELECTORS.codeBlock).toContain('div[data-testid="code-block"]');
    expect(GEMINI_SELECTORS.sendButton).toContain('button[data-test-id="send-button"]');
    expect(GEMINI_SELECTORS.thinkingContainers).toContain('[data-testid="chat-thought-card"]');
    expect(GEMINI_SELECTORS.thinkingActivity).toContain('[data-testid="chat-turn-thinking"]');
  });

  test("GeminiDomObserver và GeminiClipboardSalvage xử lý sạch DOM Base UI mới (data-turn-status, chat-response-action-bar, div code-block)", async () => {
    class MiniEl {
      public readonly tagName: string;
      public readonly attrs: Record<string, string>;
      public readonly children: MiniEl[] = [];
      public parentElement: MiniEl | null = null;
      public id = "";
      public className = "";
      public classList = {
        add: (...names: string[]) => {
          const cur = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) cur.add(n);
          this.className = Array.from(cur).join(" ");
          this.attrs.class = this.className;
        },
      };
      public style = { visibility: "visible", display: "block", opacity: "1" };
      private ownText: string;

      constructor(
        tag: string,
        opts: { attrs?: Record<string, string>; text?: string; children?: MiniEl[] } = {},
      ) {
        this.tagName = tag.toUpperCase();
        this.attrs = { ...(opts.attrs ?? {}) };
        this.id = this.attrs.id ?? "";
        this.className = this.attrs.class ?? "";
        this.ownText = opts.text ?? "";
        for (const c of opts.children ?? []) {
          c.parentElement = this;
          this.children.push(c);
        }
      }

      get textContent(): string {
        return this.children.length === 0
          ? this.ownText
          : this.children.map((c) => c.textContent).join("");
      }

      get innerText(): string {
        return this.textContent;
      }

      get innerHTML(): string {
        return this.children.map((c) => c.outerHtml()).join("") || this.ownText;
      }

      private outerHtml(): string {
        const cls = this.className ? ` class="${this.className}"` : "";
        return `<${this.tagName.toLowerCase()}${cls}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
      }

      getBoundingClientRect() {
        return { width: 120, height: 32, top: 10, left: 10, right: 130, bottom: 42 };
      }
      getAttribute(k: string): string | null {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null;
      }
      setAttribute(k: string, v: string): void {
        this.attrs[k] = v;
        if (k === "id") this.id = v;
      }
      removeAttribute(k: string): void {
        delete this.attrs[k];
      }
      contains(target: MiniEl | null): boolean {
        for (let cur = target; cur; cur = cur.parentElement) {
          if (cur === this) return true;
        }
        return false;
      }
      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      replaceWith(next: MiniEl): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        next.parentElement = this.parentElement;
        if (idx >= 0) this.parentElement.children[idx] = next;
      }
      cloneNode(deep = false): MiniEl {
        return new MiniEl(this.tagName, {
          attrs: { ...this.attrs },
          text: this.ownText,
          children: deep ? this.children.map((c) => c.cloneNode(true)) : [],
        });
      }
      matches(selector: string): boolean {
        return selector
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .some((part) => {
            if (part.includes(" ")) return false;
            const attrMatch = Array.from(part.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g));
            const tag = part.replace(/\[[^\]]+\]/g, "").replace(/^\./, "").trim().toLowerCase();
            if (tag && !part.startsWith(".") && this.tagName.toLowerCase() !== tag) return false;
            if (part.startsWith(".") && !this.className.split(/\s+/).includes(tag)) return false;
            return attrMatch.every(([, attr, val]) =>
              val === undefined ? this.getAttribute(attr!) !== null : this.getAttribute(attr!) === val,
            );
          });
      }
      closest(selector: string): MiniEl | null {
        for (let cur: MiniEl | null = this; cur; cur = cur.parentElement) {
          if (cur.matches(selector)) return cur;
        }
        return null;
      }
      querySelectorAll(selector: string): MiniEl[] {
        const out: MiniEl[] = [];
        const visit = (node: MiniEl) => {
          for (const ch of node.children) {
            if (ch.matches(selector)) out.push(ch);
            visit(ch);
          }
        };
        visit(this);
        return out;
      }
      querySelector(selector: string): MiniEl | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }
    }

    const oldResp = new MiniEl("section", {
      attrs: { "data-test-id": "model-response", "data-turn-status": "settled" },
      children: [
        new MiniEl("div", {
          attrs: { "data-model-response-turn-id": "r_old" },
          text: "Old answer",
        }),
      ],
    });
    const codeCopyBtn = new MiniEl("button", {
      attrs: { "data-testid": "gem-copy-button" },
      text: "Copy code",
    });
    const footerCopyBtn = new MiniEl("button", {
      attrs: { "data-testid": "response-copy-button", "aria-label": "Copy response" },
      text: "Copy",
    });
    const newResp = new MiniEl("section", {
      attrs: { "data-test-id": "model-response", "data-turn-status": "streaming" },
      children: [
        new MiniEl("div", {
          attrs: { "data-model-response-turn-id": "r_new" },
          children: [
            new MiniEl("div", {
              attrs: { "data-testid": "code-block" },
              children: [
                new MiniEl("div", {
                  children: [new MiniEl("span", { text: "Markdown" }), codeCopyBtn],
                }),
                new MiniEl("div", {
                  children: [
                    new MiniEl("pre", {
                      children: [
                        new MiniEl("code", { text: "<webResponse>BASE_UI_OK</webResponse>" }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          ],
        }),
        new MiniEl("div", {
          attrs: { "data-testid": "chat-response-action-bar" },
          children: [footerCopyBtn],
        }),
      ],
    });

    const root = new MiniEl("main", { children: [oldResp] });
    const g = globalThis as unknown as {
      document?: unknown;
      window?: Record<string, unknown>;
      getComputedStyle?: unknown;
      navigator?: unknown;
    };
    const prevDoc = g.document;
    const prevWin = g.window;
    const prevStyle = g.getComputedStyle;
    const prevNav = g.navigator;
    let clipboardText = "<webResponse>BASE_UI_OK</webResponse>";
    g.document = root;
    g.window = {
      __codex_suppress_os_clipboard_write: false,
      __gemini_last_copied_code: null,
    };
    g.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
    g.navigator = { clipboard: { readText: async () => clipboardText } };

    const makeLocator = (node: MiniEl | null, onClick?: () => void) => ({
      isVisible: async () => Boolean(node),
      click: async () => {
        onClick?.();
      },
      last: () => makeLocator(node, onClick),
    });

    const fakePage = {
      evaluate: async <A, R>(fn: (arg: A) => R, arg: A) => fn(arg),
      waitForTimeout: async () => {},
      locator: (selector: string) => {
        const targetMatch = /data-codex-gemini-target="([^"]+)"/.exec(selector);
        const marked = targetMatch
          ? root.querySelector(`[data-codex-gemini-target="${targetMatch[1]}"]`)
          : null;
        return {
          locator: (inner: string) => {
            if (!marked) return makeLocator(null);
            const found = marked.querySelectorAll(inner);
            const node = found[found.length - 1] ?? null;
            return makeLocator(node, () => {
              if (node === codeCopyBtn) {
                g.window!.__gemini_last_copied_code = "<webResponse>BASE_UI_OK</webResponse>";
              } else if (node === footerCopyBtn) {
                g.window!.__gemini_last_copied_code = "````markdown\n<webResponse>FOOTER_OK</webResponse>\n````";
              }
            });
          },
        };
      },
    } as unknown as Page;

    try {
      const observer = new GeminiDomObserver();
      const baseline = await observer.captureBaseline(fakePage);
      expect(baseline.responseIds).toEqual(["r_old"]);

      root.children.push(newResp);
      newResp.parentElement = root;

      const streaming = await observer.captureStatus(fakePage, baseline);
      expect(streaming.hasNewResponse).toBe(true);
      expect(streaming.responseId).toBe("r_new");
      expect(streaming.isBusy).toBe(true);
      expect(streaming.isGenerating).toBe(true);

      newResp.setAttribute("data-turn-status", "settled");
      const settled = await observer.captureStatus(fakePage, baseline);
      expect(settled.isBusy).toBe(false);
      expect(settled.isGenerating).toBe(false);
      expect(settled.hasCopyControl).toBe(true);
      expect(settled.singleCodeBlockText).toBe("<webResponse>BASE_UI_OK</webResponse>");
      expect(settled.rawHtml).toContain('class="language-markdown"');
      expect(settled.rawText).not.toContain("Markdown");
      expect(settled.rawText).not.toContain("Copy code");
      expect(settled.rawText).not.toContain("Copy");

      clipboardText = "";
      const salvage = new GeminiClipboardSalvage();
      const copiedSingle = await salvage.extractCopiedResponse(fakePage, baseline);
      expect(copiedSingle).toBe("````markdown\n<webResponse>BASE_UI_OK</webResponse>\n````");

      // Thêm 1 code-block thứ hai -> singleCodeBlock=false -> ưu tiên footer response-copy-button
      const turnPanel = newResp.querySelector("[data-model-response-turn-id]")!;
      turnPanel.children.push(
        new MiniEl("div", {
          attrs: { "data-testid": "code-block" },
          children: [new MiniEl("pre", { children: [new MiniEl("code", { text: "extra" })] })],
        }),
      );
      const copiedFooter = await salvage.extractCopiedResponse(fakePage, baseline);
      expect(copiedFooter).toBe("````markdown\n<webResponse>FOOTER_OK</webResponse>\n````");
    } finally {
      g.document = prevDoc;
      g.window = prevWin;
      g.getComputedStyle = prevStyle;
      g.navigator = prevNav;
    }
  });

  test("submitGeminiPrompt không thoát sớm khi stopVisible=true nhưng chưa click Send (ngăn chuỗi 134.8s)", async () => {
    let sendClicks = 0;
    let stopVisible = true;
    let composerText = "Prompt cần gửi";

    const fakePage = {
      locator: (selector: string) => {
        if (selector === GEMINI_SELECTORS.stopButton) {
          return {
            count: async () => 1,
            nth: () => ({
              isVisible: async () => stopVisible,
            }),
          };
        }
        if (selector === GEMINI_SELECTORS.composer) {
          return {
            count: async () => 1,
            nth: () => ({
              isVisible: async () => true,
              textContent: async () => composerText,
            }),
          };
        }
        return {
          count: async () => 0,
          nth: () => ({
            isVisible: async () => false,
            isEnabled: async () => false,
            click: async () => {
              sendClicks += 1;
            },
          }),
        };
      },
      waitForTimeout: async (ms: number) => {
        await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10)));
      },
    } as unknown as Page;

    await expect(
      submitGeminiPrompt(fakePage, {
        logPrefix: "gemini-worker",
        timeoutMs: 60,
      }),
    ).rejects.toBeInstanceOf(BrowserComposerBusyError);
    expect(sendClicks).toBe(0);
    expect(stopVisible).toBe(true);
    expect(composerText.length).toBeGreaterThan(0);
  });

  test("GeminiBrowserWorker phân tầng stall theo GenerationNetworkTracker (45s khi finished, 360s khi in_flight deep thinking)", () => {
    expect(
      isGeminiGenerationRequest(
        "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=1",
        "POST",
      ),
    ).toBe(true);
    expect(
      isGeminiGenerationRequest(
        "https://gemini.google.com/_/BardChatUi/data/batchexecute",
        "POST",
      ),
    ).toBe(false);

    const worker = new TestableGeminiWorker();
    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          networkState: "finished",
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short", onChunk: () => {} },
      ),
    ).toBe(45_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          isThinking: true,
          networkInFlight: true,
          networkState: "in_flight",
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short", reasoning: "high", onChunk: () => {} },
      ),
    ).toBe(360_000);

    expect(
      worker.callResolveGeneratingStallTimeoutMs(
        {
          isGenerating: true,
          isCompleted: false,
          text: "",
          isThinking: true,
          networkInFlight: true,
          networkState: "in_flight",
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short", reasoning: "medium", onChunk: () => {} },
      ),
    ).toBe(300_000);
  });

  test("GeminiDomObserver thoát khi DOM đã xong dù stream giữ kết nối và resolveNextPollDelayMs rút về 150ms", () => {
    const observer = new GeminiDomObserver();
    const state = observer.createRuntimeState();
    const baseline: GeminiResponseBaseline = {
      responseIds: [],
      responseCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: true,
      stableCount: 0,
    };

    const status = {
      isGenerating: false,
      isBusy: false,
      hasNewResponse: true,
      responseId: "gem-1",
      hasCopyControl: true,
      rawHtml: "<p>OK</p>",
      rawText: "OK",
      singleCodeBlockText: null,
    };

    for (let i = 0; i < 4; i += 1) {
      expect(
        observer.applyStatus(state, baseline, status, {
          inFlight: true,
          state: "in_flight",
        }).isCompleted,
      ).toBe(false);
    }
    const done = observer.applyStatus(state, baseline, status, {
      inFlight: true,
      state: "in_flight",
    });
    expect(done.isCompleted).toBe(true);
    expect(done.domGenerating).toBe(false);

    class PollInspectableGeminiWorker extends GeminiBrowserWorker {
      public callResolveNextPollDelayMs(
        observation: Parameters<GeminiBrowserWorker["resolveNextPollDelayMs"]>[0],
        defaultDelayMs: number,
        options: Parameters<GeminiBrowserWorker["resolveNextPollDelayMs"]>[2],
      ): number {
        return this.resolveNextPollDelayMs(observation, defaultDelayMs, options);
      }
    }

    const worker = new PollInspectableGeminiWorker();
    expect(
      worker.callResolveNextPollDelayMs(done, 250, {
        prompt: "hi",
        onChunk: () => {},
      }),
    ).toBe(150);
  });

  test("GeminiCapabilityPicker fast-path 0-click ở Turn 1 cho Auto và Angular UI đủ primaryText + secondaryText", async () => {
    const picker = new GeminiCapabilityPicker();
    let triggerClicks = 0;

    // 1. Auto/Tự động trên React Base UI: trigger đang hiện "Tự động" -> 0 click
    const autoPage = {
      evaluate: async () => ({
        visible: true,
        disabled: false,
        expanded: false,
        primaryText: "",
        secondaryText: "",
        ariaLabel: "Mô hình đã chọn: Tự động",
        rawText: "Tự động keyboard_arrow_down",
      }),
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      locator: () => ({
        first: () => ({
          isVisible: async () => true,
          isDisabled: async () => false,
          getAttribute: async () => null,
          click: async () => {
            triggerClicks += 1;
          },
        }),
      }),
    } as unknown as Page;
    const autoRes = await picker.ensureCapabilityDetailed(autoPage, {
      modelSlug: "gemini/auto",
      modelLabel: "Auto",
      isAutoOption: true,
      skipThinkingSelection: true,
      thinkingEffort: "medium",
    });
    expect(autoRes).toEqual({ modelSelected: true, thinkingSelected: true });
    expect(triggerClicks).toBe(0);

    // 2. Angular UI cũ hiển thị đủ cả model ("Heli") và mức thinking ("Trung bình") -> 0 click ngay cả Turn 1
    const angularPage = {
      evaluate: async () => ({
        visible: true,
        disabled: false,
        expanded: false,
        primaryText: "Heli",
        secondaryText: "Trung bình",
        ariaLabel: "Mở công cụ chọn chế độ, hiện tại là Heli Trung bình",
        rawText: "Heli Trung bình",
      }),
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      locator: () => ({
        first: () => ({
          isVisible: async () => true,
          isDisabled: async () => false,
          getAttribute: async () => null,
          click: async () => {
            triggerClicks += 1;
          },
        }),
      }),
    } as unknown as Page;
    const angularRes = await picker.ensureCapabilityDetailed(angularPage, {
      modelSlug: "gemini/helium",
      modelLabel: "Heli",
      remoteModelId: "56fdd199312815e2",
      thinkingEffort: "medium",
    });
    expect(angularRes).toEqual({ modelSelected: true, thinkingSelected: true });
    expect(triggerClicks).toBe(0);
  });

  test("GeminiCapabilityPicker đọc thẳng mức thinking trên dòng thinkingLevelTrigger (không hover submenu nếu đã khớp) và xử lý ngữ nghĩa kép cho Auto", async () => {
    const picker = new GeminiCapabilityPicker();
    let hovered = false;
    let menuOpen = false;
    const baseUiPage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {
          menuOpen = false;
        },
      },
      locator: (selector: string) => {
        if (selector.includes("bard-mode-menu-button")) {
          return {
            first: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async () => null,
              innerText: async () => "Neon keyboard_arrow_down",
              click: async () => {
                menuOpen = true;
              },
            }),
          };
        }
        if (selector.includes("gem-mode-menu")) {
          return {
            first: () => ({
              isVisible: async () => menuOpen,
              waitFor: async () => {},
              locator: (inner: string) => {
                if (inner.includes("thinking_level")) {
                  return {
                    count: async () => 1,
                    first: () => ({
                      isVisible: async () => true,
                      innerText: async () => "Cấp độ tư duy Cao keyboard_arrow_right",
                      hover: async () => {
                        hovered = true;
                      },
                    }),
                  };
                }
                return {
                  count: async () => 1,
                  nth: () => ({
                    isVisible: async () => true,
                    innerText: async () => "check_small Phân tích sâu hơn Neon",
                    getAttribute: async (name: string) => (name === "aria-checked" ? "true" : null),
                  }),
                };
              },
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const thinkingRes = await picker.ensureCapabilityDetailed(baseUiPage, {
      modelSlug: "gemini/neon",
      modelLabel: "Neon",
      thinkingEffort: "high",
    });
    expect(thinkingRes).toEqual({ modelSelected: true, thinkingSelected: true });
    expect(hovered).toBe(false);

    // Ngữ nghĩa kép cho Auto: mở menu không thấy mục Auto/Tự động -> giữ nguyên mặc định, không fail
    const noAutoRes = await picker.ensureCapabilityDetailed(baseUiPage, {
      modelSlug: "gemini/auto",
      modelLabel: "Auto",
      isAutoOption: true,
      skipThinkingSelection: true,
      thinkingEffort: "medium",
    });
    expect(noAutoRes).toEqual({ modelSelected: true, thinkingSelected: true });
  });
});
