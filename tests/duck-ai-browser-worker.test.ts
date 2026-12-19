import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  clampDuckAiPromptLength,
  detectDuckAiDailyLimitError,
  DUCK_AI_COMPOSER_SAFE_MAX_CHARS,
  DUCK_AI_SELECTORS,
  DuckAiBrowserWorker,
  DuckAiCapabilityPicker,
  DuckAiClipboardSalvage,
  DuckAiDomObserver,
  parseDuckAiConversationLimitPercent,
  restoreWebResponseOpeningTagFromCodeHeader,
  type DuckAiResponseBaseline,
} from "../src/adapters/duck-ai";
import { BaseWebBrowserWorker } from "../src/adapters/web/browser";
import { classifyRuntimeDiagnosticError } from "../src/adapters/web/diagnostics/runtime-error-classifier";
import { parseStrictWebResponse } from "../src/adapters/web/protocol";
import { classifyError, httpStatusFromTerminalError } from "../src/lib/errors";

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

  public async callPrepareProvider(
    page: Page,
    options: Parameters<DuckAiBrowserWorker["prepareProvider"]>[1],
  ): Promise<void> {
    return this.prepareProvider(page, options);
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

  test("DUCK_AI_SELECTORS.copyCodeButton khớp nút Copy Code của Streamdown", () => {
    expect(DUCK_AI_SELECTORS.copyCodeButton).toContain(
      'button[data-streamdown="code-block-copy-button"]',
    );
    expect(DUCK_AI_SELECTORS.copyCodeButton).toContain(
      'button[title*="Copy Code" i]',
    );
  });

  test("DuckAiDomObserver xử lý Streamdown code-block không dính nhãn markdown và giữ nguyên xuống dòng", async () => {
    class FakeDomNode {
      public readonly nodeType = 1;
      public readonly tagName: string;
      public readonly children: FakeDomNode[] = [];
      public parentElement: FakeDomNode | null = null;
      public className = "";
      private readonly attrs: Record<string, string> = {};
      private _text = "";

      constructor(
        tagName: string,
        opts: {
          className?: string;
          attrs?: Record<string, string>;
          text?: string;
          children?: FakeDomNode[];
        } = {},
      ) {
        this.tagName = tagName.toUpperCase();
        if (opts.className) {
          this.className = opts.className;
          this.attrs.class = opts.className;
        }
        if (opts.attrs) Object.assign(this.attrs, opts.attrs);
        if (typeof opts.text === "string") this._text = opts.text;
        for (const ch of opts.children ?? []) this.appendChild(ch);
      }

      get childNodes(): FakeDomNode[] {
        return this.children;
      }

      get classList() {
        const self = this;
        return {
          contains(token: string) {
            return self.className.split(/\s+/).includes(token);
          },
        };
      }

      get nextElementSibling(): FakeDomNode | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 ? this.parentElement.children[idx + 1] ?? null : null;
      }

      get textContent(): string {
        if (this.children.length === 0) return this._text;
        return this._text + this.children.map((c) => c.textContent).join("");
      }

      set textContent(value: string) {
        this._text = value;
        this.children.length = 0;
      }

      get innerText(): string {
        return this.textContent;
      }

      get innerHTML(): string {
        return `${this._text}${this.children.map((c) => c.outerHTML).join("")}`;
      }

      get outerHTML(): string {
        const mergedAttrs: Record<string, string> = { ...this.attrs };
        if (this.className) mergedAttrs.class = this.className;
        const attrsStr = Object.entries(mergedAttrs)
          .map(([k, v]) => ` ${k}="${v}"`)
          .join("");
        const tag = this.tagName.toLowerCase();
        return `<${tag}${attrsStr}>${this.innerHTML}</${tag}>`;
      }

      appendChild(child: FakeDomNode): FakeDomNode {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }

      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }

      getAttribute(name: string): string | null {
        if (name === "class") return this.className || null;
        return this.attrs[name] ?? null;
      }

      setAttribute(name: string, value: string): void {
        this.attrs[name] = value;
      }

      removeAttribute(name: string): void {
        delete this.attrs[name];
      }

      getBoundingClientRect() {
        return { width: 100, height: 32 };
      }

      matches(selector: string): boolean {
        return selector
          .split(",")
          .map((s) => s.trim())
          .some((part) => {
            if (!part) return false;
            if (part === "h3" || part === "pre" || part === "code" || part === "button" || part === "p") {
              return this.tagName.toLowerCase() === part;
            }
            if (part === '[data-streamdown="code-block-header"]') {
              return this.attrs["data-streamdown"] === "code-block-header";
            }
            if (part === '[data-streamdown="code-block"]') {
              return this.attrs["data-streamdown"] === "code-block";
            }
            if (part === '[data-message-actions="true"]') {
              return this.attrs["data-message-actions"] === "true";
            }
            if (part === '[aria-hidden="true"]') {
              return this.attrs["aria-hidden"] === "true";
            }
            if (part === 'button[aria-label="Copy to clipboard"]') {
              return this.tagName === "BUTTON" && this.attrs["aria-label"] === "Copy to clipboard";
            }
            if (part.includes('data-copyairesponse="true"')) {
              return (
                this.tagName === "BUTTON" &&
                (this.attrs["data-copyairesponse"] === "true" ||
                  this.attrs["aria-label"] === "Copy to clipboard")
              );
            }
            if (part.includes("code-block-copy-button")) {
              return (
                this.tagName === "BUTTON" &&
                this.attrs["data-streamdown"] === "code-block-copy-button"
              );
            }
            return false;
          });
      }

      closest(selector: string): FakeDomNode | null {
        let cur: FakeDomNode | null = this;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }

      querySelector(selector: string): FakeDomNode | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }

      querySelectorAll(selector: string): FakeDomNode[] {
        const results: FakeDomNode[] = [];
        const walk = (node: FakeDomNode) => {
          for (const ch of node.children) {
            if (ch.matches(selector)) results.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return results;
      }

      cloneNode(deep = false): FakeDomNode {
        const clone = new FakeDomNode(this.tagName.toLowerCase(), {
          className: this.className,
          attrs: { ...this.attrs },
          text: this._text,
        });
        if (deep) {
          for (const ch of this.children) {
            clone.appendChild(ch.cloneNode(true));
          }
        }
        return clone;
      }
    }

    const buildStreamdownCodeBlock = (lang: string, lines: string[]) =>
      new FakeDomNode("div", {
        attrs: { "data-streamdown": "code-block", "data-language": lang },
        children: [
          new FakeDomNode("div", {
            attrs: { "data-streamdown": "code-block-header", "data-language": lang },
            text: lang,
          }),
          new FakeDomNode("div", {
            children: [
              new FakeDomNode("button", {
                attrs: { "data-streamdown": "code-block-copy-button", title: "Copy Code" },
              }),
            ],
          }),
          new FakeDomNode("div", {
            attrs: { "data-streamdown": "code-block-body", "data-language": lang },
            children: [
              new FakeDomNode("pre", {
                children: [
                  new FakeDomNode("code", {
                    children: lines.map(
                      (line) => new FakeDomNode("span", { className: "block", text: line }),
                    ),
                  }),
                ],
              }),
            ],
          }),
        ],
      });

    const makeTurnContainer = (bodyNodes: FakeDomNode[]) =>
      new FakeDomNode("div", {
        children: [
          new FakeDomNode("h3", { text: "Duck.ai said" }),
          new FakeDomNode("div", { text: "GPT-6 Luna" }),
          ...bodyNodes,
          new FakeDomNode("div", {
            attrs: { "data-message-actions": "true" },
            children: [
              new FakeDomNode("button", {
                attrs: { "aria-label": "Copy to clipboard", "data-copyairesponse": "true" },
              }),
            ],
          }),
        ],
      });

    const origDocument = (globalThis as { document?: unknown }).document;
    const origWindow = (globalThis as { window?: unknown }).window;
    let currentContainer = makeTurnContainer([
      buildStreamdownCodeBlock("markdown", [
        "<webResponse>",
        "Xin chào! Bạn cần mình giúp gì?",
        "</webResponse>",
      ]),
    ]);

    (globalThis as { window?: unknown }).window = {
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    };
    (globalThis as { document?: unknown }).document = {
      body: {},
      querySelectorAll: (sel: string) => {
        if (sel === "h3") return currentContainer.querySelectorAll("h3");
        return [];
      },
    };

    try {
      const observer = new DuckAiDomObserver();
      const fakePage = {
        evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
      } as unknown as Page;

      const baseline: DuckAiResponseBaseline = {
        responseCount: 0,
        initialLatestText: "",
        previousLatestText: "",
        hasSeenGenerating: true,
        stableCount: 0,
      };

      // Case A: Phản hồi chỉ gồm 1 Streamdown code block chứa <webResponse>
      const statusA = await observer.captureStatus(fakePage, baseline);
      expect(statusA.hasCopyControl).toBe(true);
      expect(statusA.singleCodeBlockText).toBe(
        "<webResponse>\nXin chào! Bạn cần mình giúp gì?\n</webResponse>",
      );

      const obsA = observer.applyStatus(observer.createRuntimeState(), baseline, statusA);
      expect(obsA.text).toBe(
        "````markdown\n<webResponse>\nXin chào! Bạn cần mình giúp gì?\n</webResponse>\n````",
      );
      expect(parseStrictWebResponse(obsA.text)).toEqual({
        kind: "final_answer",
        content: "Xin chào! Bạn cần mình giúp gì?",
        hasEnvelope: true,
        rawResponse: obsA.text,
      });

      // Case B: Phản hồi hỗn hợp có prose bên ngoài + 1 Streamdown code block
      currentContainer = makeTurnContainer([
        new FakeDomNode("p", { text: "Ví dụ cấu hình:" }),
        buildStreamdownCodeBlock("ts", ["const a = 1;", "const b = 2;"]),
      ]);
      const statusB = await observer.captureStatus(fakePage, baseline);
      expect(statusB.singleCodeBlockText).toBeNull();
      const obsB = observer.applyStatus(observer.createRuntimeState(), baseline, statusB);
      expect(obsB.text).toContain("Ví dụ cấu hình:");
      expect(obsB.text).toContain("const a = 1;\nconst b = 2;");
      expect(obsB.text).not.toMatch(/^ts\b/m);
      expect(obsB.text).not.toContain("\nts\n");
    } finally {
      (globalThis as { document?: unknown }).document = origDocument;
      (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  test("DuckAiClipboardSalvage ưu tiên codeCopyBtn + fallback footerCopyBtn khi chỉ có 1 code block, và bỏ qua codeCopyBtn khi có văn bản ngoài", async () => {
    const salvage = new DuckAiClipboardSalvage();
    const baseline: DuckAiResponseBaseline = {
      responseCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: true,
      stableCount: 1,
    };

    const origDocument = (globalThis as { document?: unknown }).document;
    const origWindow = (globalThis as { window?: unknown }).window;
    const fakeWin: Record<string, unknown> = {};
    (globalThis as { window?: unknown }).window = fakeWin;
    (globalThis as { document?: unknown }).document = {
      querySelector: () => null,
    };

    try {
      const clickLog: string[] = [];
      let singleCodeBlockOnly = true;
      let codeCopyBehavior: "empty" | "value" = "empty";

      const makeBtn = (kind: "code" | "footer") => ({
        isVisible: async () => true,
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {
          clickLog.push(kind);
          if (kind === "code") {
            fakeWin.__duck_ai_last_copied_code =
              codeCopyBehavior === "value"
                ? "<webResponse>\nfrom code button\n</webResponse>"
                : "";
          } else {
            fakeWin.__duck_ai_last_copied_code =
              "````markdown\n<webResponse>\nfrom footer button\n</webResponse>\n````";
          }
        },
      });

      const fakePage = {
        evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
          if (arg && typeof arg === "object" && "token" in (arg as Record<string, unknown>)) {
            return { marked: true, singleCodeBlockOnly };
          }
          return fn(arg);
        },
        locator: () => ({
          locator: (selector: string) => ({
            last: () =>
              selector.includes("code-block-copy-button")
                ? makeBtn("code")
                : makeBtn("footer"),
          }),
        }),
        waitForTimeout: async () => {},
      } as unknown as Page;

      // 1. Khi singleCodeBlockOnly=true nhưng nút copy code không trả kết quả -> fallback sang footerCopyBtn
      singleCodeBlockOnly = true;
      codeCopyBehavior = "empty";
      clickLog.length = 0;
      const resFallback = await salvage.extractCopiedResponse(fakePage, baseline);
      expect(clickLog).toEqual(["code", "footer"]);
      expect(resFallback).toBe(
        "````markdown\n<webResponse>\nfrom footer button\n</webResponse>\n````",
      );

      // 2. Khi singleCodeBlockOnly=false (có văn bản ngoài code block) -> tuyệt đối không click codeCopyBtn
      singleCodeBlockOnly = false;
      codeCopyBehavior = "value";
      clickLog.length = 0;
      const resMixed = await salvage.extractCopiedResponse(fakePage, baseline);
      expect(clickLog).toEqual(["footer"]);
      expect(resMixed).toBe(
        "````markdown\n<webResponse>\nfrom footer button\n</webResponse>\n````",
      );
    } finally {
      (globalThis as { document?: unknown }).document = origDocument;
      (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  test("submitPrompt tự fallback sang CDP mouse click khi sendLocator.click() bị TimeoutError trên tab nền và không gửi đúp nếu đã submit", async () => {
    const worker = new TestableDuckAiWorker();

    const runScenario = async (mode: "cdp-submits" | "already-submitted-before-cdp") => {
      let composerValue = "Xin chào từ tab nền";
      let stopVisible = false;
      const cdpEvents: Array<{ method: string; type?: string }> = [];
      let cdpDetached = false;
      let handleDisposed = false;

      const fakeSendElement = {
        evaluate: async (_fn: unknown) => ({ x: 1200, y: 740 }),
        dispose: async () => {
          handleDisposed = true;
        },
      };

      const makeLocator = (kind: "composer" | "send" | "stop") => {
        const item = {
          isVisible: async () => {
            if (kind === "stop") return stopVisible;
            if (kind === "send") return composerValue.length > 0;
            return true;
          },
          isEnabled: async () => kind === "send" && composerValue.length > 0,
          inputValue: async () => composerValue,
          focus: async () => {},
          press: async () => {},
          click: async () => {
            if (kind === "send") {
              if (mode === "already-submitted-before-cdp") {
                composerValue = "";
                stopVisible = true;
              }
              const err = new Error("Timeout 2500ms exceeded");
              err.name = "TimeoutError";
              throw err;
            }
          },
          elementHandle: async () => fakeSendElement,
        };
        return {
          count: async () => (kind === "stop" ? (stopVisible ? 1 : 0) : 1),
          nth: () => item,
        };
      };

      const fakeCdpSession = {
        send: async (method: string, params?: { type?: string }) => {
          cdpEvents.push({ method, type: params?.type });
          if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
            composerValue = "";
            stopVisible = true;
          }
        },
        detach: async () => {
          cdpDetached = true;
        },
      };

      const fakePage = {
        context: () => ({
          newCDPSession: async () => fakeCdpSession,
        }),
        locator: (selector: string) => {
          if (selector.includes("Stop")) return makeLocator("stop");
          if (selector.includes("Send") || selector.includes("submit")) {
            return makeLocator("send");
          }
          return makeLocator("composer");
        },
        waitForTimeout: async () => {},
      } as unknown as Page;

      await worker.callSubmitPrompt(fakePage, { prompt: "Xin chào từ tab nền" });
      return { composerValue, stopVisible, cdpEvents, cdpDetached, handleDisposed };
    };

    // 1. Playwright click timeout -> fallback sang CDP mouseMoved/mousePressed/mouseReleased -> gửi thành công
    const cdpRes = await runScenario("cdp-submits");
    expect(cdpRes.stopVisible).toBe(true);
    expect(cdpRes.composerValue).toBe("");
    expect(cdpRes.cdpEvents).toEqual([
      { method: "Input.dispatchMouseEvent", type: "mouseMoved" },
      { method: "Input.dispatchMouseEvent", type: "mousePressed" },
      { method: "Input.dispatchMouseEvent", type: "mouseReleased" },
    ]);
    expect(cdpRes.cdpDetached).toBe(true);
    expect(cdpRes.handleDisposed).toBe(true);

    // 2. Nếu prompt đã được gửi trước khi CDP click chạy -> dừng ngay, không gửi đúp
    const alreadyRes = await runScenario("already-submitted-before-cdp");
    expect(alreadyRes.stopVisible).toBe(true);
    expect(alreadyRes.cdpEvents).toEqual([]);
  });

  test("restoreWebResponseOpeningTagFromCodeHeader, DuckAiDomObserver và DuckAiClipboardSalvage khôi phục thẻ mở <webResponse> khi Streamdown đặt vào code-block-header / data-language", async () => {
    expect(
      restoreWebResponseOpeningTagFromCodeHeader(
        '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>\n</webResponse>',
        "<webResponse>",
      ),
    ).toBe(
      '<webResponse>\n<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>\n</webResponse>',
    );
    expect(
      restoreWebResponseOpeningTagFromCodeHeader(
        "<webResponse>\n<tool_call>{}</tool_call>\n</webResponse>",
        "<webResponse>",
      ),
    ).toBe("<webResponse>\n<tool_call>{}</tool_call>\n</webResponse>");
    expect(
      restoreWebResponseOpeningTagFromCodeHeader("const x = 1;", "typescript"),
    ).toBe("const x = 1;");

    // Kiểm tra DuckAiDomObserver khi Streamdown render ```<webResponse>\n<tool_call>...</webResponse>
    class MiniNode {
      public readonly nodeType = 1;
      public readonly tagName: string;
      public readonly children: MiniNode[] = [];
      public parentElement: MiniNode | null = null;
      public className = "";
      private readonly attrs: Record<string, string> = {};
      private _text = "";

      constructor(
        tagName: string,
        opts: {
          className?: string;
          attrs?: Record<string, string>;
          text?: string;
          children?: MiniNode[];
        } = {},
      ) {
        this.tagName = tagName.toUpperCase();
        if (opts.className) {
          this.className = opts.className;
          this.attrs.class = opts.className;
        }
        if (opts.attrs) Object.assign(this.attrs, opts.attrs);
        if (typeof opts.text === "string") this._text = opts.text;
        for (const ch of opts.children ?? []) this.appendChild(ch);
      }

      get childNodes() {
        return this.children;
      }
      get classList() {
        const self = this;
        return {
          contains(token: string) {
            return self.className.split(/\s+/).includes(token);
          },
        };
      }
      get nextElementSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 ? this.parentElement.children[idx + 1] ?? null : null;
      }
      get textContent(): string {
        if (this.children.length === 0) return this._text;
        return this._text + this.children.map((c) => c.textContent).join("");
      }
      set textContent(value: string) {
        this._text = value;
        this.children.length = 0;
      }
      get innerText() {
        return this.textContent;
      }
      get innerHTML(): string {
        return `${this._text}${this.children.map((c) => c.outerHTML).join("")}`;
      }
      get outerHTML(): string {
        const mergedAttrs: Record<string, string> = { ...this.attrs };
        if (this.className) mergedAttrs.class = this.className;
        const attrsStr = Object.entries(mergedAttrs)
          .map(([k, v]) => ` ${k}="${v}"`)
          .join("");
        const tag = this.tagName.toLowerCase();
        return `<${tag}${attrsStr}>${this.innerHTML}</${tag}>`;
      }
      appendChild(child: MiniNode): MiniNode {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }
      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      getAttribute(name: string): string | null {
        if (name === "class") return this.className || null;
        return this.attrs[name] ?? null;
      }
      matches(selector: string): boolean {
        return selector
          .split(",")
          .map((s) => s.trim())
          .some((part) => {
            if (["h3", "pre", "code", "button", "p"].includes(part)) {
              return this.tagName.toLowerCase() === part;
            }
            if (part === '[data-streamdown="code-block-header"]') {
              return this.attrs["data-streamdown"] === "code-block-header";
            }
            if (part === '[data-streamdown="code-block"]') {
              return this.attrs["data-streamdown"] === "code-block";
            }
            if (part === '[data-message-actions="true"]') {
              return this.attrs["data-message-actions"] === "true";
            }
            if (part.includes("code-block-copy-button")) {
              return (
                this.tagName === "BUTTON" &&
                this.attrs["data-streamdown"] === "code-block-copy-button"
              );
            }
            if (part.includes('data-copyairesponse="true"')) {
              return (
                this.tagName === "BUTTON" &&
                (this.attrs["data-copyairesponse"] === "true" ||
                  this.attrs["aria-label"] === "Copy to clipboard")
              );
            }
            return false;
          });
      }
      closest(selector: string): MiniNode | null {
        let cur: MiniNode | null = this;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelector(selector: string): MiniNode | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }
      querySelectorAll(selector: string): MiniNode[] {
        const results: MiniNode[] = [];
        const walk = (node: MiniNode) => {
          for (const ch of node.children) {
            if (ch.matches(selector)) results.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return results;
      }
      cloneNode(deep = false): MiniNode {
        const clone = new MiniNode(this.tagName.toLowerCase(), {
          className: this.className,
          attrs: { ...this.attrs },
          text: this._text,
        });
        if (deep) {
          for (const ch of this.children) clone.appendChild(ch.cloneNode(true));
        }
        return clone;
      }
    }

    const turnContainer = new MiniNode("div", {
      children: [
        new MiniNode("h3", { text: "Duck.ai said" }),
        new MiniNode("div", {
          attrs: { "data-streamdown": "code-block", "data-language": "<webResponse>" },
          children: [
            new MiniNode("div", {
              attrs: { "data-streamdown": "code-block-header", "data-language": "<webResponse>" },
              text: "<webResponse>",
            }),
            new MiniNode("button", {
              attrs: { "data-streamdown": "code-block-copy-button", title: "Copy Code" },
            }),
            new MiniNode("pre", {
              children: [
                new MiniNode("code", {
                  children: [
                    new MiniNode("span", {
                      className: "block",
                      text: '<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>',
                    }),
                    new MiniNode("span", { className: "block", text: "</webResponse>" }),
                  ],
                }),
              ],
            }),
          ],
        }),
        new MiniNode("div", {
          attrs: { "data-message-actions": "true" },
          children: [
            new MiniNode("button", {
              attrs: { "aria-label": "Copy to clipboard", "data-copyairesponse": "true" },
            }),
          ],
        }),
      ],
    });

    const origDocument = (globalThis as { document?: unknown }).document;
    const origWindow = (globalThis as { window?: unknown }).window;
    const fakeWin: Record<string, unknown> = {
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    };
    (globalThis as { window?: unknown }).window = fakeWin;
    (globalThis as { document?: unknown }).document = {
      body: {},
      querySelectorAll: (sel: string) =>
        sel === "h3" ? turnContainer.querySelectorAll("h3") : [],
      querySelector: () => null,
    };

    try {
      const observer = new DuckAiDomObserver();
      const baseline: DuckAiResponseBaseline = {
        responseCount: 0,
        initialLatestText: "",
        previousLatestText: "",
        hasSeenGenerating: true,
        stableCount: 0,
      };
      const domFakePage = {
        evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
      } as unknown as Page;

      const status = await observer.captureStatus(domFakePage, baseline);
      expect(status.singleCodeBlockText).toBe(
        '<webResponse>\n<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>\n</webResponse>',
      );
      const obs = observer.applyStatus(observer.createRuntimeState(), baseline, status);
      expect(parseStrictWebResponse(obs.text)).toMatchObject({
        kind: "tool_calls",
        calls: [{ name: "exec_command", arguments: { cmd: "pwd" } }],
      });

      // Clipboard salvage khi Copy Code trả thiếu <webResponse> nhưng header là <webResponse>
      const salvage = new DuckAiClipboardSalvage();
      const clipPage = {
        evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
          if (arg && typeof arg === "object" && "token" in (arg as Record<string, unknown>)) {
            return {
              marked: true,
              singleCodeBlockOnly: true,
              singleCodeBlockLang: "<webResponse>",
            };
          }
          return fn(arg);
        },
        locator: () => ({
          locator: (selector: string) => ({
            last: () => ({
              isVisible: async () => selector.includes("code-block-copy-button"),
              scrollIntoViewIfNeeded: async () => {},
              click: async () => {
                fakeWin.__duck_ai_last_copied_code =
                  '<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>\n</webResponse>';
              },
            }),
          }),
        }),
        waitForTimeout: async () => {},
      } as unknown as Page;

      const salvaged = await salvage.extractCopiedResponse(clipPage, baseline);
      expect(salvaged).toBe(
        '````markdown\n<webResponse>\n<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>\n</webResponse>\n````',
      );
      expect(parseStrictWebResponse(salvaged!)).toMatchObject({
        kind: "tool_calls",
        calls: [{ name: "exec_command", arguments: { cmd: "pwd" } }],
      });
    } finally {
      (globalThis as { document?: unknown }).document = origDocument;
      (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  test("DuckAiBrowserWorker ghi nhận beforeContextTokens trong prepareProvider và chỉ gắn vào createResult khi after >= before", async () => {
    const worker = new TestableDuckAiWorker();
    const internal = worker as unknown as {
      customizeResponses: { ensureForTurnMode: () => Promise<{ synced: boolean; reloaded: boolean }> };
      clipboardSalvage: { setupHook: () => Promise<void> };
      capabilityPicker: { ensureCapability: () => Promise<{ modelSelected: boolean; reasoningSelected: boolean }> };
    };
    internal.customizeResponses.ensureForTurnMode = async () => ({
      synced: true,
      reloaded: false,
    });
    internal.clipboardSalvage.setupHook = async () => {};
    internal.capabilityPicker.ensureCapability = async () => ({
      modelSelected: true,
      reasoningSelected: true,
    });

    const runScenario = async (beforeLabel: string, afterLabel: string) => {
      let currentLabel = beforeLabel;
      const runOptions = {
        prompt: "hi",
        modelSlug: "duck-ai/gpt-6-luna",
      };
      const fakePage = {
        locator: (selector: string) => ({
          count: async () => (selector === DUCK_AI_SELECTORS.composer ? 1 : 0),
          nth: () => ({
            isVisible: async () => selector === DUCK_AI_SELECTORS.composer,
          }),
        }),
        evaluate: async (_fn: unknown, arg?: unknown) => {
          if (arg === DUCK_AI_SELECTORS.messageActions) {
            return currentLabel;
          }
          return { marked: false, singleCodeBlockOnly: false };
        },
        waitForTimeout: async () => {},
      } as unknown as Page;

      await worker.callPrepareProvider(fakePage, runOptions);
      currentLabel = afterLabel;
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
            text: "Done",
            isGenerating: false,
            isCompleted: true,
            hasCopyControl: true,
            timedOut: false,
          },
        },
        runOptions,
      );
      return worker.callCreateResult({ rawResponse }, runOptions);
    };

    // 1. 80% -> 84% trên cửa sổ 128_000: gắn đủ beforeContextTokens = 102_400 & contextTokens = 107_520
    const grownResult = await runScenario(
      "Conversation limit: 80%",
      "Conversation limit: 84%",
    );
    expect(grownResult.providerReportedTokens).toEqual({
      beforeContextTokens: 102_400,
      contextTokens: 107_520,
      source: "duck-ai-dom",
    });

    // 2. Sau khi Summarize and Continue (98% -> 25%): after < before nên bỏ beforeContextTokens
    const resetResult = await runScenario(
      "Conversation limit: 98%",
      "Conversation limit: 25%",
    );
    expect(resetResult.providerReportedTokens).toEqual({
      contextTokens: 32_000,
      source: "duck-ai-dom",
    });
  });

  test("dismissLocationPromptIfVisible tự động bấm Don't Use khi thẻ vị trí hiển thị và trả false khi không có", async () => {
    const worker = new DuckAiBrowserWorker();
    let visible = false;
    let clicked = false;

    const fakePage = {
      async evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T> {
        const prevDocument = (globalThis as Record<string, unknown>).document;
        const useBtn = { label: "Use Location" };
        const declineBtn = {
          disabled: false,
          getBoundingClientRect: () => ({ width: visible ? 88 : 0, height: visible ? 32 : 0 }),
          parentElement: {
            querySelector: (sel: string) =>
              sel === DUCK_AI_SELECTORS.locationUseButton && visible ? useBtn : null,
          },
          click: () => {
            clicked = true;
            visible = false;
          },
        };
        (globalThis as Record<string, unknown>).document = {
          querySelectorAll: (sel: string) =>
            sel === DUCK_AI_SELECTORS.locationDeclineButton && visible ? [declineBtn] : [],
        };
        try {
          return fn(arg);
        } finally {
          (globalThis as Record<string, unknown>).document = prevDocument;
        }
      },
      locator: (sel: string) => ({
        count: async () =>
          sel === DUCK_AI_SELECTORS.locationDeclineButton && visible ? 1 : 0,
        nth: () => ({
          isVisible: async () => visible,
          click: async () => {
            clicked = true;
            visible = false;
          },
          boundingBox: async () => (visible ? { x: 10, y: 10, width: 88, height: 32 } : null),
        }),
      }),
    } as unknown as Page;

    // 1. Không hiển thị thẻ hỏi vị trí -> trả false
    expect(await worker.dismissLocationPromptIfVisible(fakePage)).toBe(false);
    expect(clicked).toBe(false);

    // 2. Có thẻ hỏi vị trí -> tự động bấm Don't Use và trả true
    visible = true;
    expect(await worker.dismissLocationPromptIfVisible(fakePage)).toBe(true);
    expect(clicked).toBe(true);
    expect(visible).toBe(false);
  });

  test("navigate vẫn về trang chủ Duck.ai khi isNewConversation=true dù launcherReused=true và đang ở ?chatID= cũ", async () => {
    const worker = new TestableDuckAiWorker();
    const gotoCalls: string[] = [];
    let currentUrl = "https://duck.ai/?chatID=old-chat-12345678";

    const fakePage = {
      url: () => currentUrl,
      goto: async (url: string) => {
        gotoCalls.push(url);
        currentUrl = url;
      },
    } as unknown as Page;

    await worker.callNavigate(fakePage, {
      prompt: "hi",
      launcherReused: true,
      isNewConversation: true,
    });
    expect(gotoCalls).toEqual(["https://duck.ai/"]);
    expect(currentUrl).toBe("https://duck.ai/");
  });

  test("detectDuckAiDailyLimitError nhận diện banner và thẻ inline, bỏ qua nội dung kỹ thuật hoặc <webResponse>", () => {
    expect(detectDuckAiDailyLimitError("Daily limit reached • Resets in 12h")).toBe(
      "Daily limit reached • Resets in 12h",
    );
    expect(
      detectDuckAiDailyLimitError(
        "Oops... Daily usage limit reached. You can continue this chat after Dec 3, 2026, 7:00 AM. Learn more",
      ),
    ).toBe(
      "Daily usage limit reached. You can continue this chat after Dec 3, 2026, 7:00 AM.",
    );

    // Không bắt nhầm nội dung code hoặc bọc trong <webResponse>
    expect(
      detectDuckAiDailyLimitError(
        "<webResponse>\nDaily usage limit reached test\n</webResponse>",
      ),
    ).toBe("");
    expect(
      detectDuckAiDailyLimitError(
        `\`\`\`ts\nconst msg = "Daily usage limit reached";\n\`\`\``,
      ),
    ).toBe("");
  });

  test("assertNotAtDailyLimit phát hiện UsageLimitBanner + inline Daily usage limit và classify sang insufficient_quota (429)", async () => {
    const worker = new TestableDuckAiWorker();

    const makeFakeNode = (text: string, insideCode = false) => ({
      innerText: text,
      textContent: text,
      getBoundingClientRect: () => ({ width: 320, height: 32 }),
      closest: (sel: string) => (insideCode && sel.includes("pre") ? {} : null),
    });

    const bannerNode = makeFakeNode("Daily limit reached • Resets in 12h");
    const inlineNode = makeFakeNode(
      "Oops... Daily usage limit reached. You can continue this chat after Dec 3, 2026, 7:00 AM. Learn more",
    );

    const fakePage = {
      async evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T> {
        const prevDocument = (globalThis as Record<string, unknown>).document;
        const prevWindow = (globalThis as Record<string, unknown>).window;
        (globalThis as Record<string, unknown>).window = {
          getComputedStyle: () => ({ display: "block", visibility: "visible" }),
        };
        (globalThis as Record<string, unknown>).document = {
          querySelectorAll: (sel: string) => {
            if (sel.includes(DUCK_AI_SELECTORS.usageLimitBanner)) return [bannerNode];
            if (sel.includes("main div")) return [inlineNode];
            return [];
          },
        };
        try {
          return fn(arg);
        } finally {
          (globalThis as Record<string, unknown>).document = prevDocument;
          (globalThis as Record<string, unknown>).window = prevWindow;
        }
      },
      locator: () => ({
        count: async () => 1,
        nth: () => ({
          isVisible: async () => true,
        }),
      }),
    } as unknown as Page;

    let caughtMessage = "";
    try {
      await worker.callPrepareProvider(fakePage, { prompt: "chụp ảnh" });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toContain("[Duck.ai Web Error]");
    expect(caughtMessage).toContain(
      "Daily usage limit reached. You can continue this chat after Dec 3, 2026, 7:00 AM.",
    );
    expect(caughtMessage).toContain("Resets in 12h");

    const classified = classifyError(500, "upstream_error", `[Duck.ai] ${caughtMessage}`);
    expect(classified.code).toBe("insufficient_quota");
    expect(classified.type).toBe("insufficient_quota");
    expect(httpStatusFromTerminalError(classified)).toBe(429);

    const bannerClassified = classifyError(
      500,
      "upstream_error",
      "[Duck.ai] [Duck.ai Web Error] Daily limit reached • Resets in 12h",
    );
    expect(bannerClassified.code).toBe("insufficient_quota");
    expect(httpStatusFromTerminalError(bannerClassified)).toBe(429);

    const diag = classifyRuntimeDiagnosticError(new Error(caughtMessage));
    expect(diag?.category).toBe("quota");
    expect(diag?.errorCode).toBe("INSUFFICIENT_QUOTA");

    const bannerDiag = classifyRuntimeDiagnosticError(
      new Error("[Duck.ai Web Error] Daily limit reached • Resets in 12h"),
    );
    expect(bannerDiag?.category).toBe("quota");
    expect(bannerDiag?.errorCode).toBe("INSUFFICIENT_QUOTA");
  });

  test("DuckAiCapabilityPicker bỏ qua chọn model & reasoning khi target.skipCapabilitySelection=true", async () => {
    const picker = new DuckAiCapabilityPicker();
    let touchedDom = false;
    const fakePage = {
      locator: () => {
        touchedDom = true;
        throw new Error("should not query Duck.ai picker DOM");
      },
      evaluate: async () => {
        touchedDom = true;
        throw new Error("should not evaluate Duck.ai picker DOM");
      },
    } as unknown as Page;

    const result = await picker.ensureCapability(fakePage, {
      modelSlug: "duck-ai/auto",
      modelLabel: "Auto",
      skipCapabilitySelection: true,
      reasoningMode: "fast",
    });

    expect(result).toEqual({ modelSelected: true, reasoningSelected: true });
    expect(touchedDom).toBe(false);
  });

  test("DuckAiBrowserWorker dùng observedTextLength và networkState để tránh dead code 60s trên non-streaming", () => {
    class InspectableDuckAiWorker extends DuckAiBrowserWorker {
      public callResolveStall(
        observation: Parameters<DuckAiBrowserWorker["resolveGeneratingStallTimeoutMs"]>[0],
        options?: Parameters<DuckAiBrowserWorker["resolveGeneratingStallTimeoutMs"]>[1],
      ): number | undefined {
        return this.resolveGeneratingStallTimeoutMs(observation, options);
      }
    }

    const worker = new InspectableDuckAiWorker();
    // Non-stream fast-path: text rỗng nhưng đã có observedTextLength > 0 → 180_000 (không còn bị ép 60s)
    expect(
      worker.callResolveStall(
        {
          text: "",
          observedTextLength: 240,
          isGenerating: true,
          isCompleted: false,
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short" },
      ),
    ).toBe(180_000);

    // HTTP stream kết thúc nhưng UI kẹt Stop → cắt sớm 45s
    expect(
      worker.callResolveStall(
        {
          text: "",
          isGenerating: true,
          isCompleted: false,
          hasCopyControl: false,
          networkState: "finished",
          timedOut: false,
        },
        { prompt: "short" },
      ),
    ).toBe(45_000);

    // Chưa có text, network unknown → 120s
    expect(
      worker.callResolveStall(
        {
          text: "",
          observedTextLength: 0,
          isGenerating: true,
          isCompleted: false,
          hasCopyControl: false,
          timedOut: false,
        },
        { prompt: "short" },
      ),
    ).toBe(120_000);
  });

  test("DuckAiDomObserver hoàn tất despiteStream khi đã có Copy control và responseCompleteAnnouncement", () => {
    const observer = new DuckAiDomObserver();
    const state = observer.createRuntimeState();
    const baseline: DuckAiResponseBaseline = {
      responseCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: true,
      stableCount: 0,
    };

    const status = {
      isGenerating: false,
      hasNewResponse: true,
      hasCopyControl: true,
      responseCompleteAnnouncement: true,
      rawHtml: "<p>OK</p>",
      rawText: "OK",
      singleCodeBlockText: null,
    };

    expect(
      observer.applyStatus(state, baseline, status, {
        inFlight: true,
        state: "in_flight",
      }).isCompleted,
    ).toBe(false);
    expect(
      observer.applyStatus(state, baseline, status, {
        inFlight: true,
        state: "in_flight",
      }).isCompleted,
    ).toBe(false);
    const done = observer.applyStatus(state, baseline, status, {
      inFlight: true,
      state: "in_flight",
    });
    expect(done.isCompleted).toBe(true);
    expect(done.domGenerating).toBe(false);
  });
});
