import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  BaseWebBrowserWorker,
  BrowserComposerBusyError,
  BrowserHardTimeoutError,
  BrowserIdleTimeoutError,
  GenerationNetworkTracker,
  type BaseBrowserRunOptions,
  type BaseBrowserTurnResult,
  type BrowserCompletionContext,
  type BrowserObservation,
} from "../src/adapters/web";

interface TestBaseline {
  responseIds: string[];
}

interface TestOptions extends BaseBrowserRunOptions {
  observations: BrowserObservation[];
  stopAfterObservation?: boolean;
}

class TestBrowserWorker extends BaseWebBrowserWorker<
  TestOptions,
  BaseBrowserTurnResult,
  TestBaseline
> {
  protected readonly logPrefix = "test-browser-worker";
  readonly calls: string[] = [];
  stopCalls = 0;
  private observationIndex = 0;

  protected async initializeTurnState(): Promise<void> {
    this.calls.push("initializeTurnState");
  }

  protected async cleanupTurnState(): Promise<void> {
    this.calls.push("cleanupTurnState");
  }

  protected shouldStopPolling(
    observation: BrowserObservation,
    options: TestOptions,
  ): boolean {
    this.calls.push("shouldStopPolling");
    return Boolean(
      options.stopAfterObservation &&
        !observation.isGenerating &&
        observation.text.length > 0,
    );
  }

  protected async navigate(): Promise<void> {
    this.calls.push("navigate");
  }

  protected async prepareProvider(): Promise<void> {
    this.calls.push("prepareProvider");
  }

  protected async captureResponseBaseline(): Promise<TestBaseline> {
    this.calls.push("captureResponseBaseline");
    return { responseIds: ["old-response"] };
  }

  protected async insertPrompt(
    _page: Page,
    prompt: string,
  ): Promise<void> {
    this.calls.push(`insertPrompt:${prompt}`);
  }

  protected async submitPrompt(): Promise<void> {
    this.calls.push("submitPrompt");
  }

  protected async observeResponse(
    _page: Page,
    _baseline: TestBaseline,
    options: TestOptions,
  ): Promise<BrowserObservation> {
    this.calls.push("observeResponse");
    const observation =
      options.observations[
        Math.min(this.observationIndex, options.observations.length - 1)
      ] || {
        text: "",
        isGenerating: false,
        isCompleted: false,
        activityKey: "empty",
      };
    this.observationIndex += 1;
    return observation;
  }

  protected async extractCompletedResponse(
    _page: Page,
    context: BrowserCompletionContext<TestBaseline, BrowserObservation>,
  ): Promise<string> {
    this.calls.push("extractCompletedResponse");
    expect(context.baseline.responseIds).toEqual(["old-response"]);
    return context.observation.text;
  }

  protected async resolveConversationId(): Promise<string> {
    this.calls.push("resolveConversationId");
    return "conversation-1";
  }

  protected async stopGeneration(): Promise<boolean> {
    this.calls.push("stopGeneration");
    this.stopCalls += 1;
    return true;
  }
}

function createFakePage(onWait?: (waitCallCount: number) => void): Page {
  let waitCallCount = 0;
  return {
    waitForTimeout: async (timeoutMs: number) => {
      waitCallCount += 1;
      onWait?.(waitCallCount);
      await new Promise<void>(resolve => setTimeout(resolve, timeoutMs));
    },
  } as unknown as Page;
}

describe("BaseWebBrowserWorker", () => {
  test("thực thi đúng Template Method lifecycle và emit delta tăng dần", async () => {
    const worker = new TestBrowserWorker();
    const chunks: string[] = [];

    const result = await worker.executeTurn(createFakePage(), {
      prompt: "Xin chào",
      onChunk: chunk => chunks.push(chunk),
      pollingIntervalMs: 1,
      observations: [
        {
          text: "Xin",
          isGenerating: true,
          isCompleted: false,
          activityKey: "response-1:streaming:3",
        },
        {
          text: "Xin chào",
          isGenerating: false,
          isCompleted: true,
          activityKey: "response-1:completed:8",
        },
      ],
    });

    expect(result).toEqual({
      rawResponse: "Xin chào",
      conversationId: "conversation-1",
    });
    expect(chunks).toEqual(["Xin", " chào"]);
    expect(worker.calls).toEqual([
      "initializeTurnState",
      "navigate",
      "prepareProvider",
      "captureResponseBaseline",
      "insertPrompt:Xin chào",
      "submitPrompt",
      "observeResponse",
      "shouldStopPolling",
      "observeResponse",
      "extractCompletedResponse",
      "resolveConversationId",
      "cleanupTurnState",
    ]);
  });

  test("provider có thể dừng shared polling an toàn qua shouldStopPolling", async () => {
    const worker = new TestBrowserWorker();

    const result = await worker.executeTurn(createFakePage(), {
      prompt: "Early stop",
      stopAfterObservation: true,
      pollingIntervalMs: 1,
      observations: [
        {
          text: "Kết quả đủ dùng",
          isGenerating: false,
          isCompleted: false,
          activityKey: "response-ready",
        },
      ],
    });

    expect(result).toEqual({
      rawResponse: "Kết quả đủ dùng",
      conversationId: "conversation-1",
    });
    expect(worker.calls).toContain("shouldStopPolling");
    expect(
      worker.calls.filter(call => call === "observeResponse"),
    ).toHaveLength(1);
    expect(worker.calls.at(-1)).toBe("cleanupTurnState");
  });

  test("luôn cleanup turn state khi lifecycle thất bại", async () => {
    class FailingBrowserWorker extends TestBrowserWorker {
      protected async submitPrompt(): Promise<void> {
        this.calls.push("submitPrompt");
        throw new Error("submit failed");
      }
    }

    const worker = new FailingBrowserWorker();

    await expect(
      worker.executeTurn(createFakePage(), {
        prompt: "Cleanup",
        observations: [],
      }),
    ).rejects.toThrow("submit failed");

    expect(worker.calls).toEqual([
      "initializeTurnState",
      "navigate",
      "prepareProvider",
      "captureResponseBaseline",
      "insertPrompt:Cleanup",
      "submitPrompt",
      "cleanupTurnState",
    ]);
  });

  test("gửi heartbeat trong polling loop mà không làm hỏng lượt khi heartbeat lỗi", async () => {
    const worker = new TestBrowserWorker();
    let heartbeatCalls = 0;

    const result = await worker.executeTurn(createFakePage(), {
      prompt: "Heartbeat",
      heartbeatIntervalMs: 1,
      pollingIntervalMs: 2,
      heartbeat: async () => {
        heartbeatCalls += 1;
        throw new Error("Launcher tạm thời không khả dụng");
      },
      observations: [
        {
          text: "",
          isGenerating: true,
          isCompleted: false,
          activityKey: "generating-1",
        },
        {
          text: "Hoàn tất",
          isGenerating: false,
          isCompleted: true,
          activityKey: "completed-1",
        },
      ],
    });

    expect(result.rawResponse).toBe("Hoàn tất");
    expect(heartbeatCalls).toBeGreaterThanOrEqual(1);
  });

  test("click Stop và ném AbortError khi signal bị hủy trong lúc polling", async () => {
    const worker = new TestBrowserWorker();
    const controller = new AbortController();

    await expect(
      worker.executeTurn(
        createFakePage((waitCallCount) => {
          if (waitCallCount === 2) {
            controller.abort();
          }
        }),
        {
          prompt: "Abort",
          signal: controller.signal,
          pollingIntervalMs: 10,
          observations: [
            {
              text: "",
              isGenerating: true,
              isCompleted: false,
              activityKey: "generating",
            },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(worker.stopCalls).toBe(1);
  });

  test("hard deadline không bị reset bởi activity", async () => {
    const worker = new TestBrowserWorker();

    await expect(
      worker.executeTurn(createFakePage(), {
        prompt: "Hard timeout",
        hardTimeoutMs: 25,
        idleTimeoutMs: 200,
        pollingIntervalMs: 10,
        observations: Array.from({ length: 20 }, (_, index) => ({
          text: `progress-${index}`,
          isGenerating: true,
          isCompleted: false,
          activityKey: `activity-${index}`,
        })),
      }),
    ).rejects.toBeInstanceOf(BrowserHardTimeoutError);
    expect(worker.stopCalls).toBe(1);
  });

  test("idle deadline được reset khi activityKey thay đổi và ném lỗi khi đứng yên", async () => {
    const worker = new TestBrowserWorker();

    await expect(
      worker.executeTurn(createFakePage(), {
        prompt: "Idle timeout",
        hardTimeoutMs: 250,
        idleTimeoutMs: 25,
        pollingIntervalMs: 10,
        observations: [
          {
            text: "Đang xử lý",
            isGenerating: true,
            isCompleted: false,
            activityKey: "phase-1",
          },
          {
            text: "Đang xử lý",
            isGenerating: true,
            isCompleted: false,
            activityKey: "phase-2",
          },
          {
            text: "Đang xử lý",
            isGenerating: true,
            isCompleted: false,
            activityKey: "phase-2",
          },
        ],
      }),
    ).rejects.toBeInstanceOf(BrowserIdleTimeoutError);
    expect(worker.stopCalls).toBe(1);
  });

  test("duy trì background heartbeat xuyên suốt mọi pha kể cả navigate/extract chậm mà không chồng lấn", async () => {
    class SlowNonPollingWorker extends TestBrowserWorker {
      protected override async navigate(): Promise<void> {
        this.calls.push("navigate");
        await new Promise((resolve) => setTimeout(resolve, 45));
      }

      protected override async extractCompletedResponse(
        _page: Page,
        context: BrowserCompletionContext<TestBaseline, BrowserObservation>,
      ): Promise<string> {
        this.calls.push("extractCompletedResponse");
        await new Promise((resolve) => setTimeout(resolve, 45));
        return context.observation.text;
      }
    }

    const worker = new SlowNonPollingWorker();
    let inFlight = 0;
    let maxInFlight = 0;
    let heartbeatCalls = 0;

    const result = await worker.executeTurn(createFakePage(), {
      prompt: "Long phase heartbeat",
      heartbeatIntervalMs: 12,
      pollingIntervalMs: 1,
      heartbeat: async () => {
        heartbeatCalls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
      },
      observations: [
        {
          text: "Xong",
          isGenerating: false,
          isCompleted: true,
          activityKey: "done",
        },
      ],
    });

    expect(result.rawResponse).toBe("Xong");
    expect(heartbeatCalls).toBeGreaterThanOrEqual(3);
    expect(maxInFlight).toBe(1);
  });

  test("resolveNextPollDelayMs cho phép giãn nhịp polling khi đang generating", async () => {
    const recordedDelays: number[] = [];

    class AdaptivePollWorker extends TestBrowserWorker {
      protected override resolveNextPollDelayMs(
        observation: BrowserObservation,
        defaultDelayMs: number,
      ): number {
        return observation.isGenerating ? Math.max(defaultDelayMs, 15) : defaultDelayMs;
      }
    }

    const worker = new AdaptivePollWorker();
    const fakePage = {
      waitForTimeout: async (ms: number) => {
        recordedDelays.push(ms);
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    } as unknown as Page;

    await worker.executeTurn(fakePage, {
      prompt: "Adaptive poll",
      pollingIntervalMs: 2,
      observations: [
        { text: "Đang sinh", isGenerating: true, isCompleted: false, activityKey: "1" },
        { text: "Hoàn tất", isGenerating: false, isCompleted: true, activityKey: "2" },
      ],
    });

    expect(recordedDelays).toEqual([15]);
  });

  test("fail-fast ở pha awaiting_start khi defaultNoStartTimeoutMs nhỏ hơn idleTimeoutMs và đính kèm telemetry context", async () => {
    class NoStartWorker extends TestBrowserWorker {
      protected override readonly defaultNoStartTimeoutMs = 30;
    }
    const worker = new NoStartWorker();
    let caught: unknown;
    try {
      await worker.executeTurn(createFakePage(), {
        prompt: "Silent submit",
        pollingIntervalMs: 5,
        observations: [
          {
            text: "",
            isGenerating: false,
            isCompleted: false,
            hasNewResponse: false,
            observedTextLength: 0,
            activityKey: "no-new-response:false",
          },
        ],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BrowserIdleTimeoutError);
    const err = caught as BrowserIdleTimeoutError;
    expect(err.timeoutMs).toBe(30);
    expect(err.context?.phase).toBe("awaiting_start");
    expect(err.context?.hasNewResponse).toBe(false);
    expect(err.message).toContain("phase=awaiting_start");
    expect(err.message).toContain("hasNewResponse=false");
  });

  test("captureFinalObservationOnTimeout cứu nội dung fast-path non-streaming trước khi ném timeout", async () => {
    class SalvageWorker extends TestBrowserWorker {
      captureCalls = 0;

      protected override shouldEnforceIdleTimeout(
        observation: BrowserObservation,
      ): boolean {
        return !observation.isGenerating;
      }

      protected override resolveGeneratingStallTimeoutMs(): number {
        return 25;
      }

      protected override async captureFinalObservationOnTimeout(): Promise<
        BrowserObservation | undefined
      > {
        this.captureCalls += 1;
        return {
          text: "<webResponse>Cứu được nội dung từ DOM cuối</webResponse>",
          isGenerating: false,
          isCompleted: false,
          hasNewResponse: true,
          observedTextLength: 55,
          activityKey: "final-salvage",
        };
      }

      protected override onWaitTimeout(
        _error: BrowserHardTimeoutError | BrowserIdleTimeoutError,
        lastObservation: BrowserObservation | undefined,
      ): BrowserObservation | undefined {
        if (lastObservation?.text.trim()) {
          return lastObservation;
        }
        return undefined;
      }
    }

    const worker = new SalvageWorker();
    const result = await worker.executeTurn(createFakePage(), {
      prompt: "Non-stream stall",
      pollingIntervalMs: 5,
      observations: [
        {
          text: "",
          isGenerating: true,
          isCompleted: false,
          hasNewResponse: true,
          observedTextLength: 55,
          activityKey: "resp-1:true:55",
        },
      ],
    });

    expect(worker.captureCalls).toBe(1);
    expect(worker.stopCalls).toBe(1);
    expect(result.rawResponse).toBe(
      "<webResponse>Cứu được nội dung từ DOM cuối</webResponse>",
    );
  });

  test("ensureComposerIdle chủ động bấm Stop khi kẹt và ném BrowserComposerBusyError nếu không tắt được", async () => {
    let busy = true;
    class IdleClearWorker extends TestBrowserWorker {
      public async runEnsure(
        page: Page,
        isBusyFn: () => Promise<boolean>,
      ): Promise<void> {
        return this.ensureComposerIdle(page, {
          isBusy: isBusyFn,
          graceWaitMs: 10,
          stopAttempts: 2,
          afterStopWaitMs: 10,
          pollIntervalMs: 5,
          providerLabel: "TestProvider",
        });
      }

      protected override async stopGeneration(): Promise<boolean> {
        this.stopCalls += 1;
        if (this.stopCalls === 1 && busy) {
          busy = false;
        }
        return true;
      }
    }

    const worker = new IdleClearWorker();
    await worker.runEnsure(createFakePage(), async () => busy);
    expect(worker.stopCalls).toBe(1);

    // Nếu nút Stop kẹt cứng không tắt được → ném BrowserComposerBusyError
    await expect(
      worker.runEnsure(createFakePage(), async () => true),
    ).rejects.toBeInstanceOf(BrowserComposerBusyError);
  });

  test("GenerationNetworkTracker theo dõi chính xác vòng đời unknown -> in_flight -> finished -> reset", () => {
    const listeners = new Map<string, Set<(req: any) => void>>();
    const fakePage = {
      on(event: string, fn: (req: any) => void) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      },
      off(event: string, fn: (req: any) => void) {
        listeners.get(event)?.delete(fn);
      },
    } as unknown as Page;
    const emitEvent = (event: string, req: any) => {
      for (const fn of listeners.get(event) ?? []) fn(req);
    };

    const tracker = new GenerationNetworkTracker(
      (url, method) => method === "POST" && url.includes("/StreamGenerate"),
    );
    tracker.attach(fakePage);
    expect(tracker.getNetworkState(fakePage)).toBe("unknown");

    const req = { url: () => "https://gemini.google.com/StreamGenerate", method: () => "POST" };
    emitEvent("request", req);
    expect(tracker.hasInFlight(fakePage)).toBe(true);
    expect(tracker.getNetworkState(fakePage)).toBe("in_flight");

    emitEvent("requestfinished", req);
    expect(tracker.hasInFlight(fakePage)).toBe(false);
    expect(tracker.hasSeenRequest(fakePage)).toBe(true);
    expect(tracker.getNetworkState(fakePage)).toBe("finished");

    tracker.reset(fakePage);
    expect(tracker.getNetworkState(fakePage)).toBe("unknown");

    tracker.cleanup(fakePage);
    expect(listeners.get("request")?.size ?? 0).toBe(0);
  });

  test("resolveIdleTimeoutMs cắt sớm bằng defaultFinishedNetworkIdleTimeoutMs khi HTTP rớt rỗng sau khi đã in_flight", async () => {
    class FinishedNetIdleWorker extends TestBrowserWorker {
      protected override readonly defaultIdleTimeoutMs = 10_000;
      protected override readonly defaultNoStartTimeoutMs = 40;
      protected override readonly defaultFinishedNetworkIdleTimeoutMs = 30;
    }

    const worker = new FinishedNetIdleWorker();
    let caught: unknown;
    try {
      await worker.executeTurn(createFakePage(), {
        prompt: "Dropped stream",
        pollingIntervalMs: 5,
        observations: [
          {
            text: "",
            isGenerating: true,
            isCompleted: false,
            hasNewResponse: false,
            networkInFlight: true,
            networkState: "in_flight",
            observedTextLength: 0,
            activityKey: "net:in_flight",
          },
          {
            text: "",
            isGenerating: false,
            isCompleted: false,
            hasNewResponse: false,
            networkInFlight: false,
            networkState: "finished",
            observedTextLength: 0,
            activityKey: "net:finished",
          },
        ],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BrowserIdleTimeoutError);
    const err = caught as BrowserIdleTimeoutError;
    expect(err.timeoutMs).toBe(30);
    expect(err.context?.phase).toBe("idle");
    expect(err.context?.networkState).toBe("finished");
    expect(err.context?.hasNewResponse).toBe(false);
  });

  test("timeoutContext giữ nguyên trạng thái thực lúc chạm timeout thay vì bị ghi đè sau stopGeneration()", async () => {
    class SnapshotPreservingWorker extends TestBrowserWorker {
      protected override shouldEnforceIdleTimeout(
        observation: BrowserObservation,
      ): boolean {
        return !observation.isGenerating;
      }

      protected override resolveGeneratingStallTimeoutMs(): number {
        return 25;
      }

      protected override async captureFinalObservationOnTimeout(): Promise<
        BrowserObservation | undefined
      > {
        // Sau khi stopGeneration() chạy, DOM tắt Stop và network chuyển finished, vẫn không có text
        return {
          text: "",
          isGenerating: false,
          isCompleted: false,
          hasNewResponse: false,
          networkInFlight: false,
          networkState: "finished",
          isThinking: false,
          observedTextLength: 0,
          activityKey: "after-stop",
        };
      }
    }

    const worker = new SnapshotPreservingWorker();
    let caught: unknown;
    try {
      await worker.executeTurn(createFakePage(), {
        prompt: "Stall while thinking",
        pollingIntervalMs: 5,
        observations: [
          {
            text: "",
            isGenerating: true,
            isCompleted: false,
            hasNewResponse: false,
            networkInFlight: true,
            networkState: "in_flight",
            isThinking: true,
            observedTextLength: 0,
            activityKey: "thinking:static",
          },
        ],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BrowserIdleTimeoutError);
    const err = caught as BrowserIdleTimeoutError;
    expect(err.context?.phase).toBe("generating_stall");
    expect(err.context?.isGenerating).toBe(true);
    expect(err.context?.networkInFlight).toBe(true);
    expect(err.context?.networkState).toBe("in_flight");
    expect(err.context?.isThinking).toBe(true);
    expect(err.context?.activityKey).toBe("thinking:static");
  });

  test("chụp DOM salvage TRƯỚC stopGeneration() và tuyệt đối không salvage chuỗi 'You stopped this response'", async () => {
    const order: string[] = [];

    class StoppedPlaceholderWorker extends TestBrowserWorker {
      protected override shouldEnforceIdleTimeout(
        observation: BrowserObservation,
      ): boolean {
        return !observation.isGenerating;
      }

      protected override resolveGeneratingStallTimeoutMs(): number {
        return 25;
      }

      protected override async captureFinalObservationOnTimeout(): Promise<
        BrowserObservation | undefined
      > {
        order.push("capture");
        return {
          text: "You stopped this response",
          isGenerating: false,
          isCompleted: false,
          hasNewResponse: true,
          observedTextLength: 25,
          activityKey: "stopped-placeholder",
        };
      }

      protected override async stopGeneration(): Promise<boolean> {
        order.push("stop");
        return true;
      }

      protected override onWaitTimeout(
        _error: BrowserHardTimeoutError | BrowserIdleTimeoutError,
        lastObservation: BrowserObservation | undefined,
      ): BrowserObservation | undefined {
        if (lastObservation?.text.trim()) {
          return lastObservation;
        }
        return undefined;
      }
    }

    const worker = new StoppedPlaceholderWorker();
    let caught: unknown;
    try {
      await worker.executeTurn(createFakePage(), {
        prompt: "Test stopped placeholder",
        pollingIntervalMs: 5,
        observations: [
          {
            text: "",
            isGenerating: true,
            isCompleted: false,
            hasNewResponse: false,
            networkInFlight: true,
            networkState: "in_flight",
            observedTextLength: 0,
            activityKey: "thinking:static",
          },
        ],
      });
    } catch (err) {
      caught = err;
    }

    expect(order).toEqual(["capture", "stop"]);
    expect(caught).toBeInstanceOf(BrowserIdleTimeoutError);
    const err = caught as BrowserIdleTimeoutError;
    expect(err.context?.observedTextLength).toBe(0);
    expect(err.context?.hasNewResponse).toBe(false);
  });

  test("bật heartbeat trước acquirePageFocusEmulation và thoát sạch khi abort trong lúc newCDPSession treo", async () => {
    const worker = new TestBrowserWorker();
    const controller = new AbortController();
    let heartbeatCalls = 0;

    const stalledPage = {
      context: () => ({
        newCDPSession: async () => await new Promise<never>(() => {}),
      }),
    } as unknown as Page;

    setTimeout(() => controller.abort(), 60);
    const startedAt = Date.now();
    await expect(
      worker.executeTurn(stalledPage, {
        prompt: "Abort during focus emulation",
        signal: controller.signal,
        heartbeatIntervalMs: 10,
        heartbeat: async () => {
          heartbeatCalls += 1;
        },
        observations: [],
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(heartbeatCalls).toBeGreaterThanOrEqual(1);
    expect(worker.calls).toEqual(["initializeTurnState", "cleanupTurnState"]);
  });
});
