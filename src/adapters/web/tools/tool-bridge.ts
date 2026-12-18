
import type { CodexTool } from "../../../types";
import { SafeCommandGuard } from "./safe-command-guard";
import { normalizeWebToolArguments } from "./argument-normalizer";
import { decodeWebContent } from "./content-decoder";
import { validateWebToolCall } from "./tool-validator";
import { buildCodexExecCommandArguments } from "./approval-policy";
import { WebToolRegistry } from "./web-tool-registry";

export { SafeCommandGuard } from "./safe-command-guard";
export { normalizeFileContent, type NormalizeFileContentOptions } from "./content-decoder";

export interface WebRawToolCall {
  name: string;
  arguments: Record<string, unknown> | string;
}

export interface WebMappedToolCall {
  name: string;
  arguments: string;
}

export interface RequestUserInputOption {
  label: string;
  description?: string;
}

export interface RequestUserInputQuestion {
  id: string;
  header: string;
  question: string;
  is_other?: boolean;
  is_secret?: boolean;
  options: RequestUserInputOption[];
}

/**
 * Chuẩn hóa tham số cho request_user_input (Interactive User Interview Wizard)
 * Đảm bảo tương thích hoàn hảo với schema của Codex Rust binary:
 * - Hỗ trợ cả questions dạng mảng lẫn câu hỏi đơn lẻ truyền trực tiếp ở root (question / prompt)
 * - Tự động trích xuất header từ category, topic, title hoặc 3-4 từ đầu của câu hỏi
 * - Chuẩn hóa options: hỗ trợ cả string array lẫn object array { label, description }
 * - Mặc định gán is_other = true để người dùng có ô nhập tự do hoặc Skip
 */
export function normalizeRequestUserInputArgs(args: Record<string, any>): { questions: RequestUserInputQuestion[] } {
  let rawList: any[] = [];
  if (Array.isArray(args.questions)) {
    rawList = args.questions;
  } else if (args.question || args.prompt || args.title || args.message) {
    rawList = [args];
  } else if (Array.isArray(args.items) || Array.isArray(args.choices)) {
    rawList = [args];
  }

  const questions: RequestUserInputQuestion[] = rawList.map((item, idx) => {
    if (typeof item !== "object" || item === null) {
      return {
        id: `q_${idx + 1}`,
        header: `Question ${idx + 1}`,
        question: String(item ?? ""),
        is_other: true,
        is_secret: false,
        options: [],
      };
    }

    const id = String(item.id || item.name || item.key || `q_${idx + 1}`);
    const questionText = String(item.question || item.prompt || item.title || item.message || "");
    let headerText = String(item.header || item.category || item.topic || item.title || "");
    if (!headerText) {
      const words = questionText.trim().split(/\s+/).slice(0, 4).join(" ");
      headerText = words ? (words.length > 25 ? words.slice(0, 25) : words) : `Question ${idx + 1}`;
    }

    const isOther = typeof item.is_other === "boolean" ? item.is_other : true;
    const isSecret = Boolean(item.is_secret || item.secret || false);

    const rawOptions = Array.isArray(item.options)
      ? item.options
      : Array.isArray(item.choices)
        ? item.choices
        : Array.isArray(item.items)
          ? item.items
          : Array.isArray(item.answers)
            ? item.answers
            : [];

    const options: RequestUserInputOption[] = rawOptions.map((opt: any) => {
      if (typeof opt === "string") {
        return {
          label: opt,
          description: "",
        };
      }
      if (typeof opt === "object" && opt !== null) {
        return {
          label: String(opt.label || opt.name || opt.title || opt.text || ""),
          description: String(opt.description || opt.desc || opt.detail || opt.details || ""),
        };
      }
      return {
        label: String(opt ?? ""),
        description: "",
      };
    });

    return {
      id,
      header: headerText,
      question: questionText,
      is_other: isOther,
      is_secret: isSecret,
      options,
    };
  });

  return { questions };
}

/**
 * Cầu nối native-first giữa Web Provider và Codex runtime.
 * Adapter chỉ chuẩn hóa, kiểm tra capability và forward tool call;
 * Codex chịu trách nhiệm thực thi, sandbox, approval và hành vi theo hệ điều hành.
 */
export class WebToolBridge {
  /**
   * Chuẩn hóa query `tool_search` khi model truyền nguyên tên deferred namespace (vd `mcp__codex_app`,
   * `mcp__node_repl`) thay vì từ khóa mô tả chức năng: bỏ prefix `mcp__`, tách dấu gạch dưới và
   * nối thêm câu mô tả ngắn của namespace đó (nếu có trong `deferredNamespaces`) để tăng tỷ lệ khớp.
   */
  static normalizeToolSearchQuery(
    rawQuery: string,
    deferredNamespaces?: readonly string[],
  ): string {
    const trimmed = String(rawQuery || "").trim();
    if (!trimmed || /\s/.test(trimmed)) {
      return trimmed;
    }

    const lower = trimmed.toLowerCase();
    const parsedEntries = (deferredNamespaces ?? [])
      .map((entry) => WebToolRegistry.parseDeferredNamespaceEntry(entry))
      .filter((entry) => Boolean(entry.name));

    const matchedEntry = parsedEntries.find((entry) => {
      const entryLower = entry.name.toLowerCase();
      return (
        entryLower === lower ||
        entryLower.replace(/^mcp__/, "") === lower.replace(/^mcp__/, "")
      );
    });

    const isRawMcpNamespace = /^mcp__[a-z0-9_.-]+$/i.test(trimmed);
    if (!matchedEntry && !isRawMcpNamespace) {
      return trimmed;
    }

    const readableBase = (matchedEntry?.name || trimmed)
      .replace(/^mcp__/i, "")
      .replace(/[_./-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const desc = matchedEntry?.description?.trim() || "";
    const isGenericDesc =
      !desc ||
      desc.toLowerCase().replace(/\.+$/, "") ===
        `tools in the ${(matchedEntry?.name || "").toLowerCase()} namespace`;

    if (isGenericDesc) {
      return readableBase || trimmed;
    }

    const firstClause = (
      desc.split(/(?:\.\s+|\s*;\s*)/)[0]?.replace(/\.+$/, "") || desc
    )
      .replace(/[`"]/g, "")
      .replace(/[_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90)
      .trim();

    if (!firstClause) {
      return readableBase || trimmed;
    }
    if (
      readableBase &&
      !firstClause.toLowerCase().includes(readableBase.toLowerCase())
    ) {
      return `${readableBase} ${firstClause}`.trim();
    }
    return firstClause;
  }

  /**
   * Chuẩn hóa và forward tool call sang đúng native tool do Codex quảng bá.
   */
  static mapToolCall(
    raw: WebRawToolCall,
    clientTools: CodexTool[] = [],
    options?: { deferredNamespaces?: readonly string[] },
  ): WebMappedToolCall {

    const normalized = normalizeWebToolArguments(raw.name, raw.arguments);
    const toolName = normalized.name;
    let parsedArgs: Record<string, any> = normalized.arguments;
    if (toolName === "write_file") {
      parsedArgs.content = decodeWebContent(parsedArgs.content, {
        encoding: String(parsedArgs.content_encoding || "plain"),
      });
      delete parsedArgs.content_encoding;
    }

    const validation = validateWebToolCall(toolName, parsedArgs, clientTools);
    if (!validation.ok) {
      if (validation.code === "UNKNOWN_TOOL") {
        throw new Error(
          `[Web Tool Capability Error] Client does not advertise native ${toolName}; platform-specific shell fallback is disabled.`
        );
      }
      throw new Error(`[Web Tool Validation Error] ${validation.code}: ${validation.message}`);
    }

    const matchedClientTool =
      WebToolRegistry.findMatchingClientTool(toolName, clientTools) ||
      WebToolRegistry.findMatchingClientTool(raw.name, clientTools);

    // Native-first forwarding: Web adapter chỉ chuẩn hóa và kiểm tra giao thức, còn Codex runtime
    // chịu trách nhiệm thực thi tool, xử lý hệ điều hành, sandbox, approval và UI lifecycle.
    // Không hạ cấp các semantic tools như read_file/list_dir thành shell command.
    if (!matchedClientTool) {
      throw new Error(
        `[Web Tool Capability Error] Client does not advertise native ${toolName}; platform-specific shell fallback is disabled.`
      );
    }

    const mappedWireName = WebToolRegistry.toCodexWireToolName(matchedClientTool);

    // Xử lý riêng biệt cho apply_patch (công cụ native của Codex để hiển thị diff +X -Y và Undo)
    if (toolName === "apply_patch" || toolName === "applypatch") {
      const patch = String(parsedArgs.input).trim();
      parsedArgs = { ...parsedArgs, input: patch };

      console.log(`[WEB TOOL BRIDGE] Mapped apply_patch -> native apply_patch (diff widget enabled)`);
      return {
        name: "apply_patch",
        arguments: JSON.stringify({ input: patch }),
      };
    }

    if (toolName === "request_user_input") {
      parsedArgs = normalizeRequestUserInputArgs(parsedArgs);
    }

    if (toolName === "tool_search" && typeof parsedArgs.query === "string") {
      const expandedQuery = WebToolBridge.normalizeToolSearchQuery(
        parsedArgs.query,
        options?.deferredNamespaces,
      );
      if (expandedQuery && expandedQuery !== parsedArgs.query) {
        console.log(
          `[WEB TOOL BRIDGE] Expanded namespace tool_search query "${parsedArgs.query}" -> "${expandedQuery}"`,
        );
        parsedArgs = { ...parsedArgs, query: expandedQuery };
      }
    }

    if (toolName === "exec_command" || toolName === "run_command") {
      const cmd = String(parsedArgs.cmd || parsedArgs.command || "");
      const commandValidation = SafeCommandGuard.validateShellCommand(cmd);
      if (!commandValidation.allowed) {
        throw new Error(
          `[Web Safe Command Error] ${commandValidation.rule}: ${commandValidation.message} ${commandValidation.guidance}`
        );
      }
      parsedArgs = buildCodexExecCommandArguments(parsedArgs, cmd);
    }

    console.log(`[WEB TOOL BRIDGE] Forwarded ${toolName} -> native ${mappedWireName}`);
    return {
      name: mappedWireName,
      arguments: JSON.stringify(parsedArgs),
    };
  }
}
