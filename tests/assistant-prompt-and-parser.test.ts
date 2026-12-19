import { describe, expect, test } from "bun:test";
import type {
  NormalizedCodexRequest,
  NormalizedTool,
} from "../src/adapters/web/normalization/canonical-types";
import { AssistantPromptCompiler } from "../src/assistant/assistant-prompt-compiler";
import { AssistantResponseParser } from "../src/assistant/assistant-response-parser";
import { WebPromptSessionStore } from "../src/adapters/web/execution/web-prompt-session-store";

function createSampleNormalizedRequest(): NormalizedCodexRequest {
  const tools: NormalizedTool[] = [
    {
      kind: "function",
      identity: { name: "exec_command", qualifiedName: "exec_command" },
      description: "Run command",
      rawParameters: {
        type: "object",
        properties: {
          cmd: { type: "string", description: "Command" },
          workdir: { type: "string", description: "Working dir" },
          sandbox_permissions: { type: "string", enum: ["use_default", "require_escalated"] },
          justification: { type: "string", description: "Reason" },
          tty: { type: "boolean" },
          login: { type: "boolean" },
          yield_time_ms: { type: "number" },
          prefix_rule: { type: "array" },
          max_output_tokens: { type: "number" },
        },
        required: ["cmd"],
      },
    },
    {
      kind: "function",
      identity: { name: "write_stdin", qualifiedName: "write_stdin" },
      description: "Write to running exec session",
      rawParameters: {
        type: "object",
        properties: { session_id: { type: "number" } },
        required: ["session_id"],
      },
    },
    {
      kind: "custom",
      identity: { name: "apply_patch", qualifiedName: "apply_patch" },
      description: "Edit file",
    },
    {
      kind: "function",
      identity: { name: "tool_search", qualifiedName: "tool_search" },
      description: "Search deferred tools",
      isToolSearch: true,
      rawParameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
    {
      kind: "function",
      identity: { name: "get_goal", qualifiedName: "get_goal" },
      description: "Get goal",
      rawParameters: { type: "object", properties: {} },
    },
    {
      kind: "function",
      identity: { name: "create_goal", qualifiedName: "create_goal" },
      description: "Create goal",
      rawParameters: { type: "object", properties: {} },
    },
    {
      kind: "function",
      identity: { name: "update_goal", qualifiedName: "update_goal" },
      description: "Update goal",
      rawParameters: { type: "object", properties: {} },
    },
    {
      kind: "function",
      identity: {
        namespace: "multi_agent_v1",
        name: "spawn",
        qualifiedName: "multi_agent_v1.spawn",
      },
      description: "Spawn subagent",
      rawParameters: { type: "object", properties: {} },
    },
  ];

  return {
    model: "gemini/gemini-2.5-flash",
    stream: true,
    systemInstructions: [
      "Bạn là Trợ lý AI Cá nhân cục bộ chạy trên máy tính của người dùng, giao tiếp qua Telegram.",
    ],
    developerInstructions: ["Workspace chính: /Users/test/CodexAssistant"],
    priorHistory: [],
    latestUserInstruction: "Hôm nay thời tiết Hà Nội thế nào?",
    trailingToolResults: [],
    tools,
    activeCodingTools: tools,
    deferredNamespaces: [
      "mcp__assistant_telegram",
      "mcp__agent_desktop: agent-desktop reads native accessibility trees and operates desktop apps with long english boilerplate",
      "multi_agent_v1",
    ],
    executionPolicy: {
      parallelToolCalls: true,
    },
    collaborationMode: "default",
    rawSnapshot: { model: "gemini/gemini-2.5-flash" },
    availableSkills: [
      {
        name: "gemini-image",
        description: "Tạo và chỉnh sửa ảnh cục bộ qua Gemini",
        absolutePath: "/Users/test/CodexAssistant/skills/gemini-image/SKILL.md",
        shortPath: "~/CodexAssistant/skills/gemini-image/SKILL.md",
        source: "user",
      },
      {
        name: "imagegen",
        description: "System imagegen",
        absolutePath: "/Users/test/.codex/skills/.system/imagegen/SKILL.md",
        shortPath: "~/.codex/skills/.system/imagegen/SKILL.md",
        source: "system",
      },
      {
        name: "openai-docs",
        description: "System docs",
        absolutePath: "/Users/test/.codex/skills/.system/openai-docs/SKILL.md",
        shortPath: "~/.codex/skills/.system/openai-docs/SKILL.md",
        source: "system",
      },
    ],
  };
}

describe("AssistantPromptCompiler & AssistantToolCatalogRenderer", () => {
  test("Turn 1 gọn nhẹ, loại bỏ boilerplate IDE, .system skills, *_goal và nén exec_command", () => {
    const compiler = new AssistantPromptCompiler();
    const compiled = compiler.compile({
      normalized: createSampleNormalizedRequest(),
      assistantName: "Gemini",
      isNewConversation: true,
    });

    expect(compiled.scenario).toBe("FIRST_HANDSHAKE");
    const prompt = compiled.finalPrompt;
    expect(prompt).not.toContain(".codex-copilot/MEMORY.md");
    expect(prompt).not.toContain("PowerShell");
    expect(prompt).not.toContain("máy Mac");
    expect(prompt).not.toContain("get_goal");
    expect(prompt).not.toContain("create_goal");
    expect(prompt).not.toContain("update_goal");
    expect(prompt).not.toContain("multi_agent_v1");
    expect(prompt).not.toContain("yield_time_ms");
    expect(prompt).not.toContain("prefix_rule");
    expect(prompt).not.toContain("openai-docs");
    expect(prompt).not.toContain("skill-installer");

    expect(prompt).toContain("exec_command(");
    expect(prompt).toContain("cmd:string");
    expect(prompt).toContain("workdir?:string");
    expect(prompt).toContain("sandbox_permissions?:");
    expect(prompt).toContain("justification?:string");
    expect(prompt).toContain("write_stdin");
    expect(prompt).toContain("mcp__assistant_telegram");
    expect(prompt).toContain("telegram_send_photo");
    expect(prompt).toContain("mcp__agent_desktop (chụp màn hình & điều khiển app desktop)");
    expect(prompt).not.toContain("native accessibility trees");
    expect(prompt).toContain("Automations");
    expect(prompt).toContain("Plugin_Management");
    expect(prompt).toContain('"query":"assistant_telegram"');
    expect(prompt).toContain("ứng dụng trên máy mình sẽ chạy hộ");
    expect(prompt).toContain("đừng bảo mình tự chạy tay");
    expect(prompt).toContain("gemini-image");
    expect(prompt).not.toContain("[TOOL CATALOG]");
    expect(prompt).not.toContain("bạn không cần quyền truy cập trực tiếp vào máy");
    // Turn 1 User-first: tin nhắn user đứng đầu tiên, sau đó là Lưu ý giao thức rồi mới tới Hướng dẫn & Ghi nhớ Trợ lý
    expect(prompt.startsWith("Hôm nay thời tiết Hà Nội thế nào?")).toBe(true);
    expect(prompt.indexOf("Lưu ý:")).toBeGreaterThan(0);
    expect(prompt.indexOf("Lưu ý:")).toBeLessThan(
      prompt.indexOf("Hướng dẫn & Ghi nhớ Trợ lý:"),
    );
    expect(prompt.length).toBeLessThan(3500);
  });

  test("Turn 2 CONVERSATION đặt tin nhắn user lên đầu kèm nhắc nhẹ gọn và không bọc <tool_result id=\"\"> mồ côi", () => {
    const compiler = new AssistantPromptCompiler();
    const base = createSampleNormalizedRequest();

    const turn1WithOrphanTool = compiler.compile({
      normalized: {
        ...base,
        priorHistory: [{ role: "tool", callId: "", content: "# Context from IDE" }],
      },
      assistantName: "Duck.ai",
      isNewConversation: true,
    });
    expect(turn1WithOrphanTool.finalPrompt).not.toContain('<tool_result id="">');
    expect(turn1WithOrphanTool.finalPrompt).toContain("# Context from IDE");

    const turn2 = compiler.compile({
      normalized: {
        ...base,
        environmentContext: "- cwd: /Users/test/CodexAssistant",
        latestUserInstruction: "Chụp màn hình gửi mình xem",
      },
      assistantName: "Duck.ai",
      isNewConversation: false,
    });
    expect(turn2.scenario).toBe("CONVERSATION");
    expect(turn2.finalPrompt.startsWith("Chụp màn hình gửi mình xem")).toBe(true);
    expect(turn2.finalPrompt).toContain("codeblock ```markdown");
    expect(turn2.finalPrompt.length).toBeLessThan(500);
  });

  test("ASSISTANT_TOOL_RESULT_HEADER dùng giọng người dùng và nhắc không giới hạn số bước tool", () => {
    const compiler = new AssistantPromptCompiler();
    const base = createSampleNormalizedRequest();
    const compiled = compiler.compile({
      normalized: {
        ...base,
        trailingToolResults: [
          {
            callId: "call_demo_1",
            toolName: "desktop_screenshot",
            output: '{"ok":true}',
          },
        ],
      },
      assistantName: "Gemini",
      isNewConversation: false,
    });

    expect(compiled.scenario).toBe("TOOL_RESULT_CONTINUATION");
    expect(compiled.finalPrompt).toContain("không giới hạn số bước");
    expect(compiled.finalPrompt).toContain("telegram_send_photo");
    expect(compiled.finalPrompt).toContain("<webResponse>...</webResponse>");
  });

  test("AssistantPromptCompiler bơm SANDBOX_ESCALATION_HINT khi curl gặp lỗi DNS/mạng ở chế độ escalate_user và đồng bộ catalog theo permissionContext", () => {
    const compiler = new AssistantPromptCompiler();
    const base = createSampleNormalizedRequest();

    const curlFailed = compiler.compile({
      normalized: {
        ...base,
        permissionContext: {
          sandboxMode: "workspace-write",
          approvalMechanism: "escalate_user",
        },
        trailingToolResults: [
          {
            callId: "call_curl_6",
            toolName: "exec_command",
            output: "Process exited with code 6\ncurl: (6) Could not resolve host: api.fxtwitter.com",
          },
        ],
      },
      assistantName: "Gemini",
      isNewConversation: false,
    });
    expect(curlFailed.scenario).toBe("TOOL_ERROR_FEEDBACK");
    expect(curlFailed.finalPrompt).toContain('sandbox_permissions": "require_escalated');

    const neverTurn1 = compiler.compile({
      normalized: {
        ...base,
        permissionContext: {
          sandboxMode: "danger-full-access",
          approvalMechanism: "never",
        },
      },
      assistantName: "Gemini",
      isNewConversation: true,
    });
    expect(neverTurn1.finalPrompt).not.toContain("sandbox_permissions?:");
    expect(neverTurn1.finalPrompt).not.toContain("justification?:");
  });

  test("theo dõi deferredNamespaces delta ở Turn 2+ khi nạp thêm hoặc gỡ MCP mới", () => {
    const compiler = new AssistantPromptCompiler();
    const sessionStore = new WebPromptSessionStore();
    const sessionKey = "assistant-deferred-delta-test";
    const turn1 = createSampleNormalizedRequest();

    const dir1 = sessionStore.resolveTurnDirectives(sessionKey, {
      isNewConversation: true,
      normalized: turn1,
    });
    compiler.compile({
      normalized: turn1,
      assistantName: "ChatGPT",
      isNewConversation: true,
      toolDelta: dir1.toolDelta,
    });
    sessionStore.commitTurnPrompt(sessionKey, turn1);

    const turn2: NormalizedCodexRequest = {
      ...turn1,
      latestUserInstruction: "Kiểm tra giúp mình mcp agent_desktop mới thêm",
      deferredNamespaces: [
        ...(turn1.deferredNamespaces ?? []),
        "mcp__agent_desktop",
      ],
    };
    const dir2 = sessionStore.resolveTurnDirectives(sessionKey, {
      isNewConversation: false,
      normalized: turn2,
    });
    expect(dir2.toolDelta?.addedDeferredNamespaces).toEqual(["mcp__agent_desktop"]);

    const compiled2 = compiler.compile({
      normalized: turn2,
      assistantName: "ChatGPT",
      isNewConversation: false,
      toolDelta: dir2.toolDelta,
    });
    expect(compiled2.finalPrompt).toContain("[TOOL DELTA]");
    expect(compiled2.finalPrompt).toContain("+ Deferred mới");
    expect(compiled2.finalPrompt).toContain("mcp__agent_desktop");
    expect(compiled2.finalPrompt).toContain('"name":"tool_search"');
  });

  test("nén priorHistory dài khi resume phiên cũ: ưu tiên lượt gần nhất và cắt ngắn tool output cũ", () => {
    const compiler = new AssistantPromptCompiler();
    const base = createSampleNormalizedRequest();
    const compiled = compiler.compile({
      normalized: {
        ...base,
        priorHistory: [
          { role: "user", content: "Lệnh rất cũ 000" },
          { role: "tool", callId: "call_old_1", content: "X".repeat(20_000) },
          { role: "assistant", content: "Xong phần cũ." },
          { role: "tool", callId: "call_recent_2", content: "Y".repeat(3_000) },
          { role: "user", content: "Câu hỏi gần đây" },
          { role: "assistant", content: "Câu trả lời gần đây nhất" },
        ],
        latestUserInstruction: "hi",
      },
      assistantName: "Gemini",
      isNewConversation: true,
    });

    expect(compiled.finalPrompt).toContain("Câu trả lời gần đây nhất");
    expect(compiled.finalPrompt).toContain("Y".repeat(350));
    expect(compiled.finalPrompt).not.toContain("Y".repeat(500));
    expect(compiled.finalPrompt.length).toBeLessThan(24_000);
  });
});

describe("AssistantResponseParser", () => {
  const parser = new AssistantResponseParser();

  test("từ chối phản hồi văn bản trần thiếu <webResponse> (kể cả câu từ chối link X) với MISSING_RESPONSE_ENVELOPE", () => {
    const plainRes = parser.parse("Hà Nội hôm nay nắng nhẹ, khoảng 26°C.");
    expect(plainRes.kind).toBe("protocol_error");
    if (plainRes.kind === "protocol_error") {
      expect(plainRes.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }

    const xRefusalRes = parser.parse(
      "Mình không thể truy cập trực tiếp vào bài viết trên X (Twitter) mà bạn đã chia sẻ.",
    );
    expect(xRefusalRes.kind).toBe("protocol_error");
    if (xRefusalRes.kind === "protocol_error") {
      expect(xRefusalRes.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }

    const fencedNoEnvelope = parser.parse("````markdown\nHà Nội hôm nay nắng nhẹ.\n````");
    expect(fencedNoEnvelope.kind).toBe("protocol_error");
    if (fencedNoEnvelope.kind === "protocol_error") {
      expect(fencedNoEnvelope.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }
  });

  test("chấp nhận Final Answer Markdown bọc trong 3 hoặc 4 backtick + <webResponse> và gỡ wrapper sạch", () => {
    const quadRes = parser.parse("````markdown\n<webResponse>\nĐã xử lý xong.\n</webResponse>\n````");
    expect(quadRes.kind).toBe("final_answer");
    if (quadRes.kind === "final_answer") {
      expect(quadRes.content).toBe("Đã xử lý xong.");
    }

    const tripleRes = parser.parse("```markdown\n<webResponse>\nHà Nội hôm nay nắng nhẹ, khoảng 26°C.\n</webResponse>\n```");
    expect(tripleRes.kind).toBe("final_answer");
    if (tripleRes.kind === "final_answer") {
      expect(tripleRes.content).toBe("Hà Nội hôm nay nắng nhẹ, khoảng 26°C.");
    }
  });

  test("parse chuẩn 1 hoặc nhiều <tool_call> bọc trong 4-backtick + <webResponse>", () => {
    const raw = [
      "````markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls -la"}}</tool_call>',
      '<tool_call>{"name":"tool_search","arguments":{"query":"telegram_send_photo"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");

    const res = parser.parse(raw);
    expect(res.kind).toBe("tool_calls");
    if (res.kind === "tool_calls") {
      expect(res.calls).toHaveLength(2);
      expect(res.calls[0]?.name).toBe("exec_command");
      expect(res.calls[1]?.name).toBe("tool_search");
      expect(res.commentaryText).toBeUndefined();
    }
  });

  test("tách commentaryText khi AI viết câu dẫn trước khối 4-backtick + <webResponse>", () => {
    const raw = [
      "Để mình kiểm tra thư mục nhé.",
      "````markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls -la"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");

    const res = parser.parse(raw);
    expect(res.kind).toBe("tool_calls");
    if (res.kind === "tool_calls") {
      expect(res.commentaryText).toBe("Để mình kiểm tra thư mục nhé.");
      expect(res.calls).toHaveLength(1);
      expect(res.calls[0]?.name).toBe("exec_command");
    }
  });

  test("báo lỗi MISSING_RESPONSE_ENVELOPE khi xuất <tool_call> hoặc *** Begin Patch trần không bọc <webResponse>", () => {
    const bareTool = parser.parse('<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>');
    expect(bareTool.kind).toBe("protocol_error");
    if (bareTool.kind === "protocol_error") {
      expect(bareTool.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }

    const fenceNoEnvelope = parser.parse(
      '````markdown\n<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>\n````',
    );
    expect(fenceNoEnvelope.kind).toBe("protocol_error");
    if (fenceNoEnvelope.kind === "protocol_error") {
      expect(fenceNoEnvelope.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }

    const barePatch = parser.parse("*** Begin Patch\n*** Update File: a.ts\n*** End Patch");
    expect(barePatch.kind).toBe("protocol_error");
    if (barePatch.kind === "protocol_error") {
      expect(barePatch.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }
  });

  test("báo lỗi strict MIXED_TOOL_AND_TEXT_CONTENT / FORBIDDEN_THOUGHT_BLOCK / INCOMPLETE_TOOL_CALL khi sai chuẩn trong <webResponse>", () => {
    const mixed = parser.parse(
      [
        "````markdown",
        "<webResponse>",
        '<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>',
        "Đợi một chút nhé:",
        '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>',
        "</webResponse>",
        "````",
      ].join("\n"),
    );
    expect(mixed.kind).toBe("protocol_error");
    if (mixed.kind === "protocol_error") {
      expect(mixed.code).toBe("MIXED_TOOL_AND_TEXT_CONTENT");
    }

    const thought = parser.parse(
      [
        "````markdown",
        "<webResponse>",
        "<thought>suy nghĩ nội bộ</thought>",
        '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>',
        "</webResponse>",
        "````",
      ].join("\n"),
    );
    expect(thought.kind).toBe("protocol_error");
    if (thought.kind === "protocol_error") {
      expect(thought.code).toBe("FORBIDDEN_THOUGHT_BLOCK");
    }

    const unclosed = parser.parse(
      '````markdown\n<webResponse>\n<tool_call>\n{"name":"exec_command","arguments":{"cmd":"ls"\n</webResponse>\n````',
    );
    expect(unclosed.kind).toBe("protocol_error");
    if (unclosed.kind === "protocol_error") {
      expect(unclosed.code).toBe("INCOMPLETE_TOOL_CALL");
    }
  });

  test("không nhận nhầm <tool_call> bên trong code fence minh họa khi đã bọc trong <webResponse>", () => {
    const sample =
      '````markdown\n<webResponse>\nHướng dẫn:\n```xml\n<tool_call>\n{"name":"demo"}\n</tool_call>\n```\n</webResponse>\n````';
    const res = parser.parse(sample);
    expect(res.kind).toBe("final_answer");
    if (res.kind === "final_answer") {
      expect(res.content).toContain('<tool_call>');
    }
  });

  test("parse đúng <webResponse> + <tool\\_call> khi bị Turndown DOM fallback escape dấu gạch dưới", () => {
    const res = parser.parse(
      '<webResponse>\n<tool\\_call>{"name":"exec\\_command","arguments":{"cmd":"ls -la","sandbox\\_permissions":"use\\_default"}}</tool\\_call>\n</webResponse>',
    );
    expect(res.kind).toBe("tool_calls");
    if (res.kind === "tool_calls") {
      expect(res.calls).toHaveLength(1);
      expect(res.calls[0]?.name).toBe("exec_command");
      expect(res.calls[0]?.arguments).toEqual({
        cmd: "ls -la",
        sandbox_permissions: "use_default",
      });
    }
  });

  test("parse đúng apply_patch bọc trong 4-backtick + <webResponse> (kể cả code block 3-backtick bên trong hoặc câu dẫn phía trước)", () => {
    const rawPatchWithFence = [
      "Để mình tạo tệp ghi chú cho bạn.",
      "````markdown",
      "<webResponse>",
      '<custom_tool_call name="apply_patch">',
      "*** Begin Patch",
      "*** Add File: notes/demo.md",
      "+# Tiêu đề",
      "+```ts",
      "+  const x = 1;",
      "+```",
      "*** End Patch",
      "</custom_tool_call>",
      "</webResponse>",
      "````",
    ].join("\n");

    const res = parser.parse(rawPatchWithFence);
    expect(res.kind).toBe("tool_calls");
    if (res.kind === "tool_calls") {
      expect(res.commentaryText).toBe("Để mình tạo tệp ghi chú cho bạn.");
      expect(res.calls).toHaveLength(1);
      expect(res.calls[0]?.name).toBe("apply_patch");
      expect(String(res.calls[0]?.arguments?.input || "")).toContain("+  const x = 1;");
    }
  });

  test("chấp nhận khối 3-backtick bọc <webResponse> từ Gemini Web và không phá vỡ code block 3-backtick thường", () => {
    const geminiTripleFence = [
      "```markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ps -axo pid,comm","workdir":"/Users/huytv/CodexAssistant"}}</tool_call>',
      "</webResponse>",
      "",
      "```",
    ].join("\n");

    const toolRes = parser.parse(geminiTripleFence);
    expect(toolRes.kind).toBe("tool_calls");
    if (toolRes.kind === "tool_calls") {
      expect(toolRes.calls).toHaveLength(1);
      expect(toolRes.calls[0]?.name).toBe("exec_command");
    }

    const trailingTriplePatch = [
      "Mình sẽ cập nhật tệp ngay.",
      "```markdown",
      "<webResponse>",
      '<custom_tool_call name="apply_patch">',
      "*** Begin Patch",
      "*** Add File: notes/triple.md",
      "+# Test",
      "+```ts",
      "+  const y = 2;",
      "+```",
      "*** End Patch",
      "</custom_tool_call>",
      "</webResponse>",
      "```",
    ].join("\n");

    const patchRes = parser.parse(trailingTriplePatch);
    expect(patchRes.kind).toBe("tool_calls");
    if (patchRes.kind === "tool_calls") {
      expect(patchRes.commentaryText).toBe("Mình sẽ cập nhật tệp ngay.");
      expect(patchRes.calls[0]?.name).toBe("apply_patch");
      expect(String(patchRes.calls[0]?.arguments?.input || "")).toContain("+  const y = 2;");
    }

    // Code block 3-backtick thường đặt bên trong <webResponse> giữ nguyên nguyên văn làm final_answer;
    // còn code block trần ngoài <webResponse> bị từ chối với MISSING_RESPONSE_ENVELOPE.
    const wrappedNormalCode =
      "````markdown\n<webResponse>\n```markdown\n# Hướng dẫn nhanh\n- Mục 1\n```\n</webResponse>\n````";
    const wrappedRes = parser.parse(wrappedNormalCode);
    expect(wrappedRes.kind).toBe("final_answer");
    if (wrappedRes.kind === "final_answer") {
      expect(wrappedRes.content).toBe("```markdown\n# Hướng dẫn nhanh\n- Mục 1\n```");
    }

    const normalMarkdownFence = "```markdown\n# Hướng dẫn nhanh\n- Mục 1\n```";
    const normalRes = parser.parse(normalMarkdownFence);
    expect(normalRes.kind).toBe("protocol_error");
    if (normalRes.kind === "protocol_error") {
      expect(normalRes.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }

    const twoSeparatedFences = [
      "```markdown",
      "<webResponse>",
      "Ví dụ mẫu",
      "</webResponse>",
      "```",
      "",
      "Đoạn chuyển tiếp",
      "",
      "```bash",
      "echo ok",
      "```",
    ].join("\n");
    const separatedRes = parser.parse(twoSeparatedFences);
    expect(separatedRes.kind).toBe("protocol_error");
  });

  test("xử lý chuẩn khối <webResponse> + <tool_call> bị dính nhãn thừa ở dòng đóng fence (vd. ```` Grok) và không bao giờ lọt thành final_answer", () => {
    const rawWithTrailingLabel = [
      "````markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"cat /Users/huytv/IdeaProjects/1.codex-assistant/package.json"}}</tool_call>',
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"cat /Users/huytv/IdeaProjects/1.codex-assistant/src/daemon.ts"}}</tool_call>',
      "</webResponse>",
      "```` Grok",
    ].join("\n");

    const parsed = parser.parse(rawWithTrailingLabel);
    expect(parsed.kind).toBe("tool_calls");
    if (parsed.kind === "tool_calls") {
      expect(parsed.calls).toHaveLength(2);
      expect(parsed.calls[0]?.name).toBe("exec_command");
      expect(parsed.calls[1]?.name).toBe("exec_command");
    }

    // Trường hợp có câu dẫn ở đầu + dính nhãn thừa ở dòng đóng fence
    const withPreamble = `Để mình đọc code nhé.\n${rawWithTrailingLabel}`;
    const parsedWithPreamble = parser.parse(withPreamble);
    expect(parsedWithPreamble.kind).toBe("tool_calls");
    if (parsedWithPreamble.kind === "tool_calls") {
      expect(parsedWithPreamble.commentaryText).toBe("Để mình đọc code nhé.");
      expect(parsedWithPreamble.calls).toHaveLength(2);
    }

    // Trường hợp sau transport fence bị chèn cả đoạn văn bản dài bên ngoài: phải báo protocol_error, KHÔNG lọt thành final_answer
    const withExtraParagraphAfterFence = [
      "````markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>',
      "</webResponse>",
      "````",
      "",
      "Mình sẽ giải thích chi tiết sau khi chạy lệnh trên.",
    ].join("\n");
    const errorRes = parser.parse(withExtraParagraphAfterFence);
    expect(errorRes.kind).toBe("protocol_error");
  });

  test("bắt chuẩn transport fence dính liền ```<webResponse> ở đầu và </webResponse>``` ở cuối (rp_35bf8be2)", () => {
    const inlineFence = [
      "```<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls -la"}}</tool_call>',
      "</webResponse>```",
    ].join("\n");

    const res = parser.parse(inlineFence);
    expect(res.kind).toBe("tool_calls");
    if (res.kind === "tool_calls") {
      expect(res.calls).toHaveLength(1);
      expect(res.calls[0]?.name).toBe("exec_command");
    }

    const withPreamble = `Để mình xóa mục đó nhé.\n${inlineFence}`;
    const resWithPreamble = parser.parse(withPreamble);
    expect(resWithPreamble.kind).toBe("tool_calls");
    if (resWithPreamble.kind === "tool_calls") {
      expect(resWithPreamble.commentaryText).toBe("Để mình xóa mục đó nhé.");
      expect(resWithPreamble.calls).toHaveLength(1);
    }
  });

  test("tách commentaryText và parse tool_calls khi câu dẫn dính liền ```text hoặc ````markdown trên cùng dòng (rp_99d552c2)", () => {
    const gluedTriple = [
      'Mình có thể mở khóa ngay trong cuộc trò chuyện này.```text',
      "<webResponse>",
      '<tool_call>{"name":"tool_search","arguments":{"query":"daily_podcast_studio"}}</tool_call>',
      "</webResponse>",
      "```",
    ].join("\n");

    const resTriple = parser.parse(gluedTriple);
    expect(resTriple.kind).toBe("tool_calls");
    if (resTriple.kind === "tool_calls") {
      expect(resTriple.commentaryText).toBe("Mình có thể mở khóa ngay trong cuộc trò chuyện này.");
      expect(resTriple.calls).toHaveLength(1);
      expect(resTriple.calls[0]?.name).toBe("tool_search");
      expect(resTriple.calls[0]?.arguments).toEqual({ query: "daily_podcast_studio" });
    }

    const gluedQuad = [
      "Để mình kiểm tra ngay.````markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");

    const resQuad = parser.parse(gluedQuad);
    expect(resQuad.kind).toBe("tool_calls");
    if (resQuad.kind === "tool_calls") {
      expect(resQuad.commentaryText).toBe("Để mình kiểm tra ngay.");
      expect(resQuad.calls).toHaveLength(1);
      expect(resQuad.calls[0]?.name).toBe("exec_command");
    }

    // Bảo vệ: nếu câu dẫn ở trên đang mở dở code block chưa đóng thì không tách nhầm trailing fence.
    const insideUnclosedFence = [
      "Ví dụ hướng dẫn:",
      "````markdown",
      "Câu dẫn mẫu.```text",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>',
      "</webResponse>",
      "```",
    ].join("\n");
    expect(parser.parse(insideUnclosedFence).kind).toBe("protocol_error");

    // Code block thường thiếu <webResponse> phải báo MISSING_RESPONSE_ENVELOPE.
    const normalGluedCode = "Xem mẫu sau.```ts\nconst ok = true;\n```";
    const normalRes = parser.parse(normalGluedCode);
    expect(normalRes.kind).toBe("protocol_error");
    if (normalRes.kind === "protocol_error") {
      expect(normalRes.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }
  });

  test("chấp nhận khối ```webResponse chứa <tool_call> trực tiếp trên AssistantResponseParser", () => {
    const parser = new AssistantResponseParser();
    const raw = [
      "```webResponse",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls -la"}}</tool_call>',
      "```",
    ].join("\n");
    const res = parser.parse(raw);
    expect(res.kind).toBe("tool_calls");
    if (res.kind === "tool_calls") {
      expect(res.calls).toHaveLength(1);
      expect(res.calls[0]?.name).toBe("exec_command");
      expect(res.calls[0]?.arguments).toEqual({ cmd: "ls -la" });
    }
  });
});
