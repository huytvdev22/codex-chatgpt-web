import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TurnTraceRecorder,
  WebTurnEngine,
  redactLargeTracePayloads,
  type WebProviderDefinition,
} from "../src/adapters/web";
import { parseRequest } from "../src/responses/parser";
import type { AdapterEvent } from "../src/types";

const tempRoots: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "codex-turn-trace-test-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("TurnTraceRecorder", () => {
  test("mặc định tắt khi không cấu hình và chỉ bật khi đặt CODEX_WEB_TURN_TRACE", () => {
    const originalEnv = process.env.CODEX_WEB_TURN_TRACE;
    delete process.env.CODEX_WEB_TURN_TRACE;
    try {
      const recorder = new TurnTraceRecorder();
      expect(recorder.isEnabled()).toBe(false);

      process.env.CODEX_WEB_TURN_TRACE = "1";
      expect(recorder.isEnabled()).toBe(true);

      process.env.CODEX_WEB_TURN_TRACE = "true";
      expect(recorder.isEnabled()).toBe(true);

      process.env.CODEX_WEB_TURN_TRACE = "0";
      expect(recorder.isEnabled()).toBe(false);
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEX_WEB_TURN_TRACE;
      } else {
        process.env.CODEX_WEB_TURN_TRACE = originalEnv;
      }
    }
  });

  test("redactLargeTracePayloads rút gọn chuỗi base64 ảnh quá dài và giữ nguyên cấu trúc", () => {
    const longBase64 = `data:image/png;base64,${"A".repeat(1200)}`;
    const input = {
      model: "m365-copilot/gpt-5.6",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Xem ảnh này giúp tôi" },
            { type: "input_image", image_url: longBase64, detail: "high" },
          ],
        },
      ],
      file_data: "B".repeat(900),
    };

    const redacted = redactLargeTracePayloads(input) as Record<string, any>;
    expect(redacted.input[0].content[0].text).toBe("Xem ảnh này giúp tôi");
    expect(redacted.input[0].content[1].detail).toBe("high");
    expect(redacted.input[0].content[1].image_url).toContain("<omitted");
    expect(redacted.input[0].content[1].image_url.length).toBeLessThan(120);
    expect(redacted.file_data).toContain("file_data omitted");
  });

  test("WebTurnEngine ghi 1 file trace đầy đủ cho mỗi turn (kèm retry attempt, raw request và cooked prompt)", async () => {
    const traceRoot = makeTempDir();
    const recorder = new TurnTraceRecorder({ enabled: true, outputDir: traceRoot });
    let callCount = 0;

    const definition: WebProviderDefinition = {
      id: "test-web",
      assistantName: "Copilot",
      logPrefix: "test-trace",
      policies: {
        manageLauncherLeaseInEngine: false,
        maxFormatRetries: 1,
      },
      conversation: {
        resolveConversationKey: () => "thread_trace_demo",
      },
      browser: {
        launcherProviderId: "m365",
        connectorIdentity: "test-web",
        executeTurn: async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              rawResponse: '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
              conversationId: "conv-web-1",
            };
          }
          return {
            rawResponse: "````markdown\n<webResponse>\nĐã nhận đúng yêu cầu.\n</webResponse>\n````",
            conversationId: "conv-web-1",
          };
        },
      },
    };

    const engine = new WebTurnEngine(definition, undefined, undefined, recorder);
    const parsed = parseRequest({
      model: "m365-copilot/gpt-5.6",
      metadata: {
        thread_id: "thread_trace_demo",
        turn_id: "turn_abc_001",
      },
      tools: [
        {
          type: "function",
          name: "exec_command",
          description: "Run terminal command",
          parameters: {
            type: "object",
            properties: { cmd: { type: "string" } },
            required: ["cmd"],
          },
        },
      ],
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Kiểm tra git status" }],
        },
      ],
    });

    const events: AdapterEvent[] = [];
    await engine.runTurn(
      parsed,
      { headers: new Headers(), abortSignal: new AbortController().signal },
      event => events.push(event),
    );

    const sessionDir = join(traceRoot, "thread_trace_demo");
    const files = readdirSync(sessionDir).sort();
    expect(files.length).toBe(1);
    expect(files[0]).toStartWith("turn-001_");
    expect(files[0]).toContain("FIRST_HANDSHAKE");

    const saved = JSON.parse(readFileSync(join(sessionDir, files[0]), "utf-8"));
    expect(saved.meta.finalStatus).toBe("completed");
    expect(saved.meta.activeConversationId).toBe("conv-web-1");
    expect(saved.normalizedSummary.scenario).toBe("FIRST_HANDSHAKE");
    expect(saved.normalizedSummary.toolsCount).toBe(1);
    expect(saved.rawCodexRequest.model).toBe("m365-copilot/gpt-5.6");
    expect(saved.cookedPromptsByAttempt.length).toBe(2);
    expect(saved.cookedPromptsByAttempt[0].isRetry).toBe(false);
    expect(saved.cookedPromptsByAttempt[0].prompt).toContain("Kiểm tra git status");
    expect(saved.cookedPromptsByAttempt[0].parsedProtocolResult.kind).toBe("protocol_error");
    expect(saved.cookedPromptsByAttempt[1].isRetry).toBe(true);
    expect(saved.cookedPromptsByAttempt[1].parsedProtocolResult.kind).toBe("final_answer");
  });

  test("TurnTraceRecorder ghi meta.acquisitionKind khi truyền từ lifecycle", () => {
    const traceRoot = makeTempDir();
    const recorder = new TurnTraceRecorder({ enabled: true, outputDir: traceRoot });
    const parsed = parseRequest({
      model: "chatgpt/gpt-6.2",
      metadata: { thread_id: "thread_acq_kind", turn_id: "turn_acq_001" },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "OK" }] }],
    });
    const session = recorder.beginTurn({
      providerId: "chatgpt",
      assistantName: "ChatGPT",
      modelId: "chatgpt/gpt-6.2",
      threadId: "thread_acq_kind",
      turnId: "turn_acq_001",
      turnTraceId: "trace-acq-1",
      launcherReused: false,
      acquisitionKind: "fresh_pool",
      isNewConversation: true,
      usedCustomCompilePrompt: false,
      parsed,
      normalized: {
        collaborationMode: "default",
        activeCodingTools: [],
        priorHistory: [],
        trailingToolResults: [],
        developerInstructions: [],
        environmentContexts: [],
        images: [],
        latestUserPrompt: "OK",
      } as unknown as Parameters<TurnTraceRecorder["beginTurn"]>[0]["normalized"],
    });
    expect(session).not.toBeNull();
    session!.finalize("completed");

    const sessionDir = join(traceRoot, "thread_acq_kind");
    const files = readdirSync(sessionDir);
    const saved = JSON.parse(readFileSync(join(sessionDir, files[0]), "utf-8"));
    expect(saved.meta.acquisitionKind).toBe("fresh_pool");
    expect(saved.meta.launcherReused).toBe(false);
  });

  test("TurnTraceRecorder.recordEarlyTermination ghi trace aborted với capturedAt gốc khi abort lúc acquire", () => {
    const traceRoot = makeTempDir();
    const recorder = new TurnTraceRecorder({ enabled: true, outputDir: traceRoot });
    const parsed = parseRequest({
      model: "chatgpt/gpt-6.2",
      metadata: { thread_id: "thread_acquire_abort" },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "OK" }] }],
    });
    const acquireStartedAt = new Date("2026-12-01T10:00:00.000Z");

    recorder.recordEarlyTermination({
      providerId: "chatgpt",
      assistantName: "ChatGPT",
      modelId: "chatgpt/gpt-6.2",
      threadId: "thread_acquire_abort",
      turnTraceId: "trace-abort-1",
      isNewConversation: true,
      usedCustomCompilePrompt: false,
      parsed,
      status: "aborted",
      capturedAt: acquireStartedAt,
      error: new DOMException("Aborted", "AbortError"),
    });

    const sessionDir = join(traceRoot, "thread_acquire_abort");
    const files = readdirSync(sessionDir);
    expect(files.length).toBe(1);
    expect(files[0]).toContain("ACQUIRE_ABORTED");
    const saved = JSON.parse(readFileSync(join(sessionDir, files[0]), "utf-8"));
    expect(saved.meta.turnTraceId).toBe("trace-abort-1");
    expect(saved.meta.threadId).toBe("thread_acquire_abort");
    expect(saved.meta.capturedAt).toBe(acquireStartedAt.toISOString());
    expect(saved.meta.finalStatus).toBe("aborted");
    expect(saved.meta.error).toBe("Aborted");
  });

  test("ghi meta.profileId trong beginTurn, beginApiTurn và recordEarlyTermination", () => {
    const traceRoot = makeTempDir();
    const recorder = new TurnTraceRecorder({ enabled: true, outputDir: traceRoot });
    const parsed = parseRequest({
      model: "ai-studio/gemini-4-hydrogen",
      metadata: { thread_id: "thread_profile_meta" },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] }],
    });

    const turnSession = recorder.beginTurn({
      providerId: "ai-studio",
      profileId: "p5",
      assistantName: "Gemini",
      modelId: "ai-studio/gemini-4-hydrogen",
      threadId: "thread_profile_meta",
      turnTraceId: "trace-meta-1",
      launcherReused: false,
      isNewConversation: true,
      usedCustomCompilePrompt: false,
      parsed,
      normalized: {
        collaborationMode: "default",
        activeCodingTools: [],
        priorHistory: [],
        trailingToolResults: [],
      } as unknown as Parameters<TurnTraceRecorder["beginTurn"]>[0]["normalized"],
    });
    turnSession?.finalize("completed");

    const apiSession = recorder.beginApiTurn({
      providerId: "ai-studio",
      profileId: "p6",
      assistantName: "Gemini",
      modelId: "gemini-2.5-pro-preview-tts",
      endpoint: "/v1beta/models/:model:generateContent",
      operation: "SPEECH_TTS",
      threadId: "thread_profile_meta",
      turnTraceId: "trace-meta-2",
      launcherReused: false,
      isNewConversation: true,
      rawRequest: { text: "hello" },
    });
    apiSession?.finalize("completed");

    recorder.recordEarlyTermination({
      providerId: "ai-studio",
      profileId: "p4",
      assistantName: "Gemini",
      modelId: "gemini-2.5-pro-preview-tts",
      threadId: "thread_profile_meta",
      turnTraceId: "trace-meta-3",
      isNewConversation: true,
      usedCustomCompilePrompt: false,
      endpoint: "/v1beta/models/:model:generateContent",
      operation: "SPEECH_TTS",
      status: "failed",
      error: new Error("Acquire failed"),
    });

    const sessionDir = join(traceRoot, "thread_profile_meta");
    const records = readdirSync(sessionDir)
      .sort()
      .map((f) => JSON.parse(readFileSync(join(sessionDir, f), "utf-8")));
    expect(records.length).toBe(3);
    expect(records.map((r) => r.meta.profileId)).toEqual(["p5", "p6", "p4"]);
  });
});
