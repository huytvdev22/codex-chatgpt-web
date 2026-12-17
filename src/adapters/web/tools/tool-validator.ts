import { mcpSettingsStore } from "../../../mcp";
import type { CodexTool } from "../../../types";
import { SafeCommandGuard } from "./safe-command-guard";
import { WebToolRegistry } from "./web-tool-registry";

export interface ToolValidationSuccess {
  ok: true;
}

export interface ToolValidationFailure {
  ok: false;
  code: "UNKNOWN_TOOL" | "MISSING_ARGUMENT" | "INVALID_ARGUMENT";
  message: string;
}

export type ToolValidationResult = ToolValidationSuccess | ToolValidationFailure;

const BRIDGE_TOOLS = WebToolRegistry.BRIDGE_TOOLS;

function requireString(args: Record<string, unknown>, key: string): ToolValidationResult {
  return typeof args[key] === "string" && (args[key] as string).length > 0
    ? { ok: true }
    : { ok: false, code: "MISSING_ARGUMENT", message: `Tool argument ${key} must be a non-empty string.` };
}

function validateApplyPatch(args: Record<string, unknown>): ToolValidationResult {
  const required = requireString(args, "input");
  if (!required.ok) return required;

  const lines = (args.input as string).trim().split(/\r?\n/);
  if (lines[0] !== "*** Begin Patch" || lines[lines.length - 1] !== "*** End Patch") {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "apply_patch.input must contain a complete *** Begin Patch ... *** End Patch envelope.",
    };
  }
  if (lines.slice(1, -1).some(line => line === "*** Begin Patch" || line === "*** End Patch")) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "apply_patch.input must contain exactly one outer patch envelope.",
    };
  }
  return { ok: true };
}

function validateExecCommand(args: Record<string, unknown>): ToolValidationResult {
  const command = requireString(args, "cmd");
  if (!command.ok) return command;

  const cmd = String(args.cmd || "");
  const safety = SafeCommandGuard.validateShellCommand(cmd);
  if (!safety.allowed) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: `Lệnh exec_command bị từ chối do vi phạm quy tắc an toàn [${safety.rule}]: ${safety.message} ${safety.guidance}`,
    };
  }

  const permission = args.sandbox_permissions;
  if (
    permission !== undefined
    && permission !== "use_default"
    && permission !== "require_escalated"
  ) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.sandbox_permissions must be use_default or require_escalated.",
    };
  }

  if (
    permission === "require_escalated"
    && (
      typeof args.justification !== "string"
      || args.justification.trim().length === 0
    )
  ) {
    return {
      ok: false,
      code: "MISSING_ARGUMENT",
      message: "exec_command.justification is required for require_escalated.",
    };
  }

  if (args.justification !== undefined && typeof args.justification !== "string") {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.justification must be a string.",
    };
  }

  if (args.prefix_rule !== undefined) {
    if (
      !Array.isArray(args.prefix_rule)
      || args.prefix_rule.length === 0
      || args.prefix_rule.some(
        value => typeof value !== "string" || value.trim().length === 0
      )
    ) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        message: "exec_command.prefix_rule must be a non-empty string array.",
      };
    }

    if (permission !== "require_escalated") {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        message: "exec_command.prefix_rule is only valid with require_escalated.",
      };
    }
  }

  if (args.workdir !== undefined && typeof args.workdir !== "string") {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.workdir must be a string.",
    };
  }

  if (args.shell !== undefined && typeof args.shell !== "string") {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.shell must be a string.",
    };
  }

  if (args.tty !== undefined && typeof args.tty !== "boolean") {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.tty must be a boolean.",
    };
  }

  if (args.login !== undefined && typeof args.login !== "boolean") {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.login must be a boolean.",
    };
  }

  if (args.yield_time_ms !== undefined && typeof args.yield_time_ms !== "number") {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.yield_time_ms must be a number.",
    };
  }

  if (
    args.max_output_tokens !== undefined
    && typeof args.max_output_tokens !== "number"
  ) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "exec_command.max_output_tokens must be a number.",
    };
  }

  return { ok: true };
}

/** Validate tool inventory và các trường bắt buộc sau normalization, trước mapping/execution. */
export function validateWebToolCall(
  name: string,
  args: Record<string, unknown>,
  clientTools: CodexTool[] = []
): ToolValidationResult {
  const isAdvertised = WebToolRegistry.isClientToolAdvertised(name, clientTools);

  if (!isAdvertised) {
    const mcpSettings = mcpSettingsStore.getSnapshot().settings;
    const visibleClientTools = clientTools.filter((tool) => {
      const shortName = tool.name.replace(/^functions\./, "");
      const wireName = tool.namespace ? `${tool.namespace}.${shortName}` : shortName;
      return !mcpSettingsStore.isToolHidden(
        {
          kind: "function",
          identity: {
            ...(tool.namespace ? { namespace: tool.namespace } : {}),
            name: shortName,
            qualifiedName: wireName,
          },
          description: tool.description || "",
          rawParameters: tool.parameters || {},
        },
        mcpSettings,
      );
    });
    const visibleNames = visibleClientTools.map((t) =>
      t.namespace ? `${t.namespace}.${t.name}` : t.name.replace(/^functions\./, ""),
    );
    const lowerReq = name.trim().toLowerCase();
    const matchedClose = visibleNames.filter(
      (candidate) =>
        candidate.toLowerCase().includes(lowerReq) ||
        lowerReq.includes(candidate.toLowerCase()),
    );
    const MAX_SUGGESTED_TOOLS = 8;
    const previewNames =
      visibleNames.length <= MAX_SUGGESTED_TOOLS
        ? visibleNames
        : [
            ...matchedClose,
            ...visibleNames.filter((n) => !matchedClose.includes(n)),
          ].slice(0, MAX_SUGGESTED_TOOLS);
    const overflowCount = Math.max(0, visibleNames.length - previewNames.length);
    const availableTools =
      previewNames.length > 0
        ? ` Các công cụ khả dụng: [${previewNames.join(", ")}${overflowCount > 0 ? `, ... (+${overflowCount} lệnh khác, gọi tools.describe với {"list":1} để xem)` : ""}].`
        : "";
    return {
      ok: false,
      code: "UNKNOWN_TOOL",
      message: `Công cụ '${name}' không được Codex IDE hỗ trợ hoặc chưa được kích hoạt ở lượt này.${availableTools}`,
    };
  }

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, code: "INVALID_ARGUMENT", message: "Tool arguments must be a JSON object." };
  }

  switch (name) {
    case "read_file":
    case "write_file":
    case "view_image": {
      const pathResult = requireString(args, "path");
      if (!pathResult.ok) return pathResult;
      if (name === "write_file" && typeof args.content !== "string") {
        return { ok: false, code: "MISSING_ARGUMENT", message: "write_file.content must be a string." };
      }
      if (name === "write_file" && args.content_encoding !== undefined
        && args.content_encoding !== "plain" && args.content_encoding !== "base64") {
        return { ok: false, code: "INVALID_ARGUMENT", message: "write_file.content_encoding must be plain or base64." };
      }
      return { ok: true };
    }
    case "apply_patch":
      return validateApplyPatch(args);
    case "exec_command":
    case "run_command":
      return validateExecCommand(args);
    case "grep_code":
      return requireString(args, "query");
    case "create_goal":
      return requireString(args, "objective");
    case "update_goal":
      return requireString(args, "status");
    default:
      return { ok: true };
  }
}

export { BRIDGE_TOOLS };
