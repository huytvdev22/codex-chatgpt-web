import { describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import {
  computeJitteredTargetOffset,
  computeQuadraticBezierPoints,
  HUMAN_INTERACTION_PROFILES,
  HumanInteractionDriver,
  sampleTriangularDelay,
} from "../src/adapters/web/browser";

describe("HumanInteractionDriver & Common Browser Stealth Helpers", () => {
  test("sampleTriangularDelay luôn nằm trong [minMs, maxMs] và tập trung quanh trung vị", () => {
    expect(sampleTriangularDelay(100, 100, () => 0.1)).toBe(100);
    expect(sampleTriangularDelay(100, 200, () => 0)).toBe(100);
    expect(sampleTriangularDelay(100, 200, () => 1)).toBe(200);
    expect(sampleTriangularDelay(100, 200, () => 0.5)).toBe(150);
  });

  test("computeJitteredTargetOffset kẹp tọa độ an toàn trong vùng [20%, 80%] của phần tử", () => {
    const minPos = computeJitteredTargetOffset(200, 40, () => 0);
    const maxPos = computeJitteredTargetOffset(200, 40, () => 1);
    expect(minPos.x).toBeGreaterThanOrEqual(200 * 0.2);
    expect(minPos.y).toBeGreaterThanOrEqual(40 * 0.2);
    expect(maxPos.x).toBeLessThanOrEqual(200 * 0.8);
    expect(maxPos.y).toBeLessThanOrEqual(40 * 0.8);
    expect(minPos.x).toBeLessThan(maxPos.x);
  });

  test("computeQuadraticBezierPoints tạo đường cong nhiều bước kết thúc đúng tọa độ đích", () => {
    const start = { x: 20, y: 30 };
    const end = { x: 220, y: 180 };
    const points = computeQuadraticBezierPoints(start, end, 8, () => 0.25);
    expect(points).toHaveLength(8);
    expect(points[7]).toEqual(end);
    // Điểm giữa phải lệch khỏi đường thẳng nối start -> end
    const mid = points[3]!;
    const linearX = start.x + (end.x - start.x) * (mid.y - start.y) / (end.y - start.y);
    expect(Math.abs(mid.x - linearX)).toBeGreaterThan(1);
  });

  test("HumanInteractionDriver.pause hỗ trợ hủy tức thì qua AbortSignal", async () => {
    const driver = new HumanInteractionDriver("strict", () => 0.5);
    const controller = new AbortController();
    const fakePage = {
      waitForTimeout: () => new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    } as unknown as Page;

    setTimeout(() => controller.abort(), 15);
    await expect(
      driver.pause(fakePage, 2_000, 3_000, controller.signal),
    ).rejects.toThrow("aborted");
  });

  test("HumanInteractionDriver.click đi đường chuột cong và dùng cùng tọa độ jitter cho hover, click và verifiedCdp", async () => {
    const driver = new HumanInteractionDriver("strict", () => 0.25);
    const movedPoints: Array<{ x: number; y: number }> = [];
    let hoverPos: { x: number; y: number } | undefined;
    let clickPos: { x: number; y: number } | undefined;
    let cdpClickPoint: { x: number; y: number } | undefined;

    const box = { x: 100, y: 200, width: 160, height: 40 };
    const fakeElement = {
      evaluate: async (fn: (el: unknown, arg?: unknown) => unknown, arg?: unknown) => {
        // Giả lập readPoint trong verified-cdp-click
        const pos = arg as { x: number; y: number } | null;
        if (pos) {
          cdpClickPoint = { x: box.x + pos.x, y: box.y + pos.y };
        }
        return cdpClickPoint ?? { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      },
      dispose: async () => {},
    };

    const fakePage = {
      waitForTimeout: async () => {},
      mouse: {
        move: async (x: number, y: number) => {
          movedPoints.push({ x, y });
        },
      },
      context: () => ({
        newCDPSession: async () => ({
          send: async () => {},
          detach: async () => {},
        }),
      }),
    } as unknown as Page;

    const fakeLocator = {
      scrollIntoViewIfNeeded: async () => {},
      boundingBox: async () => box,
      hover: async (opts?: { position?: { x: number; y: number } }) => {
        hoverPos = opts?.position;
      },
      click: async (opts?: { position?: { x: number; y: number } }) => {
        clickPos = opts?.position;
      },
    } as unknown as Locator;

    await driver.click(fakePage, fakeLocator, { timeoutMs: 2_000 });
    expect(movedPoints.length).toBeGreaterThanOrEqual(
      HUMAN_INTERACTION_PROFILES.strict.mouseCurveSteps[0],
    );
    expect(hoverPos).toBeDefined();
    expect(clickPos).toEqual(hoverPos);
    const lastMove = movedPoints[movedPoints.length - 1]!;
    expect(lastMove.x).toBeCloseTo(box.x + clickPos!.x, 1);
    expect(lastMove.y).toBeCloseTo(box.y + clickPos!.y, 1);

    // Chuyển tiếp clickPosition qua verifiedCdp khi Playwright timeout
    let cdpDispatched = false;
    const fakeCdpPage = {
      waitForTimeout: async () => {},
      mouse: fakePage.mouse,
      context: () => ({
        newCDPSession: async () => ({
          send: async (_method: string, params?: { type?: string }) => {
            if (params?.type === "mouseReleased") {
              cdpDispatched = true;
            }
          },
          detach: async () => {},
        }),
      }),
    } as unknown as Page;

    const timeoutLocator = {
      ...fakeLocator,
      elementHandle: async () => fakeElement,
      click: async (opts?: { position?: { x: number; y: number } }) => {
        clickPos = opts?.position;
        const err = new Error("Timeout");
        err.name = "TimeoutError";
        throw err;
      },
    } as unknown as Locator;

    await driver.click(fakeCdpPage, timeoutLocator, {
      timeoutMs: 100,
      verifiedCdp: {
        fallbackTimeoutMs: 1_000,
        readState: async () => (cdpDispatched ? "satisfied" : "ready"),
      },
    });
    expect(cdpClickPoint).toBeDefined();
    expect(cdpClickPoint!.x).toBeCloseTo(box.x + clickPos!.x, 1);
    expect(cdpClickPoint!.y).toBeCloseTo(box.y + clickPos!.y, 1);
  });

  test("HumanInteractionDriver.inputText gõ có jitter với chuỗi ngắn, hybrid với chuỗi dài và trả false khi thiếu keyboard", async () => {
    const driver = new HumanInteractionDriver("balanced", () => 0.4);
    const events: string[] = [];
    let typedResult = "";

    const noKeyboardPage = { waitForTimeout: async () => {} } as unknown as Page;
    const fakeLocator = {
      inputValue: async () => "",
    } as unknown as Locator;
    expect(await driver.inputText(noKeyboardPage, fakeLocator, "hello")).toBe(false);

    const richPage = {
      waitForTimeout: async (ms: number) => {
        events.push(`wait:${ms}`);
      },
      keyboard: {
        press: async (key: string) => {
          events.push(`press:${key}`);
        },
        type: async (chunk: string) => {
          events.push(`type:${chunk}`);
          typedResult += chunk;
        },
        insertText: async (chunk: string) => {
          events.push(`insertText:${chunk.length}`);
          typedResult += chunk;
        },
      },
    } as unknown as Page;

    // Chuỗi ngắn <= 60 ký tự: gõ hoàn toàn qua keyboard.type
    await driver.inputText(richPage, fakeLocator, "Xin chao!");
    expect(typedResult).toBe("Xin chao!");
    expect(events.some((e) => e.startsWith("insertText:"))).toBe(false);
    expect(events.some((e) => e.startsWith("wait:"))).toBe(true);

    // Chuỗi dài > 60 ký tự: gõ đầu + insertText giữa + gõ cuối giữ nguyên văn
    typedResult = "";
    events.length = 0;
    const longText = "Hello " + "x".repeat(90) + " end!";
    await driver.inputText(richPage, fakeLocator, longText);
    expect(typedResult).toBe(longText);
    expect(events.some((e) => e.startsWith("insertText:"))).toBe(true);
  });

  test("wakeUpBackgroundPage chỉ chạy requestAnimationFrame khi tab idle quá ngưỡng", async () => {
    const driver = new HumanInteractionDriver("strict");
    let evalCount = 0;
    const fakePage = {
      evaluate: async () => {
        evalCount += 1;
      },
    } as unknown as Page;

    // Lần đầu chưa active -> chỉ markActive, không evaluate
    expect(await driver.wakeUpBackgroundPage(fakePage, 10)).toBe(false);
    expect(evalCount).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await driver.wakeUpBackgroundPage(fakePage, 10)).toBe(true);
    expect(evalCount).toBe(1);
  });

  test("moveMouseToLocator nghỉ giữa các bước Bézier (trừ bước cuối) và preClickPauseMs không bị nhân kép delayScale", async () => {
    const driver = new HumanInteractionDriver("balanced", () => 0.5);
    const waits: number[] = [];
    let moves = 0;

    const fakePage = {
      waitForTimeout: async (ms: number) => {
        waits.push(ms);
      },
      mouse: {
        move: async () => {
          moves += 1;
        },
      },
    } as unknown as Page;

    const fakeLocator = {
      scrollIntoViewIfNeeded: async () => {},
      boundingBox: async () => ({ x: 50, y: 80, width: 140, height: 36 }),
      hover: async () => {},
      click: async () => {},
    } as unknown as Locator;

    await driver.click(fakePage, fakeLocator, { timeoutMs: 2_000 });

    // `balanced` với rng=0.5 -> số bước nằm trong mouseCurveSteps + 1 lần preClickPauseMs
    expect(moves).toBeGreaterThanOrEqual(HUMAN_INTERACTION_PROFILES.balanced.mouseCurveSteps[0]);
    expect(moves).toBeLessThanOrEqual(HUMAN_INTERACTION_PROFILES.balanced.mouseCurveSteps[1]);
    expect(waits.length).toBe(moves);
    const preClickWait = waits[waits.length - 1]!;
    expect(preClickWait).toBeGreaterThanOrEqual(HUMAN_INTERACTION_PROFILES.balanced.preClickPauseMs[0]);
    expect(preClickWait).toBeLessThanOrEqual(HUMAN_INTERACTION_PROFILES.balanced.preClickPauseMs[1]);
  });

  test("HumanInteractionDriver.inputText từ chối sớm khi vượt quá ngưỡng ký tự hoặc số dòng", async () => {
    const driver = new HumanInteractionDriver("strict", () => 0.5);
    const events: string[] = [];

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async (key: string) => {
          events.push(`press:${key}`);
        },
        type: async (chunk: string) => {
          events.push(`type:${chunk}`);
        },
        insertText: async (chunk: string) => {
          events.push(`insertText:${chunk.length}`);
        },
      },
    } as unknown as Page;

    const fakeLocator = {
      inputValue: async () => "stale",
    } as unknown as Locator;

    expect(await driver.inputText(fakePage, fakeLocator, "a".repeat(2_001))).toBe(false);
    expect(
      await driver.inputText(fakePage, fakeLocator, Array.from({ length: 45 }, () => "line").join("\n")),
    ).toBe(false);
    expect(events).toEqual([]);
  });

  test("HumanInteractionDriver.inputText ở chế độ paste-hybrid không cắt đôi emoji/surrogate pair", async () => {
    const driver = new HumanInteractionDriver("balanced", () => 0.5);
    let result = "";
    const emojiPrompt = "😀😁😂🤣😃😄" + "a".repeat(80) + "😎🥳🚀✨";

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {},
        type: async (chunk: string) => {
          result += chunk;
        },
        insertText: async (chunk: string) => {
          result += chunk;
        },
      },
    } as unknown as Page;

    const fakeLocator = {
      inputValue: async () => "",
    } as unknown as Locator;

    const ok = await driver.inputText(fakePage, fakeLocator, emojiPrompt, {
      mode: "paste-hybrid",
    });
    expect(ok).toBe(true);
    expect(result).toBe(emojiPrompt);
  });
});
