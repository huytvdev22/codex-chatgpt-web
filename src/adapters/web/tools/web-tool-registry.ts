import { mcpSettingsStore, type McpBridgeSettings } from "../../../mcp";
import { namespacedToolName, type CodexTool } from "../../../types";
import type { NormalizedTool } from "../normalization/canonical-types";

export const INTERNAL_TOOL_DESCRIBE_NAME = "tools.describe";
export const INTERNAL_SKILL_DESCRIBE_NAME = "skills.describe";
export type WebToolTier = "core" | "extended";

export interface McpToolSummaryEntry {
  name: string;
  kind: "function" | "custom";
  server?: string;
  tier: WebToolTier;
  description: string;
}

export interface ToolSummaryListResult {
  tools: McpToolSummaryEntry[];
  total: number;
  truncated?: boolean;
  deferredNamespaces?: Array<{ name: string; description?: string }>;
}

export interface McpToolFullSpec {
  name: string;
  kind: "function" | "custom";
  namespace?: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolDescribeLookupResult {
  found: McpToolFullSpec[];
  notFound: Array<{ requestedName: string; suggestions: string[] }>;
}

const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  readfile: "read_file",
  listdir: "list_dir",
  searchfiles: "search_files",
  grepcode: "grep_code",
  gitstatus: "git_status",
  gitdiff: "git_diff",
  execcommand: "exec_command",
  execute_command: "exec_command",
  executecommand: "exec_command",
  run_command: "exec_command",
  runcommand: "exec_command",
  run_cmd: "exec_command",
  runcmd: "exec_command",
  bash: "exec_command",
  shell: "exec_command",
  terminal: "exec_command",
  applypatch: "apply_patch",
  writefile: "write_file",
  requestuserinput: "request_user_input",
  tools_describe: INTERNAL_TOOL_DESCRIBE_NAME,
  describe_tools: INTERNAL_TOOL_DESCRIBE_NAME,
  "tools.list": INTERNAL_TOOL_DESCRIBE_NAME,
  tools_list: INTERNAL_TOOL_DESCRIBE_NAME,
  list_tools: INTERNAL_TOOL_DESCRIBE_NAME,
  skills_describe: INTERNAL_SKILL_DESCRIBE_NAME,
  describe_skills: INTERNAL_SKILL_DESCRIBE_NAME,
  "skills.list": INTERNAL_SKILL_DESCRIBE_NAME,
  skills_list: INTERNAL_SKILL_DESCRIBE_NAME,
  list_skills: INTERNAL_SKILL_DESCRIBE_NAME,
  "skills.read": INTERNAL_SKILL_DESCRIBE_NAME,
  skills_read: INTERNAL_SKILL_DESCRIBE_NAME,
  read_skill: INTERNAL_SKILL_DESCRIBE_NAME,
};

const BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "list_dir",
  "search_files",
  "grep_code",
  "git_status",
  "git_diff",
  "run_command",
  "exec_command",
  "write_file",
  "apply_patch",
  "write_stdin",
  "view_image",
  "request_user_input",
  "create_goal",
  "update_goal",
  "get_goal",
  "tool_search",
]);

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "list_dir",
  "search_files",
  "grep_code",
  "git_status",
  "git_diff",
  "view_file",
  "view_image",
  "grep_search",
  "read_url_content",
  "get_goal",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

const CORE_TIER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "exec_command",
  "apply_patch",
  "exec",
  "write_stdin",
  "request_user_input",
  "request_permissions",
  "read_file",
  "write_file",
  "list_dir",
  "search_files",
  "grep_code",
  "git_status",
  "git_diff",
  "view_image",
  "image_gen.imagegen",
  "tool_search",
  "schedule",
  "codex_schedule.schedule",
  "mcp__codex_schedule__schedule",
]);

const CANONICAL_CURATED_DESCRIPTIONS: Readonly<Record<string, string>> = {
  exec_command:
    "Chạy câu lệnh CLI không tương tác trong shell/cwd đã khai báo. Chỉ dùng khi không có semantic tool phù hợp.",
  write_stdin:
    "Gửi thêm dữ liệu hoặc đọc tiếp output của phiên exec_command đang chạy qua session_id.",
  list_mcp_resources:
    "Liệt kê resource do MCP server cung cấp.",
  list_mcp_resource_templates:
    "Liệt kê resource template do MCP server cung cấp.",
  read_mcp_resource:
    "Đọc một MCP resource bằng server và URI chính xác.",
  request_user_input:
    "Mở hộp thoại wizard hỏi người dùng chốt lựa chọn/thông tin quan trọng.",
  request_permissions:
    "Xin thêm quyền mạng hoặc đọc/ghi ngoài thư mục dự án trước khi chạy lệnh (khi phiên hỗ trợ).",
  apply_patch:
    "Tạo hoặc sửa 1 file mỗi lượt bằng raw patch (freeform *** Begin Patch ... *** End Patch, không bọc JSON).",
  view_image:
    "Mở ảnh cục bộ để kiểm tra trực quan.",
  get_goal:
    "Đọc trạng thái goal hiện tại khi workflow goal được sử dụng.",
  create_goal:
    "Tạo goal mới khi được yêu cầu rõ ràng.",
  update_goal:
    "Cập nhật trạng thái goal hiện tại.",
  "web.run":
    "Truy cập web khi cần thông tin trực tuyến hoặc nguồn bên ngoài.",
  "image_gen.imagegen":
    "Tạo hoặc chỉnh sửa hình ảnh khi người dùng yêu cầu.",
  tool_search:
    "Tìm và nạp thêm các deferred tools (như multi_agent_v1 hoặc extra MCP) cho lượt tiếp theo — truyền query bằng từ khóa mô tả chức năng (tiếng Anh, vd 'local date timezone', 'node repl js'), không truyền nguyên tên prefix mcp__*.",
  schedule:
    "Hẹn giờ chờ bất đồng bộ (1–3600 giây) trước khi tự đánh thức lượt tiếp theo để kiểm tra tiến độ tác vụ nền. Ưu tiên dùng thay cho sleep trong shell.",
  "codex_schedule.schedule":
    "Hẹn giờ chờ bất đồng bộ (1–3600 giây) trước khi tự đánh thức lượt tiếp theo để kiểm tra tiến độ tác vụ nền. Ưu tiên dùng thay cho sleep trong shell.",
  mcp__codex_schedule__schedule:
    "Hẹn giờ chờ bất đồng bộ (1–3600 giây) trước khi tự đánh thức lượt tiếp theo để kiểm tra tiến độ tác vụ nền. Ưu tiên dùng thay cho sleep trong shell.",
};

const MAX_COMPACT_DESCRIPTION_CHARS = 240;
const MAX_FULL_DESCRIPTION_CHARS = 1_200;

/**
 * Single Source of Truth cho toàn bộ metadata, phân tầng Tier, alias,
 * validation matching và MCP schema lookup của Web Adapter.
 */
export class WebToolRegistry {
  static readonly ALIASES = TOOL_NAME_ALIASES;
  static readonly BRIDGE_TOOLS = BRIDGE_TOOLS;
  static readonly READ_ONLY_TOOLS = READ_ONLY_TOOLS;
  static readonly CORE_TOOL_NAMES = CORE_TIER_TOOL_NAMES;

  static isInternalDescribeTool(name?: string): boolean {
    if (!name || typeof name !== "string") return false;
    return this.normalizeToolName(name) === INTERNAL_TOOL_DESCRIBE_NAME;
  }

  static isInternalSkillTool(name?: string): boolean {
    if (!name || typeof name !== "string") return false;
    return this.normalizeToolName(name) === INTERNAL_SKILL_DESCRIBE_NAME;
  }

  static isInternalBridgeTool(name?: string): boolean {
    return this.isInternalDescribeTool(name) || this.isInternalSkillTool(name);
  }

  static extractToolGroupKey(tool: NormalizedTool): string | undefined {
    const wireName = tool.identity.qualifiedName || tool.identity.name;
    const mcpMatch = wireName.match(/^mcp__([a-zA-Z0-9._-]+?)(?:__|\.)/);
    if (mcpMatch?.[1]) {
      return `mcp__${mcpMatch[1]}`;
    }
    if (tool.identity.namespace && tool.identity.namespace !== "functions") {
      return tool.identity.namespace;
    }
    if (/^(?:list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$/i.test(wireName)) {
      return "mcp_resources";
    }
    return undefined;
  }

  static parseDeferredNamespaceEntry(raw: string): { name: string; description?: string } {
    const trimmed = String(raw || "").trim();
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      return { name: trimmed };
    }
    const name = trimmed.slice(0, colonIdx).trim();
    const description = trimmed.slice(colonIdx + 1).replace(/\s+/g, " ").trim();
    return {
      name,
      ...(description ? { description } : {}),
    };
  }

  static listToolsSummary(
    activeTools: NormalizedTool[],
    options?: {
      server?: string;
      query?: string;
      limit?: number;
      deferredNamespaces?: readonly string[];
      mcpSettings?: McpBridgeSettings;
    },
  ): ToolSummaryListResult {
    const effectiveSettings = options?.mcpSettings ?? mcpSettingsStore.getSnapshot().settings;
    const visibleTools = mcpSettingsStore.filterVisibleTools(activeTools, effectiveSettings);
    const serverFilter = options?.server?.trim().toLowerCase();
    const queryFilter = options?.query?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(options?.limit ?? 40, 100));

    const matched: McpToolSummaryEntry[] = [];
    for (const tool of visibleTools) {
      const wireName = tool.identity.qualifiedName || tool.identity.name;
      const groupKey = this.extractToolGroupKey(tool);
      const description = this.getCuratedDescription(tool, true);

      if (serverFilter) {
        const normalizedServerFilter = serverFilter.replace(/^mcp__/, "");
        const groupNormalized = (groupKey ?? "").toLowerCase().replace(/^mcp__/, "");
        const wireLower = wireName.toLowerCase();
        const matchesServer =
          groupNormalized === normalizedServerFilter ||
          (groupKey?.toLowerCase() === serverFilter) ||
          wireLower.startsWith(`mcp__${normalizedServerFilter}__`) ||
          wireLower.startsWith(`mcp__${normalizedServerFilter}.`) ||
          wireLower.startsWith(`${serverFilter}.`);
        if (!matchesServer) continue;
      }

      if (queryFilter) {
        const haystack = `${wireName} ${groupKey ?? ""} ${description}`.toLowerCase();
        if (!haystack.includes(queryFilter)) continue;
      }

      matched.push({
        name: wireName,
        kind: tool.kind,
        ...(groupKey ? { server: groupKey } : {}),
        tier: this.getTier(tool, effectiveSettings),
        description,
      });
    }

    const truncated = matched.length > limit;
    const deferredEntries = (options?.deferredNamespaces ?? [])
      .map((item) => this.parseDeferredNamespaceEntry(item))
      .filter((entry) => {
        if (!entry.name) return false;
        if (serverFilter) {
          const nsNorm = entry.name.toLowerCase().replace(/^mcp__/, "");
          const filterNorm = serverFilter.replace(/^mcp__/, "");
          if (nsNorm !== filterNorm && !entry.name.toLowerCase().includes(serverFilter)) {
            return false;
          }
        }
        if (queryFilter) {
          const hay = `${entry.name} ${entry.description ?? ""}`.toLowerCase();
          if (!hay.includes(queryFilter)) return false;
        }
        return true;
      });

    return {
      tools: matched.slice(0, limit),
      total: matched.length,
      ...(truncated ? { truncated: true } : {}),
      ...(deferredEntries.length > 0 ? { deferredNamespaces: deferredEntries } : {}),
    };
  }

  static normalizeToolName(name: string): string {
    const raw = name.trim();
    const withoutNamespace = raw.startsWith("functions.")
      ? raw.slice("functions.".length)
      : raw;
    const lower = withoutNamespace.toLowerCase();
    return (
      TOOL_NAME_ALIASES[lower] ||
      TOOL_NAME_ALIASES[withoutNamespace] ||
      withoutNamespace
    );
  }

  static extractMcpShortName(rawName: string): string | undefined {
    return mcpSettingsStore.extractMcpShortName(rawName);
  }

  static isReadOnlyTool(name?: string): boolean {
    if (!name || typeof name !== "string") return false;
    const normalized = this.normalizeToolName(name).toLowerCase();
    return READ_ONLY_TOOLS.has(normalized) || READ_ONLY_TOOLS.has(name.trim().toLowerCase());
  }

  static getTier(tool: NormalizedTool, mcpSettings?: McpBridgeSettings): WebToolTier {
    const wireName = tool.identity.qualifiedName || tool.identity.name;
    if (!tool.identity.namespace && CORE_TIER_TOOL_NAMES.has(tool.identity.name)) {
      return "core";
    }
    if (CORE_TIER_TOOL_NAMES.has(wireName)) {
      return "core";
    }
    const effectiveSettings = mcpSettings ?? mcpSettingsStore.getSnapshot().settings;
    if (mcpSettingsStore.isToolPinned(tool, effectiveSettings)) {
      return "core";
    }
    return "extended";
  }

  static cleanDescription(name: string, rawDesc?: string): string {
    if (!rawDesc) return "No description provided.";
    let desc = rawDesc.trim();
    desc = desc
      .replace(/¨C[a-zA-Z0-9_-]+C/g, "")
      .replace(/\s*This tool is part of plugin `[^`]+`\.?/gi, "")
      .replace(/\s{2,}/g, " ")
      .trim();

    if (name.includes("exec_command") || name.includes("execcommand")) {
      const firstPart = desc.split(/Windows safety rules:/i)[0].trim();
      if (firstPart) desc = firstPart;
    }

    if (name.includes("web") || desc.includes("## Examples") || desc.includes("---")) {
      desc = desc.split("\n---")[0].split("\n##")[0].trim();
    }

    if (name.includes("goal") && desc.length > 200) {
      desc = desc.split("\n\n")[0] || desc.slice(0, 200);
    }

    if (name.includes("request_user_input") && desc.length > 250) {
      desc = desc.split("\n\n")[0] || desc.slice(0, 200);
    }

    return desc.trim();
  }

  static getCuratedDescription(
    tool: NormalizedTool,
    compact: boolean,
    maxCharsOverride?: number,
  ): string {
    const wireName = tool.identity.qualifiedName || tool.identity.name;
    const curated =
      CANONICAL_CURATED_DESCRIPTIONS[wireName] ||
      CANONICAL_CURATED_DESCRIPTIONS[tool.identity.name];
    if (curated) return curated;

    const raw = (tool.description || "Không có mô tả.")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const cleaned = this.cleanDescription(wireName, raw);
    const maxChars =
      typeof maxCharsOverride === "number" && maxCharsOverride > 0
        ? maxCharsOverride
        : compact
          ? MAX_COMPACT_DESCRIPTION_CHARS
          : MAX_FULL_DESCRIPTION_CHARS;
    return cleaned.length > maxChars
      ? `${cleaned.slice(0, maxChars).trimEnd()}…`
      : cleaned;
  }

  static findMatchingClientTool(
    requestedName: string,
    clientTools: CodexTool[] = [],
    options?: { allowMcpShortNameFallback?: boolean },
  ): CodexTool | undefined {
    const clean = requestedName.startsWith("functions.")
      ? requestedName.slice("functions.".length)
      : requestedName;

    const exact = clientTools.find(tool => {
      const dotted = tool.namespace ? `${tool.namespace}.${tool.name}` : tool.name;
      const underscored = namespacedToolName(tool.namespace, tool.name);
      return (
        (!tool.namespace && tool.name === clean) ||
        dotted === clean ||
        underscored === clean ||
        tool.name === requestedName
      );
    });
    if (exact) return exact;

    const shortMatches = clientTools.filter(tool => tool.name === clean);
    if (shortMatches.length === 1) return shortMatches[0];
    if (shortMatches.length > 1) return undefined;

    const allowFallback =
      options?.allowMcpShortNameFallback ?? mcpSettingsStore.getSnapshot().settings.shortNameFallback;
    if (!allowFallback) return undefined;

    const exactMcpSuffixMatches = clientTools.filter(tool => {
      const mcpShort = mcpSettingsStore.extractMcpShortName(tool.name);
      return mcpShort !== undefined && mcpShort === clean;
    });
    if (exactMcpSuffixMatches.length === 1) return exactMcpSuffixMatches[0];
    if (exactMcpSuffixMatches.length > 1) return undefined;

    const lowerClean = clean.toLowerCase();
    const ciMcpSuffixMatches = clientTools.filter(tool => {
      const mcpShort = mcpSettingsStore.extractMcpShortName(tool.name);
      return mcpShort !== undefined && mcpShort.toLowerCase() === lowerClean;
    });
    return ciMcpSuffixMatches.length === 1 ? ciMcpSuffixMatches[0] : undefined;
  }

  static isClientToolAdvertised(
    requestedName: string,
    clientTools: CodexTool[] = [],
    options?: { allowMcpShortNameFallback?: boolean },
  ): boolean {
    if (clientTools.length === 0) {
      return BRIDGE_TOOLS.has(this.normalizeToolName(requestedName));
    }
    return this.findMatchingClientTool(requestedName, clientTools, options) !== undefined;
  }

  static toCodexWireToolName(tool: CodexTool): string {
    return namespacedToolName(tool.namespace, tool.name);
  }

  static buildFullMcpToolDefinition(tool: NormalizedTool): McpToolFullSpec {
    const wireName = tool.identity.qualifiedName || tool.identity.name;
    const description = this.getCuratedDescription(tool, false);

    if (tool.kind === "custom") {
      return {
        name: wireName,
        kind: "custom",
        ...(tool.identity.namespace ? { namespace: tool.identity.namespace } : {}),
        description,
        inputSchema: {
          type: "object",
          properties: {
            input: {
              type: "string",
              description:
                wireName === "apply_patch"
                  ? "Raw patch bắt đầu bằng *** Begin Patch và kết thúc bằng *** End Patch (đặt trực tiếp trong <custom_tool_call name=\"apply_patch\">)."
                  : "Raw freeform text input.",
            },
          },
          required: ["input"],
        },
      };
    }

    return {
      name: wireName,
      kind: "function",
      ...(tool.identity.namespace ? { namespace: tool.identity.namespace } : {}),
      description,
      inputSchema:
        tool.rawParameters && Object.keys(tool.rawParameters).length > 0
          ? tool.rawParameters
          : { type: "object", properties: {} },
    };
  }

  static describeTools(
    requestedNames: string[],
    activeTools: NormalizedTool[],
    options?: { allowMcpShortNameFallback?: boolean },
  ): ToolDescribeLookupResult {
    const found: McpToolFullSpec[] = [];
    const notFound: Array<{ requestedName: string; suggestions: string[] }> = [];
    const seen = new Set<string>();
    const allowFallback =
      options?.allowMcpShortNameFallback ?? mcpSettingsStore.getSnapshot().settings.shortNameFallback;

    for (const rawName of requestedNames) {
      const trimmed = String(rawName || "").trim();
      if (!trimmed) continue;

      if (trimmed === "*" || trimmed.toLowerCase() === "all") {
        for (const tool of activeTools) {
          const key = tool.identity.qualifiedName;
          if (!seen.has(key)) {
            seen.add(key);
            found.push(this.buildFullMcpToolDefinition(tool));
          }
        }
        continue;
      }

      const clean = trimmed.startsWith("functions.")
        ? trimmed.slice("functions.".length)
        : trimmed;
      const lower = clean.toLowerCase();

      let matched = activeTools.find(tool => {
        const dotted = tool.identity.qualifiedName;
        const underscored = tool.identity.namespace
          ? `${tool.identity.namespace}__${tool.identity.name}`
          : tool.identity.name;
        return (
          dotted === clean ||
          underscored === clean ||
          dotted.toLowerCase() === lower ||
          underscored.toLowerCase() === lower ||
          tool.identity.name === clean
        );
      });

      if (!matched && allowFallback) {
        const exactSuffix = activeTools.filter(tool => {
          const mcpShort = mcpSettingsStore.extractMcpShortName(tool.identity.name);
          return mcpShort !== undefined && mcpShort === clean;
        });
        if (exactSuffix.length === 1) {
          matched = exactSuffix[0];
        } else if (exactSuffix.length === 0) {
          const ciSuffix = activeTools.filter(tool => {
            const mcpShort = mcpSettingsStore.extractMcpShortName(tool.identity.name);
            return mcpShort !== undefined && mcpShort.toLowerCase() === lower;
          });
          if (ciSuffix.length === 1) matched = ciSuffix[0];
        }
      }

      if (matched) {
        const key = matched.identity.qualifiedName;
        if (!seen.has(key)) {
          seen.add(key);
          found.push(this.buildFullMcpToolDefinition(matched));
        }
        continue;
      }

      const suggestions = activeTools
        .map(t => t.identity.qualifiedName)
        .filter(qName => qName.toLowerCase().includes(lower) || lower.includes(qName.toLowerCase()))
        .slice(0, 5);
      notFound.push({ requestedName: trimmed, suggestions });
    }

    return { found, notFound };
  }
}
