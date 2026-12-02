import { describe, expect, test } from "bun:test";
import {
  buildDuckAiConversationUrl,
  createDuckAiAdapter,
  DUCK_AI_HOME_URL,
  DUCK_AI_MAX_PROMPT_CHARS,
  DuckAiAdapter,
  duckAiConversationKey,
  isDuckAiOriginUrl,
  normalizeCopiedDuckAiSnippet,
  normalizeDuckAiConversationId,
  parseDuckAiConversationId,
  selectPreferredDuckAiResponse,
} from "../src/adapters/duck-ai";
import type { WebProviderDefinition } from "../src/adapters/web/definition";
import { WebTurnEngine } from "../src/adapters/web/engine";
import type { CodexParsedRequest } from "../src/types";

function makeParsedRequest(
  overrides: Partial<CodexParsedRequest> = {},
): CodexParsedRequest {
  return {
    modelId: "duck-ai",
    stream: true,
    options: { reasoning: "low" },
    context: {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Hello Duck.ai" }],
          timestamp: 1_700_000_000_000,
        },
      ],
      tools: [],
    },
    ...overrides,
  };
}

function getDefinition(adapter: DuckAiAdapter): WebProviderDefinition {
  const engine = (adapter as unknown as { engine: WebTurnEngine }).engine;
  return (engine as unknown as { definition: WebProviderDefinition }).definition;
}

describe("DuckAiAdapter contract, URL helpers & response selection", () => {
  test("parse, normalize và build Duck.ai conversation URL dạng ?chatID={uuid}", () => {
    const sampleId = "b8a9eafb-a89c-4ad2-b617-2637dfbb244c";
    expect(normalizeDuckAiConversationId(sampleId)).toBe(sampleId);
    expect(normalizeDuckAiConversationId("abc")).toBeUndefined();
    expect(
      parseDuckAiConversationId(`https://duck.ai/?chatID=${sampleId}`),
    ).toBe(sampleId);
    expect(
      parseDuckAiConversationId(`https://www.duck.ai/?chatID=${sampleId}`),
    ).toBe(sampleId);
    expect(
      parseDuckAiConversationId(`https://evil.example.com/?chatID=${sampleId}`),
    ).toBeUndefined();
    expect(buildDuckAiConversationUrl(sampleId)).toBe(
      `https://duck.ai/?chatID=${sampleId}`,
    );
    expect(isDuckAiOriginUrl("https://duck.ai/")).toBe(true);
    expect(isDuckAiOriginUrl("https://evil.example.com/")).toBe(false);
  });

  test("duckAiConversationKey tạo SHA-256 hex ổn định theo threadId và giữ nguyên khi đổi model/reasoning cùng provider", () => {
    const keyA = duckAiConversationKey(
      makeParsedRequest({ modelId: "duck-ai/gpt-6-luna", options: { reasoning: "low" } }),
      "thread_duck_123",
    );
    const keyB = duckAiConversationKey(
      makeParsedRequest({ modelId: "duck-ai/gemma-4-31b", options: { reasoning: "high" } }),
      "thread_duck_123",
    );
    const keyOtherThread = duckAiConversationKey(
      makeParsedRequest({ modelId: "duck-ai/gpt-6-luna", options: { reasoning: "low" } }),
      "thread_duck_456",
    );

    expect(keyA).toMatch(/^[a-f0-9]{64}$/);
    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(keyOtherThread);
    expect(keyA).not.toContain("thread_duck_123");
  });

  test("WebProviderDefinition của DuckAiAdapter cấu hình đúng homeUrl, conversation binding & ephemeral json_schema", () => {
    const adapter = createDuckAiAdapter() as DuckAiAdapter;
    const def = getDefinition(adapter);

    expect(def.id).toBe("duck-ai");
    expect(def.policies?.maxPromptChars).toBe(DUCK_AI_MAX_PROMPT_CHARS);
    expect(DUCK_AI_MAX_PROMPT_CHARS).toBe(15_500);
    expect(def.browser.launcherProviderId).toBe("duck-ai");
    expect(def.browser.connectorIdentity).toBe("duck-ai");
    expect(
      def.browser.resolveInitialUrl?.({
        modelId: "duck-ai",
        existingConversationId: undefined,
      }),
    ).toBe(DUCK_AI_HOME_URL);
    expect(
      def.browser.resolveInitialUrl?.({
        modelId: "duck-ai",
        existingConversationId: "b8a9eafb-a89c-4ad2-b617-2637dfbb244c",
      }),
    ).toBe("https://duck.ai/?chatID=b8a9eafb-a89c-4ad2-b617-2637dfbb244c");

    const state = def.conversation.resolveState?.({
      parsed: makeParsedRequest(),
      incoming: { headers: new Headers() },
      leaseConversationId: undefined,
      launcherReused: false,
      hasPriorAssistantReply: true,
    });
    expect(state).toEqual({
      existingConversationId: undefined,
      isNewConversation: true,
    });

    const structuredParsed = makeParsedRequest({
      options: {
        reasoning: "low",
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
      activeConversationId: "b8a9eafb-a89c-4ad2-b617-2637dfbb244c",
      parsed: structuredParsed,
      hasPriorAssistantReply: false,
      hasToolResults: false,
    });
    expect(endBinding).toEqual({
      connectorBound: false,
      retain: false,
    });
  });

  test("normalizeCopiedDuckAiSnippet & selectPreferredDuckAiResponse chuẩn hóa <webResponse> và fallback sang DOM nếu clipboard thiếu", () => {
    expect(
      normalizeCopiedDuckAiSnippet("markdown\n<webResponse><final_answer>ok</final_answer></webResponse>"),
    ).toBe("````markdown\n<webResponse><final_answer>ok</final_answer></webResponse>\n````");

    // Payload thực tế từ bản ghi rp_63a4e20b khi header Streamdown dính vào DOM fallback
    expect(
      normalizeCopiedDuckAiSnippet(
        "markdown\n\n```\n<webResponse>Xin chào! Bạn cần mình giúp gì?</webResponse>\n```",
      ),
    ).toBe(
      "````markdown\n<webResponse>Xin chào! Bạn cần mình giúp gì?</webResponse>\n````",
    );

    expect(
      normalizeCopiedDuckAiSnippet(
        "xml\n\n```xml\n<webResponse>\n<tool_call>\n{\"name\":\"exec_command\",\"arguments\":{\"cmd\":\"ls\"}}\n</tool_call>\n</webResponse>\n```",
      ),
    ).toBe(
      "````markdown\n<webResponse>\n<tool_call>\n{\"name\":\"exec_command\",\"arguments\":{\"cmd\":\"ls\"}}\n</tool_call>\n</webResponse>\n````",
    );

    // Không tự ý xóa lời dẫn tự nhiên ngoài envelope
    const naturalProsePrefix =
      "Chào bạn!\n\n```\n<webResponse>Xin chào!</webResponse>\n```";
    expect(normalizeCopiedDuckAiSnippet(naturalProsePrefix)).toBe(
      naturalProsePrefix,
    );

    const preferred = selectPreferredDuckAiResponse(
      "<webResponse><final_answer>partial",
      "<webResponse><final_answer>complete</final_answer></webResponse>",
    );
    expect(preferred).toEqual({
      rawResponse:
        "````markdown\n<webResponse><final_answer>complete</final_answer></webResponse>\n````",
      source: "dom",
    });
  });
});
