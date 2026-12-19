import { describe, expect, test } from "bun:test";
import {
  BRIDGE_REFRESH_CONTEXT_GROWTH_TOKENS,
  BRIDGE_REFRESH_TURN_INTERVAL,
  WebPromptSessionStore,
} from "../src/adapters/web/execution/web-prompt-session-store";
import { WebPromptCompiler } from "../src/adapters/web/prompt/compiler";
import { PURE_CONVERSATION_ANCHOR } from "../src/adapters/web/prompt/templates";
import { parseStrictWebResponse } from "../src/adapters/web/protocol/strict-response-parser";
import type { NormalizedCodexRequest } from "../src/adapters/web/normalization/canonical-types";

function makeNormalized(overrides: Partial<NormalizedCodexRequest> = {}): NormalizedCodexRequest {
  return {
    model: "gemini-web",
    stream: true,
    threadId: "thread-reanchor-1",
    turnId: "turn-1",
    workspaceCwd: "/Users/huytv/Downloads/cdp",
    priorHistory: [],
    latestUserInstruction: "Xem giúp mình tiêu đề nhé",
    trailingToolResults: [],
    tools: [],
    activeCodingTools: [
      {
        kind: "function",
        identity: { name: "exec_command", qualifiedName: "exec_command" },
        description: "Run shell command",
        rawParameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
      {
        kind: "custom",
        identity: { name: "apply_patch", qualifiedName: "apply_patch" },
        description: "Apply patch",
      },
      {
        kind: "function",
        identity: {
          namespace: "daily-podcast-studio",
          name: "dps_project_list",
          qualifiedName: "mcp__daily-podcast-studio__dps_project_list",
        },
        description: "List projects",
        rawParameters: { type: "object", properties: {} },
      },
    ],
    deferredNamespaces: ["mcp__canva_canva: Canva design tools"],
    executionPolicy: { parallelToolCalls: true },
    collaborationMode: "default",
    rawSnapshot: {} as NormalizedCodexRequest["rawSnapshot"],
    ...overrides,
  };
}

describe("Web Bridge Adaptive Re-Anchor", () => {
  test("ngưỡng chu kỳ là 8 lượt chat chữ liên tiếp và tự reset sau refresh hoặc tool call", () => {
    expect(BRIDGE_REFRESH_TURN_INTERVAL).toBe(8);
    const store = new WebPromptSessionStore();
    const sessionKey = "sess-interval";

    // Turn 1 (FIRST_HANDSHAKE)
    const turn1 = makeNormalized();
    const dir1 = store.resolveTurnDirectives(sessionKey, {
      isNewConversation: true,
      normalized: turn1,
    });
    expect(dir1.includeBridgeRefresh).toBe(false);
    store.commitTurnPrompt(sessionKey, turn1, [], undefined, undefined, {
      sessionContextTokens: 2_000,
    });

    // 7 lượt chat chữ tiếp theo: chưa bắn refresh
    for (let i = 1; i <= 7; i += 1) {
      const req = makeNormalized({ latestUserInstruction: `Chat chữ lượt ${i}` });
      const dir = store.resolveTurnDirectives(sessionKey, {
        isNewConversation: false,
        normalized: req,
      });
      expect(dir.includeBridgeRefresh).toBe(false);
      store.commitTurnPrompt(sessionKey, req, [], undefined, undefined, {
        sessionContextTokens: 2_000 + i * 500,
      });
    }

    // Lượt chat chữ thứ 8 -> kích hoạt Capability Refresh Card
    const turn8 = makeNormalized({ latestUserInstruction: "Chat chữ lượt 8" });
    const dir8 = store.resolveTurnDirectives(sessionKey, {
      isNewConversation: false,
      normalized: turn8,
    });
    expect(dir8.includeBridgeRefresh).toBe(true);
    store.commitTurnPrompt(sessionKey, turn8, [], undefined, undefined, {
      sessionContextTokens: 6_500,
    }, { bridgeRefreshed: true });

    // Ngay lượt sau -> đã reset về 0
    const turn9 = makeNormalized({ latestUserInstruction: "Chat chữ lượt 9" });
    expect(
      store.resolveTurnDirectives(sessionKey, {
        isNewConversation: false,
        normalized: turn9,
      }).includeBridgeRefresh,
    ).toBe(false);
  });

  test("hoạt động dùng tool reset bộ đếm về 0 và không bao giờ bắn refresh ở TOOL_RESULT_CONTINUATION", () => {
    const store = new WebPromptSessionStore();
    const sessionKey = "sess-tool-reset";
    const base = makeNormalized();
    store.commitTurnPrompt(sessionKey, base, [], undefined, undefined, {
      sessionContextTokens: 1_000,
    });

    for (let i = 1; i <= 6; i += 1) {
      store.commitTurnPrompt(sessionKey, makeNormalized(), [], undefined, undefined, {
        sessionContextTokens: 1_000 + i * 500,
      });
    }

    // Model vừa xuất tool_call -> reset
    store.commitTurnPrompt(
      sessionKey,
      makeNormalized(),
      [],
      undefined,
      undefined,
      { sessionContextTokens: 4_500 },
      { usedTools: true },
    );

    const nextTextTurn = store.resolveTurnDirectives(sessionKey, {
      isNewConversation: false,
      normalized: makeNormalized(),
    });
    expect(nextTextTurn.includeBridgeRefresh).toBe(false);

    // Kể cả khi vượt ngưỡng, lượt TOOL_RESULT_CONTINUATION vẫn không bắn refresh
    store.commitTurnPrompt(sessionKey, makeNormalized(), [], undefined, undefined, {
      sessionContextTokens: 50_000,
    });
    const toolTurn = store.resolveTurnDirectives(sessionKey, {
      isNewConversation: false,
      normalized: makeNormalized({
        trailingToolResults: [{ callId: "c1", toolName: "exec_command", output: "ok" }],
      }),
    });
    expect(toolTurn.includeBridgeRefresh).toBe(false);
  });

  test("context tăng >= 20_000 tokens kể từ lần refresh trước -> kích hoạt Refresh Card", () => {
    const store = new WebPromptSessionStore();
    const sessionKey = "sess-context";
    store.commitTurnPrompt(sessionKey, makeNormalized(), [], undefined, undefined, {
      sessionContextTokens: 5_000,
    });
    store.commitTurnPrompt(sessionKey, makeNormalized(), [], undefined, undefined, {
      sessionContextTokens: 5_000 + BRIDGE_REFRESH_CONTEXT_GROWTH_TOKENS,
    });

    const dir = store.resolveTurnDirectives(sessionKey, {
      isNewConversation: false,
      normalized: makeNormalized(),
    });
    expect(dir.includeBridgeRefresh).toBe(true);
  });

  test("parseStrictWebResponse gắn cờ hasEnvelope chính xác và droppedEnvelope / formatError kích hoạt Refresh Card", () => {
    const withoutEnvelope = parseStrictWebResponse(
      "````markdown\nHiện tại mình chưa mở được file script.txt.\n````",
    );
    expect(withoutEnvelope.kind).toBe("final_answer");
    if (withoutEnvelope.kind === "final_answer") {
      expect(withoutEnvelope.hasEnvelope).toBe(false);
    }

    const withEnvelope = parseStrictWebResponse(
      "````markdown\n<webResponse>\nĐã kiểm tra xong.\n</webResponse>\n````",
    );
    expect(withEnvelope.kind).toBe("final_answer");
    if (withEnvelope.kind === "final_answer") {
      expect(withEnvelope.hasEnvelope).toBe(true);
    }

    const store = new WebPromptSessionStore();
    const sessionKey = "sess-signals";
    store.commitTurnPrompt(sessionKey, makeNormalized(), [], undefined, undefined, {
      sessionContextTokens: 1_000,
    }, { droppedEnvelope: true });
    expect(
      store.resolveTurnDirectives(sessionKey, {
        isNewConversation: false,
        normalized: makeNormalized(),
      }).includeBridgeRefresh,
    ).toBe(true);

    // Sau khi refresh, thử recordFormatError
    store.commitTurnPrompt(sessionKey, makeNormalized(), [], undefined, undefined, {
      sessionContextTokens: 1_500,
    }, { bridgeRefreshed: true });
    expect(
      store.resolveTurnDirectives(sessionKey, {
        isNewConversation: false,
        normalized: makeNormalized(),
      }).includeBridgeRefresh,
    ).toBe(false);

    store.recordFormatError(sessionKey);
    expect(
      store.resolveTurnDirectives(sessionKey, {
        isNewConversation: false,
        normalized: makeNormalized(),
      }).includeBridgeRefresh,
    ).toBe(true);
  });

  test("WebPromptCompiler gửi Refresh Card gọn kèm cwd, tool names, MCP namespaces và ví dụ mini khi includeBridgeRefresh=true", () => {
    const compiler = new WebPromptCompiler({ assistantName: "Gemini" });
    const normal = compiler.compile({
      normalized: makeNormalized(),
      isNewConversation: false,
      includeEnvironment: false,
      includeBridgeRefresh: false,
      includePersonalization: false,
      includeSkills: false,
    });
    expect(normal.finalPrompt).toContain(PURE_CONVERSATION_ANCHOR);
    expect(normal.finalPrompt).toContain("cầu nối cục bộ");
    expect(normal.finalPrompt).not.toContain("[NHẮC LẠI CẦU NỐI CỤC BỘ]");

    const refreshed = compiler.compile({
      normalized: makeNormalized(),
      isNewConversation: false,
      includeEnvironment: false,
      includeBridgeRefresh: true,
      includePersonalization: false,
      includeSkills: false,
    });
    expect(refreshed.finalPrompt).toContain("[NHẮC LẠI CẦU NỐI CỤC BỘ]");
    expect(refreshed.finalPrompt).toContain("/Users/huytv/Downloads/cdp");
    expect(refreshed.finalPrompt).toContain("`exec_command`");
    expect(refreshed.finalPrompt).toContain("`apply_patch`");
    expect(refreshed.finalPrompt).toContain("`mcp__daily-podcast-studio`");
    expect(refreshed.finalPrompt).toContain("`mcp__canva_canva`");
    expect(refreshed.finalPrompt).toContain('<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>');
    expect(refreshed.finalPrompt).not.toContain(PURE_CONVERSATION_ANCHOR);
    expect(refreshed.finalPrompt.length).toBeLessThan(1_100);
  });
});
