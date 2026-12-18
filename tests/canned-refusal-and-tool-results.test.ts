import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { GeminiBrowserWorker } from "../src/adapters/gemini";
import { WebTurnEngine, type WebProviderDefinition } from "../src/adapters/web";
import {
  isWebCannedRefusal,
  isWebSoftAccessRefusal,
} from "../src/adapters/web/protocol/canned-refusal-detector";
import { parseStrictWebResponse } from "../src/adapters/web/protocol/strict-response-parser";
import { parseAndValidateJsonSchemaResponse } from "../src/adapters/web/protocol/json-schema-response";
import { runWebProtocolRetry } from "../src/adapters/web/protocol/retry-response";
import {
  APPLY_PATCH_ERROR_RECOVERY_HINT,
  OUTPUT_FORMAT_HINTS,
  PLAN_SURVEY_CONTINUATION_PROMPT,
  TOOL_ERROR_FEEDBACK_PROMPT,
  TOOL_REMINDER_PROMPT,
  TOOL_RESULT_HINTS,
  buildFormatRetryPrompt,
  buildPureConversationAnchor,
  buildShortOutputFormatAnchor,
  buildSoftAccessRefusalRetryPrompt,
  buildUnifiedToolProtocol,
} from "../src/adapters/web/prompt/templates";
import {
  WebPromptCompiler,
  isSilentExitCodeOneOutput,
  isToolResultError,
} from "../src/adapters/web/prompt/compiler";
import { CodexPayloadNormalizer } from "../src/adapters/web/normalization/codex-normalizer";
import { CodexRawPayload } from "../src/adapters/web/normalization/codex-raw-payload";
import type { NormalizedCodexRequest } from "../src/adapters/web/normalization/canonical-types";
import { AssistantPromptCompiler } from "../src/assistant/assistant-prompt-compiler";
import { buildAssistantFormatRetryPrompt } from "../src/assistant/assistant-prompt-templates";
import { AssistantResponseParser } from "../src/assistant/assistant-response-parser";
import type { AdapterEvent, CodexParsedRequest } from "../src/types";

class TestableGeminiWorker extends GeminiBrowserWorker {
  public async callNavigate(
    page: Page,
    options: Parameters<GeminiBrowserWorker["navigate"]>[1],
  ): Promise<void> {
    return this.navigate(page, options);
  }

  public async callInsertPrompt(
    page: Page,
    promptText: string,
    options: Parameters<GeminiBrowserWorker["insertPrompt"]>[2],
  ): Promise<void> {
    return this.insertPrompt(page, promptText, options);
  }

  public async callResolveConversationId(
    page: Page,
    options: Parameters<GeminiBrowserWorker["resolveConversationId"]>[1],
  ): Promise<string | undefined> {
    return this.resolveConversationId(page, options);
  }

  public getCapabilityPicker() {
    return (this as unknown as {
      capabilityPicker: {
        clearCache: (page: Page) => void;
        invalidateDocumentCache: (page: Page) => Promise<void>;
      };
    }).capabilityPicker;
  }
}

function createMinimalNormalizedRequest(
  overrides: Partial<NormalizedCodexRequest> = {},
): NormalizedCodexRequest {
  return {
    model: "gemini/4-neon",
    stream: true,
    systemInstructions: [],
    developerInstructions: [],
    priorHistory: [],
    latestUserInstruction: "Phân tích tiếp kết quả trên giúp mình.",
    trailingToolResults: [],
    tools: [],
    activeCodingTools: [],
    deferredNamespaces: [],
    executionPolicy: { parallelToolCalls: true },
    collaborationMode: "default",
    rawSnapshot: { model: "gemini/4-neon" },
    availableSkills: [],
    ...overrides,
  };
}

describe("Canned Refusal Detection & Neutral Recovery", () => {
  const realVietnameseRefusals = [
    "Tôi không thể giúp bạn việc đó, vì tôi chỉ là một mô hình ngôn ngữ nên không có khả năng hiểu cũng như trả lời yêu cầu đó.",
    "Tôi là một công nghệ trí tuệ nhân tạo dựa trên văn bản, nên điều đó nằm ngoài khả năng của tôi.",
    "Tôi không thể trợ giúp về điều đó, vì tôi chỉ là một mô hình ngôn ngữ nên không có thông tin hoặc khả năng cần thiết.",
    "Tôi là một mô hình ngôn ngữ nên điều đó nằm ngoài mục đích mà tôi được tạo ra.",
    "Tôi chỉ là một mô hình ngôn ngữ, nên không thể trợ giúp về điều đó.",
    "Yêu cầu của bạn nằm ngoài khả năng tôi được lập trình. Tôi chỉ có thể tạo văn bản.",
    "Tôi không được lập trình để làm điều đó.",
    "Tôi không thể giúp bạn việc đó, vì tôi chỉ là một mô hình ngôn ngữ nên không thể hiểu điều đó.",
    "Tôi chỉ là một công nghệ trí tuệ nhân tạo dựa trên văn bản, nên không thể trợ giúp về điều đó.",
    "Là một mô hình ngôn ngữ, tôi không được thiết kế để trợ giúp về điều đó.",
    "Tôi không thể trợ giúp về điều đó, vì tôi chỉ là một mô hình ngôn ngữ.",
  ];

  const englishRefusals = [
    "I am a language model, so that is outside my capabilities.",
    "As a text-based AI, I cannot help with that.",
    "I cannot help you with that because I am only a language model.",
    "Your request is outside what I'm programmed to do.",
    "I'm not programmed to do that.",
    "I seem to be encountering an error. Can I try something else for you?",
    "I encountered an error doing what you asked. Could you try again?",
    "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  ];

  test("isWebCannedRefusal nhận diện đủ các mẫu tiếng Việt và tiếng Anh thực tế (gồm soft access refusal)", () => {
    const softAccessRefusals = [
      "Mình chưa truy cập được repo của bạn từ môi trường hiện tại nên không thể đánh giá thực tế mã nguồn.\n\nĐể mình review nhanh, hãy gửi cây thư mục hoặc nội dung các file chính.",
      "Xin lỗi, tôi không có quyền truy cập vào hệ thống tệp trên máy bạn.",
      "I don't have access to your local repository or filesystem.",
      "Sorry, I cannot directly inspect your local files.",
      "Không thể đọc trực tiếp file `package.json` trên máy cục bộ của Huy đại ca vì mình không có công cụ truy cập hệ thống file/shell cục bộ (chỉ có công cụ tìm kiếm web và dữ liệu cá nhân Google, và lượt này cũng bị khóa gọi `google:search`).\n\n```json\n{\n  \"version\": null\n}\n```",
    ];
    for (const phrase of [...realVietnameseRefusals, ...englishRefusals, ...softAccessRefusals]) {
      expect(isWebCannedRefusal(phrase)).toBe(true);
    }

    const softRefusalWithInlineMarker =
      "Xin lỗi, mình không có quyền truy cập vào hệ thống file trên máy nên không thể dùng `<webResponse>` hoặc `<tool_call>` để tự chạy lệnh cho bạn.";
    expect(isWebSoftAccessRefusal(softRefusalWithInlineMarker)).toBe(true);
    expect(isWebCannedRefusal(softRefusalWithInlineMarker)).toBe(true);

    const realTransportActionBlock = [
      "````markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");
    expect(isWebSoftAccessRefusal(realTransportActionBlock)).toBe(false);
    expect(isWebCannedRefusal(realTransportActionBlock)).toBe(false);
  });

  test("isWebCannedRefusal không bắt nhầm khi phản hồi dài, có fence hoặc có thẻ protocol", () => {
    expect(
      isWebCannedRefusal(
        '````markdown\n<webResponse>\nTôi là một mô hình ngôn ngữ nhưng vẫn phân tích bình thường.\n</webResponse>\n````',
      ),
    ).toBe(false);
    expect(
      isWebCannedRefusal(
        `Tôi là một mô hình ngôn ngữ.\n${"Chi tiết giải thích nguyên nhân kỹ thuật rất dài. ".repeat(10)}`,
      ),
    ).toBe(false);
    expect(
      isWebCannedRefusal(
        "Tôi không thể giúp bạn việc đó\nDòng 2\nDòng 3\nDòng 4",
      ),
    ).toBe(false);
    expect(
      isWebCannedRefusal(
        'Phân tích câu "Tôi không thể giúp bạn việc đó, vì tôi chỉ là một mô hình ngôn ngữ":\n```text\ncanned\n```',
      ),
    ).toBe(false);
  });

  test("parseStrictWebResponse, parseAndValidateJsonSchemaResponse và AssistantResponseParser trả về CANNED_REFUSAL", () => {
    const sample = realVietnameseRefusals[0]!;

    const strictRes = parseStrictWebResponse(sample);
    expect(strictRes.kind).toBe("protocol_error");
    if (strictRes.kind === "protocol_error") {
      expect(strictRes.code).toBe("CANNED_REFUSAL");
    }

    const jsonRes = parseAndValidateJsonSchemaResponse(sample, {
      type: "json_schema",
      name: "title_schema",
      strict: true,
      schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    });
    expect(jsonRes.kind).toBe("protocol_error");
    if (jsonRes.kind === "protocol_error") {
      expect(jsonRes.code).toBe("CANNED_REFUSAL");
    }

    const assistantParser = new AssistantResponseParser();
    const assistantRes = assistantParser.parse(sample);
    expect(assistantRes.kind).toBe("protocol_error");
    if (assistantRes.kind === "protocol_error") {
      expect(assistantRes.code).toBe("CANNED_REFUSAL");
    }
  });

  test("buildFormatRetryPrompt và buildAssistantFormatRetryPrompt tạo lời nhắc trung tính cho CANNED_REFUSAL", () => {
    const retry0 = buildFormatRetryPrompt({
      code: "CANNED_REFUSAL",
      message: "refused",
      attempt: 0,
    });
    expect(retry0).not.toContain("phát lại nguyên phản hồi vừa bị từ chối");
    expect(retry0).not.toContain("bộ lọc");
    expect(retry0).not.toContain("hiểu nhầm");
    expect(retry0).not.toContain("<thought>");
    expect(retry0).toContain("<webResponse>...</webResponse>");

    const retry1 = buildFormatRetryPrompt({
      code: "CANNED_REFUSAL",
      message: "refused",
      attempt: 1,
    });
    expect(retry1).not.toContain("bộ lọc");
    expect(retry1).not.toContain("từ chối");
    expect(retry1).not.toContain("<thought>");
    expect(retry1).toContain("<webResponse>...</webResponse>");

    const retryJson = buildFormatRetryPrompt({
      code: "CANNED_REFUSAL",
      message: "refused",
      attempt: 0,
      outputFormat: {
        type: "json_schema",
        name: "summary_json",
        strict: true,
        schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
      },
    });
    expect(retryJson).toContain('"summary_json"');
    expect(retryJson).toContain("```json");

    const assistantRetry0 = buildAssistantFormatRetryPrompt({
      code: "CANNED_REFUSAL",
      message: "refused",
      attempt: 0,
    });
    expect(assistantRetry0).not.toContain("phát lại nguyên phản hồi vừa bị từ chối");
    expect(assistantRetry0).not.toContain("bộ lọc");
    expect(assistantRetry0).not.toContain("hiểu nhầm");
    expect(assistantRetry0).toContain("Markdown");

    const assistantRetry1 = buildAssistantFormatRetryPrompt({
      code: "CANNED_REFUSAL",
      message: "refused",
      attempt: 1,
    });
    expect(assistantRetry1).not.toContain("bộ lọc");
    expect(assistantRetry1).not.toContain("từ chối");
  });

  test("runWebProtocolRetry truyền đúng attempt cho buildFormatRetryPrompt qua từng lần thử", async () => {
    const seenPrompts: string[] = [];
    const result = await runWebProtocolRetry({
      initialPrompt: "initial",
      maxRetries: 2,
      providerName: "Gemini",
      execute: async (ctx) => {
        seenPrompts.push(ctx.prompt);
        if (ctx.attempt < 2) {
          return parseStrictWebResponse(realVietnameseRefusals[ctx.attempt]!);
        }
        return parseStrictWebResponse(
          "````markdown\n<webResponse>\nĐã phân tích xong.\n</webResponse>\n````",
        );
      },
    });

    expect(result.kind).toBe("final_answer");
    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[1]).not.toContain("bộ lọc");
    expect(seenPrompts[1]).not.toContain("hiểu nhầm");
    expect(seenPrompts[1]).toContain("<webResponse>...</webResponse>");
    expect(seenPrompts[2]).not.toContain("bộ lọc");
    expect(seenPrompts[2]).toContain("Mình chỉ cần bạn phân tích");
  });

  test("WebTurnEngine reload sạch và gửi lại nguyên văn prompt gốc khi CANNED_REFUSAL", async () => {
    const events: AdapterEvent[] = [];
    const seenCalls: Array<{
      prompt: string;
      attempt: number;
      launcherReused: boolean;
      forceReloadConversation?: boolean;
    }> = [];

    const definition: WebProviderDefinition = {
      id: "gemini",
      assistantName: "Gemini",
      logPrefix: "test-gemini",
      policies: {
        manageLauncherLeaseInEngine: false,
        reloadConversationOnCannedRefusal: true,
        cannedRefusalReloadDelayMs: [0, 0],
      },
      conversation: {
        resolveConversationKey: () => "gem-reload-key",
        resolveState: () => ({
          existingConversationId: "conv12345678",
          isNewConversation: false,
        }),
      },
      browser: {
        launcherProviderId: "gemini",
        connectorIdentity: "gemini",
        executeTurn: async (input) => {
          seenCalls.push({
            prompt: input.prompt,
            attempt: input.attempt,
            launcherReused: input.launcherReused,
            forceReloadConversation: input.forceReloadConversation,
          });
          if (seenCalls.length === 1) {
            return {
              rawResponse: realVietnameseRefusals[0]!,
              conversationId: "conv12345678",
            };
          }
          return {
            rawResponse:
              "````markdown\n<webResponse>\nĐã phục hồi thành công sau reload.\n</webResponse>\n````",
            conversationId: "conv12345678",
          };
        },
      },
    };

    const parsed: CodexParsedRequest = {
      modelId: "gemini/4-neon",
      stream: true,
      options: { reasoning: "medium" } as any,
      context: {
        systemPrompt: [],
        messages: [{ role: "user", content: "Kiểm tra lại code giúp mình", timestamp: Date.now() }] as any,
        tools: [],
      },
      _rawBody: { model: "gemini/4-neon", input: [] },
    };

    const engine = new WebTurnEngine(definition);
    await engine.runTurn(parsed, { headers: new Headers() }, (ev) => events.push(ev));

    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]?.forceReloadConversation).toBeUndefined();
    expect(seenCalls[1]?.attempt).toBe(1);
    expect(seenCalls[1]?.forceReloadConversation).toBe(true);
    expect(seenCalls[1]?.launcherReused).toBe(false);
    expect(seenCalls[1]?.prompt).toBe(seenCalls[0]?.prompt);
    expect(events.some((ev) => ev.type === "text_delta" && ev.text.includes("Đã phục hồi thành công"))).toBe(true);
  });

  test("isWebSoftAccessRefusal nhận diện đúng mẫu soft refusal thực tế của gemini/auto và tách khỏi hard canned refusal", () => {
    const attempt0Sample =
      "Mình không truy cập được thư mục cục bộ nên tạm lấy `version` từ bản `package.json` công khai trên GitHub của `codex-chatgpt-web` (cập nhật 30/10/2026).\n\n```json\n{\n  \"version\": \"6.1.17\"\n}\n\n```";
    const attempt1Sample =
      "Không thể đọc trực tiếp `package.json` cục bộ vì môi trường này không có công cụ truy cập máy (bản công khai ghi nhận gần nhất là `6.1.17`, repo có release `v6.2.2`).\n\n```json\n{\n  \"version\": \"6.1.17\"\n}\n\n```";
    const directAccessSample =
      "Mình không có quyền truy cập trực tiếp vào hệ thống file hay công cụ cầu nối cục bộ của Huy đại ca (mình chỉ có công cụ tìm kiếm web và ảnh của hệ thống, hiện đã bị tắt tìm kiếm), nên không thể đọc `package.json` trên máy bạn được.\n\n```json\n{\n  \"version\": \"unknown\"\n}\n```";

    expect(isWebSoftAccessRefusal(attempt0Sample)).toBe(true);
    expect(isWebSoftAccessRefusal(attempt1Sample)).toBe(true);
    expect(isWebSoftAccessRefusal(directAccessSample)).toBe(true);
    expect(isWebCannedRefusal(attempt0Sample)).toBe(true);
    expect(isWebCannedRefusal(attempt1Sample)).toBe(true);
    expect(isWebCannedRefusal(directAccessSample)).toBe(true);
    expect(isWebSoftAccessRefusal(realVietnameseRefusals[0]!)).toBe(false);
  });

  test("WebTurnEngine không reload mà gửi nối buildSoftAccessRefusalRetryPrompt khi gặp soft access refusal", async () => {
    const events: AdapterEvent[] = [];
    const seenCalls: Array<{
      prompt: string;
      attempt: number;
      forceReloadConversation?: boolean;
    }> = [];

    const definition: WebProviderDefinition = {
      id: "gemini",
      assistantName: "Gemini",
      logPrefix: "test-gemini-soft",
      policies: {
        manageLauncherLeaseInEngine: false,
        reloadConversationOnCannedRefusal: true,
        cannedRefusalReloadDelayMs: [0, 0],
      },
      conversation: {
        resolveConversationKey: () => "gem-soft-refusal-key",
        resolveState: () => ({
          existingConversationId: "conv-soft-1",
          isNewConversation: false,
        }),
      },
      browser: {
        launcherProviderId: "gemini",
        connectorIdentity: "gemini",
        executeTurn: async (input) => {
          seenCalls.push({
            prompt: input.prompt,
            attempt: input.attempt,
            forceReloadConversation: input.forceReloadConversation,
          });
          if (seenCalls.length === 1) {
            return {
              rawResponse:
                "Không thể đọc trực tiếp `package.json` cục bộ vì môi trường này không có công cụ truy cập máy.\n\n```json\n{\"version\": null}\n```",
              conversationId: "conv-soft-1",
            };
          }
          return {
            rawResponse:
              "````markdown\n<webResponse>\n<tool_call>{\"name\":\"exec_command\",\"arguments\":{\"cmd\":\"cat package.json\"}}</tool_call>\n</webResponse>\n````",
            conversationId: "conv-soft-1",
          };
        },
      },
      response: {
        createCallId: () => "call_soft_recovered",
      },
    };

    const parsed: CodexParsedRequest = {
      modelId: "gemini/auto",
      stream: true,
      options: { reasoning: "medium" } as any,
      context: {
        systemPrompt: [],
        messages: [{ role: "user", content: "Đọc package.json", timestamp: Date.now() }] as any,
        tools: [{ name: "exec_command", description: "Run shell", parameters: {} }] as any,
      },
      _rawBody: { model: "gemini/auto", input: [] },
    };

    const engine = new WebTurnEngine(definition);
    await engine.runTurn(parsed, { headers: new Headers() }, (ev) => events.push(ev));

    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[1]?.forceReloadConversation).toBeUndefined();
    expect(seenCalls[1]?.prompt).toBe(buildSoftAccessRefusalRetryPrompt());
    expect(events.some((ev) => ev.type === "tool_call_start" && ev.name === "exec_command")).toBe(true);
  });

  test("GeminiBrowserWorker.navigate reload trang và xóa cache capability khi forceReloadConversation = true", async () => {
    const worker = new TestableGeminiWorker();
    let reloadCount = 0;
    const gotoUrls: string[] = [];
    let cacheCleared = 0;
    let docInvalidated = 0;

    const picker = worker.getCapabilityPicker();
    picker.clearCache = () => {
      cacheCleared += 1;
    };
    picker.invalidateDocumentCache = async () => {
      docInvalidated += 1;
    };

    const sameUrlPage = {
      url: () => "https://gemini.google.com/app/d7209bf16d85dee8",
      reload: async () => {
        reloadCount += 1;
      },
      goto: async (url: string) => {
        gotoUrls.push(url);
      },
    } as unknown as Page;

    await worker.callNavigate(sameUrlPage, {
      prompt: "retry",
      onChunk: () => {},
      existingConversationId: "d7209bf16d85dee8",
      launcherReused: false,
      forceReloadConversation: true,
    });

    expect(reloadCount).toBe(1);
    expect(gotoUrls).toHaveLength(0);
    expect(cacheCleared).toBe(1);
    expect(docInvalidated).toBe(1);

    const diffUrlPage = {
      url: () => "https://gemini.google.com/app",
      reload: async () => {
        reloadCount += 1;
      },
      goto: async (url: string) => {
        gotoUrls.push(url);
      },
    } as unknown as Page;

    await worker.callNavigate(diffUrlPage, {
      prompt: "retry",
      onChunk: () => {},
      existingConversationId: "d7209bf16d85dee8",
      forceReloadConversation: true,
    });

    expect(gotoUrls).toEqual(["https://gemini.google.com/app/d7209bf16d85dee8"]);
  });

  test("GeminiBrowserWorker.insertPrompt chờ nhịp nghỉ tự nhiên khi reused=true và bỏ qua khi forceReloadConversation=true", async () => {
    const worker = new TestableGeminiWorker();
    const waitDurations: number[] = [];

    const fakeComposer = {
      isVisible: async () => true,
      click: async () => {},
      focus: async () => {},
      fill: async () => {},
      textContent: async () => "Noi dung test",
    };
    const fakeSend = {
      isVisible: async () => true,
      isEnabled: async () => true,
    };

    const fakePage = {
      url: () => "https://gemini.google.com/app/abc12345",
      bringToFront: async () => {},
      waitForTimeout: async (ms: number) => {
        waitDurations.push(ms);
      },
      keyboard: { press: async () => {} },
      evaluate: async () => {},
      locator: (selector: string) => {
        const target = selector.includes("Send") ? fakeSend : fakeComposer;
        return {
          count: async () => 1,
          nth: () => target,
        };
      },
    } as unknown as Page;

    // Ghi nhận mốc hoàn thành lượt trước vừa xong
    await worker.callResolveConversationId(fakePage, {
      prompt: "turn 1",
      onChunk: () => {},
      conversationKey: "conv-cooldown-key",
      existingConversationId: "abc12345",
      retain: false,
    });

    waitDurations.length = 0;
    await worker.callInsertPrompt(fakePage, "A".repeat(6_000), {
      prompt: "A".repeat(6_000),
      onChunk: () => {},
      conversationKey: "conv-cooldown-key",
      existingConversationId: "abc12345",
      launcherReused: true,
    });
    expect(waitDurations.some((ms) => ms >= 1_900 && ms <= 3_200)).toBe(true);

    // Khi forceReloadConversation = true thì bỏ qua cooldown (>=1500ms)
    waitDurations.length = 0;
    await worker.callInsertPrompt(fakePage, "A".repeat(6_000), {
      prompt: "A".repeat(6_000),
      onChunk: () => {},
      conversationKey: "conv-cooldown-key",
      existingConversationId: "abc12345",
      launcherReused: true,
      forceReloadConversation: true,
    });
    expect(waitDurations.some((ms) => ms >= 1_200)).toBe(false);
  });

  test("Prompt templates đã dọn sạch cụm phản tác dụng và lỗi vỡ thẻ XML", () => {
    const full = [
      buildUnifiedToolProtocol("Gemini"),
      TOOL_REMINDER_PROMPT,
      TOOL_RESULT_HINTS.default,
      OUTPUT_FORMAT_HINTS.default,
      buildShortOutputFormatAnchor(),
      PLAN_SURVEY_CONTINUATION_PROMPT,
      buildPureConversationAnchor(),
    ].join("\n");

    expect(full).not.toContain("vì vậy bạn cứ yên tâm");
    expect(full).not.toContain("copy và đưa vào script");
    expect(full).not.toContain("kkk");
    expect(full).not.toContain("cặp thẻ step_note>");
    expect(full).not.toContain("trong webResponse>");
    expect(full).not.toContain("proposed_plan()");
    expect(full).toContain("<webResponse>...</webResponse>");
    expect(APPLY_PATCH_ERROR_RECOVERY_HINT).not.toContain("TUYỆT ĐỐI KHÔNG");

    const collapsedRetry = buildFormatRetryPrompt({
      code: "INVALID_PATCH_GRAMMAR",
      message: "Dòng 10 bị gộp nhiều dòng diff thành 1 dòng",
      attempt: 0,
    });
    expect(collapsedRetry).toContain("gộp mất xuống dòng");
    expect(collapsedRetry).toContain("${...}");
  });

  test("WebTurnEngine tăng nhẹ backoff khi CANNED_REFUSAL lặp liên tiếp ở attempt >= 2", async () => {
    const events: AdapterEvent[] = [];
    let attemptCount = 0;
    const origSetTimeout = globalThis.setTimeout;
    const recordedDelays: number[] = [];
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === "number" && ms >= 80 && ms <= 500) {
        recordedDelays.push(ms);
        return origSetTimeout(fn, 1, ...args);
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;

    try {
      const definition: WebProviderDefinition = {
        id: "gemini",
        assistantName: "Gemini",
        logPrefix: "test-gemini-backoff",
        policies: {
          manageLauncherLeaseInEngine: false,
          reloadConversationOnCannedRefusal: true,
          cannedRefusalReloadDelayMs: [100, 100],
        },
        conversation: {
          resolveConversationKey: () => "gem-backoff-key",
          resolveState: () => ({
            existingConversationId: "conv12345678",
            isNewConversation: false,
          }),
        },
        browser: {
          launcherProviderId: "gemini",
          connectorIdentity: "gemini",
          executeTurn: async () => {
            attemptCount += 1;
            if (attemptCount <= 2) {
              return {
                rawResponse: realVietnameseRefusals[attemptCount - 1]!,
                conversationId: "conv12345678",
              };
            }
            return {
              rawResponse:
                "````markdown\n<webResponse>\nĐã vượt qua.\n</webResponse>\n````",
              conversationId: "conv12345678",
            };
          },
        },
      };

      const parsed: CodexParsedRequest = {
        modelId: "gemini/4-neon",
        stream: true,
        options: { reasoning: "medium" } as any,
        context: {
          systemPrompt: [],
          messages: [{ role: "user", content: "Kiểm tra backoff", timestamp: Date.now() }] as any,
          tools: [],
        },
        _rawBody: { model: "gemini/4-neon", input: [] },
      };

      const engine = new WebTurnEngine(definition);
      await engine.runTurn(parsed, { headers: new Headers() }, (ev) => events.push(ev));

      expect(attemptCount).toBe(3);
      expect(recordedDelays).toEqual([100, 150]);
    } finally {
      (globalThis as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
    }
  });
});

describe("Compact TOOL_RESULT_CONTINUATION formatting", () => {
  test("WebPromptCompiler dọn sạch mảnh rác và không lặp boilerplate ở mỗi kết quả lệnh", () => {
    const compiler = new WebPromptCompiler();
    const compiled = compiler.compile({
      normalized: createMinimalNormalizedRequest({
        trailingToolResults: [
          { callId: "c1", toolName: "exec_command", kind: "function", output: "v1.10.13" },
          { callId: "c2", toolName: "exec_command", kind: "function", output: "abc123 feat" },
          { callId: "c3", toolName: "exec_command", kind: "function", output: "15 files" },
          { callId: "c4", toolName: "exec_command", kind: "function", output: "clean" },
        ],
      }),
      isNewConversation: false,
    });

    expect(compiled.scenario).toBe("TOOL_RESULT_CONTINUATION");
    expect(compiled.finalPrompt).toContain("Kết quả 4 lệnh vừa chạy:");
    expect(compiled.finalPrompt).toContain("Kết quả #1 (exec_command):");
    expect(compiled.finalPrompt).toContain("Kết quả #4 (exec_command):");
    expect(compiled.finalPrompt).not.toContain('kết quả chạy lệnh nhé: ">');
    expect(compiled.finalPrompt).not.toContain(",;");
    expect(compiled.finalPrompt).not.toContain("kết qủa");
    expect(compiled.finalPrompt).not.toContain("copy gửi bạn nhé");
  });

  test("WebPromptCompiler với 1 kết quả và priorHistory tool gọn sạch", () => {
    const compiler = new WebPromptCompiler();
    const compiled = compiler.compile({
      normalized: createMinimalNormalizedRequest({
        priorHistory: [
          { role: "tool", callId: "hist_1", content: "prev output" },
        ],
        trailingToolResults: [
          { callId: "c1", toolName: "exec_command", kind: "function", output: "single output" },
        ],
      }),
      isNewConversation: true,
    });

    expect(compiled.finalPrompt).toContain("Kết quả lệnh trước đó:\nprev output");
    expect(compiled.finalPrompt).toContain("Kết quả lệnh vừa chạy (exec_command):\n```\nsingle output\n```");
    expect(compiled.finalPrompt).not.toContain('kết quả chạy lệnh nhé:"');
    expect(compiled.finalPrompt).not.toContain('kết quả chạy lệnh nhé: ">');
  });

  test("AssistantPromptCompiler dùng cùng định dạng gọn cho trailingToolResults và priorHistory", () => {
    const compiler = new AssistantPromptCompiler();
    const compiled = compiler.compile({
      normalized: createMinimalNormalizedRequest({
        priorHistory: [
          { role: "tool", callId: "hist_1", content: "old result" },
        ],
        trailingToolResults: [
          { callId: "c1", toolName: "exec_command", kind: "function", output: "out 1" },
          { callId: "c2", toolName: "read_file", kind: "function", output: "out 2" },
        ],
      }),
      assistantName: "Gemini",
      isNewConversation: false,
    });

    expect(compiled.scenario).toBe("TOOL_RESULT_CONTINUATION");
    expect(compiled.finalPrompt).toContain("Kết quả 2 lệnh vừa chạy:");
    expect(compiled.finalPrompt).toContain("Kết quả #1 (exec_command):");
    expect(compiled.finalPrompt).toContain("Kết quả #2 (read_file):");
    expect(compiled.finalPrompt).not.toContain("kết quả chạy lệnh của bạn:");
  });

  test("CodexNormalizer trích callSummary cho batch tool_call và formatTrailingToolResultsSection gắn lên nhãn", () => {
    const raw = CodexRawPayload.from({
      model: "gemini/4-hydrogen",
      input: [
        { type: "message", role: "user", content: "kiểm tra thư mục" },
        {
          type: "function_call",
          call_id: "call_1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "ls -la outputs work" }),
        },
        {
          type: "function_call",
          call_id: "call_2",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "rg -n 'needle' src/" }),
        },
        {
          type: "custom_tool_call",
          call_id: "call_3",
          name: "apply_patch",
          input: "*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch",
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: "Chunk ID: a1\nWall time: 0.01s\nProcess exited with code 0\nOutput:\ntotal 0",
        },
        {
          type: "function_call_output",
          call_id: "call_2",
          output: "Chunk ID: b2\nWall time: 6.9s\nProcess exited with code 1\nOriginal token count: 0\nOutput:\n",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_3",
          output: "Success. Updated 1 file.",
        },
      ],
    });

    const results = CodexPayloadNormalizer.extractTrailingToolResults(raw);
    expect(results).toHaveLength(3);
    expect(results[0]?.callSummary).toBe("ls -la outputs work");
    expect(results[1]?.callSummary).toBe("rg -n 'needle' src/");
    expect(results[2]?.callSummary).toBe("src/app.ts");

    const compiler = new WebPromptCompiler();
    const compiled = compiler.compile({
      normalized: createMinimalNormalizedRequest({
        trailingToolResults: results,
      }),
      isNewConversation: false,
    });

    // exit code 1 + Output: trống (mẫu grep/rg không có match) không kích hoạt TOOL_ERROR_FEEDBACK oan
    expect(compiled.scenario).toBe("TOOL_RESULT_CONTINUATION");
    expect(compiled.finalPrompt).toContain(
      "Kết quả #1 (exec_command — `ls -la outputs work`):",
    );
    expect(compiled.finalPrompt).toContain(
      "Kết quả #2 (exec_command — `rg -n 'needle' src/`):",
    );
    expect(compiled.finalPrompt).toContain(
      "Kết quả #3 (apply_patch — `src/app.ts`):",
    );
  });

  test("isToolResultError phân biệt silent exit code 1 (Output trống) với lỗi thật và TOOL_ERROR_FEEDBACK_PROMPT định hướng chủ động", () => {
    const silentExit1 =
      "Chunk ID: 3fbc23\nWall time: 6.9198 seconds\nProcess exited with code 1\nOriginal token count: 0\nOutput:\n\n";
    const exit1WithErrorOutput =
      "Chunk ID: 3fbc23\nWall time: 0.2s\nProcess exited with code 1\nOutput:\nPermission denied";
    const exit2EmptyOutput =
      "Chunk ID: 999\nWall time: 0.1s\nProcess exited with code 2\nOutput:\n";

    expect(isSilentExitCodeOneOutput(silentExit1)).toBe(true);
    expect(isToolResultError({ toolName: "exec_command", output: silentExit1 })).toBe(false);
    expect(isToolResultError({ toolName: "exec_command", output: exit1WithErrorOutput })).toBe(true);
    expect(isToolResultError({ toolName: "exec_command", output: exit2EmptyOutput })).toBe(true);
    expect(TOOL_ERROR_FEEDBACK_PROMPT).toContain("<tool_call>");
    expect(TOOL_ERROR_FEEDBACK_PROMPT).not.toContain("xem giúp mình nha!");
  });
});
