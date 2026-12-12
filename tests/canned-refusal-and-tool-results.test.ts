import { describe, expect, test } from "bun:test";
import { isWebCannedRefusal } from "../src/adapters/web/protocol/canned-refusal-detector";
import { parseStrictWebResponse } from "../src/adapters/web/protocol/strict-response-parser";
import { parseAndValidateJsonSchemaResponse } from "../src/adapters/web/protocol/json-schema-response";
import { runWebProtocolRetry } from "../src/adapters/web/protocol/retry-response";
import { buildFormatRetryPrompt } from "../src/adapters/web/prompt/templates";
import { WebPromptCompiler } from "../src/adapters/web/prompt/compiler";
import type { NormalizedCodexRequest } from "../src/adapters/web/normalization/canonical-types";
import { AssistantPromptCompiler } from "../src/assistant/assistant-prompt-compiler";
import { buildAssistantFormatRetryPrompt } from "../src/assistant/assistant-prompt-templates";
import { AssistantResponseParser } from "../src/assistant/assistant-response-parser";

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

  test("isWebCannedRefusal nhận diện đủ các mẫu tiếng Việt và tiếng Anh thực tế", () => {
    for (const phrase of [...realVietnameseRefusals, ...englishRefusals]) {
      expect(isWebCannedRefusal(phrase)).toBe(true);
    }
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
    expect(retry0).not.toContain("<thought>");
    expect(retry0).toContain("webResponse");

    const retry1 = buildFormatRetryPrompt({
      code: "CANNED_REFUSAL",
      message: "refused",
      attempt: 1,
    });
    expect(retry1).not.toContain("bộ lọc");
    expect(retry1).not.toContain("từ chối");
    expect(retry1).not.toContain("<thought>");
    expect(retry1).toContain("webResponse");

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
    expect(seenPrompts[1]).toContain("bộ lọc tự động vừa hiểu nhầm");
    expect(seenPrompts[2]).not.toContain("bộ lọc");
    expect(seenPrompts[2]).toContain("Mình chỉ cần bạn phân tích");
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
    expect(compiled.finalPrompt).not.toContain('">');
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
});
