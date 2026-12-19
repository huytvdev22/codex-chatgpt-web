import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  buildClaudeConversationUrl,
  buildClaudeDiscoveredModels,
  CLAUDE_HOME_URL,
  CLAUDE_SELECTORS,
  ClaudeAdapter,
  ClaudeBrowserWorker,
  ClaudeCapabilityPicker,
  ClaudeClipboardSalvage,
  ClaudeDomObserver,
  claudeConversationKey,
  createClaudeAdapter,
  detectClaudeSafeguardPausedError,
  detectClaudeUsageLimitError,
  isClaudeAuthUrl,
  isClaudeGenerationRequest,
  normalizeClaudeConversationId,
  normalizeClaudeSlugFromLabel,
  normalizeCopiedClaudeSnippet,
  parseClaudeConversationId,
  parseClaudeTriggerLabel,
  selectPreferredClaudeResponse,
} from "../src/adapters/claude";
import { BrowserComposerBusyError } from "../src/adapters/web/browser";
import type { WebProviderDefinition } from "../src/adapters/web/definition";
import { WebTurnEngine } from "../src/adapters/web/engine";
import type { CodexParsedRequest } from "../src/types";
import {
  adapterFailureFromMessage,
  isInsufficientQuotaMessage,
  isSafeguardPolicyMessage,
} from "../src/lib/errors";
import { classifyRuntimeDiagnosticError } from "../src/adapters/web/diagnostics/runtime-error-classifier";
import { parseQuotaResetDelayMs } from "../src/limits/profile-cooldown-store";

function makeParsedRequest(
  overrides: Partial<CodexParsedRequest> = {},
): CodexParsedRequest {
  return {
    modelId: "claude/auto",
    stream: true,
    options: { reasoning: "medium" },
    context: {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Hello Claude" }],
          timestamp: 1_700_000_000_000,
        },
      ],
      tools: [],
    },
    ...overrides,
  };
}

function getDefinition(adapter: ClaudeAdapter): WebProviderDefinition {
  const engine = (adapter as unknown as { engine: WebTurnEngine }).engine;
  return (engine as unknown as { definition: WebProviderDefinition }).definition;
}

describe("ClaudeAdapter contract, URL helpers, discovery & response selection", () => {
  test("parse, normalize và build Claude conversation URL dạng /chat/{uuid} + auth URLs", () => {
    const sampleId = "9b25a984-ac0f-43c3-b25d-474dee13e029";
    expect(normalizeClaudeConversationId(sampleId)).toBe(sampleId);
    expect(normalizeClaudeConversationId("new")).toBeUndefined();
    expect(normalizeClaudeConversationId("settings")).toBeUndefined();
    expect(normalizeClaudeConversationId("short")).toBeUndefined();

    expect(
      parseClaudeConversationId(`https://claude.ai/chat/${sampleId}`),
    ).toBe(sampleId);
    expect(
      parseClaudeConversationId(`https://evil.example.com/chat/${sampleId}`),
    ).toBeUndefined();
    expect(parseClaudeConversationId("https://claude.ai/new")).toBeUndefined();
    expect(buildClaudeConversationUrl(sampleId)).toBe(
      `https://claude.ai/chat/${sampleId}`,
    );

    expect(isClaudeAuthUrl("https://claude.ai/login")).toBe(true);
    expect(isClaudeAuthUrl("https://accounts.google.com/o/oauth2/auth")).toBe(true);
    expect(isClaudeAuthUrl("https://challenges.cloudflare.com/turnstile")).toBe(true);
    expect(isClaudeAuthUrl("https://claude.ai/new")).toBe(false);
  });

  test("claudeConversationKey tạo SHA-256 hex ổn định theo threadId và giữ nguyên khi đổi model/effort", () => {
    const keyA = claudeConversationKey(
      makeParsedRequest({ modelId: "claude/sonnet-5.5", options: { reasoning: "low" } }),
      "thread_claude_123",
    );
    const keyB = claudeConversationKey(
      makeParsedRequest({ modelId: "claude/opus-5.5", options: { reasoning: "high" } }),
      "thread_claude_123",
    );
    const keyOtherThread = claudeConversationKey(
      makeParsedRequest({ modelId: "claude/sonnet-5.5" }),
      "thread_claude_456",
    );

    expect(keyA).toMatch(/^[a-f0-9]{64}$/);
    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(keyOtherThread);
    expect(keyA).not.toContain("thread_claude_123");
  });

  test("isClaudeGenerationRequest, parseClaudeTriggerLabel & discovery helpers", () => {
    expect(
      isClaudeGenerationRequest(
        "https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline",
        "POST",
      ),
    ).toBe(true);
    expect(
      isClaudeGenerationRequest(
        "https://claude.ai/api/organizations/org-1/chat_conversations/conv-1/completion",
        "POST",
      ),
    ).toBe(true);
    expect(
      isClaudeGenerationRequest("https://claude.ai/api/organizations/org-1/projects", "GET"),
    ).toBe(false);

    expect(parseClaudeTriggerLabel("Model: Sonnet 5.5 Medium")).toEqual({
      rawLabel: "Model: Sonnet 5.5 Medium",
      modelText: "Sonnet 5.5",
      effort: "medium",
    });

    expect(normalizeClaudeSlugFromLabel("Sonnet 5.5")).toBe("claude/sonnet-5.5");
    expect(normalizeClaudeSlugFromLabel("Haiku 5.5")).toBe("claude/haiku-5.5");
    expect(normalizeClaudeSlugFromLabel("Sonnet 5")).toBe("claude/sonnet-5");

    const discovered = buildClaudeDiscoveredModels([
      { uiLabel: "Sonnet 5.5", description: "Most efficient", isChecked: true },
      { uiLabel: "Haiku 5.5", description: "Fastest", isChecked: false },
      { uiLabel: "Sonnet 5", isChecked: false },
    ]);
    expect(discovered.map((m) => m.slug)).toEqual([
      "claude/sonnet-5.5",
      "claude/haiku-5.5",
      "claude/sonnet-5",
    ]);
    expect(discovered[0]?.isAccountDefault).toBe(true);
  });

  test("WebProviderDefinition của ClaudeAdapter cấu hình đúng homeUrl, ephemeral json_schema & attachment retry policy", () => {
    const adapter = createClaudeAdapter() as ClaudeAdapter;
    const def = getDefinition(adapter);

    expect(def.id).toBe("claude");
    expect(def.policies?.maxPromptChars).toBe(120_000);
    expect(def.browser.launcherProviderId).toBe("claude");
    expect(def.browser.connectorIdentity).toBe("claude");
    expect(
      def.browser.resolveInitialUrl?.({
        modelId: "claude",
        existingConversationId: undefined,
      }),
    ).toBe(CLAUDE_HOME_URL);
    expect(
      def.browser.resolveInitialUrl?.({
        modelId: "claude",
        existingConversationId: "9b25a984-ac0f-43c3-b25d-474dee13e029",
      }),
    ).toBe("https://claude.ai/chat/9b25a984-ac0f-43c3-b25d-474dee13e029");

    const structuredParsed = makeParsedRequest({
      options: {
        reasoning: "medium",
        outputFormat: {
          type: "json_schema",
          name: "ok_schema",
          strict: true,
          schema: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      },
    });
    const endBinding = def.conversation.resolveEndTurnBinding?.({
      finalStatus: "completed",
      activeConversationId: "9b25a984-ac0f-43c3-b25d-474dee13e029",
      parsed: structuredParsed,
      hasPriorAssistantReply: false,
      hasToolResults: false,
    });
    expect(endBinding).toEqual({
      connectorBound: false,
      retain: false,
    });

    const withImageParsed = makeParsedRequest();
    const mockNormalized = {
      prompt: "Check image",
      images: [
        { name: "a.png", mimeType: "image/png", buffer: Buffer.from("png") },
      ],
    } as never;

    const firstAttemptImages = def.attachments?.extractAttachments?.({
      parsed: withImageParsed,
      normalized: mockNormalized,
      attempt: 0,
      isNewConversation: true,
      retryKind: "initial",
    });
    expect(firstAttemptImages).toHaveLength(1);

    const formatRetryImages = def.attachments?.extractAttachments?.({
      parsed: withImageParsed,
      normalized: mockNormalized,
      attempt: 1,
      isNewConversation: false,
      isPostSubmitRetry: true,
      retryKind: "format",
    });
    expect(formatRetryImages).toEqual([]);
  });

  test("normalizeCopiedClaudeSnippet & selectPreferredClaudeResponse ưu tiên bản có đủ <webResponse>", () => {
    expect(
      normalizeCopiedClaudeSnippet(
        "markdown\n<webResponse><final_answer>ok</final_answer></webResponse>",
      ),
    ).toBe("````markdown\n<webResponse><final_answer>ok</final_answer></webResponse>\n````");

    const domFull = "<webResponse><final_answer>done</final_answer></webResponse>";
    expect(selectPreferredClaudeResponse("partial text", domFull)).toEqual({
      rawResponse: `\`\`\`\`markdown\n${domFull}\n\`\`\`\``,
      source: "dom",
    });

    expect(selectPreferredClaudeResponse(domFull, "plain dom")).toEqual({
      rawResponse: `\`\`\`\`markdown\n${domFull}\n\`\`\`\``,
      source: "clipboard",
    });
  });

  test("ClaudeClipboardSalvage & ClaudeDomObserver tìm thấy action-bar-copy ở container turn cha bên ngoài assistant-message và không lấy nhầm turn khác", async () => {
    interface FakeEl {
      tagName: string;
      textContent: string;
      attributes: Record<string, string>;
      children: FakeEl[];
      parentElement: FakeEl | null;
      nextElementSibling: FakeEl | null;
      setAttribute: (k: string, v: string) => void;
      removeAttribute: (k: string) => void;
      getAttribute: (k: string) => string | null;
      matches: (sel: string) => boolean;
      querySelectorAll: (sel: string) => FakeEl[];
      querySelector: (sel: string) => FakeEl | null;
      cloneNode: (deep?: boolean) => FakeEl;
      remove: () => void;
      innerHTML: string;
    }

    const makeEl = (
      tagName: string,
      attrs: Record<string, string> = {},
      textContent = "",
    ): FakeEl => {
      const el: FakeEl = {
        tagName,
        textContent,
        attributes: { ...attrs },
        children: [],
        parentElement: null,
        nextElementSibling: null,
        innerHTML: `<p>${textContent}</p>`,
        setAttribute(k, v) {
          el.attributes[k] = v;
        },
        removeAttribute(k) {
          delete el.attributes[k];
        },
        getAttribute(k) {
          return el.attributes[k] ?? null;
        },
        matches(sel) {
          return sel
            .split(",")
            .map((s) => s.trim())
            .some((part) => {
              if (part === '[data-testid="assistant-message"]') {
                return el.attributes["data-testid"] === "assistant-message";
              }
              if (part === 'button[data-testid="action-bar-copy"]') {
                return (
                  el.tagName === "BUTTON" &&
                  el.attributes["data-testid"] === "action-bar-copy"
                );
              }
              if (part === 'button[data-action="copy"][aria-label="Copy"]') {
                return (
                  el.tagName === "BUTTON" &&
                  el.attributes["data-action"] === "copy" &&
                  el.attributes["aria-label"] === "Copy"
                );
              }
              if (part.startsWith("[data-codex-claude-target=")) {
                const token = part.match(/="([^"]+)"/)?.[1];
                return el.attributes["data-codex-claude-target"] === token;
              }
              if (part.startsWith("[data-codex-claude-action-copy=")) {
                const token = part.match(/="([^"]+)"/)?.[1];
                return el.attributes["data-codex-claude-action-copy"] === token;
              }
              return false;
            });
        },
        querySelectorAll(sel) {
          const out: FakeEl[] = [];
          const walk = (node: FakeEl) => {
            for (const c of node.children) {
              if (c.matches(sel)) out.push(c);
              walk(c);
            }
          };
          walk(el);
          return out;
        },
        querySelector(sel) {
          return el.querySelectorAll(sel)[0] ?? null;
        },
        cloneNode() {
          const clone = makeEl(el.tagName, el.attributes, el.textContent);
          clone.innerHTML = el.innerHTML;
          return clone;
        },
        remove() {},
      };
      return el;
    };

    const append = (parent: FakeEl, child: FakeEl) => {
      const prev = parent.children[parent.children.length - 1];
      if (prev) prev.nextElementSibling = child;
      child.parentElement = parent;
      parent.children.push(child);
    };

    // Trường hợp 1: action-bar-copy nằm ở container turn cha của 1 assistant-message duy nhất
    const root = makeEl("DIV");
    const turnContainer = makeEl("DIV", { "data-testid": "turn-container" });
    const msgEl = makeEl("DIV", { "data-testid": "assistant-message" }, "Nội dung trả lời mới");
    const externalBar = makeEl("DIV", { "data-testid": "action-bar" });
    const copyBtn = makeEl("BUTTON", {
      "data-testid": "action-bar-copy",
      "data-action": "copy",
      "aria-label": "Copy",
    });
    append(externalBar, copyBtn);
    append(turnContainer, msgEl);
    append(turnContainer, externalBar);
    append(root, turnContainer);

    const winObj: Record<string, unknown> = {};
    const origDocument = (globalThis as Record<string, unknown>).document;
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origLocation = (globalThis as Record<string, unknown>).location;
    (globalThis as Record<string, unknown>).document = root;
    (globalThis as Record<string, unknown>).window = winObj;
    (globalThis as Record<string, unknown>).location = { href: "https://claude.ai/chat/1" };

    try {
      let clickedToken = "";
      const fakePage = {
        waitForTimeout: async () => {},
        evaluate: async <T, A>(fn: (arg: A) => T, arg: A) => fn(arg),
        locator: (selector: string) => {
          const makeLoc = (sel: string) => ({
            count: async () => (root.querySelectorAll(sel).length > 0 ? 1 : 0),
            first: () => makeLoc(sel),
            last: () => makeLoc(sel),
            isVisible: async () => root.querySelectorAll(sel).length > 0,
            hover: async () => {},
            scrollIntoViewIfNeeded: async () => {},
            click: async () => {
              const found = root.querySelector(sel);
              if (found?.getAttribute("data-codex-claude-action-copy")) {
                clickedToken = found.getAttribute("data-codex-claude-action-copy") || "";
                winObj.__claude_last_copied_code = "<webResponse>Đã copy từ action bar ngoài</webResponse>";
              }
            },
            locator: (innerSel: string) => makeLoc(innerSel),
          });
          return makeLoc(selector);
        },
      } as unknown as Page;

      const observer = new ClaudeDomObserver();
      const status = await observer.captureStatus(fakePage, {
        assistantCount: 0,
        userCount: 1,
        initialLatestText: "",
        previousLatestText: "",
        hasSeenGenerating: false,
        stableCount: 0,
      });
      expect(status.hasCopyControl).toBe(true);

      const salvage = new ClaudeClipboardSalvage();
      const copied = await salvage.extractCopiedResponse(fakePage, {
        assistantCount: 0,
        userCount: 1,
        initialLatestText: "",
        previousLatestText: "",
        hasSeenGenerating: false,
        stableCount: 0,
      });
      expect(copied).toBe("<webResponse>Đã copy từ action bar ngoài</webResponse>");
      expect(clickedToken.length).toBeGreaterThan(0);
      expect(msgEl.getAttribute("data-codex-claude-target")).toBeNull();
      expect(copyBtn.getAttribute("data-codex-claude-action-copy")).toBeNull();

      // Trường hợp 2: khi container cha bọc > 1 assistant-message, không được lấy nhầm action bar của turn cũ ở container cha
      const multiRoot = makeEl("DIV");
      const oldTurn = makeEl("DIV");
      const msg1 = makeEl("DIV", { "data-testid": "assistant-message" }, "Cũ");
      const oldCopy = makeEl("BUTTON", { "data-testid": "action-bar-copy" });
      append(oldTurn, msg1);
      append(oldTurn, oldCopy);
      const newTurn = makeEl("DIV");
      const msg2 = makeEl("DIV", { "data-testid": "assistant-message" }, "Mới");
      append(newTurn, msg2);
      append(multiRoot, oldTurn);
      append(multiRoot, newTurn);
      (globalThis as Record<string, unknown>).document = multiRoot;

      const multiStatus = await observer.captureStatus(fakePage, {
        assistantCount: 1,
        userCount: 1,
        initialLatestText: "Cũ",
        previousLatestText: "Cũ",
        hasSeenGenerating: false,
        stableCount: 0,
      });
      expect(multiStatus.hasCopyControl).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).location = origLocation;
    }
  });

  test("ClaudeBrowserWorker.submitPrompt fallback sang CDP click khi trial fail >= 2 và xác nhận gửi khi composer trống + userMessage tăng", async () => {
    class TestableClaudeWorker extends ClaudeBrowserWorker {
      public async callSubmitPrompt(
        page: Page,
        options: Parameters<ClaudeBrowserWorker["submitPrompt"]>[1],
      ) {
        return this.submitPrompt(page, options);
      }
    }

    // Case 1: trial: true fail >= 2 -> CDP fallback gửi thành công
    const worker1 = new TestableClaudeWorker();
    let trialCount = 0;
    let cdpDispatched = 0;
    let generationStarted = false;
    const timeoutErr = () => {
      const err = new Error("click: Timeout 2000ms exceeded");
      err.name = "TimeoutError";
      return err;
    };

    const page1 = {
      waitForTimeout: async () => {},
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string) => {
            if (method === "Input.dispatchMouseEvent") {
              cdpDispatched += 1;
              if (cdpDispatched >= 3) {
                generationStarted = true;
              }
            }
          },
          detach: async () => {},
        }),
      }),
      locator: (selector: string) => {
        if (selector === CLAUDE_SELECTORS.stopButton) {
          return {
            count: async () => (generationStarted ? 1 : 0),
            nth: () => ({ isVisible: async () => generationStarted }),
          };
        }
        if (selector === CLAUDE_SELECTORS.composer) {
          const loc = {
            isVisible: async () => true,
            textContent: async () => (generationStarted ? "" : "Hello Claude"),
          };
          return { count: async () => 1, nth: () => loc };
        }
        if (selector === CLAUDE_SELECTORS.sendButton) {
          const sendLoc = {
            isVisible: async () => true,
            isEnabled: async () => true,
            click: async (opts?: { trial?: boolean }) => {
              if (opts?.trial) trialCount += 1;
              throw timeoutErr();
            },
            elementHandle: async () => ({
              evaluate: async () => ({ x: 50, y: 50 }),
              dispose: async () => {},
            }),
          };
          return { count: async () => 1, nth: () => sendLoc };
        }
        if (selector === CLAUDE_SELECTORS.userMessage) {
          return { count: async () => (generationStarted ? 1 : 0) };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
    } as unknown as Page;

    await worker1.callSubmitPrompt(page1, {
      prompt: "Hello Claude",
      onChunk: () => {},
    });
    expect(trialCount).toBe(2);
    expect(cdpDispatched).toBeGreaterThanOrEqual(3);

    // Case 2: rp_3cc7bdf5 — click thành công, composer trống và userMessage tăng dù stopButton chưa kịp hiện
    const worker2 = new TestableClaudeWorker();
    let clicked = false;
    const page2 = {
      waitForTimeout: async () => {},
      locator: (selector: string) => {
        if (selector === CLAUDE_SELECTORS.composer) {
          const loc = {
            isVisible: async () => true,
            textContent: async () => (clicked ? "" : "Prompt sent"),
          };
          return { count: async () => 1, nth: () => loc };
        }
        if (selector === CLAUDE_SELECTORS.sendButton) {
          const sendLoc = {
            isVisible: async () => true,
            isEnabled: async () => true,
            click: async (opts?: { trial?: boolean }) => {
              if (!opts?.trial) clicked = true;
            },
          };
          return { count: async () => 1, nth: () => sendLoc };
        }
        if (selector === CLAUDE_SELECTORS.userMessage) {
          return { count: async () => (clicked ? 2 : 1) };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
    } as unknown as Page;

    await worker2.callSubmitPrompt(page2, {
      prompt: "Prompt sent",
      onChunk: () => {},
    });
    expect(clicked).toBe(true);

    // Case 3: CDP fallback thất bại -> fallback phím Enter trong composer gửi thành công
    const worker3 = new TestableClaudeWorker();
    let enterPressed = false;
    const page3 = {
      waitForTimeout: async () => {},
      context: () => ({}),
      locator: (selector: string) => {
        if (selector === CLAUDE_SELECTORS.stopButton) {
          return {
            count: async () => (enterPressed ? 1 : 0),
            nth: () => ({ isVisible: async () => enterPressed }),
          };
        }
        if (selector === CLAUDE_SELECTORS.composer) {
          const loc = {
            isVisible: async () => true,
            textContent: async () => (enterPressed ? "" : "Prompt Enter"),
            focus: async () => {},
            press: async (key: string) => {
              if (key === "Enter") enterPressed = true;
            },
          };
          return { count: async () => 1, nth: () => loc };
        }
        if (selector === CLAUDE_SELECTORS.sendButton) {
          const sendLoc = {
            isVisible: async () => true,
            isEnabled: async () => true,
            click: async () => {
              throw timeoutErr();
            },
          };
          return { count: async () => 1, nth: () => sendLoc };
        }
        if (selector === CLAUDE_SELECTORS.userMessage) {
          return { count: async () => (enterPressed ? 1 : 0) };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
    } as unknown as Page;

    await worker3.callSubmitPrompt(page3, {
      prompt: "Prompt Enter",
      onChunk: () => {},
    });
    expect(enterPressed).toBe(true);
  });

  test("ClaudeBrowserWorker.submitPrompt không bị treo bởi persistent StreamTimeline request mở sẵn hoặc phát sinh trước khi bấm Send", async () => {
    class TestableClaudeStreamWorker extends ClaudeBrowserWorker {
      public async callInit(
        page: Page,
        options: Parameters<ClaudeBrowserWorker["initializeTurnState"]>[1],
      ) {
        return this.initializeTurnState(page, options);
      }

      public async callCleanup(
        page: Page,
        options: Parameters<ClaudeBrowserWorker["cleanupTurnState"]>[1],
      ) {
        return this.cleanupTurnState(page, options);
      }

      public async callSubmitPrompt(
        page: Page,
        options: Parameters<ClaudeBrowserWorker["submitPrompt"]>[1],
      ) {
        return this.submitPrompt(page, options);
      }
    }

    const worker = new TestableClaudeStreamWorker();
    const listeners = new Map<string, Set<(req: unknown) => void>>();
    let sentClicked = false;
    let pollStep = 0;

    const fakePage = {
      on: (event: string, fn: (req: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      },
      off: (event: string, fn: (req: unknown) => void) => {
        listeners.get(event)?.delete(fn);
      },
      waitForTimeout: async () => {
        pollStep += 1;
        // Giả lập thêm một background StreamTimeline bắn ngay trong lúc chuẩn bị trước khi click
        if (pollStep === 1 && !sentClicked) {
          emitRequest("https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline?retry=1");
        }
      },
      locator: (selector: string) => {
        if (selector === CLAUDE_SELECTORS.composer) {
          const loc = {
            isVisible: async () => true,
            textContent: async () => (sentClicked ? "" : "Prompt Pro"),
          };
          return { count: async () => 1, nth: () => loc };
        }
        if (selector === CLAUDE_SELECTORS.sendButton) {
          const sendLoc = {
            isVisible: async () => true,
            isEnabled: async () => true,
            click: async (opts?: { trial?: boolean }) => {
              if (!opts?.trial) {
                sentClicked = true;
              }
            },
          };
          return { count: async () => 1, nth: () => sendLoc };
        }
        if (selector === CLAUDE_SELECTORS.userMessage) {
          return { count: async () => (sentClicked ? 1 : 0) };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false }),
        };
      },
    } as unknown as Page;

    const emitRequest = (url: string) => {
      for (const fn of listeners.get("request") ?? []) {
        fn({ url: () => url, method: () => "POST" });
      }
    };

    const runOptions = { prompt: "Prompt Pro", onChunk: () => {} };
    await worker.callInit(fakePage, runOptions);
    try {
      // Giả lập persistent StreamTimeline mở sẵn từ trước khi submitPrompt (không bắn requestfinished)
      emitRequest(
        "https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline",
      );

      await worker.callSubmitPrompt(fakePage, runOptions);
      expect(sentClicked).toBe(true);
    } finally {
      await worker.callCleanup(fakePage, runOptions);
    }
  });

  test("ClaudeDomObserver.applyStatus hoàn tất sau 4 chu kỳ ổn định dù persistent stream (networkInFlight=true) chưa đóng, nhưng giữ chờ nếu thiếu </webResponse>", () => {
    const observer = new ClaudeDomObserver();
    const state = observer.createRuntimeState();
    const baseline = {
      assistantCount: 0,
      userCount: 1,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: false,
      stableCount: 0,
    };

    const makeStatus = (html: string, text: string, singleCodeBlockText: string | null = null) => ({
      url: "https://claude.ai/chat/1",
      isGenerating: false,
      isStreamingAttr: false,
      hasNewResponse: true,
      turnStatusText: "",
      hasCopyControl: true,
      rawHtml: html,
      rawText: text,
      singleCodeBlockText,
      lightweightLength: text.length,
      detectedWebError: "",
      hasCloudflareChallenge: false,
    });

    // Lần đầu nhận text mới -> stableCycles = 0; 3 chu kỳ kế tiếp -> stableCycles = 1..3 -> chưa hoàn tất
    const completeHtml = "<pre><code>&lt;webResponse&gt;Xong rồi&lt;/webResponse&gt;</code></pre>";
    const completeText = "<webResponse>Xong rồi</webResponse>";
    for (let stable = 0; stable <= 3; stable += 1) {
      const obs = observer.applyStatus(
        state,
        baseline,
        makeStatus(completeHtml, completeText, completeText),
        true,
      );
      expect(obs.isCompleted).toBe(false);
    }

    // Chu kỳ ổn định thứ 4 (stableCycles === 4) -> hoàn tất dù networkInFlight vẫn true
    const settled = observer.applyStatus(
      state,
      baseline,
      makeStatus(completeHtml, completeText, completeText),
      true,
    );
    expect(settled.isCompleted).toBe(true);

    // Nếu thiếu </webResponse> -> vẫn không hoàn tất dù stableCycles >= 4
    const unclosedState = observer.createRuntimeState();
    const unclosedBaseline = { ...baseline };
    const unclosedHtml = "<pre><code>&lt;webResponse&gt;Đang viết dở</code></pre>";
    const unclosedText = "<webResponse>Đang viết dở";
    for (let cycle = 1; cycle <= 6; cycle += 1) {
      const obs = observer.applyStatus(
        unclosedState,
        unclosedBaseline,
        makeStatus(unclosedHtml, unclosedText, unclosedText),
        true,
      );
      expect(obs.isCompleted).toBe(false);
    }
  });

  test("ClaudeBrowserWorker hỗ trợ forceReloadConversation trong navigate và phân tầng stall chống treo 20m", async () => {
    class InspectableClaudeWorker extends ClaudeBrowserWorker {
      public async callNavigate(
        page: Page,
        options: Parameters<ClaudeBrowserWorker["navigate"]>[1],
      ): Promise<void> {
        return this.navigate(page, options);
      }

      public callResolveStall(
        observation: Parameters<ClaudeBrowserWorker["resolveGeneratingStallTimeoutMs"]>[0],
        options?: Parameters<ClaudeBrowserWorker["resolveGeneratingStallTimeoutMs"]>[1],
      ): number | undefined {
        return this.resolveGeneratingStallTimeoutMs(observation, options);
      }
    }

    const worker = new InspectableClaudeWorker();
    let reloadCalls = 0;
    const fakePage = {
      url: () => "https://claude.ai/chat/11111111-1111-1111-1111-111111111111",
      reload: async () => {
        reloadCalls += 1;
      },
      goto: async () => {},
      evaluate: async () => true,
    } as unknown as Page;

    await worker.callNavigate(fakePage, {
      prompt: "hi",
      existingConversationId: "11111111-1111-1111-1111-111111111111",
      forceReloadConversation: true,
    });
    expect(reloadCalls).toBe(1);

    expect(
      worker.callResolveStall(
        {
          text: "",
          isGenerating: true,
          isCompleted: false,
          hasCopyControl: false,
          networkInFlight: false,
          networkState: "finished",
          timedOut: false,
        },
        { prompt: "hi" },
      ),
    ).toBe(60_000);

    expect(
      worker.callResolveStall(
        {
          text: "",
          isGenerating: true,
          isCompleted: false,
          hasCopyControl: false,
          isThinking: true,
          networkInFlight: true,
          networkState: "in_flight",
          timedOut: false,
        },
        { prompt: "hi", reasoning: "high" },
      ),
    ).toBe(360_000);
  });

  test("ClaudeBrowserWorker submitPrompt ném BrowserComposerBusyError khi Stop/streaming kẹt và chưa bấm Send", async () => {
    class SubmitInspectableClaudeWorker extends ClaudeBrowserWorker {
      public async callSubmit(
        page: Page,
        options: Parameters<ClaudeBrowserWorker["submitPrompt"]>[1],
      ): Promise<void> {
        return this.submitPrompt(page, options);
      }
    }

    const worker = new SubmitInspectableClaudeWorker();
    const realNow = Date.now;
    let fakeNow = 2_000_000;
    Date.now = () => fakeNow;
    try {
      const stopLoc = { isVisible: async () => true };
      const fakePage = {
        waitForTimeout: async () => {
          fakeNow += 20_000;
        },
        locator: (selector: string) => {
          if (selector === CLAUDE_SELECTORS.stopButton) {
            return { count: async () => 1, nth: () => stopLoc };
          }
          return {
            count: async () => 0,
            first: () => ({ isVisible: async () => false }),
          };
        },
      } as unknown as Page;

      await expect(
        worker.callSubmit(fakePage, { prompt: "hello" }),
      ).rejects.toBeInstanceOf(BrowserComposerBusyError);
    } finally {
      Date.now = realNow;
    }
  });

  test("detectClaudeUsageLimitError, ClaudeBrowserWorker.assertNotAtUsageLimit, phân loại 429 & parse mốc giờ until", async () => {
    expect(
      detectClaudeUsageLimitError("You are out of free messages until 4:00 PM"),
    ).toBe("You are out of free messages until 4:00 PM");
    expect(
      detectClaudeUsageLimitError("Bạn đã hết lượt nhắn tin đến 16:00"),
    ).toBe("Bạn đã hết lượt nhắn tin đến 16:00");
    expect(
      detectClaudeUsageLimitError("Upgrade to Pro", { forceUsageLimit: true }),
    ).toBe("Upgrade to Pro (usage limit)");
    expect(detectClaudeUsageLimitError("Normal banner text")).toBe("");

    const errMsg = "[Claude Web Error] You are out of free messages until 4:00 PM";
    expect(isInsufficientQuotaMessage(errMsg)).toBe(true);
    const failure = adapterFailureFromMessage(errMsg);
    expect(failure.httpStatus).toBe(429);
    expect(failure.error.type).toBe("insufficient_quota");
    expect(failure.error.code).toBe("insufficient_quota");

    const diag = classifyRuntimeDiagnosticError(new Error(errMsg));
    expect(diag?.category).toBe("quota");
    expect(diag?.errorCode).toBe("INSUFFICIENT_QUOTA");

    // Parse mốc giờ `until 4:00 PM` và `đến 16:00`
    const now = new Date(2026, 11, 18, 14, 0, 0, 0).getTime(); // 14:00
    expect(
      parseQuotaResetDelayMs("You are out of free messages until 4:00 PM", 0, now),
    ).toBe(2 * 60 * 60 * 1000);
    expect(
      parseQuotaResetDelayMs(
        "[Claude Web Error] You are out of free messages until 4:00 PM Upgrade",
        0,
        now,
      ),
    ).toBe(2 * 60 * 60 * 1000);
    expect(
      parseQuotaResetDelayMs(
        "Upgrade to keep chatting You hit your 5-hour message limit. It resets at 4:00 PM, or you can upgrade for higher limits.",
        0,
        now,
      ),
    ).toBe(2 * 60 * 60 * 1000);
    expect(
      detectClaudeUsageLimitError(
        "Upgrade to keep chatting You hit your 5-hour message limit. It resets at 4:00 PM",
      ),
    ).toContain("5-hour message limit");
    expect(
      parseQuotaResetDelayMs("Bạn đã hết tin nhắn đến 16:00", 0, now),
    ).toBe(2 * 60 * 60 * 1000);

    // ClaudeBrowserWorker.assertNotAtUsageLimit chặn sớm khi thấy banner [data-composer-send-blocked]
    // và tự động đóng popup Upgrade nếu đang mở
    const worker = new ClaudeBrowserWorker();
    let evaluateCalls = 0;
    let escapePressed = false;
    const fakePage = {
      evaluate: async () => {
        evaluateCalls += 1;
        if (evaluateCalls === 1) {
          return {
            text: "You are out of free messages until 4:00 PM",
            isHardLimit: true as const,
          };
        }
        return { found: true, clicked: false };
      },
      keyboard: {
        press: async (key: string) => {
          if (key === "Escape") escapePressed = true;
        },
      },
      waitForTimeout: async () => {},
    } as unknown as Page;

    await expect(worker.assertNotAtUsageLimit(fakePage)).rejects.toThrow(
      /\[Claude Web Error\] You are out of free messages until 4:00 PM/,
    );
    expect(evaluateCalls).toBe(2);
    expect(escapePressed).toBe(true);

    // dismissBlockingDialogs click nút "Not now" khi có modal Upgrade to keep chatting
    let dismissedByClick = false;
    const fakeModalPage = {
      evaluate: async () => {
        dismissedByClick = true;
        return { found: true, clicked: true };
      },
      waitForTimeout: async () => {},
    } as unknown as Page;
    expect(await worker.dismissBlockingDialogs(fakeModalPage)).toBe(true);
    expect(dismissedByClick).toBe(true);
  });

  test("ClaudeBrowserWorker.resolveNextPollDelayMs rút nhịp poll về 150ms khi DOM đã xong dù stream còn in-flight", () => {
    class PollInspectableClaudeWorker extends ClaudeBrowserWorker {
      public callResolveNextPollDelayMs(
        observation: Parameters<ClaudeBrowserWorker["resolveNextPollDelayMs"]>[0],
        defaultDelayMs: number,
        options: Parameters<ClaudeBrowserWorker["resolveNextPollDelayMs"]>[2],
      ): number {
        return this.resolveNextPollDelayMs(observation, defaultDelayMs, options);
      }
    }

    const worker = new PollInspectableClaudeWorker();
    expect(
      worker.callResolveNextPollDelayMs(
        {
          text: "OK",
          isGenerating: true,
          domGenerating: false,
          isCompleted: false,
          hasNewResponse: true,
          hasCopyControl: true,
          networkInFlight: true,
          timedOut: false,
        },
        250,
        { prompt: "hi", onChunk: () => {} },
      ),
    ).toBe(150);

    expect(
      worker.callResolveNextPollDelayMs(
        {
          text: "",
          isGenerating: true,
          domGenerating: true,
          isCompleted: false,
          hasNewResponse: true,
          hasCopyControl: false,
          networkInFlight: true,
          timedOut: false,
        },
        250,
        { prompt: "hi", onChunk: () => {} },
      ),
    ).toBe(450);
  });

  test("detectClaudeSafeguardPausedError, ClaudeDomObserver, ClaudeBrowserWorker & error classifiers nhận diện hộp Paused [reasoning_extraction]", async () => {
    const samplePaused =
      "Paused Edit and retry with Sonnet 5.5 Sonnet 5.5's safeguards flagged this message. This sometimes happens with safe, normal conversations. Send feedback or learn more. Details: [reasoning_extraction]";

    expect(detectClaudeSafeguardPausedError(samplePaused)).toBe(samplePaused);
    expect(detectClaudeSafeguardPausedError("Normal assistant text")).toBe("");

    // Phân loại HTTP 400 content_policy_violation + SAFEGUARD_BLOCKED, không nhầm 429/401
    const wrappedErr = `[Claude Web Error] ${samplePaused}`;
    expect(isSafeguardPolicyMessage(wrappedErr)).toBe(true);
    expect(isInsufficientQuotaMessage(wrappedErr)).toBe(false);
    const failure = adapterFailureFromMessage(wrappedErr);
    expect(failure.httpStatus).toBe(400);
    expect(failure.error.type).toBe("invalid_request_error");
    expect(failure.error.code).toBe("content_policy_violation");

    const diag = classifyRuntimeDiagnosticError(new Error(wrappedErr));
    expect(diag?.category).toBe("bridge");
    expect(diag?.errorCode).toBe("SAFEGUARD_BLOCKED");

    // applyStatus phải ném lỗi ngay cả khi câu trả lời cắt cụt vẫn có nút Copy và đã ổn định
    const observer = new ClaudeDomObserver();
    const obsState = observer.createRuntimeState();
    const baseline = {
      assistantCount: 0,
      userCount: 1,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: false,
      stableCount: 0,
    };
    expect(() =>
      observer.applyStatus(obsState, baseline, {
        url: "https://claude.ai/chat/14d0c7c7-9f04-3a39-9e50-aa69f13cac35",
        isGenerating: false,
        isStreamingAttr: false,
        hasNewResponse: true,
        turnStatusText: "",
        hasCopyControl: true,
        rawHtml: "<p>Board (row, col): O has G7 (6,6),</p>",
        rawText: "Board (row, col): O has G7 (6,6),",
        singleCodeBlockText: null,
        lightweightLength: 32,
        detectedWebError: samplePaused,
        hasCloudflareChallenge: false,
      }),
    ).toThrow(/\[Claude Web Error\].*reasoning_extraction/);

    // Kiểm tra quét DOM bằng TreeWalker (cả dạng banner alert lẫn hộp Paused thay thế composer)
    // và đảm bảo không bắt nhầm nội dung bên trong assistant-message / user-message
    interface FakeDomNode {
      nodeType: number;
      tagName?: string;
      textContent: string;
      innerText?: string;
      innerHTML?: string;
      attributes?: Record<string, string>;
      children?: FakeDomNode[];
      parentElement: FakeDomNode | null;
      nextElementSibling: FakeDomNode | null;
      getBoundingClientRect?: () => { width: number; height: number };
      getAttribute?: (k: string) => string | null;
      matches?: (sel: string) => boolean;
      closest?: (sel: string) => FakeDomNode | null;
      querySelectorAll?: (sel: string) => FakeDomNode[];
      querySelector?: (sel: string) => FakeDomNode | null;
      cloneNode?: (deep?: boolean) => FakeDomNode;
      remove?: () => void;
    }

    const matchesPart = (el: FakeDomNode, part: string): boolean => {
      if (el.nodeType !== 1) return false;
      const attrs = el.attributes || {};
      if (part === '[data-testid="assistant-message"]') {
        return attrs["data-testid"] === "assistant-message";
      }
      if (part === '[data-testid="user-message"]') {
        return attrs["data-testid"] === "user-message";
      }
      if (part === '[role="alert"]') return attrs.role === "alert";
      if (part === '[data-cds="Banner"]') return attrs["data-cds"] === "Banner";
      if (part === '[data-testid="hub-composer-notices"]') {
        return attrs["data-testid"] === "hub-composer-notices";
      }
      if (part === '[data-testid="hub-turn-failure-announcer"]') {
        return attrs["data-testid"] === "hub-turn-failure-announcer";
      }
      if (part === "nav" || part === "aside" || part === "script" || part === "style") {
        return (el.tagName || "").toLowerCase() === part;
      }
      return false;
    };

    const makeNode = (
      nodeType: number,
      tagName: string | undefined,
      attrs: Record<string, string>,
      textContent: string,
    ): FakeDomNode => {
      const node: FakeDomNode = {
        nodeType,
        tagName,
        textContent,
        innerText: textContent,
        innerHTML: `<p>${textContent}</p>`,
        attributes: attrs,
        children: [],
        parentElement: null,
        nextElementSibling: null,
        getBoundingClientRect: () => ({ width: 400, height: 80 }),
        getAttribute: (k: string) => node.attributes?.[k] ?? null,
        matches(sel: string) {
          return sel
            .split(",")
            .map((s) => s.trim())
            .some((part) => matchesPart(node, part));
        },
        closest(sel: string) {
          let cur: FakeDomNode | null = node;
          while (cur) {
            if (cur.matches?.(sel)) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        querySelectorAll(sel: string) {
          const out: FakeDomNode[] = [];
          const walk = (cur: FakeDomNode) => {
            for (const c of cur.children || []) {
              if (c.nodeType === 1 && c.matches?.(sel)) out.push(c);
              walk(c);
            }
          };
          walk(node);
          return out;
        },
        querySelector(sel: string) {
          return node.querySelectorAll?.(sel)[0] ?? null;
        },
        cloneNode() {
          return makeNode(node.nodeType, node.tagName, { ...(node.attributes || {}) }, node.textContent);
        },
        remove() {},
      };
      return node;
    };

    const appendChild = (parent: FakeDomNode, child: FakeDomNode) => {
      child.parentElement = parent;
      parent.children?.push(child);
    };

    const buildTreeWalkerDoc = (bodyEl: FakeDomNode) => ({
      body: bodyEl,
      title: "Claude",
      querySelectorAll: (sel: string) => bodyEl.querySelectorAll?.(sel) ?? [],
      querySelector: (sel: string) => bodyEl.querySelector?.(sel) ?? null,
      createTreeWalker: (rootEl: FakeDomNode) => {
        const textNodes: FakeDomNode[] = [];
        const walk = (cur: FakeDomNode) => {
          if (cur.nodeType === 3) textNodes.push(cur);
          for (const c of cur.children || []) walk(c);
        };
        walk(rootEl);
        let idx = -1;
        return {
          nextNode: () => {
            idx += 1;
            return textNodes[idx] ?? null;
          },
        };
      },
    });

    const origDoc = (globalThis as Record<string, unknown>).document;
    const origWin = (globalThis as Record<string, unknown>).window;
    const origGetComputedStyle = (globalThis as Record<string, unknown>).getComputedStyle;
    const origNodeFilter = (globalThis as Record<string, unknown>).NodeFilter;
    const origLoc = (globalThis as Record<string, unknown>).location;

    (globalThis as Record<string, unknown>).window = {
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    };
    (globalThis as Record<string, unknown>).getComputedStyle = () => ({
      display: "block",
      visibility: "visible",
    });
    (globalThis as Record<string, unknown>).NodeFilter = { SHOW_TEXT: 4 };
    (globalThis as Record<string, unknown>).location = {
      href: "https://claude.ai/chat/14d0c7c7-9f04-3a39-9e50-aa69f13cac35",
    };

    try {
      const fakePage = {
        evaluate: async <T, A>(fn: (arg: A) => T, arg: A) => fn(arg),
        waitForTimeout: async () => {},
      } as unknown as Page;

      // Case A: Hộp Paused là div thay thế composer (không có role="alert")
      const bodyA = makeNode(1, "BODY", {}, "");
      const assistantMsg = makeNode(
        1,
        "DIV",
        { "data-testid": "assistant-message" },
        "Board (row, col): O has G7 (6,6),",
      );
      const pausedBox = makeNode(1, "DIV", {}, samplePaused);
      const pausedHeading = makeNode(1, "DIV", {}, "");
      appendChild(pausedHeading, makeNode(3, undefined, {}, "Paused"));
      const pausedDesc = makeNode(1, "P", {}, "");
      appendChild(
        pausedDesc,
        makeNode(
          3,
          undefined,
          {},
          "Sonnet 5.5's safeguards flagged this message.",
        ),
      );
      const pausedDetails = makeNode(1, "DIV", {}, "");
      appendChild(
        pausedDetails,
        makeNode(3, undefined, {}, "Details: [reasoning_extraction]"),
      );
      appendChild(pausedBox, pausedHeading);
      appendChild(pausedBox, pausedDesc);
      appendChild(pausedBox, pausedDetails);
      appendChild(bodyA, assistantMsg);
      appendChild(bodyA, pausedBox);
      (globalThis as Record<string, unknown>).document = buildTreeWalkerDoc(bodyA);

      const detectedA = await observer.detectVisibleSafeguardError(fakePage);
      expect(detectedA).toContain("safeguards flagged");
      expect(detectedA).toContain("reasoning_extraction");

      const statusA = await observer.captureStatus(fakePage, baseline);
      expect(statusA.detectedWebError).toContain("safeguards flagged");

      const worker = new ClaudeBrowserWorker();
      await expect(worker.assertNotSafeguardPaused(fakePage)).rejects.toThrow(
        /\[Claude Web Error\].*reasoning_extraction/,
      );

      // Case B: Chuỗi chỉ nằm trong assistant-message / user-message -> không được bắt nhầm
      const bodyB = makeNode(1, "BODY", {}, "");
      const userMsgB = makeNode(1, "DIV", { "data-testid": "user-message" }, "");
      appendChild(
        userMsgB,
        makeNode(3, undefined, {}, "Tại sao báo Details: [reasoning_extraction]?"),
      );
      const assistantMsgB = makeNode(
        1,
        "DIV",
        { "data-testid": "assistant-message" },
        "",
      );
      appendChild(
        assistantMsgB,
        makeNode(
          3,
          undefined,
          {},
          "Lỗi safeguards flagged this message thường là false positive.",
        ),
      );
      appendChild(bodyB, userMsgB);
      appendChild(bodyB, assistantMsgB);
      (globalThis as Record<string, unknown>).document = buildTreeWalkerDoc(bodyB);

      expect(await observer.detectVisibleSafeguardError(fakePage)).toBe("");
      const statusB = await observer.captureStatus(fakePage, baseline);
      expect(statusB.detectedWebError).toBe("");
    } finally {
      (globalThis as Record<string, unknown>).document = origDoc;
      (globalThis as Record<string, unknown>).window = origWin;
      (globalThis as Record<string, unknown>).getComputedStyle = origGetComputedStyle;
      (globalThis as Record<string, unknown>).NodeFilter = origNodeFilter;
      (globalThis as Record<string, unknown>).location = origLoc;
    }
  });

  test("ClaudeCapabilityPicker chọn được Effort high khi textContent dính chữ EffortMedium và submenu mở bằng hover", async () => {
    const picker = new ClaudeCapabilityPicker();
    let mainMenuOpen = false;
    let submenuOpen = false;
    let currentEffort = "medium" as "low" | "medium" | "high" | "extra";

    const effortLabel = () =>
      currentEffort === "low"
        ? "Low"
        : currentEffort === "medium"
          ? "Medium"
          : currentEffort === "high"
            ? "High"
            : "Extra";

    const radioDefs: Array<{ effort: "low" | "medium" | "high" | "extra"; text: string }> = [
      { effort: "low", text: "Low" },
      { effort: "medium", text: "Medium Recommended" },
      { effort: "high", text: "High" },
      { effort: "extra", text: "Extra" },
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
        if (selector === CLAUDE_SELECTORS.modelSelectorTrigger) {
          return {
            first: () => ({
              isVisible: async () => true,
              evaluate: async () => false,
              getAttribute: async (attr: string) => {
                if (attr === "aria-label") return `Model: Sonnet 5.5 ${effortLabel()}`;
                if (attr === "aria-expanded") return mainMenuOpen ? "true" : "false";
                return null;
              },
              click: async () => {
                mainMenuOpen = true;
              },
            }),
          };
        }
        if (selector === `${CLAUDE_SELECTORS.openMenu} [role="menuitem"][aria-haspopup="menu"]`) {
          const items = [
            {
              textContent: `Effort${effortLabel()}`,
              innerText: `Effort\n${effortLabel()}\n`,
            },
            {
              textContent: "More models",
              innerText: "More models\n",
            },
          ];
          return {
            count: async () => (mainMenuOpen ? items.length : 0),
            nth: (idx: number) => ({
              isVisible: async () => mainMenuOpen,
              innerText: async () => items[idx]!.innerText,
              textContent: async () => items[idx]!.textContent,
              hover: async () => {
                if (idx === 0) submenuOpen = true;
              },
            }),
            // Mô phỏng Playwright .filter({ hasText }) khớp trên textContent (nếu regex sai /\beffort\b/i sẽ miss)
            filter: ({ hasText }: { hasText: RegExp }) => ({
              first: () => {
                const hit = items.find((item) => hasText.test(item.textContent));
                return {
                  isVisible: async () => Boolean(mainMenuOpen && hit),
                };
              },
            }),
          };
        }
        if (selector === `${CLAUDE_SELECTORS.openMenu}[data-nested]`) {
          return {
            first: () => ({
              isVisible: async () => submenuOpen,
              locator: (inner: string) => {
                if (inner !== '[role="menuitemradio"]') {
                  return { count: async () => 0 };
                }
                return {
                  count: async () => (submenuOpen ? radioDefs.length : 0),
                  nth: (idx: number) => {
                    const def = radioDefs[idx]!;
                    return {
                      isVisible: async () => submenuOpen,
                      innerText: async () => def.text,
                      getAttribute: async (attr: string) =>
                        attr === "aria-checked"
                          ? currentEffort === def.effort
                            ? "true"
                            : "false"
                          : null,
                      click: async () => {
                        currentEffort = def.effort;
                        submenuOpen = false;
                        mainMenuOpen = false;
                      },
                    };
                  },
                };
              },
            }),
          };
        }
        if (selector === CLAUDE_SELECTORS.openMenu) {
          return {
            first: () => ({
              isVisible: async () => mainMenuOpen,
              waitFor: async () => {},
            }),
            count: async () => (mainMenuOpen ? (submenuOpen ? 2 : 1) : 0),
            nth: (idx: number) => ({
              isVisible: async () => (idx === 0 ? mainMenuOpen : submenuOpen),
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const result = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "claude/sonnet-5.5",
      modelLabel: "Sonnet 5.5",
      effort: "high",
      isAccountDefault: true,
    });

    expect(result).toEqual({ modelSelected: true, effortAdjusted: true });
    expect(currentEffort).toBe("high");
  });

  test("ClaudeCapabilityPicker không báo nhầm effortAdjusted=true và không cache khi submenu Effort không mở hoặc trigger vẫn giữ Medium", async () => {
    const picker = new ClaudeCapabilityPicker();
    let mainMenuOpen = false;
    let triggerReadCount = 0;

    const fakePage = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async () => {
          mainMenuOpen = false;
        },
      },
      context: () => ({}),
      locator: (selector: string) => {
        if (selector === CLAUDE_SELECTORS.modelSelectorTrigger) {
          return {
            first: () => ({
              isVisible: async () => true,
              evaluate: async () => false,
              getAttribute: async (attr: string) => {
                if (attr === "aria-label") {
                  triggerReadCount += 1;
                  return "Model: Sonnet 5.5 Medium";
                }
                if (attr === "aria-expanded") return mainMenuOpen ? "true" : "false";
                return null;
              },
              click: async () => {
                mainMenuOpen = true;
              },
            }),
          };
        }
        if (selector === `${CLAUDE_SELECTORS.openMenu} [role="menuitem"][aria-haspopup="menu"]`) {
          return {
            count: async () => (mainMenuOpen ? 1 : 0),
            nth: () => ({
              isVisible: async () => mainMenuOpen,
              innerText: async () => "Effort\nMedium\n",
              textContent: async () => "EffortMedium",
              hover: async () => {},
              click: async () => {
                const err = new Error("Timeout");
                err.name = "TimeoutError";
                throw err;
              },
            }),
          };
        }
        if (selector === `${CLAUDE_SELECTORS.openMenu}[data-nested]`) {
          return { first: () => ({ isVisible: async () => false }) };
        }
        if (selector === CLAUDE_SELECTORS.openMenu) {
          return {
            first: () => ({
              isVisible: async () => mainMenuOpen,
              waitFor: async () => {},
            }),
            count: async () => (mainMenuOpen ? 1 : 0),
            nth: () => ({ isVisible: async () => mainMenuOpen }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;

    const first = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "claude/sonnet-5.5",
      modelLabel: "Sonnet 5.5",
      effort: "high",
      isAccountDefault: true,
    });
    expect(first).toEqual({ modelSelected: true, effortAdjusted: false });

    const readsBeforeSecond = triggerReadCount;
    const second = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "claude/sonnet-5.5",
      modelLabel: "Sonnet 5.5",
      effort: "high",
      isAccountDefault: true,
    });
    expect(second).toEqual({ modelSelected: true, effortAdjusted: false });
    expect(triggerReadCount).toBeGreaterThan(readsBeforeSecond);
  });
});
