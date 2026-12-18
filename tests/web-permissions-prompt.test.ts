import { describe, expect, test } from "bun:test";
import {
  CodexPayloadNormalizer,
  CodexRawPayload,
  mcpToolCatalogRenderer,
  promptCompiler,
  WebPromptSessionStore,
} from "../src/adapters/web";
import {
  APPROVAL_REJECTED_HINT,
  SANDBOX_AUTO_REVIEW_ESCALATION_HINT,
  SANDBOX_BLOCKED_NO_ESCALATION_HINT,
  SANDBOX_ESCALATION_HINT,
  SANDBOX_REQUEST_PERMISSIONS_HINT,
} from "../src/adapters/web/prompt/templates";
import { parseRequest } from "../src/responses/parser";

function makeExecTool() {
  return {
    type: "function",
    name: "exec_command",
    description: "Run CLI command",
    parameters: {
      type: "object",
      properties: {
        cmd: { type: "string" },
        workdir: { type: "string" },
        yield_time_ms: { type: "number" },
        max_output_tokens: { type: "number" },
        sandbox_permissions: { type: "string", enum: ["use_default", "require_escalated"] },
        justification: { type: "string" },
        prefix_rule: { type: "array", items: { type: "string" } },
      },
      required: ["cmd"],
    },
  };
}

function makeEnvMessage(cwd = "/repo/demo", includeProtected = true) {
  const protectedXml = includeProtected
    ? `<permission_profile type="managed"><file_system type="restricted"><entry access="read"><special>:root</special></entry><entry access="write"><path>${cwd}</path></entry><entry access="read"><path>${cwd}/.git</path></entry><entry access="read"><path>${cwd}/.agents</path></entry><entry access="read"><path>${cwd}/.codex</path></entry></file_system></permission_profile>`
    : "";
  return {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text: `<environment_context>\n  <cwd>${cwd}</cwd>\n  <shell>zsh</shell>\n  <current_date>2026-12-17</current_date>\n  <timezone>Asia/Ho_Chi_Minh</timezone>\n  <filesystem>${protectedXml}</filesystem>\n</environment_context>`,
      },
    ],
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: ["environments.environment_context"],
    },
  };
}

function makePermMessage(body: string) {
  return {
    type: "message",
    role: "developer",
    content: [
      {
        type: "input_text",
        text: `<permissions instructions>\n${body}\n</permissions instructions>`,
      },
    ],
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: ["permissions.instructions"],
    },
  };
}

describe("Web Permission & Approval Two-Layer Prompt Tests", () => {
  test("Approve for me (workspace-write + auto_review): giữ giọng tự nhiên, bảo vệ .git/.agents/.codex và lộ sandbox_permissions/justification", () => {
    const rawWire: any = {
      model: "gemini/4-hydrogen",
      tools: [makeExecTool()],
      input: [
        makePermMessage(
          "Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `workspace-write`: The sandbox permits reading files, and editing files in `cwd` and `writable_roots`. Editing files in other directories requires approval. Network access is restricted.\n# Escalation Requests\nProvide `sandbox_permissions` = `\"require_escalated\"`.\n`approvals_reviewer` is `auto_review`: Sandbox escalations will be reviewed.",
        ),
        makeEnvMessage(),
        { type: "message", role: "user", content: "xin chào" },
      ],
    };

    const parsed = parseRequest(rawWire);
    const normalized = CodexPayloadNormalizer.normalize(CodexRawPayload.from(rawWire), { parsed });

    expect(normalized.permissionContext).toEqual({
      sandboxMode: "workspace-write",
      approvalMechanism: "escalate_auto_review",
      protectedReadOnlySubpaths: [".git", ".agents", ".codex"],
    });
    expect(normalized.environmentContext).toContain('chế độ "Approve for me"');
    expect(normalized.environmentContext).toContain(".git, .agents, .codex được bảo vệ chỉ đọc");
    expect(normalized.environmentContext).toContain('sandbox_permissions="require_escalated"');
    expect(normalized.environmentContext).toContain("Nếu bị từ chối duyệt thì đừng chạy lại y hệt");

    const compiled = promptCompiler.compile({
      parsed,
      normalized,
      isNewConversation: true,
      includePersonalization: false,
      includeSkills: false,
    });
    expect(compiled.finalPrompt).toContain("`sandbox_permissions`, `justification`");
    expect(compiled.finalPrompt).not.toContain("<permissions instructions>");
  });

  test("Ask for approval (workspace-write + escalate_user): hướng dẫn xin duyệt trực tiếp và lộ sandbox_permissions/justification", () => {
    const rawWire: any = {
      model: "gemini/4-hydrogen",
      tools: [makeExecTool()],
      input: [
        makePermMessage(
          "Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `workspace-write`: The sandbox permits reading files, and editing files in `cwd` and `writable_roots`. Editing files in other directories requires approval. Network access is restricted.\n# Escalation Requests\nProvide `sandbox_permissions` = `\"require_escalated\"` and `justification`.",
        ),
        makeEnvMessage("/repo/demo", false),
        { type: "message", role: "user", content: "kiểm tra repo" },
      ],
    };

    const parsed = parseRequest(rawWire);
    const normalized = CodexPayloadNormalizer.normalize(CodexRawPayload.from(rawWire), { parsed });

    expect(normalized.permissionContext).toEqual({
      sandboxMode: "workspace-write",
      approvalMechanism: "escalate_user",
    });
    expect(normalized.environmentContext).toContain('chế độ "Ask for approval"');
    expect(normalized.environmentContext).toContain("để app hiện nút cho mình duyệt nha");

    const catalog = mcpToolCatalogRenderer.renderInitialCatalog({
      tools: normalized.activeCodingTools,
      permissionContext: normalized.permissionContext,
    });
    expect(catalog).toContain("`sandbox_permissions`, `justification`");
  });

  test("Full access (danger-full-access + never): dặn tuyệt đối không truyền sandbox_permissions và ẨN khỏi chữ ký exec_command dù schema có field", () => {
    const rawWire: any = {
      model: "gemini/4-hydrogen",
      tools: [makeExecTool()],
      input: [
        makePermMessage(
          "Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never. Do not provide the `sandbox_permissions` for any reason, commands will be rejected.",
        ),
        makeEnvMessage("/repo/demo", false),
        { type: "message", role: "user", content: "cài dependencies" },
      ],
    };

    const parsed = parseRequest(rawWire);
    const normalized = CodexPayloadNormalizer.normalize(CodexRawPayload.from(rawWire), { parsed });

    expect(normalized.permissionContext).toEqual({
      sandboxMode: "danger-full-access",
      approvalMechanism: "never",
    });
    expect(normalized.environmentContext).toContain("toàn quyền (Full access)");
    expect(normalized.environmentContext).toContain("đừng truyền tham số sandbox_permissions");

    const catalog = mcpToolCatalogRenderer.renderInitialCatalog({
      tools: normalized.activeCodingTools,
      permissionContext: normalized.permissionContext,
    });
    expect(catalog).not.toContain("`sandbox_permissions`");
    expect(catalog).not.toContain("`justification`");
  });

  test("Granular + request_permissions tool (Codex Desktop App): phân loại đúng, ưu tiên core tool request_permissions và ẩn sandbox_permissions", () => {
    const requestPermTool = {
      type: "function",
      name: "request_permissions",
      description: "Request extra network or filesystem permissions",
      parameters: {
        type: "object",
        properties: {
          permissions: { type: "object" },
          scope: { type: "string" },
        },
        required: ["permissions"],
      },
    };
    const rawWire: any = {
      model: "gemini/4-hydrogen",
      tools: [makeExecTool(), requestPermTool],
      input: [
        makePermMessage(
          "Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `workspace-write`: The sandbox permits reading files, and editing files in `cwd` and `writable_roots`.\n# Approval Requests\nApproval policy is `granular`. Categories set to `false` are automatically rejected instead of prompting the user.\nThese approval categories may still prompt the user when needed:\n- `request_permissions`\n- `mcp_elicitations`\nThese approval categories are automatically rejected instead of prompting the user:\n- `sandbox_approval`\n- `rules`\n# request_permissions Tool\nThe built-in `request_permissions` tool is available in this session.",
        ),
        makeEnvMessage("/repo/demo", false),
        { type: "message", role: "user", content: "fetch api" },
      ],
    };

    const parsed = parseRequest(rawWire);
    const normalized = CodexPayloadNormalizer.normalize(CodexRawPayload.from(rawWire), { parsed });

    expect(normalized.permissionContext?.approvalMechanism).toBe("granular_request_permissions");
    expect(normalized.environmentContext).toContain("gọi tool request_permissions trước");

    const catalog = mcpToolCatalogRenderer.renderInitialCatalog({
      tools: normalized.activeCodingTools,
      permissionContext: normalized.permissionContext,
    });
    expect(catalog).toContain("- `request_permissions` (`permissions*`, `scope`):");
    expect(catalog).not.toContain("`sandbox_permissions`");

    // Nếu request có danh sách tool thực tế nhưng KHÔNG có request_permissions -> không xúi gọi tool ảo
    const withoutToolWire: any = {
      ...rawWire,
      tools: [makeExecTool()],
    };
    const normWithoutTool = CodexPayloadNormalizer.normalize(CodexRawPayload.from(withoutToolWire), {
      parsed: parseRequest(withoutToolWire),
    });
    expect(normWithoutTool.permissionContext?.approvalMechanism).toBe("granular_blocked");
    expect(normWithoutTool.permissionContext?.hasRequestPermissionsTool).toBeUndefined();
    expect(normWithoutTool.environmentContext).not.toContain("gọi tool request_permissions");
  });

  test("Granular + sandbox_approval: true (Telegram Assistant): phân loại escalate_user và kích hoạt SANDBOX_ESCALATION_HINT khi curl gặp lỗi mạng", () => {
    const rawWire: any = {
      model: "gemini/4-hydrogen",
      tools: [makeExecTool()],
      input: [
        makePermMessage(
          [
            "Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `workspace-write`: The sandbox permits reading files, and editing files in `cwd` and `writable_roots`. Network access is restricted.",
            "# Approval Requests",
            "Approval policy is `granular`. Categories set to `false` are automatically rejected instead of prompting the user.",
            "These approval categories may still prompt the user when needed:",
            "- `sandbox_approval`",
            "- `request_permissions`",
            "- `mcp_elicitations`",
            "These approval categories are automatically rejected instead of prompting the user:",
            "- `rules`",
            "- `skill_approval`",
          ].join("\n"),
        ),
        makeEnvMessage("/Users/test/CodexAssistant", false),
        { type: "message", role: "user", content: "dịch bài viết trên X" },
        {
          type: "function_call",
          call_id: "call_curl_1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "curl -sL https://api.fxtwitter.com/demo/status/1" }),
        },
        {
          type: "function_call_output",
          call_id: "call_curl_1",
          output: "Process exited with code 6\ncurl: (6) Could not resolve host: api.fxtwitter.com",
        },
      ],
    };

    const parsed = parseRequest(rawWire);
    const normalized = CodexPayloadNormalizer.normalize(CodexRawPayload.from(rawWire), { parsed });
    expect(normalized.permissionContext?.approvalMechanism).toBe("escalate_user");
    expect(normalized.environmentContext).toContain('chế độ "Ask for approval"');
    expect(normalized.environmentContext).toContain('sandbox_permissions="require_escalated"');

    const compiled = promptCompiler.compile({
      parsed,
      normalized,
      isNewConversation: false,
      includePersonalization: false,
      includeSkills: false,
    });
    expect(compiled.finalPrompt).toContain(SANDBOX_ESCALATION_HINT);
  });

  test("Đổi mode giữa phiên (Full access -> Approve for me): lấy block <permissions instructions> mới nhất và WebPromptSessionStore tự bật includeEnvironment", () => {
    const sessionStore = new WebPromptSessionStore();

    const turn1Wire: any = {
      model: "gemini/4-hydrogen",
      tools: [makeExecTool()],
      input: [
        makePermMessage(
          "`sandbox_mode` is `danger-full-access`: No filesystem sandboxing.\nApproval policy is currently never. Do not provide the `sandbox_permissions` for any reason.",
        ),
        makeEnvMessage("/repo/demo", false),
        { type: "message", role: "user", content: "Turn 1" },
      ],
    };
    const norm1 = CodexPayloadNormalizer.normalize(CodexRawPayload.from(turn1Wire), {
      parsed: parseRequest(turn1Wire),
    });
    sessionStore.commitTurnPrompt("conv-1", norm1);

    // Turn 2: không đổi dropdown -> includeEnvironment = false
    const dirSame = sessionStore.resolveTurnDirectives("conv-1", {
      normalized: norm1,
      isNewConversation: false,
    });
    expect(dirSame.includeEnvironment).toBe(false);

    // Turn 3: user đổi dropdown sang Approve for me -> Codex nối thêm block permissions mới
    const turn3Wire: any = {
      model: "gemini/4-hydrogen",
      tools: [makeExecTool()],
      input: [
        ...turn1Wire.input,
        { type: "message", role: "assistant", content: "Chào bạn!" },
        makePermMessage(
          "`sandbox_mode` is `workspace-write`: The sandbox permits reading files.\n# Escalation Requests\n`approvals_reviewer` is `auto_review`.",
        ),
        { type: "message", role: "user", content: "Turn 3" },
      ],
    };
    const norm3 = CodexPayloadNormalizer.normalize(CodexRawPayload.from(turn3Wire), {
      parsed: parseRequest(turn3Wire),
    });
    expect(norm3.permissionContext?.approvalMechanism).toBe("escalate_auto_review");

    const dirChanged = sessionStore.resolveTurnDirectives("conv-1", {
      normalized: norm3,
      isNewConversation: false,
    });
    expect(dirChanged.includeEnvironment).toBe(true);
  });

  test("Lớp động (Just-in-Time Hint): phân biệt auto_review vs Ask for approval, khi bị reject, granular và chống false-positive exit code 0", () => {
    const requestPermTool = {
      type: "function",
      name: "request_permissions",
      description: "Request extra permissions",
      parameters: { type: "object", properties: { permissions: { type: "object" } }, required: ["permissions"] },
    };
    const buildToolResultTurn = (permBody: string, toolOutput: string, extraTools: any[] = []) => {
      const rawWire: any = {
        model: "gemini/4-hydrogen",
        tools: [makeExecTool(), ...extraTools],
        input: [
          makePermMessage(permBody),
          makeEnvMessage("/repo/demo", false),
          { type: "message", role: "user", content: "Chạy lệnh kiểm tra" },
          {
            type: "function_call",
            call_id: "call_1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "curl https://example.com" }),
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: toolOutput,
          },
        ],
      };
      const parsed = parseRequest(rawWire);
      const normalized = CodexPayloadNormalizer.normalize(CodexRawPayload.from(rawWire), { parsed });
      return promptCompiler.compile({
        parsed,
        normalized,
        isNewConversation: false,
        includePersonalization: false,
        includeSkills: false,
      });
    };

    // 1a. Sandbox chặn ở Approve for me (auto_review) -> SANDBOX_AUTO_REVIEW_ESCALATION_HINT
    const escalatedAutoReview = buildToolResultTurn(
      "`sandbox_mode` is `workspace-write`.\n# Escalation Requests\n`approvals_reviewer` is `auto_review`.",
      "Process exited with code 6\ncurl: (6) Could not resolve host: example.com",
    );
    expect(escalatedAutoReview.finalPrompt).toContain(SANDBOX_AUTO_REVIEW_ESCALATION_HINT);
    expect(escalatedAutoReview.finalPrompt).not.toContain(SANDBOX_ESCALATION_HINT);

    // 1b. Sandbox chặn ở Ask for approval (escalate_user) -> SANDBOX_ESCALATION_HINT
    const escalatedUser = buildToolResultTurn(
      "`sandbox_mode` is `workspace-write`.\n# Escalation Requests",
      "Process exited with code 6\ncurl: (6) Could not resolve host: example.com",
    );
    expect(escalatedUser.finalPrompt).toContain(SANDBOX_ESCALATION_HINT);
    expect(escalatedUser.finalPrompt).not.toContain(SANDBOX_AUTO_REVIEW_ESCALATION_HINT);

    // 2. Bị từ chối duyệt -> APPROVAL_REJECTED_HINT (ưu tiên cao nhất, chống loop)
    const rejected = buildToolResultTurn(
      "`sandbox_mode` is `workspace-write`.\n# Escalation Requests\n`approvals_reviewer` is `auto_review`.",
      "exec command rejected by user: Operation not permitted",
    );
    expect(rejected.finalPrompt).toContain(APPROVAL_REJECTED_HINT);
    expect(rejected.finalPrompt).not.toContain(SANDBOX_AUTO_REVIEW_ESCALATION_HINT);

    // 3a. Sandbox chặn ở granular + có tool request_permissions thật -> SANDBOX_REQUEST_PERMISSIONS_HINT
    const granular = buildToolResultTurn(
      "`sandbox_mode` is `workspace-write`.\nApproval policy is `granular`.\n# request_permissions Tool",
      "Process exited with code 1\nError: EROFS: read-only file system",
      [requestPermTool],
    );
    expect(granular.finalPrompt).toContain(SANDBOX_REQUEST_PERMISSIONS_HINT);

    // 3b. Sandbox chặn ở granular nhưng activeCodingTools không có request_permissions -> SANDBOX_BLOCKED_NO_ESCALATION_HINT
    const granularMissingTool = buildToolResultTurn(
      "`sandbox_mode` is `workspace-write`.\nApproval policy is `granular`.\n# request_permissions Tool",
      "Process exited with code 1\nError: EROFS: read-only file system",
    );
    expect(granularMissingTool.finalPrompt).toContain(SANDBOX_BLOCKED_NO_ESCALATION_HINT);

    // 4. Sandbox chặn ở workspace-write + never -> SANDBOX_BLOCKED_NO_ESCALATION_HINT
    const neverMode = buildToolResultTurn(
      "`sandbox_mode` is `workspace-write`.\nApproval policy is currently never. Do not provide the `sandbox_permissions` for any reason.",
      "Process exited with code 1\nOperation not permitted",
    );
    expect(neverMode.finalPrompt).toContain(SANDBOX_BLOCKED_NO_ESCALATION_HINT);

    // 5. Grep ra chuỗi "Permission denied" nhưng exit code 0 -> KHÔNG false-positive
    const grepSuccess = buildToolResultTurn(
      "`sandbox_mode` is `workspace-write`.\n# Escalation Requests",
      "Process exited with code 0\nsrc/err.ts:10: // Handle Permission denied error",
    );
    expect(grepSuccess.scenario).toBe("TOOL_RESULT_CONTINUATION");
    expect(grepSuccess.finalPrompt).not.toContain(SANDBOX_ESCALATION_HINT);
    expect(grepSuccess.finalPrompt).not.toContain(APPROVAL_REJECTED_HINT);
  });
});
