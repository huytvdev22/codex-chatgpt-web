import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry } from "../src/adapters/adapter-registry";
import type { ProviderAdapter } from "../src/adapters/base";
import { readCodexConfiguredModel } from "../src/codex-integration-document";
import { ModelRegistry } from "../src/models/model-registry";
import {
  ResponsesService,
  isCodexThreadTitleRequest,
} from "../src/services/responses-service";
import { generateLocalCodexThreadTitle } from "../src/services/local-thread-title-generator";
import type { CodexParsedRequest } from "../src/types";

function makeTitleRequestPayload(model = "m365-copilot/gpt-5.6") {
  return {
    model,
    stream: false,
    input: [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "You are Codex, a coding assistant." }],
      },
      {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: "You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task that will be created from that prompt.",
          },
        ],
      },
    ],
    text: {
      verbosity: "low",
      format: {
        type: "json_schema",
        strict: true,
        name: "codex_output_schema",
        schema: {
          type: "object",
          properties: {
            title: { type: "string" },
            description: { type: "string" },
          },
          required: ["title", "description"],
          additionalProperties: false,
        },
      },
    },
  };
}

function makeNormalRequestPayload(model: string) {
  return {
    model,
    stream: false,
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "xin chào" }],
      },
    ],
  };
}

describe("ResponsesService Codex thread-title rerouting", () => {
  test("isCodexThreadTitleRequest chỉ khớp đúng request sinh tiêu đề codex_output_schema", () => {
    expect(isCodexThreadTitleRequest(makeTitleRequestPayload())).toBe(true);
    expect(isCodexThreadTitleRequest(makeNormalRequestPayload("m365-copilot/gpt-5.6"))).toBe(false);
    expect(
      isCodexThreadTitleRequest({
        ...makeTitleRequestPayload(),
        previous_response_id: "resp_123",
      }),
    ).toBe(false);
    expect(
      isCodexThreadTitleRequest({
        ...makeTitleRequestPayload(),
        text: {
          format: {
            type: "json_schema",
            name: "other_schema",
            schema: { properties: { answer: { type: "string" } } },
          },
        },
      }),
    ).toBe(false);
  });

  test("định tuyến lại request sinh tiêu đề bị fallback sang m365-copilot/gpt-5.6 về model cấu hình trong config.toml (khi bật CODEX_WEB_GPT_REMOTE_THREAD_TITLE=1)", async () => {
    const prevRemote = process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE;
    process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE = "1";
    try {
      const dispatched: Array<{ providerId: string; modelId: string }> = [];
      const makeStubAdapter = (providerId: string): ProviderAdapter => ({
        name: providerId,
        async runTurn(parsed: CodexParsedRequest, _incoming, emit) {
          dispatched.push({ providerId, modelId: parsed.modelId });
          emit({ type: "text_delta", text: '{"title":"Xin chào","description":"Chào hỏi"}' });
          emit({ type: "done" });
        },
      });

      const adapterRegistry = new AdapterRegistry([
        ["m365-copilot", () => makeStubAdapter("m365-copilot")],
        ["ai-studio", () => makeStubAdapter("ai-studio")],
      ]);
      const service = new ResponsesService(
        ModelRegistry.getInstance(),
        adapterRegistry,
        () => "ai-studio/gemini-4-hydrogen",
      );

      const payload = makeTitleRequestPayload("m365-copilot/gpt-5.6");
      const res = await service.executeTurn({
        req: new Request("http://127.0.0.1:17841/v1/responses", { method: "POST" }),
        raw: payload,
        requestedModel: "m365-copilot/gpt-5.6",
        providerId: "m365-copilot",
        options: { rememberState: false },
      });

      expect(res.status).toBe(200);
      expect(dispatched).toEqual([
        { providerId: "ai-studio", modelId: "ai-studio/gemini-4-hydrogen" },
      ]);
    } finally {
      if (prevRemote === undefined) delete process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE;
      else process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE = prevRemote;
    }
  });

  test("ưu tiên model của turn chính gần nhất và không đổi hướng request thông thường (khi bật CODEX_WEB_GPT_REMOTE_THREAD_TITLE=1)", async () => {
    const prevRemote = process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE;
    process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE = "1";
    try {
      const dispatched: Array<{ providerId: string; modelId: string }> = [];
      const makeStubAdapter = (providerId: string): ProviderAdapter => ({
        name: providerId,
        async runTurn(parsed: CodexParsedRequest, _incoming, emit) {
          dispatched.push({ providerId, modelId: parsed.modelId });
          emit({
            type: "text_delta",
            text: '{"title":"M365 Task","description":"Tác vụ M365"}',
          });
          emit({ type: "done" });
        },
      });

      const adapterRegistry = new AdapterRegistry([
        ["m365-copilot", () => makeStubAdapter("m365-copilot")],
        ["ai-studio", () => makeStubAdapter("ai-studio")],
      ]);
      // Giả lập config.toml là ai-studio, nhưng người dùng vừa chạy turn chính bằng m365-copilot/gpt-5.6
      const service = new ResponsesService(
        ModelRegistry.getInstance(),
        adapterRegistry,
        () => "ai-studio/gemini-4-hydrogen",
      );

      await service.executeTurn({
        req: new Request("http://127.0.0.1:17841/v1/responses", { method: "POST" }),
        raw: makeNormalRequestPayload("m365-copilot/gpt-5.6"),
        requestedModel: "m365-copilot/gpt-5.6",
        providerId: "m365-copilot",
        options: { rememberState: false },
      });

      await service.executeTurn({
        req: new Request("http://127.0.0.1:17841/v1/responses", { method: "POST" }),
        raw: makeTitleRequestPayload("m365-copilot/gpt-5.6"),
        requestedModel: "m365-copilot/gpt-5.6",
        providerId: "m365-copilot",
        options: { rememberState: false },
      });

      // Giờ người dùng chạy turn chính bằng ai-studio/gemini-4-hydrogen -> title turn sau đó đi theo ai-studio
      await service.executeTurn({
        req: new Request("http://127.0.0.1:17841/v1/responses", { method: "POST" }),
        raw: makeNormalRequestPayload("ai-studio/gemini-4-hydrogen"),
        requestedModel: "ai-studio/gemini-4-hydrogen",
        providerId: "ai-studio",
        options: { rememberState: false },
      });

      await service.executeTurn({
        req: new Request("http://127.0.0.1:17841/v1/responses", { method: "POST" }),
        raw: makeTitleRequestPayload("m365-copilot/gpt-5.6"),
        requestedModel: "m365-copilot/gpt-5.6",
        providerId: "m365-copilot",
        options: { rememberState: false },
      });

      expect(dispatched).toEqual([
        { providerId: "m365-copilot", modelId: "m365-copilot/gpt-5.6" },
        { providerId: "m365-copilot", modelId: "m365-copilot/gpt-5.6" },
        { providerId: "ai-studio", modelId: "ai-studio/gemini-4-hydrogen" },
        { providerId: "ai-studio", modelId: "ai-studio/gemini-4-hydrogen" },
      ]);
    } finally {
      if (prevRemote === undefined) delete process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE;
      else process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE = prevRemote;
    }
  });

  test("readCodexConfiguredModel đọc đúng top-level model trong config.toml", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "codex-cfg-model-"));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = tempHome;
      expect(readCodexConfiguredModel()).toBeUndefined();

      writeFileSync(
        join(tempHome, "config.toml"),
        'model = "ai-studio/gemini-4-hydrogen"\nmodel_reasoning_effort = "high"\n',
        "utf8",
      );
      expect(readCodexConfiguredModel()).toBe("ai-studio/gemini-4-hydrogen");
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test("tách recentPrimaryModel theo từng threadId khi 2 phiên Codex chạy song song khác provider (khi bật CODEX_WEB_GPT_REMOTE_THREAD_TITLE=1)", async () => {
    const prevRemote = process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE;
    process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE = "1";
    try {
      const dispatched: Array<{ threadId: string | null; providerId: string; modelId: string }> = [];
      const makeStubAdapter = (providerId: string): ProviderAdapter => ({
        name: providerId,
        async runTurn(parsed: CodexParsedRequest, incoming, emit) {
          dispatched.push({
            threadId: incoming.headers.get("x-codex-conversation-key"),
            providerId,
            modelId: parsed.modelId,
          });
          emit({ type: "text_delta", text: "ok" });
          emit({ type: "done" });
        },
      });

      const adapterRegistry = new AdapterRegistry([
        ["m365-copilot", () => makeStubAdapter("m365-copilot")],
        ["ai-studio", () => makeStubAdapter("ai-studio")],
        ["chatgpt", () => makeStubAdapter("chatgpt")],
      ]);
      const service = new ResponsesService(
        ModelRegistry.getInstance(),
        adapterRegistry,
        () => undefined,
      );

      // Thread A chạy AI Studio, ngay sau đó Thread B chạy ChatGPT
      await service.executeTurn({
        req: new Request("http://127.0.0.1/v1/responses", {
          method: "POST",
          headers: { "x-codex-conversation-key": "thread-a" },
        }),
        raw: makeNormalRequestPayload("ai-studio/gemini-4-hydrogen"),
        requestedModel: "ai-studio/gemini-4-hydrogen",
        providerId: "ai-studio",
        options: { rememberState: false },
      });
      await service.executeTurn({
        req: new Request("http://127.0.0.1/v1/responses", {
          method: "POST",
          headers: { "x-codex-conversation-key": "thread-b" },
        }),
        raw: makeNormalRequestPayload("chatgpt/gpt-6.2"),
        requestedModel: "chatgpt/gpt-6.2",
        providerId: "chatgpt",
        options: { rememberState: false },
      });

      // Request sinh tiêu đề của Thread A phải quay lại đúng ai-studio dù Thread B chạy sau
      await service.executeTurn({
        req: new Request("http://127.0.0.1/v1/responses", {
          method: "POST",
          headers: { "x-codex-conversation-key": "thread-a" },
        }),
        raw: makeTitleRequestPayload("m365-copilot/gpt-5.6"),
        requestedModel: "m365-copilot/gpt-5.6",
        providerId: "m365-copilot",
        options: { rememberState: false },
      });

      expect(dispatched).toEqual([
        { threadId: "thread-a", providerId: "ai-studio", modelId: "ai-studio/gemini-4-hydrogen" },
        { threadId: "thread-b", providerId: "chatgpt", modelId: "chatgpt/gpt-6.2" },
        { threadId: "thread-a", providerId: "ai-studio", modelId: "ai-studio/gemini-4-hydrogen" },
      ]);
    } finally {
      if (prevRemote === undefined) delete process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE;
      else process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE = prevRemote;
    }
  });

  test("generateLocalCodexThreadTitle trích xuất sạch User prompt và cắt gọn đúng schema", () => {
    const hiResult = generateLocalCodexThreadTitle({
      input: [
        {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task that will be created from that prompt.\n\nUser prompt:\nhi bạn!",
            },
          ],
        },
      ],
    });
    expect(hiResult).toEqual({ title: "Hi bạn", description: "hi bạn" });

    const longPrompt =
      "You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task that will be created from that prompt.\n\nUser prompt:\n<environment_context><cwd>/tmp/repo</cwd></environment_context>\nreview nhanh toàn bộ codebase Java Spring Boot và kiểm tra lỗi bảo mật ở controller.";
    const longResult = generateLocalCodexThreadTitle({
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: longPrompt }] }],
    });
    expect(longResult.title.length).toBeGreaterThan(0);
    expect(longResult.title.length).toBeLessThanOrEqual(36);
    expect(longResult.description.length).toBeGreaterThan(0);
    expect(longResult.description.length).toBeLessThanOrEqual(100);
    expect(longResult.description).not.toContain("<environment_context>");

    const emptyResult = generateLocalCodexThreadTitle({
      input: [{ type: "message", role: "user", content: "" }],
    });
    expect(emptyResult).toEqual({
      title: "New chat",
      description: "New Codex conversation",
    });
  });

  test("mặc định ResponsesService tổng hợp cục bộ thread_title (stream & non-stream) mà không gọi adapter web", async () => {
    const dispatched: string[] = [];
    const makeStubAdapter = (providerId: string): ProviderAdapter => ({
      name: providerId,
      async runTurn(parsed: CodexParsedRequest, _incoming, emit) {
        dispatched.push(parsed.modelId);
        emit({ type: "text_delta", text: "unexpected" });
        emit({ type: "done" });
      },
    });

    const adapterRegistry = new AdapterRegistry([
      ["duck-ai", () => makeStubAdapter("duck-ai")],
    ]);
    const service = new ResponsesService(
      ModelRegistry.getInstance(),
      adapterRegistry,
      () => "duck-ai/gpt-6-luna",
    );

    const payload = makeTitleRequestPayload("duck-ai/gpt-6-luna");
    payload.input[1].content[0].text += "\n\nUser prompt:\nreview nhanh codebase";

    // 1. Non-stream JSON response
    const jsonRes = await service.executeTurn({
      req: new Request("http://127.0.0.1:17841/v1/responses", { method: "POST" }),
      raw: payload,
      requestedModel: "duck-ai/gpt-6-luna",
      providerId: "duck-ai",
      options: { rememberState: false },
    });
    expect(jsonRes.status).toBe(200);
    const body = (await jsonRes.json()) as {
      status: string;
      output: Array<{ content?: Array<{ text?: string }> }>;
    };
    expect(body.status).toBe("completed");
    const parsedJson = JSON.parse(body.output[0]?.content?.[0]?.text ?? "{}") as {
      title: string;
      description: string;
    };
    expect(parsedJson).toEqual({
      title: "Review nhanh codebase",
      description: "review nhanh codebase",
    });

    // 2. Stream SSE response
    const sseRes = await service.executeTurn({
      req: new Request("http://127.0.0.1:17841/v1/responses", { method: "POST" }),
      raw: { ...payload, stream: true },
      requestedModel: "duck-ai/gpt-6-luna",
      providerId: "duck-ai",
      options: { rememberState: false },
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain("response.completed");
    expect(sseText).toContain("Review nhanh codebase");

    // Tuyệt đối không mở tab/gọi adapter web nào
    expect(dispatched).toEqual([]);
  });
});
