import { mcpSettingsStore, type McpBridgeSettings } from "../../../mcp";
import type {
  NormalizedPermissionContext,
  NormalizedTool,
} from "../normalization/canonical-types";
import {
  INTERNAL_TOOL_DESCRIBE_NAME,
  WebToolRegistry,
  type McpToolFullSpec,
} from "../tools/web-tool-registry";

export interface McpInitialCatalogOptions {
  tools: NormalizedTool[];
  deferredNamespaces?: string[];
  assistantName?: string;
  cwd?: string;
  mcpSettings?: McpBridgeSettings;
  permissionContext?: NormalizedPermissionContext;
}

export interface McpToolDeltaOptions {
  currentTools: NormalizedTool[];
  addedTools?: NormalizedTool[];
  removedToolNames?: string[];
  addedDeferredNamespaces?: string[];
  removedDeferredNamespaces?: string[];
  failedToolName?: string;
  failedErrorCode?: string;
  failedErrorMessage?: string;
}

const MAX_PARAM_DESC_CHARS = 120;
const MAX_DEFERRED_NS_SUMMARY_CHARS = 48;
const MAX_DELTA_DESCRIPTION_CHARS = 360;

function compactDeferredNamespaceEntry(raw: string): string {
  const parsed = WebToolRegistry.parseDeferredNamespaceEntry(raw);
  if (!parsed.name) return "";
  if (!parsed.description) return `\`${parsed.name}\``;

  const firstClause = parsed.description
    .split(/(?:\.\s+|\s*;\s*)/)[0]
    ?.replace(/\.+$/, "")
    .trim() ?? "";
  if (!firstClause || firstClause.toLowerCase() === `tools in the ${parsed.name.toLowerCase()} namespace`) {
    return `\`${parsed.name}\``;
  }

  if (firstClause.length <= MAX_DEFERRED_NS_SUMMARY_CHARS) {
    return `\`${parsed.name}\` (${firstClause})`;
  }
  const cut = firstClause.slice(0, MAX_DEFERRED_NS_SUMMARY_CHARS).replace(/\s+\S*$/, "").trim();
  return `\`${parsed.name}\` (${cut || firstClause.slice(0, MAX_DEFERRED_NS_SUMMARY_CHARS).trimEnd()}…)`;
}

function summarizeExtendedToolsForTurn1(tools: NormalizedTool[]): {
  groupItems: string[];
  singleItems: string[];
  firstGroupServer?: string;
  firstSingleTool?: string;
} {
  const grouped = new Map<string, string[]>();
  const orderedKeys: string[] = [];

  for (const tool of tools) {
    const wireName = tool.identity.qualifiedName || tool.identity.name;
    const groupKey = WebToolRegistry.extractToolGroupKey(tool);
    if (groupKey) {
      if (!grouped.has(groupKey)) {
        grouped.set(groupKey, []);
        orderedKeys.push(`group:${groupKey}`);
      }
      grouped.get(groupKey)!.push(wireName);
    } else {
      orderedKeys.push(`single:${wireName}`);
    }
  }

  const groupItems: string[] = [];
  const singleItems: string[] = [];
  let firstGroupServer: string | undefined;
  let firstSingleTool: string | undefined;

  for (const token of orderedKeys) {
    if (token.startsWith("single:")) {
      const singleName = token.slice("single:".length);
      if (!firstSingleTool) firstSingleTool = singleName;
      singleItems.push(`\`${singleName}\``);
      continue;
    }
    const groupKey = token.slice("group:".length);
    const members = grouped.get(groupKey) ?? [];
    if (members.length >= 2) {
      if (!firstGroupServer) firstGroupServer = groupKey;
      groupItems.push(`\`${groupKey}\` (${members.length} lệnh)`);
    } else if (members.length === 1) {
      const singleName = members[0]!;
      if (!firstSingleTool) firstSingleTool = singleName;
      singleItems.push(`\`${singleName}\``);
    }
  }

  return { groupItems, singleItems, firstGroupServer, firstSingleTool };
}

/** Tham số thiết yếu cần hiển thị cho các lệnh core hay dùng (chỉ lộ sandbox_permissions/justification khi phiên cho phép escalation). */
const PREFERRED_PARAM_ORDER: Record<string, readonly string[]> = {
  exec_command: ["cmd", "workdir", "yield_time_ms", "max_output_tokens"],
  write_stdin: ["session_id", "chars", "yield_time_ms"],
  view_image: ["path"],
  tool_search: ["query", "limit"],
};

const EXEC_COMMAND_ESCALATION_PARAM_ORDER: readonly string[] = [
  "cmd",
  "workdir",
  "yield_time_ms",
  "max_output_tokens",
  "sandbox_permissions",
  "justification",
];

/** Các lệnh có object/array lồng nhau nhiều cấp nên tra schema qua tools.describe trước khi dùng. */
const COMPLEX_CORE_TOOL_NAMES = new Set(["request_user_input"]);

function compactInputSchema(rawParameters: Record<string, unknown>): Record<string, unknown> {
  const propertiesRaw =
    rawParameters.properties &&
    typeof rawParameters.properties === "object" &&
    !Array.isArray(rawParameters.properties)
      ? (rawParameters.properties as Record<string, unknown>)
      : {};
  const required = Array.isArray(rawParameters.required)
    ? rawParameters.required.map(String)
    : [];

  const compactProps: Record<string, unknown> = {};
  for (const [key, rawProp] of Object.entries(propertiesRaw)) {
    if (!rawProp || typeof rawProp !== "object" || Array.isArray(rawProp)) {
      compactProps[key] = { type: "unknown" };
      continue;
    }
    const prop = rawProp as Record<string, unknown>;
    const entry: Record<string, unknown> = {};
    if (prop.type !== undefined) entry.type = prop.type;
    if (Array.isArray(prop.enum) && prop.enum.length > 0) entry.enum = prop.enum;
    if (prop.items && typeof prop.items === "object" && !Array.isArray(prop.items)) {
      const itemType = (prop.items as Record<string, unknown>).type;
      if (itemType !== undefined) entry.items = { type: itemType };
    }
    if (typeof prop.description === "string" && prop.description.trim().length > 0) {
      const cleaned = prop.description.replace(/\s+/g, " ").trim();
      entry.description =
        cleaned.length > MAX_PARAM_DESC_CHARS
          ? `${cleaned.slice(0, MAX_PARAM_DESC_CHARS).trimEnd()}…`
          : cleaned;
    }
    compactProps[key] = entry;
  }

  return {
    type: "object",
    properties: compactProps,
    ...(required.length > 0 ? { required } : {}),
  };
}

function buildCompactCoreSpec(tool: NormalizedTool): Record<string, unknown> {
  const wireName = tool.identity.qualifiedName || tool.identity.name;
  const description = WebToolRegistry.getCuratedDescription(
    tool,
    true,
    MAX_DELTA_DESCRIPTION_CHARS,
  );

  if (tool.kind === "custom") {
    return {
      name: wireName,
      kind: "custom",
      description,
      inputFormat:
        wireName === "apply_patch"
          ? "raw *** Begin Patch ... *** End Patch inside <custom_tool_call name=\"apply_patch\">"
          : "raw freeform text",
    };
  }

  const schema = compactInputSchema(tool.rawParameters || {});
  const props =
    schema.properties && typeof schema.properties === "object"
      ? Object.keys(schema.properties as Record<string, unknown>)
      : [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  const hasSchemaFields = props.length > 0 || required.length > 0;

  return {
    name: wireName,
    kind: "function",
    ...(tool.identity.namespace ? { namespace: tool.identity.namespace } : {}),
    description,
    ...(hasSchemaFields ? { inputSchema: schema } : {}),
  };
}

function supportsExecEscalation(permissionContext?: NormalizedPermissionContext): boolean {
  return (
    permissionContext?.approvalMechanism === "escalate_user" ||
    permissionContext?.approvalMechanism === "escalate_auto_review"
  );
}

function formatParamList(
  tool: NormalizedTool,
  permissionContext?: NormalizedPermissionContext,
): string {
  const wireName = tool.identity.qualifiedName || tool.identity.name;
  if (tool.kind === "custom") {
    return wireName === "apply_patch"
      ? '`<custom_tool_call name="apply_patch">` freeform `*** Begin Patch ... *** End Patch`'
      : "raw freeform text";
  }

  const rawParams = tool.rawParameters || {};
  const propertiesRaw =
    rawParams.properties &&
    typeof rawParams.properties === "object" &&
    !Array.isArray(rawParams.properties)
      ? (rawParams.properties as Record<string, unknown>)
      : {};
  const required = new Set(
    Array.isArray(rawParams.required) ? rawParams.required.map(String) : [],
  );

  const allKeys = Object.keys(propertiesRaw);
  const preferred =
    wireName === "exec_command" && supportsExecEscalation(permissionContext)
      ? EXEC_COMMAND_ESCALATION_PARAM_ORDER
      : PREFERRED_PARAM_ORDER[wireName];
  const selectedKeys = preferred
    ? preferred.filter((key) => allKeys.includes(key))
    : [
        ...allKeys.filter((key) => required.has(key)),
        ...allKeys.filter((key) => !required.has(key)),
      ].slice(0, 4);

  if (selectedKeys.length === 0) return "";
  return selectedKeys
    .map((key) => `\`${key}${required.has(key) ? "*" : ""}\``)
    .join(", ");
}

function buildExampleSnippet(
  tools: NormalizedTool[],
  cwd?: string,
  discoveryExamples: readonly Record<string, unknown>[] = [],
): string {
  const snippets: string[] = [];
  const execTool = tools.find(
    (t) => (t.identity.qualifiedName || t.identity.name) === "exec_command",
  );
  if (execTool) {
    const args: Record<string, unknown> = {
      cmd: "git status --short",
      ...(cwd ? { workdir: cwd } : {}),
    };
    snippets.push(
      `<tool_call>${JSON.stringify({ name: "exec_command", arguments: args })}</tool_call>`,
    );
  } else {
    const firstFunc = tools.find((t) => t.kind === "function");
    if (firstFunc) {
      const wireName = firstFunc.identity.qualifiedName || firstFunc.identity.name;
      snippets.push(
        `<tool_call>${JSON.stringify({ name: wireName, arguments: {} })}</tool_call>`,
      );
    }
  }

  for (const exampleArgs of discoveryExamples) {
    snippets.push(
      `<tool_call>${JSON.stringify({ name: INTERNAL_TOOL_DESCRIBE_NAME, arguments: exampleArgs })}</tool_call>`,
    );
  }

  if (snippets.length === 0) return "";
  return `Mẫu gọi lệnh:\n${snippets.join("\n")}`;
}

/**
 * Render danh sách mẫu lệnh cho Turn 1 dạng note ngắn gọn kèm 1 ví dụ đầy đủ
 * và hướng dẫn tra full schema qua `tools.describe` (`{"names":[...]}` hoặc `{"full":1}`).
 * Turn 2+ chỉ render `[MCP TOOL DELTA]` khi danh sách lệnh thay đổi hoặc có lỗi schema.
 */
export class McpToolCatalogRenderer {
  renderInitialCatalog(options: McpInitialCatalogOptions): string {
    const { tools, deferredNamespaces = [], cwd, mcpSettings, permissionContext } = options;
    const effectiveMcpSettings = mcpSettings ?? mcpSettingsStore.getSnapshot().settings;
    const visibleTools = mcpSettingsStore.filterVisibleTools(tools, effectiveMcpSettings);

    if (visibleTools.length === 0) {
      return "Các lệnh cầu nối hỗ trợ:\nHiện không có lệnh nào khả dụng ở lượt này.";
    }

    const coreTools: NormalizedTool[] = [];
    const describeNeededTools: NormalizedTool[] = [];

    for (const tool of visibleTools) {
      const wireName = tool.identity.qualifiedName || tool.identity.name;
      if (
        WebToolRegistry.getTier(tool, effectiveMcpSettings) === "core" &&
        !COMPLEX_CORE_TOOL_NAMES.has(wireName)
      ) {
        coreTools.push(tool);
      } else {
        describeNeededTools.push(tool);
      }
    }

    const lines: string[] = [
      `Các lệnh cầu nối hỗ trợ (cần tra mô tả/tham số nhóm mở rộng thì gọi riêng \`${INTERNAL_TOOL_DESCRIBE_NAME}\` trong 1 lượt — không gộp cùng lệnh thực thi — với \`{"list":1}\`, \`{"server":"..."}\`, \`{"query":"..."}\`, \`{"names":["..."]}\` hoặc \`{"full":1}\`):`,
    ];

    for (const tool of coreTools) {
      const wireName = tool.identity.qualifiedName || tool.identity.name;
      const desc = WebToolRegistry.getCuratedDescription(tool, true);
      const paramText = formatParamList(tool, permissionContext);
      lines.push(
        paramText
          ? `- \`${wireName}\` (${paramText}): ${desc}`
          : `- \`${wireName}\`: ${desc}`,
      );
    }

    let firstGroupServer: string | undefined;
    let firstSingleTool: string | undefined;
    if (describeNeededTools.length > 0) {
      const summary = summarizeExtendedToolsForTurn1(describeNeededTools);
      firstGroupServer = summary.firstGroupServer;
      firstSingleTool = summary.firstSingleTool;
      if (summary.groupItems.length > 0) {
        lines.push(
          `- Nhóm mở rộng (gọi \`${INTERNAL_TOOL_DESCRIBE_NAME}\` với \`{"server":"..."}\` để liệt kê lệnh): ${summary.groupItems.join(", ")}.`,
        );
      }
      if (summary.singleItems.length > 0) {
        lines.push(
          `- Lệnh mở rộng đơn lẻ (gọi \`${INTERNAL_TOOL_DESCRIBE_NAME}\` với \`{"names":["..."]}\` để xem tham số): ${summary.singleItems.join(", ")}.`,
        );
      }
    }

    if (deferredNamespaces.length > 0) {
      const compactNamespaces = deferredNamespaces
        .map(compactDeferredNamespaceEntry)
        .filter(Boolean);
      if (compactNamespaces.length > 0) {
        lines.push(
          `- Nhóm lệnh ẩn (mở khóa qua \`tool_search\`): ${compactNamespaces.join(", ")}.`,
        );
      }
    }

    const discoveryExamples: Record<string, unknown>[] = [];
    if (describeNeededTools.length > 0) {
      if (firstGroupServer) {
        discoveryExamples.push({ server: firstGroupServer });
      }
      if (firstSingleTool) {
        discoveryExamples.push({ names: [firstSingleTool] });
      }
      if (discoveryExamples.length === 0) {
        discoveryExamples.push({ list: 1 });
      }
    }
    const example = buildExampleSnippet(visibleTools, cwd, discoveryExamples);
    if (example) {
      lines.push("", example);
    }

    return lines.join("\n");
  }

  /**
   * Trả về 2 dòng siêu gọn (chỉ tên tool & tên MCP/namespace, không schema)
   * dùng cho `buildBridgeRefreshCard` khi cần nhắc lại cầu nối sau chuỗi lượt chat dài.
   */
  renderRefreshSummary(options: {
    tools: readonly NormalizedTool[];
    deferredNamespaces?: readonly string[];
  }): { toolNamesLine: string; mcpNamespacesLine: string } {
    const visibleTools = mcpSettingsStore.filterVisibleTools([...options.tools]);
    const coreNames: string[] = [];
    const serverNames = new Set<string>();
    const seenCore = new Set<string>();

    for (const tool of visibleTools) {
      const qName = tool.identity.qualifiedName || tool.identity.name;
      if (WebToolRegistry.getTier(tool) === "core") {
        if (!seenCore.has(qName)) {
          seenCore.add(qName);
          coreNames.push(qName);
        }
      } else {
        const group = WebToolRegistry.extractToolGroupKey(tool);
        if (group) {
          serverNames.add(group);
        } else if (!seenCore.has(qName) && coreNames.length < 10) {
          seenCore.add(qName);
          coreNames.push(qName);
        }
      }
    }

    if (!seenCore.has("tools.describe") && visibleTools.length > 0) {
      coreNames.push("tools.describe");
    }
    if (!seenCore.has("skills.describe")) {
      coreNames.push("skills.describe");
    }

    const deferred = (options.deferredNamespaces ?? [])
      .map((raw) => {
        const parsed = WebToolRegistry.parseDeferredNamespaceEntry(raw);
        return parsed.name;
      })
      .filter(Boolean);
    for (const ns of deferred) {
      serverNames.add(ns);
    }

    return {
      toolNamesLine: coreNames.slice(0, 10).map((n) => `\`${n}\``).join(", "),
      mcpNamespacesLine: [...serverNames].slice(0, 10).map((n) => `\`${n}\``).join(", "),
    };
  }

  renderToolDelta(options: McpToolDeltaOptions): string {
    const {
      currentTools,
      addedTools = [],
      removedToolNames = [],
      addedDeferredNamespaces = [],
      removedDeferredNamespaces = [],
      failedToolName,
      failedErrorCode,
      failedErrorMessage,
    } = options;

    const correctionSpecs: McpToolFullSpec[] = [];
    if (failedToolName) {
      const matched = WebToolRegistry.describeTools([failedToolName], currentTools).found;
      for (const item of matched) {
        if (!correctionSpecs.some(existing => existing.name === item.name)) {
          correctionSpecs.push(item);
        }
      }
    }

    if (
      addedTools.length === 0 &&
      removedToolNames.length === 0 &&
      addedDeferredNamespaces.length === 0 &&
      removedDeferredNamespaces.length === 0 &&
      correctionSpecs.length === 0 &&
      !failedErrorMessage
    ) {
      return "";
    }

    const deltaPayload: Record<string, unknown> = {};
    if (addedTools.length > 0) {
      const addedCore = addedTools.filter(t => WebToolRegistry.getTier(t) === "core");
      const addedExt = addedTools.filter(t => WebToolRegistry.getTier(t) === "extended");
      deltaPayload.added = [
        ...addedCore.map(buildCompactCoreSpec),
        ...addedExt.map(buildCompactCoreSpec),
      ];
    }
    if (removedToolNames.length > 0) {
      deltaPayload.removed = removedToolNames;
    }
    if (addedDeferredNamespaces.length > 0) {
      deltaPayload.added_deferred_namespaces = addedDeferredNamespaces;
    }
    if (removedDeferredNamespaces.length > 0) {
      deltaPayload.removed_deferred_namespaces = removedDeferredNamespaces;
    }
    if (correctionSpecs.length > 0) {
      deltaPayload.schema_fix = correctionSpecs;
    }

    const header = failedToolName
      ? `[MCP TOOL DELTA / SCHEMA CORRECTION: ${failedErrorCode || "ERROR"}]`
      : "[MCP TOOL DELTA]";
    const note = failedErrorMessage ? `${failedErrorMessage}\n` : "";

    return `${header}\n${note}\`\`\`json\n${JSON.stringify(deltaPayload)}\n\`\`\``;
  }
}

export const mcpToolCatalogRenderer = new McpToolCatalogRenderer();
