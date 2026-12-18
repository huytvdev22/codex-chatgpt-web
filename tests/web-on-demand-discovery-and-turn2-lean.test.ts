import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TurnTraceRecorder,
  WebPromptSessionStore,
  WebTurnEngine,
  mcpToolCatalogRenderer,
  parseStrictWebResponse,
  type WebProviderDefinition,
} from "../src/adapters/web";
import { sanitizeCodexBoilerplate } from "../src/adapters/web/normalization/instruction-sanitizer";
import { taskAnchorBuilder } from "../src/adapters/web/prompt/task-anchor-builder";
import {
  buildApplyPatchErrorRecoveryHint,
  buildToolReminderPrompt,
} from "../src/adapters/web/prompt/templates";
import {
  WebToolBridge,
  internalBridgeToolHandler,
  validateWebToolCall,
} from "../src/adapters/web/tools";
import {
  CodexPayloadNormalizer,
  CodexRawPayload,
} from "../src/adapters/web/normalization";
import { parseRequest } from "../src/responses/parser";
import { SkillPromptBuilder, createDefaultSkillsSettings } from "../src/skills";
import type { AdapterEvent, CodexTool } from "../src/types";

describe("On-Demand Discovery, Lean Turn 2+ & Protocol Hardening", () => {
  test("McpToolCatalogRenderer gom nhóm MCP server >= 2 lệnh và rút gọn deferredNamespaces dài", () => {
    const tools: any[] = [
      {
        kind: "function",
        identity: { name: "exec_command", qualifiedName: "exec_command" },
        description: "Run shell",
        rawParameters: {
          type: "object",
          properties: { cmd: { type: "string" } },
          required: ["cmd"],
        },
      },
      {
        kind: "function",
        identity: {
          name: "mcp__agent_desktop__click",
          qualifiedName: "mcp__agent_desktop__click",
        },
        description: "Click UI element",
        rawParameters: { type: "object", properties: {} },
      },
      {
        kind: "function",
        identity: {
          name: "mcp__agent_desktop__snapshot",
          qualifiedName: "mcp__agent_desktop__snapshot",
        },
        description: "Take UI tree snapshot",
        rawParameters: { type: "object", properties: {} },
      },
      {
        kind: "function",
        identity: {
          name: "mcp__agent_desktop__type",
          qualifiedName: "mcp__agent_desktop__type",
        },
        description: "Type text",
        rawParameters: { type: "object", properties: {} },
      },
      {
        kind: "function",
        identity: { namespace: "web", name: "run", qualifiedName: "web.run" },
        description: "Web search",
        rawParameters: { type: "object", properties: {} },
      },
    ];

    const catalog = mcpToolCatalogRenderer.renderInitialCatalog({
      tools,
      deferredNamespaces: [
        "goals: Tools in the goals namespace.",
        "mcp__artifact_session: Use this first-party JavaScript tool for persistent spreadsheet and presentation authoring and editing an existing bound canvas. The global artifactSession client edits the same CRDT state.",
      ],
      cwd: "/repo/demo",
    });

    expect(catalog).toContain("- Nhóm mở rộng (gọi `tools.describe` với `{\"server\":\"...\"}` để liệt kê lệnh): `mcp__agent_desktop` (3 lệnh).");
    expect(catalog).toContain("- Lệnh mở rộng đơn lẻ (gọi `tools.describe` với `{\"names\":[\"...\"]}` để xem tham số): `web.run`.");
    expect(catalog).not.toContain("mcp__agent_desktop__click");
    expect(catalog).not.toContain("mcp__agent_desktop__snapshot");
    expect(catalog).toContain('{"name":"tools.describe","arguments":{"server":"mcp__agent_desktop"}}');
    expect(catalog).toContain('{"name":"tools.describe","arguments":{"names":["web.run"]}}');
    expect(catalog).toContain("`goals`");
    expect(catalog).not.toContain("CRDT state");
  });

  test("tools.describe tự fallback server -> names khi AI truyền tên tool đơn lẻ hoặc server chỉ có 1 tool", () => {
    const tools: any[] = [
      {
        kind: "function",
        identity: { namespace: "web", name: "run", qualifiedName: "web.run" },
        description: "Browse live web",
        rawParameters: {
          type: "object",
          properties: { open: { type: "array" } },
        },
      },
      {
        kind: "function",
        identity: { name: "list_agent_models", qualifiedName: "list_agent_models" },
        description: "List available models",
        rawParameters: { type: "object", properties: {} },
      },
    ];

    // Case 1: AI nhầm truyền server="web.run" -> tự fallback sang describeTools(["web.run"]) kèm inputSchema
    const byToolName = internalBridgeToolHandler.dispatch(
      [{ name: "tools.describe", arguments: { server: "web.run" } }],
      { activeTools: tools },
    );
    const foundByToolName = byToolName.results[0]?.payload.found as Array<{
      name: string;
      inputSchema?: Record<string, unknown>;
    }>;
    expect(foundByToolName).toHaveLength(1);
    expect(foundByToolName[0]?.name).toBe("web.run");
    expect(foundByToolName[0]?.inputSchema).toBeDefined();

    // Case 2: AI truyền server="web" (server chỉ có 1 tool duy nhất) -> trả thẳng inputSchema trong 1 vòng
    const bySingleServer = internalBridgeToolHandler.dispatch(
      [{ name: "tools.describe", arguments: { server: "web" } }],
      { activeTools: tools },
    );
    const foundBySingleServer = bySingleServer.results[0]?.payload.found as Array<{
      name: string;
      inputSchema?: Record<string, unknown>;
    }>;
    expect(foundBySingleServer).toHaveLength(1);
    expect(foundBySingleServer[0]?.name).toBe("web.run");
    expect(foundBySingleServer[0]?.inputSchema).toBeDefined();
  });

  test("buildToolReminderPrompt điều chỉnh lời nhắc theo loại tool vừa chạy (shell vs coding vs web/MCP)", () => {
    const webReminder = buildToolReminderPrompt({
      recentToolNames: ["web.run"],
      hasApplyPatchTool: true,
    });
    expect(webReminder).toContain("Kết quả công cụ lượt trước");
    expect(webReminder).not.toContain("mã thoát");
    expect(webReminder).not.toContain("mỗi lượt 1 file");

    const shortRunReminder = buildToolReminderPrompt({
      recentToolNames: ["run"],
      hasApplyPatchTool: true,
    });
    expect(shortRunReminder).not.toContain("mã thoát");

    const shellReminder = buildToolReminderPrompt({
      recentToolNames: ["exec_command"],
      hasApplyPatchTool: true,
    });
    expect(shellReminder).toContain("mã thoát `0` hoặc output trống = thành công");
    expect(shellReminder).toContain("mỗi lượt 1 file");

    const patchReminder = buildToolReminderPrompt({
      recentToolNames: ["apply_patch"],
      hasApplyPatchTool: true,
    });
    expect(patchReminder).not.toContain("mã thoát");
    expect(patchReminder).toContain("mỗi lượt 1 file");
  });

  test("SkillPromptBuilder bỏ path plugin cache, gom nhóm gọn và hỗ trợ cả $skill lẫn /skill", () => {
    const builder = new SkillPromptBuilder();
    const skills: any[] = [
      {
        name: "diagnostics-analyzer",
        description: "Tra cứu diagnostics",
        shortPath: "r1/diagnostics-analyzer/SKILL.md",
        absolutePath: "/repo/app/.agents/skills/diagnostics-analyzer/SKILL.md",
        source: "workspace",
      },
      {
        name: "gemini-image",
        description: "Tạo ảnh",
        shortPath: "r2/gemini-image/SKILL.md",
        absolutePath: "/Users/dev/.codex/skills/gemini-image/SKILL.md",
        source: "user",
      },
      {
        name: "pdf",
        description: "PDF",
        shortPath: "pdf/SKILL.md",
        absolutePath: "/Users/dev/.codex/plugins/cache/openai-primary-runtime/pdf/26.1216.10124/skills/pdf/SKILL.md",
        source: "user",
      },
      {
        name: "documents",
        description: "Docs",
        shortPath: "documents/SKILL.md",
        absolutePath: "/Users/dev/.codex/plugins/cache/openai-primary-runtime/documents/26.1216.10124/skills/documents/SKILL.md",
        source: "user",
      },
      {
        name: "spreadsheets",
        description: "Sheets",
        shortPath: "spreadsheets/SKILL.md",
        absolutePath: "/Users/dev/.codex/plugins/cache/openai-primary-runtime/spreadsheets/26.1216.10124/skills/spreadsheets/SKILL.md",
        source: "user",
      },
      {
        name: "presentations",
        description: "Slides",
        shortPath: "presentations/SKILL.md",
        absolutePath: "/Users/dev/.codex/plugins/cache/openai-primary-runtime/presentations/26.1216.10124/skills/presentations/SKILL.md",
        source: "user",
      },
    ];

    const section = builder.buildAvailableSkillsSection(skills);
    expect(section).toContain("- Dự án: diagnostics-analyzer");
    expect(section).toContain("- Cá nhân: gemini-image");
    expect(section).toContain("+4 skill");
    expect(section).not.toContain("/plugins/cache/");

    const mentions = builder.extractExplicitSkillMentions(
      "Dùng /diagnostics-analyzer và $gemini-image cho file /usr/local/bin/node",
    );
    expect(mentions).toContain("diagnostics-analyzer");
    expect(mentions).toContain("gemini-image");
    // Chỉ resolve skill có thật trong mergedSkills, không resolve /usr
    const resolved = builder.resolveExplicitSkillMentions(
      "Dùng /diagnostics-analyzer cho file /usr/bin",
      skills,
      [],
      createDefaultSkillsSettings(),
      () => "# Skill content",
    );
    expect(resolved.map((s) => s.name)).toEqual(["diagnostics-analyzer"]);
  });

  test("sanitizeCodexBoilerplate lọc sạch chỉ dẫn nội bộ Persistent mode / update_up_next", () => {
    const raw = [
      "- In Persistent mode, when the requested result is ready and only follow-up monitoring remains, share the usable result in chat. Before waiting, call update_up_next with result_ready: true, a short status, and a history_summary describing the result and next check. Correct any validation error before waiting. Omit result_ready for earlier waits and all later checks.",
      "",
      "# Quy Tắc Dự Án",
      "- Luôn dùng Node.js.",
    ].join("\n");

    const cleaned = sanitizeCodexBoilerplate(raw);
    expect(cleaned).not.toContain("update_up_next");
    expect(cleaned).not.toContain("Persistent mode");
    expect(cleaned).toContain("Luôn dùng Node.js.");
  });

  test("InternalBridgeToolHandler hỗ trợ tools.describe list/server/cap và skills.describe list/read song song", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-skill-read-"));
    try {
      const skillFile = join(dir, "SKILL.md");
      writeFileSync(skillFile, "# Diagnostics Analyzer\nChạy inspect-diagnostics.mjs để soi log.");

      const manyTools: any[] = Array.from({ length: 30 }, (_, idx) => ({
        kind: "function",
        identity: {
          name: `mcp__desktop__action_${idx}`,
          qualifiedName: `mcp__desktop__action_${idx}`,
        },
        description: `Desktop action number ${idx} with detailed explanation`,
        rawParameters: {
          type: "object",
          properties: {
            target: { type: "string", description: "Target element ".repeat(8) },
            options: { type: "object", description: "Extra options ".repeat(8) },
          },
          required: ["target"],
        },
      }));

      // 1. List theo server + đọc skill song song trong 1 dispatch
      const result = internalBridgeToolHandler.dispatch(
        [
          { name: "tools.describe", arguments: { server: "mcp__desktop", limit: 5 } },
          { name: "skills.describe", arguments: { names: ["diagnostics-analyzer"] } },
        ],
        {
          activeTools: manyTools,
          availableSkills: [
            {
              name: "diagnostics-analyzer",
              description: "Tra cứu log diagnostics",
              shortPath: "diagnostics-analyzer/SKILL.md",
              absolutePath: skillFile,
              source: "workspace",
            },
          ],
          skillsSettings: createDefaultSkillsSettings(),
          maxPayloadChars: 8_000,
        },
      );

      expect(result.results).toHaveLength(2);
      expect(result.results[0]?.toolName).toBe("tools.describe");
      expect((result.results[0]?.payload.tools as any[]).length).toBe(5);
      expect(result.results[0]?.payload.truncated).toBe(true);

      expect(result.results[1]?.toolName).toBe("skills.describe");
      const foundSkills = result.results[1]?.payload.found as Array<{ name: string; body: string }>;
      expect(foundSkills[0]?.name).toBe("diagnostics-analyzer");
      expect(foundSkills[0]?.body).toContain("inspect-diagnostics.mjs");

      // 2. Full catalog bị cap an toàn khi vượt maxPayloadChars
      const fullRes = internalBridgeToolHandler.dispatch(
        [{ name: "tools.describe", arguments: { full: 1 } }],
        {
          activeTools: manyTools,
          maxPayloadChars: 2_500,
        },
      );
      expect(fullRes.results[0]?.payload.truncated).toBe(true);
      expect(Array.isArray(fullRes.results[0]?.payload.remainingToolsSummary)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebTurnEngine xử lý song song tools.describe và skills.describe trong 1 lượt web không phát ra Codex", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-engine-skill-"));
    try {
      const skillPath = join(dir, "SKILL.md");
      writeFileSync(skillPath, "# Hướng dẫn kiểm tra\nChạy lệnh `bun test` ngay.");

      const capturedPrompts: string[] = [];
      let step = 0;

      const definition: WebProviderDefinition = {
        id: "test-web",
        assistantName: "Gemini",
        logPrefix: "test-on-demand",
        policies: { manageLauncherLeaseInEngine: false, maxFormatRetries: 1 },
        conversation: { resolveConversationKey: () => "conv_on_demand_1" },
        browser: {
          launcherProviderId: "gemini",
          connectorIdentity: "test-web",
          executeTurn: async ({ prompt }) => {
            capturedPrompts.push(prompt);
            step += 1;
            if (step === 1) {
              return {
                rawResponse: [
                  "````markdown",
                  "<webResponse>",
                  '<tool_call>{"name":"tools.describe"}</tool_call>',
                  '<tool_call>{"name":"skills.describe","arguments":{"names":["my-runbook"]}}</tool_call>',
                  "</webResponse>",
                  "````",
                ].join("\n"),
                conversationId: "web_od_1",
              };
            }
            return {
              rawResponse:
                "````markdown\n<webResponse>\nĐã tra xong MCP và đọc xong SKILL.md.\n</webResponse>\n````",
              conversationId: "web_od_1",
            };
          },
        },
      };

      const engine = new WebTurnEngine(
        definition,
        undefined,
        undefined,
        new TurnTraceRecorder({ enabled: false }),
        new WebPromptSessionStore(),
      );

      const parsed = parseRequest({
        model: "gemini/pro",
        input: [
          {
            type: "message",
            role: "developer",
            content: `<skills_instructions>\n### Skill roots\n- \`r1\` = \`${dir}\`\n### Available skills\n- my-runbook: Runbook test. (file: ${skillPath})\n</skills_instructions>`,
            internal_chat_message_metadata_passthrough: {
              content_item_kinds: ["host_skills.instructions"],
            },
          },
          {
            type: "message",
            role: "user",
            content: "Kiểm tra giúp mình nhé",
            internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
          },
        ],
      } as any);

      const events: AdapterEvent[] = [];
      await engine.runTurn(
        parsed,
        { headers: new Headers(), abortSignal: new AbortController().signal },
        (ev) => events.push(ev),
      );

      expect(capturedPrompts).toHaveLength(2);
      expect(capturedPrompts[1]).toContain("Kết quả tra cứu #1 (tools.describe):");
      expect(capturedPrompts[1]).toContain("Kết quả tra cứu #2 (skills.describe):");
      expect(capturedPrompts[1]).toContain("Chạy lệnh `bun test` ngay.");
      expect(capturedPrompts[1]).not.toContain("tool_resule");
      expect(events.some((e) => e.type === "tool_call_start")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebPromptSessionStore bỏ qua dòng Thời gian khi tính environmentDigest và chống lặp workspaceMemoryHint", () => {
    const store = new WebPromptSessionStore();
    const baseNorm: any = {
      threadId: "th_env",
      collaborationMode: "default",
      activeCodingTools: [],
      priorHistory: [],
      trailingToolResults: [],
      latestUserInstruction: "chào",
      environmentContext: [
        "- Thư mục làm việc (cwd): /repo/demo",
        "- Shell: zsh",
        "- Thời gian: 2026-12-17 09:18:02 (Asia/Ho_Chi_Minh)",
        '- Quyền chạy lệnh: Chế độ "Approve for me"',
      ].join("\n"),
    };

    const dir1 = store.resolveTurnDirectives("s1", {
      isNewConversation: true,
      normalized: baseNorm,
      workspaceMemoryDigest: "mem_digest_1",
    });
    expect(dir1.includeEnvironment).toBe(true);
    expect(dir1.includeWorkspaceMemoryHint).toBe(true);

    store.commitTurnPrompt("s1", baseNorm, [], undefined, {
      workspaceMemoryDigest: "mem_digest_1",
    });

    // Turn 2: chỉ đổi giây trong Thời gian -> KHÔNG được lặp environment hay workspaceMemoryHint!
    const normTurn2SameEnv: any = {
      ...baseNorm,
      latestUserInstruction: "commit cho tôi nhé",
      environmentContext: [
        "- Thư mục làm việc (cwd): /repo/demo",
        "- Shell: zsh",
        "- Thời gian: 2026-12-17 09:24:20 (Asia/Ho_Chi_Minh)",
        '- Quyền chạy lệnh: Chế độ "Approve for me"',
      ].join("\n"),
    };

    const dir2 = store.resolveTurnDirectives("s1", {
      isNewConversation: false,
      normalized: normTurn2SameEnv,
      workspaceMemoryDigest: "mem_digest_1",
    });
    expect(dir2.includeEnvironment).toBe(false);
    expect(dir2.includeWorkspaceMemoryHint).toBe(false);

    // Turn 3: user đổi permission mode -> PHẢI bật lại includeEnvironment!
    const normTurn3ChangedPerm: any = {
      ...normTurn2SameEnv,
      environmentContext: [
        "- Thư mục làm việc (cwd): /repo/demo",
        "- Shell: zsh",
        "- Thời gian: 2026-12-17 09:25:00 (Asia/Ho_Chi_Minh)",
        '- Quyền chạy lệnh: Chế độ "Full access"',
      ].join("\n"),
    };
    const dir3 = store.resolveTurnDirectives("s1", {
      isNewConversation: false,
      normalized: normTurn3ChangedPerm,
      workspaceMemoryDigest: "mem_digest_2",
    });
    expect(dir3.includeEnvironment).toBe(true);
    expect(dir3.includeWorkspaceMemoryHint).toBe(true);
  });

  test("TaskAnchorBuilder không đếm gộp bước của tác vụ cũ sau final_answer vào tác vụ mới", () => {
    const normalized: any = {
      threadId: "th_boundary",
      collaborationMode: "default",
      activeCodingTools: [],
      latestUserInstruction: "commit cho tôi nhé",
      trailingToolResults: [
        { callId: "c_new_1", toolName: "exec_command", output: "Process exited with code 0" },
      ],
      priorHistory: [
        { role: "user", content: "đánh giá thay đổi hiện tại cho tôi", isUserText: true },
        { role: "assistant", toolName: "exec_command", callId: "c_old_1", content: '{"cmd":"git diff"}' },
        { role: "tool", callId: "c_old_1", content: "diff..." },
        { role: "assistant", toolName: "exec_command", callId: "c_old_2", content: '{"cmd":"cat a.ts"}' },
        { role: "tool", callId: "c_old_2", content: "code..." },
        { role: "assistant", toolName: "exec_command", callId: "c_old_3", content: '{"cmd":"bun test"}' },
        { role: "tool", callId: "c_old_3", content: "pass" },
        { role: "assistant", content: "Approve được về mặt code." },
        // User turn "commit cho tôi nhé" đã tách sang latestUserInstruction, chỉ có 1 lệnh mới
        { role: "assistant", toolName: "exec_command", callId: "c_new_1", content: '{"cmd":"git commit"}' },
      ],
    };

    const anchor = taskAnchorBuilder.build({
      normalized,
      isNewConversation: false,
      isImplementingPlan: false,
      hasToolResults: true,
    });
    // Tác vụ mới chỉ mới có 1 bước (c_new_1), chưa đạt ngưỡng 4 bước -> phải trả rỗng!
    expect(anchor).toBe("");
  });

  test("parseStrictWebResponse chấp nhận tool_call không có arguments, single-quote apply_patch và nhắc <step_note>", () => {
    const noArgs = parseStrictWebResponse(
      '````markdown\n<webResponse>\n<tool_call>{"name":"skills.list"}</tool_call>\n</webResponse>\n````',
    );
    expect(noArgs.kind).toBe("tool_calls");
    if (noArgs.kind === "tool_calls") {
      expect(noArgs.calls[0]?.name).toBe("skills.list");
      expect(noArgs.calls[0]?.arguments).toEqual({});
    }

    const singleQuotePatch = parseStrictWebResponse(
      [
        "````markdown",
        "<webResponse>",
        "<custom_tool_call name='apply_patch' >",
        "*** Begin Patch",
        "*** Add File: demo.txt",
        "+hello",
        "*** End Patch",
        "</custom_tool_call>",
        "</webResponse>",
        "````",
      ].join("\n"),
    );
    expect(singleQuotePatch.kind).toBe("tool_calls");

    const missingEnv = parseStrictWebResponse(
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>',
    );
    expect(missingEnv.kind).toBe("protocol_error");
    if (missingEnv.kind === "protocol_error") {
      expect(missingEnv.message).toContain("<step_note>");
      expect(missingEnv.message).not.toContain("<commentary>");
    }
  });

  test("validateWebToolCall không dump toàn bộ danh sách lớn khi UNKNOWN_TOOL và buildApplyPatchErrorRecoveryHint khớp OS", () => {
    const bigTools: CodexTool[] = Array.from({ length: 25 }, (_, i) => ({
      name: `mcp__server__tool_${i}`,
      description: `Tool ${i}`,
      parameters: { type: "object", properties: {} },
    }));

    const res = validateWebToolCall("non_existent_tool", {}, bigTools);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("UNKNOWN_TOOL");
      expect(res.message).toContain("+17 lệnh khác");
      expect(res.message).toContain("tools.describe");
      expect(res.message).not.toContain("mcp__server__tool_24");
    }

    const macHint = buildApplyPatchErrorRecoveryHint({ isWindowsShell: false, hasReadFileTool: false });
    expect(macHint).toContain("nl -ba");
    expect(macHint).not.toContain("Get-Content");
    expect(macHint).not.toContain("read_file");

    const winHint = buildApplyPatchErrorRecoveryHint({ isWindowsShell: true, hasReadFileTool: true });
    expect(winHint).toContain("Get-Content");
    expect(winHint).toContain("read_file");
  });

  test("WebToolBridge tự mở rộng query tool_search dạng mcp__* namespace, server nhỏ trả thẳng inputSchema và MCP TOOL DELTA giữ trọn mô tả sandbox", () => {
    const deferredNamespaces = [
      "mcp__codex_app: Check the user's local date and timezone.",
      "mcp__node_repl: Use `js` for `node_repl` execution with top-level await.",
      "mcp__codex_schedule: Tools in the mcp__codex_schedule namespace.",
    ];

    // 1. Tự mở rộng query tên namespace ẩn sang từ khóa chức năng, giữ nguyên query tự nhiên
    expect(
      WebToolBridge.normalizeToolSearchQuery("mcp__codex_app", deferredNamespaces),
    ).toBe("codex app Check the user's local date and timezone");
    expect(
      WebToolBridge.normalizeToolSearchQuery("mcp__node_repl", deferredNamespaces),
    ).toBe("Use js for node repl execution with top-level await");
    expect(
      WebToolBridge.normalizeToolSearchQuery("mcp__codex_schedule", deferredNamespaces),
    ).toBe("codex schedule");
    expect(
      WebToolBridge.normalizeToolSearchQuery("local date timezone", deferredNamespaces),
    ).toBe("local date timezone");

    const mappedSearch = WebToolBridge.mapToolCall(
      { name: "tool_search", arguments: { query: "mcp__codex_app", limit: 5 } },
      [
        {
          name: "tool_search",
          description: "Search deferred tools",
          parameters: {
            type: "object",
            properties: { query: { type: "string" }, limit: { type: "integer" } },
            required: ["query"],
          },
        },
      ],
      { deferredNamespaces },
    );
    expect(JSON.parse(mappedSearch.arguments).query).toBe(
      "codex app Check the user's local date and timezone",
    );

    // 2. tools.describe({ server }) cho server nhỏ (<= 3 lệnh) trả thẳng full found + inputSchema
    const smallServerTools: any[] = [
      {
        kind: "function",
        identity: { namespace: "mcp__cua_repl", name: "js", qualifiedName: "mcp__cua_repl.js" },
        description: "Run CUA JS",
        rawParameters: {
          type: "object",
          properties: { code: { type: "string" } },
          required: ["code"],
        },
      },
      {
        kind: "function",
        identity: { namespace: "mcp__cua_repl", name: "js_reset", qualifiedName: "mcp__cua_repl.js_reset" },
        description: "Reset CUA session",
        rawParameters: { type: "object", properties: {} },
      },
    ];
    const smallServerRes = internalBridgeToolHandler.dispatch(
      [{ name: "tools.describe", arguments: { server: "mcp__cua_repl" } }],
      { activeTools: smallServerTools },
    );
    const foundSmall = smallServerRes.results[0]?.payload.found as Array<{
      name: string;
      inputSchema?: Record<string, unknown>;
    }>;
    expect(foundSmall).toHaveLength(2);
    expect(foundSmall[0]?.inputSchema).toBeDefined();
    const followUp = internalBridgeToolHandler.formatFollowUpPrompt(smallServerRes, {
      anchor: "---\nNhắc nhanh",
    });
    expect(followUp).toContain("Kết quả tra cứu (tools.describe):");
    expect(followUp).not.toContain("Mình gửi kết quả tool_result nhé");

    // 3. [MCP TOOL DELTA] giữ mô tả dài tới 360 ký tự, lược hậu tố plugin và bỏ inputSchema rỗng
    const longReplDesc =
      "Execute JavaScript in a persistent node_repl with top-level await. Top-level bindings persist until js_reset or an idle reset and can be redeclared. Use const for stable values and let for changing values. Use dynamic imports such as await import('node:process') or await import('node:os') instead of global process. This tool is part of plugin `node-repl-tools`.";
    const deltaText = mcpToolCatalogRenderer.renderToolDelta({
      currentTools: [],
      addedTools: [
        {
          kind: "function",
          identity: { namespace: "mcp__node_repl", name: "js", qualifiedName: "mcp__node_repl.js" },
          description: longReplDesc,
          rawParameters: {
            type: "object",
            properties: { code: { type: "string" } },
            required: ["code"],
          },
        },
        {
          kind: "function",
          identity: { namespace: "mcp__codex_app", name: "list_projects", qualifiedName: "mcp__codex_app.list_projects" },
          description: "List workspace projects. This tool is part of plugin `codex-app-tools`.",
          rawParameters: { type: "object", properties: {} },
        },
      ],
    });
    expect(deltaText).toContain("await import('node:process')");
    expect(deltaText).not.toContain("This tool is part of plugin");
    const parsedDeltaJson = JSON.parse(deltaText.match(/```json\n([\s\S]+?)\n```/)![1]!);
    expect(parsedDeltaJson.added[0].inputSchema).toBeDefined();
    expect(parsedDeltaJson.added[1].inputSchema).toBeUndefined();

    // 4. tool_search_output có callSummary, không còn bảo gọi tools.describe và gợi ý query lại khi rỗng
    const searchRaw = CodexRawPayload.from({
      model: "gemini/4-neon",
      input: [
        { type: "message", role: "user", content: "test mcp" },
        {
          type: "tool_search_call",
          call_id: "ts_1",
          arguments: { query: "local date timezone" },
        },
        {
          type: "tool_search_call",
          call_id: "ts_2",
          arguments: { query: "mcp__codex_schedule" },
        },
        {
          type: "tool_search_output",
          call_id: "ts_1",
          status: "completed",
          tools: [{ type: "function", name: "mcp__codex_app.list_projects" }],
        },
        {
          type: "tool_search_output",
          call_id: "ts_2",
          status: "completed",
          tools: [],
        },
      ],
    });
    const trailing = CodexPayloadNormalizer.extractTrailingToolResults(searchRaw);
    expect(trailing).toHaveLength(2);
    expect(trailing[0]?.callSummary).toBe("local date timezone");
    expect(trailing[0]?.output).toContain("[MCP TOOL DELTA]");
    expect(trailing[0]?.output).not.toContain("use tools.describe if you need inputSchema");
    expect(trailing[1]?.callSummary).toBe("mcp__codex_schedule");
    expect(trailing[1]?.output).toContain("descriptive English capability keywords");
  });
});
