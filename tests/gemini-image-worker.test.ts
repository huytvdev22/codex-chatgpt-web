import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  GeminiImageRefusalError,
  GeminiImageWorker,
  GEMINI_HOME_URL,
  GEMINI_SELECTORS,
} from "../src/adapters/gemini";
import { stripGeminiUiIconTokens } from "../src/adapters/gemini/selectors";

const PNG_1X1_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface MockImagePageOptions {
  initialUrl?: string;
  imagesModeAlreadyActive?: boolean;
  initialAspectLabel?: string;
  pollMode?: "image" | "refusal" | "delayed_image_after_intro";
}

function createMockGeminiImagePage(opts: MockImagePageOptions = {}) {
  let currentUrl = opts.initialUrl ?? GEMINI_HOME_URL;
  let imagesActive = opts.imagesModeAlreadyActive ?? false;
  let aspectAria = opts.initialAspectLabel ?? "";
  let composerText = "";
  let submittedPrompt = "";
  let promptSubmitted = false;
  let pollStep = 0;
  let tempChatClicked = false;
  let clickedAspectOption: string | undefined;
  let attachedFilesCount = 0;
  const gotoUrls: string[] = [];

  const makeSimpleLoc = (sel: string) => {
    const loc: Record<string, unknown> = {
      first: () => loc,
      nth: () => loc,
      count: async () => {
        if (sel.includes(".cdk-overlay-pane")) return 0;
        if (sel === GEMINI_SELECTORS.assistantResponse) {
          return promptSubmitted ? 1 : 0;
        }
        if (sel === GEMINI_SELECTORS.imageFileInput) {
          return 1;
        }
        return 1;
      },
      isVisible: async () => {
        if (sel === GEMINI_SELECTORS.tempChatOnButton) return true;
        if (sel === GEMINI_SELECTORS.deselectImagesChip) return imagesActive;
        if (sel === GEMINI_SELECTORS.stopButton) return false;
        if (sel === GEMINI_SELECTORS.modePickerTrigger) return false;
        if (sel === GEMINI_SELECTORS.aspectRatioChipButton) return Boolean(aspectAria);
        if (sel === GEMINI_SELECTORS.formatChipButton) return false;
        return true;
      },
      isEnabled: async () => true,
      waitFor: async () => {},
      click: async (clickOpts?: { trial?: boolean }) => {
        if (clickOpts?.trial) return;
        if (sel === GEMINI_SELECTORS.tempChatOnButton) {
          tempChatClicked = true;
        }
        if (sel === GEMINI_SELECTORS.sendButton) {
          promptSubmitted = true;
          submittedPrompt = composerText;
          composerText = "";
          if (currentUrl === GEMINI_HOME_URL) {
            currentUrl = "https://gemini.google.com/app/newimgconv123";
          }
        }
      },
      focus: async () => {},
      fill: async (val: string) => {
        composerText = val;
      },
      textContent: async () => composerText,
      innerText: async () => aspectAria || "Aspect ratio",
      getAttribute: async (name: string) => {
        if (sel === GEMINI_SELECTORS.aspectRatioChipButton && name === "aria-label") {
          return aspectAria || null;
        }
        return null;
      },
      setInputFiles: async (files: unknown[]) => {
        attachedFilesCount = files.length;
      },
      filter: ({ hasText }: { hasText?: RegExp }) => {
        const filtered: Record<string, unknown> = {
          first: () => filtered,
          isVisible: async () => {
            if (sel === GEMINI_SELECTORS.createImageMenuItem) {
              return Boolean(hasText?.test("Create image"));
            }
            if (sel === GEMINI_SELECTORS.companionMenuRadioItem) {
              return true;
            }
            return false;
          },
          getAttribute: async (attr: string) => {
            if (attr === "aria-checked") {
              return imagesActive ? "true" : "false";
            }
            return null;
          },
          click: async () => {
            if (sel === GEMINI_SELECTORS.createImageMenuItem) {
              imagesActive = true;
            }
            if (sel === GEMINI_SELECTORS.companionMenuRadioItem && hasText) {
              clickedAspectOption = hasText.source;
              aspectAria = `Aspect ratio, ${hasText.source}`;
            }
          },
        };
        return filtered;
      },
    };
    return loc;
  };

  const page = {
    url: () => currentUrl,
    goto: async (target: string) => {
      gotoUrls.push(target);
      currentUrl = target;
    },
    bringToFront: async () => {},
    waitForTimeout: async () => {},
    keyboard: {
      press: async () => {},
    },
    locator: (sel: string) => {
      if (sel.startsWith(GEMINI_SELECTORS.companionMenuRadioItem) && sel.includes("aria-label=")) {
        const match = /aria-label="([^"]+)"/.exec(sel);
        const ratio = match?.[1] || "";
        const optLoc: Record<string, unknown> = {
          first: () => optLoc,
          isVisible: async () => true,
          getAttribute: async (attr: string) =>
            attr === "aria-checked" ? (aspectAria.endsWith(ratio) ? "true" : "false") : null,
          click: async () => {
            clickedAspectOption = ratio;
            aspectAria = `Aspect ratio, ${ratio}`;
          },
        };
        return optLoc;
      }
      if (sel === GEMINI_SELECTORS.companionChipButtons) {
        const aspectBtn: Record<string, unknown> = {
          isVisible: async () => true,
          getAttribute: async () => aspectAria || null,
          innerText: async () => aspectAria || "Aspect ratio",
          click: async () => {},
        };
        return {
          count: async () => 1,
          nth: () => aspectBtn,
        };
      }
      return makeSimpleLoc(sel);
    },
    evaluate: async (fn: (...args: any[]) => unknown, arg?: any) => {
      const src = fn.toString();
      if (src.includes("previewSel")) return true;
      if (src.includes("toDataURL")) {
        return PNG_1X1_DATA_URL;
      }
      if (src.includes("stopSel")) {
        pollStep += 1;
        if (opts.pollMode === "refusal") {
          return {
            hasNewResponse: true,
            isGenerating: false,
            detectedWebError: "",
            hasPendingImage: false,
            hasReadyImage: false,
            imageSrc: "",
            hasCopyControl: true,
            responseText: "I cannot generate images of that subject.",
          };
        }
        if (opts.pollMode === "delayed_image_after_intro") {
          const isReady = pollStep >= 8;
          return {
            hasNewResponse: true,
            isGenerating: false,
            detectedWebError: "",
            hasPendingImage: pollStep >= 5 && !isReady,
            hasReadyImage: isReady,
            imageSrc: isReady ? "blob:https://gemini.google.com/delayed-image" : "",
            hasCopyControl: true,
            responseText:
              "Đây là ảnh thumbnail 16:9 được thiết kế cho tập podcast của bạn:",
          };
        }
        return {
          hasNewResponse: true,
          isGenerating: pollStep === 1,
          detectedWebError: "",
          hasPendingImage: false,
          hasReadyImage: pollStep > 1,
          imageSrc: "blob:https://gemini.google.com/mock-image",
          hasCopyControl: pollStep > 1,
          responseText: "Gemini said",
        };
      }
      void arg;
      return undefined;
    },
  } as unknown as Page;

  return {
    page,
    getState: () => ({
      gotoUrls,
      imagesActive,
      tempChatClicked,
      clickedAspectOption,
      attachedFilesCount,
      submittedPrompt,
      promptSubmitted,
    }),
  };
}

describe("GeminiImageWorker", () => {
  test("mở phiên mới không bật Temporary Chat, bật Create image, không bấm chip Aspect ratio, chèn gợi ý tỉ lệ nếu thiếu, đính kèm ảnh và trích xuất PNG", async () => {
    const { page, getState } = createMockGeminiImagePage({
      initialUrl: "https://gemini.google.com/app/existing-chat-123",
    });
    const worker = new GeminiImageWorker();

    const result = await worker.executeImageTurn(page, {
      modelSlug: "gemini/4-hydrogen",
      reasoning: "high",
      prompt: "Make this sunset glow",
      aspectRatio: "16:9",
      images: [
        {
          name: "ref.png",
          mimeType: "image/png",
          dataUrl: PNG_1X1_DATA_URL,
          buffer: Buffer.from("mock-png"),
        },
      ],
    });

    const state = getState();
    expect(state.gotoUrls).toEqual([GEMINI_HOME_URL]);
    expect(state.tempChatClicked).toBe(false);
    expect(state.imagesActive).toBe(true);
    expect(state.clickedAspectOption).toBeUndefined();
    expect(state.submittedPrompt).toContain("Make this sunset glow");
    expect(state.submittedPrompt).toContain("Preferred aspect ratio: 16:9.");
    expect(state.attachedFilesCount).toBe(1);
    expect(state.promptSubmitted).toBe(true);
    expect(result.mimeType).toBe("image/png");
    expect(result.imageBase64.length).toBeGreaterThan(20);
    expect(result.conversationId).toBe("newimgconv123");
  });

  test("ném GeminiImageRefusalError ngay khi Gemini chỉ trả lời text từ chối không có ảnh", async () => {
    const { page } = createMockGeminiImagePage({ pollMode: "refusal" });
    const worker = new GeminiImageWorker();

    await expect(
      worker.executeImageTurn(page, {
        prompt: "restricted content",
      }),
    ).rejects.toBeInstanceOf(GeminiImageRefusalError);
  });

  test("đợi được ảnh tải trễ sau khi Gemini đã stream xong text dẫn và hiện hasCopyControl", async () => {
    const { page } = createMockGeminiImagePage({
      pollMode: "delayed_image_after_intro",
    });
    const worker = new GeminiImageWorker();

    const result = await worker.executeImageTurn(page, {
      prompt: "tạo 1 ảnh làm ảnh thumbnail cho tập podcast",
      aspectRatio: "16:9",
    });

    expect(result.mimeType).toBe("image/png");
    expect(result.imageBase64.length).toBeGreaterThan(20);
    expect(result.revisedPrompt).toContain("Đây là ảnh thumbnail 16:9");
  });

  test("điều hướng tới đúng existingConversationId khi sửa ảnh cùng conversation", async () => {
    const { page, getState } = createMockGeminiImagePage({
      initialUrl: GEMINI_HOME_URL,
    });
    const worker = new GeminiImageWorker();

    const result = await worker.executeImageTurn(page, {
      prompt: "Change background to night",
      existingConversationId: "abc123456789",
    });

    const state = getState();
    expect(state.gotoUrls).toEqual(["https://gemini.google.com/app/abc123456789"]);
    expect(result.conversationId).toBe("abc123456789");
    expect(result.conversationUrl).toBe("https://gemini.google.com/app/abc123456789");
  });

  test("ưu tiên điều hướng tới conversationUrl được truyền tường minh (kể cả prefix /u/1/app)", async () => {
    const { page, getState } = createMockGeminiImagePage({
      initialUrl: GEMINI_HOME_URL,
    });
    const worker = new GeminiImageWorker();

    const result = await worker.executeImageTurn(page, {
      prompt: "Đổi màu nền sang tím neon",
      conversationUrl: "https://gemini.google.com/u/1/app/xyz987654321?usp=sharing",
    });

    const state = getState();
    expect(state.gotoUrls).toEqual(["https://gemini.google.com/u/1/app/xyz987654321"]);
    expect(result.conversationId).toBe("xyz987654321");
    expect(result.conversationUrl).toBe("https://gemini.google.com/u/1/app/xyz987654321");
  });

  test("chỉ bấm Send đúng 1 lần ngay cả khi composer chậm xóa sau click đầu", async () => {
    let currentUrl = GEMINI_HOME_URL;
    let sendClickCount = 0;
    let composerText = "";
    let pollChecks = 0;

    const fakePage = {
      url: () => currentUrl,
      goto: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      locator: (sel: string) => {
        const loc: Record<string, unknown> = {
          first: () => loc,
          nth: () => loc,
          filter: () => loc,
          count: async () => (sel === GEMINI_SELECTORS.assistantResponse ? (sendClickCount > 0 ? 1 : 0) : 1),
          isVisible: async () => {
            if (sel === GEMINI_SELECTORS.deselectImagesChip) return true;
            if (sel === GEMINI_SELECTORS.stopButton) return false;
            if (sel === GEMINI_SELECTORS.modePickerTrigger) return false;
            if (sel === GEMINI_SELECTORS.formatChipButton) return false;
            return true;
          },
          isEnabled: async () => true,
          waitFor: async () => {},
          getAttribute: async () => null,
          innerText: async () => "",
          focus: async () => {},
          fill: async (val: string) => {
            composerText = val;
          },
          textContent: async () => {
            if (sel === GEMINI_SELECTORS.composer) {
              // Giữ nguyên composer trong 2 nhịp kiểm tra đầu sau khi click Send
              if (sendClickCount > 0) {
                pollChecks += 1;
                if (pollChecks >= 3) {
                  composerText = "";
                }
              }
              return composerText;
            }
            return "";
          },
          click: async (opts?: { trial?: boolean }) => {
            if (opts?.trial) return;
            if (sel === GEMINI_SELECTORS.sendButton) {
              sendClickCount += 1;
              currentUrl = "https://gemini.google.com/app/single-submit-123";
            }
          },
        };
        return loc;
      },
      evaluate: async (fn: (...args: any[]) => unknown) => {
        const src = fn.toString();
        if (src.includes("toDataURL")) return PNG_1X1_DATA_URL;
        if (src.includes("stopSel")) {
          return {
            hasNewResponse: true,
            isGenerating: false,
            detectedWebError: "",
            hasPendingImage: false,
            hasReadyImage: true,
            imageSrc: "blob:https://gemini.google.com/once",
            hasCopyControl: true,
            responseText: "",
          };
        }
        return undefined;
      },
    } as unknown as Page;

    const worker = new GeminiImageWorker();
    const res = await worker.executeImageTurn(fakePage, {
      prompt: "draw one cat",
    });

    expect(sendClickCount).toBe(1);
    expect(res.mimeType).toBe("image/png");
  });

  test("waitForGeneratedImage ngắt sớm theo idleTimeoutMs khi kẹt không tiến triển", async () => {
    const fakePage = {
      url: () => GEMINI_HOME_URL,
      goto: async () => {},
      waitForTimeout: async () => new Promise<void>((r) => setTimeout(r, 15)),
      keyboard: { press: async () => {} },
      locator: (sel: string) => {
        const loc: Record<string, unknown> = {
          first: () => loc,
          nth: () => loc,
          filter: () => loc,
          count: async () => 1,
          isVisible: async () =>
            sel === GEMINI_SELECTORS.deselectImagesChip ||
            sel === GEMINI_SELECTORS.composer ||
            sel === GEMINI_SELECTORS.sendButton,
          isEnabled: async () => true,
          waitFor: async () => {},
          getAttribute: async () => null,
          innerText: async () => "",
          focus: async () => {},
          fill: async () => {},
          textContent: async () => "",
          click: async () => {},
        };
        return loc;
      },
      evaluate: async (fn: (...args: any[]) => unknown) => {
        if (fn.toString().includes("stopSel")) {
          return {
            hasNewResponse: true,
            isGenerating: true,
            detectedWebError: "",
            hasPendingImage: true,
            hasReadyImage: false,
            imageSrc: "",
            hasCopyControl: false,
            responseText: "",
          };
        }
        return undefined;
      },
    } as unknown as Page;

    const worker = new GeminiImageWorker();
    await expect(
      (worker as unknown as {
        waitForGeneratedImage: (p: Page, b: number, o: Record<string, unknown>) => Promise<unknown>;
      }).waitForGeneratedImage(fakePage, 0, {
        prompt: "stalled image",
        hardTimeoutMs: 5_000,
        idleTimeoutMs: 50,
      }),
    ).rejects.toThrow("stalled with no progress");
  });

  test("chèn nhịp chuột Bézier và khoảng nghỉ đọc lại tự nhiên sau khi điền prompt trước khi bấm Send", async () => {
    let currentUrl = GEMINI_HOME_URL;
    let composerText = "";
    let sent = false;
    const waits: number[] = [];
    let mouseMoves = 0;

    const fakePage = {
      url: () => currentUrl,
      goto: async () => {},
      waitForTimeout: async (ms: number) => {
        waits.push(ms);
      },
      mouse: {
        move: async () => {
          mouseMoves += 1;
        },
      },
      keyboard: { press: async () => {} },
      locator: (sel: string) => {
        const loc: Record<string, unknown> = {
          first: () => loc,
          nth: () => loc,
          filter: () => loc,
          count: async () => (sel === GEMINI_SELECTORS.assistantResponse ? (sent ? 1 : 0) : 1),
          isVisible: async () => {
            if (sel === GEMINI_SELECTORS.deselectImagesChip) return true;
            if (sel === GEMINI_SELECTORS.stopButton) return false;
            if (sel === GEMINI_SELECTORS.modePickerTrigger) return false;
            if (sel === GEMINI_SELECTORS.formatChipButton) return false;
            return true;
          },
          isEnabled: async () => true,
          waitFor: async () => {},
          getAttribute: async () => null,
          innerText: async () => "",
          boundingBox: async () => ({ x: 100, y: 200, width: 280, height: 48 }),
          scrollIntoViewIfNeeded: async () => {},
          hover: async () => {},
          focus: async () => {},
          fill: async (val: string) => {
            composerText = val;
            waits.push(-1); // marker đã fill xong
          },
          textContent: async () => composerText,
          click: async (opts?: { trial?: boolean }) => {
            if (opts?.trial) return;
            if (sel === GEMINI_SELECTORS.sendButton) {
              waits.push(-2); // marker bấm Send
              sent = true;
              composerText = "";
              currentUrl = "https://gemini.google.com/app/natural-img-123";
            }
          },
        };
        return loc;
      },
      evaluate: async (fn: (...args: any[]) => unknown) => {
        const src = fn.toString();
        if (src.includes("toDataURL")) return PNG_1X1_DATA_URL;
        if (src.includes("stopSel")) {
          return {
            hasNewResponse: true,
            isGenerating: false,
            detectedWebError: "",
            hasPendingImage: false,
            hasReadyImage: true,
            imageSrc: "blob:https://gemini.google.com/natural",
            hasCopyControl: true,
            responseText: "",
          };
        }
        return undefined;
      },
    } as unknown as Page;

    const worker = new GeminiImageWorker();
    await worker.executeImageTurn(fakePage, {
      prompt: "Create a detailed cinematic thumbnail for a technology podcast episode in 16:9",
      aspectRatio: "16:9",
    });

    const fillIdx = waits.indexOf(-1);
    const sendIdx = waits.indexOf(-2);
    expect(fillIdx).toBeGreaterThanOrEqual(0);
    expect(sendIdx).toBeGreaterThan(fillIdx);
    const pausesBetweenFillAndSend = waits.slice(fillIdx + 1, sendIdx).filter((w) => w > 0);
    const totalPauseMs = pausesBetweenFillAndSend.reduce((sum, w) => sum + w, 0);
    expect(mouseMoves).toBeGreaterThanOrEqual(14);
    expect(totalPauseMs).toBeGreaterThanOrEqual(600);
  });

  test("ưu tiên tải ảnh full-size từ nút Download (chặn lưu file qua CDP, lọc đúng attachment upsampled)", async () => {
    const fullSizeBytes = Buffer.from("FULL_SIZE_UPSAMPLED_PNG_BYTES_2752x1536");
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let cdpDetached = false;
    const clickedIndices: number[] = [];
    let downloadBtnClicked = false;
    let canvasFallbackCalled = false;
    let downloadCancelled = false;
    let composerText = "";
    let sent = false;
    const downloadListeners: Array<(dl: { cancel: () => Promise<void> }) => void> = [];

    const makeDownloadBtnLocator = (responseIdx: number) => {
      const btnLoc: Record<string, unknown> = {
        first: () => btnLoc,
        isVisible: async () => true,
        isEnabled: async () => true,
        waitFor: async () => {},
        click: async (opts?: { trial?: boolean }) => {
          if (opts?.trial) return;
          clickedIndices.push(responseIdx);
          downloadBtnClicked = true;
          for (const listener of downloadListeners) {
            listener({
              cancel: async () => {
                downloadCancelled = true;
              },
            });
          }
        },
      };
      return btnLoc;
    };

    const fakePage = {
      url: () => "https://gemini.google.com/app/conv-multi-turn-1",
      goto: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string, params?: Record<string, unknown>) => {
            cdpCalls.push({ method, params });
            if (method === "Target.getTargetInfo") {
              return { targetInfo: { browserContextId: "ctx-gemini-p3" } };
            }
            return {};
          },
          detach: async () => {
            cdpDetached = true;
          },
        }),
      }),
      on: (event: string, fn: any) => {
        if (event === "download") downloadListeners.push(fn);
      },
      off: (event: string, fn: any) => {
        if (event === "download") {
          const idx = downloadListeners.indexOf(fn);
          if (idx >= 0) downloadListeners.splice(idx, 1);
        }
      },
      waitForResponse: async (predicate: (resp: any) => boolean) => {
        const avatarResp = {
          status: () => 200,
          url: () => "https://lh3.googleusercontent.com/a/avatar=s128",
          headers: () => ({
            "content-type": "image/png",
            "content-disposition": 'inline;filename="unnamed.png"',
          }),
          body: async () => Buffer.from("avatar"),
        };
        const fullResp = {
          status: () => 200,
          url: () => "https://lh3.googleusercontent.com/rd-gg/upsampled_img_123?alr=yes",
          headers: () => ({
            "content-type": "image/png",
            "content-disposition": 'attachment;filename="upsampled_img_123.png"',
          }),
          body: async () => fullSizeBytes,
        };
        expect(predicate(avatarResp)).toBe(false);
        expect(predicate(fullResp)).toBe(true);
        return fullResp;
      },
      locator: (sel: string) => {
        if (sel === GEMINI_SELECTORS.assistantResponse) {
          return {
            count: async () => (sent ? 2 : 1), // baseline=1, turn mới là index 1
            nth: (idx: number) => ({
              locator: (childSel: string) => {
                if (childSel === GEMINI_SELECTORS.generatedImageDownloadButton) {
                  return makeDownloadBtnLocator(idx);
                }
                return { first: () => ({ hover: async () => {} }) };
              },
            }),
          };
        }
        const loc: Record<string, unknown> = {
          first: () => loc,
          nth: () => loc,
          filter: () => loc,
          count: async () => 1,
          isVisible: async () =>
            sel === GEMINI_SELECTORS.deselectImagesChip ||
            sel === GEMINI_SELECTORS.composer ||
            sel === GEMINI_SELECTORS.sendButton,
          isEnabled: async () => true,
          waitFor: async () => {},
          getAttribute: async () => null,
          innerText: async () => "",
          focus: async () => {},
          fill: async (val: string) => {
            composerText = val;
          },
          textContent: async () => composerText,
          click: async (opts?: { trial?: boolean }) => {
            if (opts?.trial) return;
            if (sel === GEMINI_SELECTORS.sendButton) {
              sent = true;
              composerText = "";
            }
          },
        };
        return loc;
      },
      evaluate: async (fn: (...args: any[]) => unknown) => {
        const src = fn.toString();
        if (src.includes("toDataURL")) {
          canvasFallbackCalled = true;
          return PNG_1X1_DATA_URL;
        }
        if (src.includes("stopSel")) {
          return {
            hasNewResponse: true,
            isGenerating: false,
            detectedWebError: "",
            hasPendingImage: false,
            hasReadyImage: true,
            imageSrc: "blob:https://gemini.google.com/preview-img",
            hasCopyControl: true,
            responseText: "",
          };
        }
        return undefined;
      },
    } as unknown as Page;

    const worker = new GeminiImageWorker();
    const res = await worker.executeImageTurn(fakePage, {
      prompt: "Refine this image",
      existingConversationId: "conv-multi-turn-1",
    });

    expect(downloadBtnClicked).toBe(true);
    expect(clickedIndices).toEqual([1]);
    expect(canvasFallbackCalled).toBe(false);
    expect(downloadCancelled).toBe(true);
    expect(downloadListeners.length).toBe(0);
    expect(cdpDetached).toBe(true);
    expect(
      cdpCalls.filter((c) => c.method === "Browser.setDownloadBehavior" || c.method === "Target.getTargetInfo"),
    ).toEqual([
      { method: "Target.getTargetInfo", params: undefined },
      {
        method: "Browser.setDownloadBehavior",
        params: { behavior: "deny", browserContextId: "ctx-gemini-p3" },
      },
      {
        method: "Browser.setDownloadBehavior",
        params: { behavior: "default", browserContextId: "ctx-gemini-p3" },
      },
    ]);
    expect(res.mimeType).toBe("image/png");
    expect(Buffer.from(res.imageBase64, "base64").equals(fullSizeBytes)).toBe(true);
  });

  test("lùi về fallback <canvas> và vẫn khôi phục CDP download behavior khi nút Download timeout", async () => {
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let currentUrl = GEMINI_HOME_URL;
    let canvasFallbackCalled = false;
    let composerText = "";
    let sent = false;

    const fakePage = {
      url: () => currentUrl,
      goto: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string, params?: Record<string, unknown>) => {
            cdpCalls.push({ method, params });
            return {};
          },
          detach: async () => {},
        }),
      }),
      on: () => {},
      off: () => {},
      waitForResponse: async () => {
        throw new Error("Timeout waiting for response");
      },
      locator: (sel: string) => {
        if (sel === GEMINI_SELECTORS.assistantResponse) {
          return {
            count: async () => (sent ? 1 : 0),
            nth: () => ({
              locator: (childSel: string) => {
                if (childSel === GEMINI_SELECTORS.generatedImageDownloadButton) {
                  const btn: Record<string, unknown> = {
                    first: () => btn,
                    isVisible: async () => true,
                    isEnabled: async () => true,
                    waitFor: async () => {},
                    click: async () => {},
                  };
                  return btn;
                }
                return { first: () => ({ hover: async () => {} }) };
              },
            }),
          };
        }
        const loc: Record<string, unknown> = {
          first: () => loc,
          nth: () => loc,
          filter: () => loc,
          count: async () => 1,
          isVisible: async () =>
            sel === GEMINI_SELECTORS.deselectImagesChip ||
            sel === GEMINI_SELECTORS.composer ||
            sel === GEMINI_SELECTORS.sendButton,
          isEnabled: async () => true,
          waitFor: async () => {},
          getAttribute: async () => null,
          innerText: async () => "",
          focus: async () => {},
          fill: async (val: string) => {
            composerText = val;
          },
          textContent: async () => composerText,
          click: async (opts?: { trial?: boolean }) => {
            if (opts?.trial) return;
            if (sel === GEMINI_SELECTORS.sendButton) {
              sent = true;
              composerText = "";
              currentUrl = "https://gemini.google.com/app/fallback-conv-1";
            }
          },
        };
        return loc;
      },
      evaluate: async (fn: (...args: any[]) => unknown) => {
        const src = fn.toString();
        if (src.includes("toDataURL")) {
          canvasFallbackCalled = true;
          return PNG_1X1_DATA_URL;
        }
        if (src.includes("stopSel")) {
          return {
            hasNewResponse: true,
            isGenerating: false,
            detectedWebError: "",
            hasPendingImage: false,
            hasReadyImage: true,
            imageSrc: "blob:https://gemini.google.com/fallback-img",
            hasCopyControl: true,
            responseText: "",
          };
        }
        return undefined;
      },
    } as unknown as Page;

    const worker = new GeminiImageWorker();
    const res = await worker.executeImageTurn(fakePage, {
      prompt: "Draw fallback cat",
    });

    expect(canvasFallbackCalled).toBe(true);
    expect(
      cdpCalls.filter((c) => c.method === "Browser.setDownloadBehavior" || c.method === "Target.getTargetInfo"),
    ).toEqual([
      { method: "Target.getTargetInfo", params: undefined },
      { method: "Browser.setDownloadBehavior", params: { behavior: "deny" } },
      { method: "Browser.setDownloadBehavior", params: { behavior: "default" } },
    ]);
    expect(res.mimeType).toBe("image/png");
    expect(res.imageBase64).toBe(PNG_1X1_DATA_URL.slice("data:image/png;base64,".length));
  });

  test("dừng ngay với [Gemini Web Error] Limit reached khi banner composer hoặc picker báo hết hạn mức", async () => {
    let insertedPrompt = false;
    const fakePage = {
      url: () => "https://gemini.google.com/app",
      goto: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      locator: (sel: string) => {
        if (sel === GEMINI_SELECTORS.composer) {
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
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
      evaluate: async (fn: (...args: any[]) => unknown) => {
        const src = fn.toString();
        if (src.includes("usageLimitBanner")) {
          return "Limit reached. Resets at 14:36";
        }
        return undefined;
      },
    } as unknown as Page;

    const worker = new GeminiImageWorker();
    await expect(
      worker.executeImageTurn(fakePage, {
        prompt: "Draw a mountain sunrise",
        modelSlug: "gemini/4-hydrogen",
      }),
    ).rejects.toThrow(/\[Gemini Web Error\] Limit reached\. Resets at 14:36/);

    expect(insertedPrompt).toBe(false);
  });

  test("ensureImageCreationMode không gọi createImageItem.evaluate khi menu đã đóng (tránh Timeout 1000ms) và hỗ trợ Base UI / tiếng Việt", async () => {
    expect(GEMINI_SELECTORS.deselectImagesChip).toContain('button[aria-label="Deselect Create images"]');
    expect(GEMINI_SELECTORS.deselectImagesChip).toContain('button[aria-label="Bỏ chọn Hình ảnh"]');
    expect(GEMINI_SELECTORS.deselectImagesChip).toContain('button[aria-label="Bỏ chọn Tạo hình ảnh"]');
    expect(GEMINI_SELECTORS.generatedImageElement).toContain('[data-testid="image-media-container"] img');
    expect(stripGeminiUiIconTokens("check_small aspect_ratio Tỷ lệ khung hình keyboard_arrow_down")).toBe(
      "Tỷ lệ khung hình",
    );

    let itemEvaluateCalled = false;
    let menuOpen = false;
    let chipVisible = false;
    let chipWaitCalls = 0;

    const uploadLoc = {
      isVisible: async () => true,
      waitFor: async () => {},
      click: async () => {
        menuOpen = true;
      },
      evaluate: async (fn: (el: unknown, arg: unknown) => unknown, arg: unknown) => {
        void fn;
        void arg;
        return menuOpen ? "satisfied" : "ready";
      },
    };
    const menuItemLoc: Record<string, unknown> = {
      first: () => menuItemLoc,
      isVisible: async () => menuOpen,
      waitFor: async () => {},
      getAttribute: async () => "false",
      click: async () => {
        // Bấm Tạo hình ảnh đóng menu ngay lập tức và detach item
        menuOpen = false;
      },
      evaluate: async () => {
        itemEvaluateCalled = true;
        throw new Error("evaluate: Timeout 1000ms exceeded");
      },
    };
    const fakePage = {
      url: () => "https://gemini.google.com/app",
      goto: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      locator: (sel: string) => {
        if (sel === GEMINI_SELECTORS.uploadAndToolsButton) {
          return { first: () => uploadLoc };
        }
        if (sel === GEMINI_SELECTORS.createImageMenuItem) {
          return {
            filter: () => menuItemLoc,
          };
        }
        if (sel === GEMINI_SELECTORS.deselectImagesChip) {
          return {
            first: () => ({
              isVisible: async () => chipVisible,
              waitFor: async () => {
                chipWaitCalls += 1;
                if (chipWaitCalls === 1) {
                  // Giả lập chip vừa mount trễ ngay lúc verifyPlaywright hết hạn để ép qua readState()
                  chipVisible = true;
                  const err = new Error("Timeout 3000ms exceeded");
                  err.name = "TimeoutError";
                  throw err;
                }
              },
            }),
          };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
      evaluate: async (_fn: unknown, arg?: { chipSel?: string }) => {
        if (arg?.chipSel === GEMINI_SELECTORS.deselectImagesChip) {
          return chipVisible ? "satisfied" : menuOpen ? "ready" : "unsafe";
        }
        return undefined;
      },
    } as unknown as Page;

    const worker = new GeminiImageWorker() as unknown as {
      ensureImageCreationMode: (page: Page) => Promise<void>;
    };
    await worker.ensureImageCreationMode(fakePage);

    expect(itemEvaluateCalled).toBe(false);
    expect(chipVisible).toBe(true);
  });

  test("extractLatestImageAsPng tải bản lossless =s0 qua CDP cookies khi Base UI canvas bị taint và page.request.get trả 403", async () => {
    const requestedUrls: string[] = [];
    const fetchedHeaders: Array<Record<string, string>> = [];
    let cdpDetached = false;
    const prevFetch = globalThis.fetch;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === "string" ? input : String(input);
      requestedUrls.push(target);
      fetchedHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (target === "https://lh3.google.com/gg-dl/sample=s0") {
        return new Response(Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Forbidden", { status: 403 });
    }) as unknown as typeof fetch;

    const fakePage = {
      evaluate: async () => null,
      request: {
        get: async () => ({
          ok: () => false,
          status: () => 403,
        }),
      },
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string) => {
            if (method === "Network.getCookies") {
              return { cookies: [{ name: "SID", value: "demo-sid" }] };
            }
            return {};
          },
          detach: async () => {
            cdpDetached = true;
          },
        }),
      }),
    } as unknown as Page;

    try {
      const worker = new GeminiImageWorker() as unknown as {
        extractLatestImageAsPng: (
          page: Page,
          baselineResponseCount: number,
          imageSrc: string,
        ) => Promise<{ imageBase64: string; mimeType: string } | null>;
      };
      const result = await worker.extractLatestImageAsPng(
        fakePage,
        0,
        "https://lh3.google.com/gg-dl/sample=s2048-rw",
      );

      expect(result).toEqual({
        imageBase64: Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]).toString("base64"),
        mimeType: "image/png",
      });
      expect(requestedUrls).toEqual(["https://lh3.google.com/gg-dl/sample=s0"]);
      expect(fetchedHeaders[0]).toEqual({ Cookie: "SID=demo-sid" });
      expect(cdpDetached).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
