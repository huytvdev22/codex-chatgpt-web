import { describe, expect, test } from "bun:test";
import { parseStrictWebResponse } from "../src/adapters/web/protocol/strict-response-parser";
import { emitWebProtocolResponse } from "../src/adapters/web/protocol/emit-response";
import { promptCompiler, UNIFIED_TOOL_PROTOCOL } from "../src/adapters/web/prompt/compiler";
import { taskAnchorBuilder } from "../src/adapters/web/prompt/task-anchor-builder";
import {
  TOOL_REMINDER_PROMPT,
  IMPLEMENT_PLAN_CONTINUATION_PROMPT,
} from "../src/adapters/web/prompt/templates";

const PATCH_START = "*** " + "Begin Patch";
const PATCH_STOP = "*** " + "End Patch";
const CUSTOM_OPEN = "<" + 'custom_tool_call name="apply_patch">';
const CUSTOM_CLOSE = "</" + "custom_tool_call>";
const RESP_OPEN = "<" + "webResponse>";
const RESP_CLOSE = "</" + "webResponse>";

describe("Long Task <step_note> & Compact Task Anchor", () => {
  test("parseStrictWebResponse ẩn hoàn toàn <step_note> trước tool_call và không phát commentary/thinking_delta", () => {
    const raw = [
      "````markdown",
      RESP_OPEN,
      "<step_note>",
      "- Mục tiêu: Thêm Task Anchor cho long task",
      "- Tiến độ: Đã đọc compiler.ts",
      "- Bước trước: Đọc file OK",
      "- Bước này: Chạy bun test kiểm chứng",
      "</step_note>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"bun test"}}</tool_call>',
      RESP_CLOSE,
      "````",
    ].join("\n");

    const parsed = parseStrictWebResponse(raw);
    expect(parsed.kind).toBe("tool_calls");
    if (parsed.kind !== "tool_calls") return;

    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("exec_command");
    expect(parsed.commentary).toBeUndefined();

    const emitted: any[] = [];
    emitWebProtocolResponse({
      result: parsed,
      clientTools: [{ name: "exec_command", description: "Exec", parameters: { type: "object", properties: {} } }],
      emit: event => emitted.push(event),
      createCallId: () => "call_1",
    });
    expect(emitted.some(e => e.type === "thinking_delta")).toBe(false);
    expect(emitted.some(e => e.type === "tool_call_start" && e.name === "exec_command")).toBe(true);
  });

  test("parseStrictWebResponse cho phép <step_note> trước apply_patch mà không báo MIXED_TOOL_AND_TEXT_CONTENT", () => {
    const raw = [
      "````markdown",
      RESP_OPEN,
      "<step_note>",
      "- Mục tiêu: Vá parser",
      "- Bước trước: Đọc xong strict-response-parser.ts",
      "- Bước này: Tạo file mới",
      "</step_note>",
      CUSTOM_OPEN,
      PATCH_START,
      "*** Add File: src/demo.ts",
      "+export const ok = true;",
      PATCH_STOP,
      CUSTOM_CLOSE,
      RESP_CLOSE,
      "````",
    ].join("\n");

    const parsed = parseStrictWebResponse(raw);
    expect(parsed.kind).toBe("tool_calls");
    if (parsed.kind !== "tool_calls") return;
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("apply_patch");
    expect(parsed.commentary).toBeUndefined();
  });

  test("parseStrictWebResponse ẩn <step_note> trong final_answer nhưng giữ nguyên ví dụ nằm trong code block", () => {
    const raw = [
      "````markdown",
      RESP_OPEN,
      "<step_note>",
      "- Mục tiêu: Xong việc",
      "</step_note>",
      "Đã hoàn tất cập nhật. Ví dụ minh họa:",
      "```xml",
      "<step_note>",
      "- Mục tiêu: Ví dụ trong code",
      "</step_note>",
      "```",
      RESP_CLOSE,
      "````",
    ].join("\n");

    const parsed = parseStrictWebResponse(raw);
    expect(parsed.kind).toBe("final_answer");
    if (parsed.kind !== "final_answer") return;
    expect(parsed.content).not.toContain("- Mục tiêu: Xong việc");
    expect(parsed.content).toContain("Đã hoàn tất cập nhật.");
    expect(parsed.content).toContain("- Mục tiêu: Ví dụ trong code");
  });

  test("TaskAnchorBuilder không chèn ở Turn 1 hoặc chuỗi ngắn (< 4 bước) và tự chèn ở chuỗi dài (>= 4 bước)", () => {
    const patchSample = PATCH_START + "\n*** Update File: src/adapters/web/prompt/compiler.ts\n" + PATCH_STOP;
    const baseNormalized: any = {
      threadId: "th_anchor",
      turnId: "turn_anchor",
      collaborationMode: "default",
      activeCodingTools: [],
      trailingToolResults: [
        { callId: "c_4", toolName: "exec_command", output: "Process exited with code 0" },
      ],
      latestUserInstruction: "Thêm Compact Task Anchor và viết unit test pass hết",
      priorHistory: [
        { role: "user", content: "Thêm Compact Task Anchor và viết unit test pass hết", isUserText: true },
        { role: "assistant", toolName: "exec_command", callId: "c_1", content: '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls -la src"}}</tool_call>' },
        { role: "tool", callId: "c_1", content: "ok" },
        { role: "assistant", toolName: "apply_patch", callId: "c_2", content: patchSample },
        { role: "tool", callId: "c_2", content: "ok" },
      ],
    };

    expect(
      taskAnchorBuilder.build({
        normalized: baseNormalized,
        isNewConversation: false,
        isImplementingPlan: false,
        hasToolResults: true,
      }),
    ).toBe("");

    const longNormalized = {
      ...baseNormalized,
      priorHistory: [
        ...baseNormalized.priorHistory,
        { role: "assistant", toolName: "exec_command", callId: "c_3", content: '<tool_call>{"name":"exec_command","arguments":{"cmd":"bun test"}}</tool_call>' },
        { role: "tool", callId: "c_3", content: "ok" },
      ],
    };

    const anchor = taskAnchorBuilder.build({
      normalized: longNormalized,
      isNewConversation: false,
      isImplementingPlan: false,
      hasToolResults: true,
    });
    expect(anchor).toContain("Mạch tác vụ đang làm");
    expect(anchor).toContain("Thêm Compact Task Anchor và viết unit test pass hết");
    expect(anchor).toContain("apply_patch(compiler.ts)");
    expect(anchor).toContain("exec(bun test)");

    const compiled = promptCompiler.compile({
      normalized: longNormalized,
      parsed: { modelId: "gemini/pro", stream: true, options: {}, context: { messages: [] } } as any,
      isNewConversation: false,
      includeUserInstruction: false,
    });
    expect(compiled.finalPrompt).toContain("Mạch tác vụ đang làm");
    expect(compiled.finalPrompt).toContain("Thêm Compact Task Anchor và viết unit test pass hết");
  });

  test("TaskAnchorBuilder trích xuất outline từ <proposed_plan> khi PLAN_CONTINUATION có câu duyệt plan chung chung", () => {
    const patchSample = PATCH_START + "\n*** Add File: src/a.ts\n" + PATCH_STOP;
    const normalized: any = {
      threadId: "th_plan",
      turnId: "turn_plan",
      collaborationMode: "default",
      activeCodingTools: [],
      trailingToolResults: [
        { callId: "c_p2", toolName: "apply_patch", output: "Success" },
      ],
      latestUserInstruction: "Yes, implement this plan",
      priorHistory: [
        { role: "user", content: "Lên plan thêm Task Anchor", isUserText: true },
        {
          role: "assistant",
          content: [
            "<proposed_plan>",
            "## Kế hoạch triển khai",
            "1. Tạo task-anchor-builder.ts",
            "2. Hỗ trợ strip step_note trong parser",
            "3. Viết unit test kiểm chứng",
            "</proposed_plan>",
          ].join("\n"),
        },
        { role: "user", content: "Yes, implement this plan", isUserText: true },
        { role: "assistant", toolName: "apply_patch", callId: "c_p1", content: patchSample },
        { role: "tool", callId: "c_p1", content: "Success" },
      ],
    };

    const anchor = taskAnchorBuilder.build({
      normalized,
      isNewConversation: false,
      isImplementingPlan: true,
      hasToolResults: true,
    });

    expect(anchor).toContain("Kế hoạch đang triển khai:");
    expect(anchor).toContain("Tạo task-anchor-builder.ts");
    expect(anchor).not.toContain("Yes, implement this plan");
  });

  test("Templates chứa hướng dẫn <step_note> ngắn gọn và optional", () => {
    expect(UNIFIED_TOOL_PROTOCOL).toContain("<step_note>");
    expect(TOOL_REMINDER_PROMPT).toContain("<step_note>");
    expect(IMPLEMENT_PLAN_CONTINUATION_PROMPT).toContain("<step_note>");
  });
});
