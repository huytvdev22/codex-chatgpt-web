import { describe, expect, test } from "bun:test";
import type { ManagedTurnRequest, ManagedTurnResult } from "../src/adapters/base";
import {
  DuckAiAdapter,
  DuckAiBrowserWorker,
  DuckAiCompactionHandler,
  type DuckAiBrowserRunOptions,
} from "../src/adapters/duck-ai";
import type { WebProviderDefinition } from "../src/adapters/web/definition";
import { WebTurnEngine } from "../src/adapters/web/engine";
import {
  CodexPayloadNormalizer,
  CodexRawPayload,
} from "../src/adapters/web/normalization";
import { encodeCompactionSummary } from "../src/responses/compaction";
import { parseRequest } from "../src/responses/parser";
import type { AdapterEvent, CodexParsedRequest } from "../src/types";

function getDefinition(adapter: DuckAiAdapter): WebProviderDefinition {
  const engine = (adapter as unknown as { engine: WebTurnEngine }).engine;
  return (engine as unknown as { definition: WebProviderDefinition }).definition;
}

function makeParsedFromRaw(
  rawBody: Record<string, unknown>,
  overrides: Partial<CodexParsedRequest> = {},
): CodexParsedRequest {
  const parsed = parseRequest(rawBody);
  return {
    ...parsed,
    modelId: "duck-ai/gpt-6-luna",
    ...overrides,
  };
}

describe("DuckAiCompactionHandler & DuckAiAdapter compaction isolation", () => {
  test("auto mid-turn compaction trả checkpoint cục bộ chứa kết quả tool và không gọi browser/web worker", async () => {
    const rawBody = {
      model: "duck-ai/gpt-6-luna",
      stream: true,
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({
          thread_id: "thread_auto_1",
          turn_id: "turn_008",
          request_kind: "compaction",
          compaction: { trigger: "auto", reason: "context_limit" },
        }),
      },
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Tự thêm log vào worker rồi chạy test giúp tôi" }],
        },
        {
          type: "function_call",
          call_id: "call_read_1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "bun test tests/duck-ai-adapter.test.ts" }),
        },
        {
          type: "function_call",
          call_id: "call_err_2",
          name: "apply_patch",
          arguments: "*** Begin Patch\n*** End Patch",
        },
        {
          type: "function_call_output",
          call_id: "call_read_1",
          output: "Process exited with code 0\n5 pass, 0 fail",
        },
        {
          type: "function_call_output",
          call_id: "call_err_2",
          output: "apply_patch verification failed: expected line mismatch",
        },
        { type: "compaction_trigger" },
      ],
    };

    const parsed = makeParsedFromRaw(rawBody);
    expect(parsed._compactionRequest).toBe(true);

    const adapter = new DuckAiAdapter();
    let managedCalls = 0;
    let engineRunTurnCalls = 0;

    adapter.runManagedTurn = async () => {
      managedCalls += 1;
      throw new Error("should not call runManagedTurn on auto compaction");
    };
    const engine = (adapter as unknown as { engine: WebTurnEngine }).engine;
    engine.runTurn = async () => {
      engineRunTurnCalls += 1;
    };

    const events: AdapterEvent[] = [];
    await adapter.runTurn(
      parsed,
      { headers: new Headers() },
      (event) => events.push(event),
    );

    expect(managedCalls).toBe(0);
    expect(engineRunTurnCalls).toBe(0);

    const textDelta = events.find((e) => e.type === "text_delta");
    const done = events.find((e) => e.type === "done");
    expect(textDelta?.type).toBe("text_delta");
    expect(done?.type).toBe("done");

    if (textDelta?.type === "text_delta" && done?.type === "done") {
      expect(textDelta.text).toContain("Tự thêm log vào worker rồi chạy test giúp tôi");
      expect(textDelta.text).toContain("[THÀNH CÔNG]");
      expect(textDelta.text).toContain("5 pass, 0 fail");
      expect(textDelta.text).toContain("[LỖI]");
      expect(textDelta.text).toContain("apply_patch verification failed");
      expect(done.finalText).toBe(textDelta.text);
      expect(done.usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      });
    }
  });

  test("isAutoMidTurnCompaction nhận diện đúng auto vs manual và x-codex-compact-v1", () => {
    const handler = new DuckAiCompactionHandler();
    const rawBody = {
      model: "duck-ai/gpt-6-luna",
      input: [
        { role: "user", content: "Kiểm tra file" },
        { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "ok" },
        { type: "compaction_trigger" },
      ],
    };
    const parsed = makeParsedFromRaw(rawBody);
    const normalized = CodexPayloadNormalizer.normalize(
      CodexRawPayload.from(rawBody),
      { parsed },
    );

    // 1. Có trailingToolResults và không có trigger manual -> auto = true
    expect(handler.isAutoMidTurnCompaction(parsed, normalized)).toBe(true);

    // 2. Có header x-codex-compact-v1=1 -> manual = false
    const v1Headers = new Headers({ "x-codex-compact-v1": "1" });
    expect(handler.isAutoMidTurnCompaction(parsed, normalized, v1Headers)).toBe(false);

    // 3. Có metadata compaction.trigger = "manual" -> false kể cả khi có tool results
    const manualHeaders = new Headers({
      "x-codex-turn-metadata": JSON.stringify({
        request_kind: "compaction",
        compaction: { trigger: "manual" },
      }),
    });
    expect(handler.isAutoMidTurnCompaction(parsed, normalized, manualHeaders)).toBe(false);

    // 4. Có metadata compaction.trigger = "auto" dù không có tool results -> true
    const noToolRaw = {
      model: "duck-ai/gpt-6-luna",
      client_metadata: {
        "x-codex-turn-metadata": {
          request_kind: "compaction",
          compaction: { trigger: "auto" },
        },
      },
      input: [
        { role: "user", content: "Tóm tắt giúp mình" },
        { type: "compaction_trigger" },
      ],
    };
    const parsedNoTool = makeParsedFromRaw(noToolRaw);
    const normNoTool = CodexPayloadNormalizer.normalize(
      CodexRawPayload.from(noToolRaw),
      { parsed: parsedNoTool },
    );
    expect(handler.isAutoMidTurnCompaction(parsedNoTool, normNoTool)).toBe(true);
  });

  test("manual /compact gọi runManagedTurn với prompt cấm <tool_call>, parse sạch <webResponse> và fallback an toàn khi model trả tool_call hoặc rỗng", async () => {
    const rawBody = {
      model: "duck-ai/gpt-6-luna",
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({
          thread_id: "thread_manual_1",
          request_kind: "compaction",
          compaction: { trigger: "manual" },
        }),
      },
      input: [
        { role: "user", content: "Phân tích lỗi compaction của Duck.ai" },
        { type: "compaction_trigger" },
      ],
    };

    const parsed = makeParsedFromRaw(rawBody);
    const adapter = new DuckAiAdapter();

    let capturedRequest: ManagedTurnRequest | null = null;
    let mockManagedResult: ManagedTurnResult = {
      rawResponse:
        "````markdown\n<webResponse>\nĐã xác định nguyên nhân tại DuckAiAdapter; bước tiếp theo là thêm test.\n</webResponse>\n````",
      launcherReused: true,
      providerReportedTokens: {
        contextTokens: 51_200,
        source: "duck-ai-dom",
      },
    };

    adapter.runManagedTurn = async (req) => {
      capturedRequest = req;
      return mockManagedResult;
    };

    // Case 1: Model trả tóm tắt sạch
    const eventsClean: AdapterEvent[] = [];
    await adapter.runTurn(
      parsed,
      { headers: new Headers({ "x-codex-compact-v1": "1" }) },
      (e) => eventsClean.push(e),
    );

    expect(capturedRequest).not.toBeNull();
    expect(capturedRequest!.prompt).toContain("Tuyệt đối không");
    expect(capturedRequest!.prompt).toContain("<tool_call>");
    expect(capturedRequest!.prompt).toContain("<webResponse>");

    const cleanDelta = eventsClean.find((e) => e.type === "text_delta");
    const cleanDone = eventsClean.find((e) => e.type === "done");
    expect(cleanDelta?.type === "text_delta" ? cleanDelta.text : "").toBe(
      "Đã xác định nguyên nhân tại DuckAiAdapter; bước tiếp theo là thêm test.",
    );
    expect(cleanDone?.type === "done" ? cleanDone.finalText : "").toBe(
      "Đã xác định nguyên nhân tại DuckAiAdapter; bước tiếp theo là thêm test.",
    );
    // Không có beforeContextTokens -> không bị nhảy totalTokens = 51_200
    if (cleanDone?.type === "done") {
      expect(cleanDone.usage?.totalTokens).toBeLessThan(5_000);
    }

    // Case 2: Model vẫn lỡ trả <tool_call> -> fallback về local checkpoint, không bao giờ rỗng
    mockManagedResult = {
      rawResponse:
        '````markdown\n<webResponse>\n<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>\n</webResponse>\n````',
      launcherReused: true,
    };
    const eventsToolFallback: AdapterEvent[] = [];
    await adapter.runTurn(parsed, { headers: new Headers() }, (e) =>
      eventsToolFallback.push(e),
    );
    const fallbackDelta = eventsToolFallback.find((e) => e.type === "text_delta");
    expect(fallbackDelta?.type).toBe("text_delta");
    if (fallbackDelta?.type === "text_delta") {
      expect(fallbackDelta.text).toContain("Phân tích lỗi compaction của Duck.ai");
      expect(fallbackDelta.text).not.toContain("<tool_call>");
    }

    // Case 3: Model trả chuỗi rỗng hoặc throw lỗi -> fallback về local checkpoint
    adapter.runManagedTurn = async () => {
      throw new Error("Transient web timeout");
    };
    const eventsErrFallback: AdapterEvent[] = [];
    await adapter.runTurn(parsed, { headers: new Headers() }, (e) =>
      eventsErrFallback.push(e),
    );
    const errDelta = eventsErrFallback.find((e) => e.type === "text_delta");
    expect(errDelta?.type === "text_delta" && errDelta.text.length > 0).toBe(true);
  });

  test("lượt tiếp nối ngay sau compaction thay prompt gửi lên Duck.ai bằng checkpoint thay vì lặp tin nhắn user", async () => {
    const checkpointText =
      "### 1. Yêu cầu hiện tại\ntự thêm log cho tôi đi\n\n### 4. Kết quả công cụ mới nhất\n- [THÀNH CÔNG] `exec_command`: ok";
    const encoded = encodeCompactionSummary(checkpointText);

    const rawBody = {
      model: "duck-ai/gpt-6-luna",
      stream: true,
      input: [
        { role: "user", content: "tự thêm log cho tôi đi" },
        { type: "compaction", encrypted_content: encoded },
      ],
    };
    const parsed = makeParsedFromRaw(rawBody);

    const handler = new DuckAiCompactionHandler();
    expect(handler.extractTrailingCompactionSummary(parsed)).toBe(checkpointText);

    // Không kích hoạt nếu phía sau compaction còn có function_call_output hoặc user message mới
    const withTrailingTool = makeParsedFromRaw({
      ...rawBody,
      input: [
        ...rawBody.input,
        { type: "function_call_output", call_id: "c1", output: "done" },
      ],
    });
    expect(handler.extractTrailingCompactionSummary(withTrailingTool)).toBeNull();

    const withNewUser = makeParsedFromRaw({
      ...rawBody,
      input: [
        ...rawBody.input,
        { role: "user", content: "Làm thêm bước nữa nhé" },
      ],
    });
    expect(handler.extractTrailingCompactionSummary(withNewUser)).toBeNull();

    // Kiểm tra browser.executeTurn trong DuckAiAdapter thay prompt khi attempt === 0 && !isNewConversation
    const originalExecuteTurn = DuckAiBrowserWorker.prototype.executeTurn;
    const seenPrompts: string[] = [];
    DuckAiBrowserWorker.prototype.executeTurn = async function (
      _page,
      options: DuckAiBrowserRunOptions,
    ) {
      seenPrompts.push(options.prompt);
      return { rawResponse: "````markdown\n<webResponse>ok</webResponse>\n````" };
    };

    try {
      const adapter = new DuckAiAdapter();
      const def = getDefinition(adapter);
      const fakePage = {} as never;

      await def.browser.executeTurn({
        page: fakePage,
        prompt: "tự thêm log cho tôi đi",
        attempt: 0,
        parsed,
        incoming: { headers: new Headers() },
        turnMode: "codex",
        conversationKey: "conv_1",
        launcherReused: true,
        isNewConversation: false,
        attachments: [],
        turnTraceId: "trace_1",
      });

      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain("Mình vừa nén lại ngữ cảnh");
      expect(seenPrompts[0]).toContain("Kết quả công cụ mới nhất");
      expect(seenPrompts[0]).toContain("<webResponse>...</webResponse>");

      // Nếu là attempt > 0 (format retry) hoặc isNewConversation = true -> giữ nguyên prompt
      await def.browser.executeTurn({
        page: fakePage,
        prompt: "FORMAT_RETRY_PROMPT",
        attempt: 1,
        parsed,
        incoming: { headers: new Headers() },
        turnMode: "codex",
        conversationKey: "conv_1",
        launcherReused: true,
        isNewConversation: false,
        attachments: [],
        turnTraceId: "trace_2",
      });
      expect(seenPrompts[1]).toBe("FORMAT_RETRY_PROMPT");
    } finally {
      DuckAiBrowserWorker.prototype.executeTurn = originalExecuteTurn;
    }
  });

  test("DuckAiAdapter.response.computeUsage bỏ turnDeltaTokens khi duck-ai-dom thiếu beforeContextTokens và giữ nguyên khi có beforeContextTokens", () => {
    const adapter = new DuckAiAdapter();
    const def = getDefinition(adapter);

    const withoutBefore = def.response?.computeUsage?.({
      initialPrompt: "Xin chào Duck.ai",
      totalPromptChars: 16,
      lastRaw: "Chào bạn!",
      prompts: ["Xin chào Duck.ai"],
      rawOutputs: ["Chào bạn!"],
      providerReportedTokens: {
        contextTokens: 107_520,
        turnDeltaTokens: 107_520,
        source: "duck-ai-dom",
      },
    });
    expect(withoutBefore).toBeDefined();
    expect(withoutBefore!.totalTokens).toBeLessThan(1_000);

    const withBefore = def.response?.computeUsage?.({
      initialPrompt: "Xin chào Duck.ai",
      totalPromptChars: 16,
      lastRaw: "Chào bạn!",
      prompts: ["Xin chào Duck.ai"],
      rawOutputs: ["Chào bạn!"],
      providerReportedTokens: {
        beforeContextTokens: 102_400,
        contextTokens: 107_520,
        turnDeltaTokens: 5_120,
        source: "duck-ai-dom",
      },
    });
    expect(withBefore).toBeDefined();
    expect(withBefore!.totalTokens).toBe(5_120);
  });
});
