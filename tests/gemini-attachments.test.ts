import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { GeminiAttachments } from "../src/adapters/gemini/attachments";
import type { HumanInteractionDriver } from "../src/adapters/web/browser/human-interaction-driver";

function createFastTestDriver(): HumanInteractionDriver {
  return {
    click: async () => {},
    pause: async () => {},
  } as unknown as HumanInteractionDriver;
}

function createFakePage(
  evaluateFn: () => {
    settled: boolean;
    hasPreview: boolean;
    stillLoading: boolean;
    sendDisabled: boolean;
    fatalError?: string;
  },
): Page {
  return {
    locator: (selector: string) => ({
      first: () => ({
        waitFor: async () => {},
        isVisible: async () => true,
        count: async () => (selector.includes("file") ? 1 : 0),
        setInputFiles: async () => {},
      }),
      count: async () => 0,
    }),
    keyboard: {
      press: async () => {},
    },
    evaluate: async () => evaluateFn(),
    waitForTimeout: async () => {},
  } as unknown as Page;
}

describe("GeminiAttachments", () => {
  const sampleImages = [
    {
      ref: "img-1",
      name: "large.png",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,AA==",
      buffer: Buffer.alloc(1024 * 1024 * 2),
    },
  ];

  test("chờ qua nhiều nhịp loading và hoàn tất khi stillLoading về false", async () => {
    let calls = 0;
    const page = createFakePage(() => {
      calls += 1;
      if (calls < 4) {
        return {
          settled: false,
          hasPreview: true,
          stillLoading: true,
          sendDisabled: false,
        };
      }
      return {
        settled: true,
        hasPreview: true,
        stillLoading: false,
        sendDisabled: false,
      };
    });

    const attachments = new GeminiAttachments();
    const ok = await attachments.attachImages(
      page,
      sampleImages,
      undefined,
      createFastTestDriver(),
      { settlementTimeoutMs: 5_000 },
    );

    expect(ok).toBe(true);
    expect(calls).toBe(4);
  });

  test("fail-fast khi Gemini hiển thị banner lỗi upload", async () => {
    let calls = 0;
    const page = createFakePage(() => {
      calls += 1;
      return {
        settled: false,
        hasPreview: false,
        stillLoading: false,
        sendDisabled: false,
        fatalError: "File too large to upload",
      };
    });

    const attachments = new GeminiAttachments();
    await expect(
      attachments.attachImages(
        page,
        sampleImages,
        undefined,
        createFastTestDriver(),
        { settlementTimeoutMs: 5_000 },
      ),
    ).rejects.toThrow("Gemini báo lỗi khi tải ảnh lên: File too large to upload");
    expect(calls).toBe(1);
  });

  test("báo lỗi timeout kèm dung lượng ảnh và trạng thái cuối", async () => {
    const page = createFakePage(() => ({
      settled: false,
      hasPreview: true,
      stillLoading: true,
      sendDisabled: false,
    }));

    const attachments = new GeminiAttachments();
    await expect(
      attachments.attachImages(
        page,
        sampleImages,
        undefined,
        createFastTestDriver(),
        { settlementTimeoutMs: 10 },
      ),
    ).rejects.toThrow(
      /1 ảnh, tổng 2\.00 MB; trạng thái cuối: hasPreview=true, stillLoading=true, sendDisabled=false/,
    );
  });

  test("tự fallback sang input[type='file'][multiple] khi Base UI image input có multiple=false với >1 ảnh", async () => {
    const uploadedSelectors: Array<{ selector: string; count: number }> = [];
    const page = {
      locator: (selector: string) => ({
        first: () => ({
          waitFor: async () => {},
          isVisible: async () => true,
          count: async () =>
            selector.includes("file") ? 1 : 0,
          evaluate: async () => (selector === 'input[type="file"][multiple]' ? true : false),
          setInputFiles: async (files: unknown[]) => {
            uploadedSelectors.push({ selector, count: files.length });
          },
        }),
        count: async () => 0,
      }),
      keyboard: { press: async () => {} },
      evaluate: async () => ({
        settled: true,
        hasPreview: true,
        stillLoading: false,
        sendDisabled: false,
      }),
      waitForTimeout: async () => {},
    } as unknown as Page;

    const attachments = new GeminiAttachments();
    const ok = await attachments.attachImages(
      page,
      [sampleImages[0]!, { ...sampleImages[0]!, ref: "img-2", name: "second.png" }],
      undefined,
      createFastTestDriver(),
      { settlementTimeoutMs: 5_000 },
    );

    expect(ok).toBe(true);
    expect(uploadedSelectors).toEqual([
      { selector: 'input[type="file"][multiple]', count: 2 },
    ]);
  });
});
