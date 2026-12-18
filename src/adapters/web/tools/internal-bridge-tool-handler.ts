import { dirname, posix, win32 } from "node:path";
import { mcpSettingsStore, type McpBridgeSettings } from "../../../mcp";
import {
  skillDirectoryScanner,
  skillPromptBuilder,
  skillsStore,
  type HostSkillEntry,
  type SkillsSettings,
} from "../../../skills";
import type { NormalizedTool } from "../normalization/canonical-types";
import type { StrictWebToolCall } from "../protocol/strict-response-parser";
import {
  INTERNAL_SKILL_DESCRIBE_NAME,
  INTERNAL_TOOL_DESCRIBE_NAME,
  WebToolRegistry,
  type McpToolFullSpec,
  type McpToolSummaryEntry,
} from "./web-tool-registry";

export interface InternalBridgeToolContext {
  activeTools: NormalizedTool[];
  deferredNamespaces?: readonly string[];
  availableSkills?: readonly HostSkillEntry[];
  skillsSettings?: SkillsSettings;
  mcpSettings?: McpBridgeSettings;
  maxPayloadChars?: number;
  readSkillContent?: (absolutePath: string) => string | null;
}

export interface InternalBridgeToolResultEntry {
  toolName: typeof INTERNAL_TOOL_DESCRIBE_NAME | typeof INTERNAL_SKILL_DESCRIBE_NAME;
  requestedSummary: string[];
  payload: Record<string, unknown>;
  describedToolNames: string[];
}

export interface InternalBridgeDispatchResult {
  results: InternalBridgeToolResultEntry[];
  describedToolNames: string[];
  requestedNamesForTrace: string[];
}

const DEFAULT_MAX_INTERNAL_PAYLOAD_CHARS = 16_000;
const DEFAULT_MAX_SKILL_BODY_CHARS = 7_500;
const MAX_SKILL_DESCRIPTION_CHARS = 180;

function parseCallArguments(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function extractStringList(obj: Record<string, unknown>, keys: readonly string[]): string[] {
  const values: string[] = [];
  for (const key of keys) {
    const raw = obj[key];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const trimmed = String(item ?? "").trim();
        if (trimmed && !values.includes(trimmed)) values.push(trimmed);
      }
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed && !values.includes(trimmed)) values.push(trimmed);
    }
  }
  return values;
}

function resolveSkillDir(filePath: string): string {
  if (!filePath) return "";
  if (filePath.includes("\\") && !filePath.includes("/")) {
    return win32.dirname(filePath);
  }
  return posix.dirname(filePath) || dirname(filePath);
}

function compactSkillBody(body: string, maxChars: number, skillPath: string): string {
  if (body.length <= maxChars) return body;
  const headBudget = Math.max(500, Math.floor(maxChars * 0.55));
  const head = body.slice(0, headBudget).trimEnd();
  const headings = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^#{1,4}\s+\S/.test(line))
    .slice(0, 20);
  const toc =
    headings.length > 0
      ? `\n\n[Mục lục các phần còn lại]:\n${headings.map((h) => `- ${h}`).join("\n")}`
      : "";
  return `${head}${toc}\n\n[Nội dung SKILL.md (${body.length} ký tự) đã rút gọn theo budget; đường dẫn đầy đủ: ${skillPath}]`;
}

function compactDescription(raw: string | undefined): string {
  if (!raw) return "";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= MAX_SKILL_DESCRIPTION_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SKILL_DESCRIPTION_CHARS).trimEnd()}…`;
}

/**
 * Bộ điều phối các lệnh khám phá nội bộ của cầu nối (`tools.describe`, `skills.describe`)
 * chạy hoàn toàn cục bộ trong `WebTurnEngine` (không phát event ra Codex client)
 * với cơ chế lọc on-demand theo server/query/names và chặn tràn kích thước payload.
 */
export class InternalBridgeToolHandler {
  public isInternalCall(call: Pick<StrictWebToolCall, "name">): boolean {
    return WebToolRegistry.isInternalBridgeTool(call.name);
  }

  public dispatch(
    calls: readonly StrictWebToolCall[],
    context: InternalBridgeToolContext,
  ): InternalBridgeDispatchResult {
    const maxPayloadChars = Math.max(
      2_500,
      context.maxPayloadChars ?? DEFAULT_MAX_INTERNAL_PAYLOAD_CHARS,
    );
    const perCallBudget = Math.max(
      2_000,
      Math.floor(maxPayloadChars / Math.max(1, calls.length)),
    );

    const results: InternalBridgeToolResultEntry[] = [];
    const describedToolNames: string[] = [];
    const requestedNamesForTrace: string[] = [];

    for (const call of calls) {
      const normalizedName = WebToolRegistry.normalizeToolName(call.name);
      if (normalizedName === INTERNAL_SKILL_DESCRIBE_NAME) {
        const entry = this.handleSkillDescribe(call, context, perCallBudget);
        results.push(entry);
        requestedNamesForTrace.push(
          ...entry.requestedSummary.map((item) => `skill:${item}`),
        );
      } else {
        const entry = this.handleToolDescribe(call, context, perCallBudget);
        results.push(entry);
        for (const name of entry.describedToolNames) {
          if (!describedToolNames.includes(name)) {
            describedToolNames.push(name);
          }
        }
        requestedNamesForTrace.push(...entry.requestedSummary);
      }
    }

    return {
      results,
      describedToolNames,
      requestedNamesForTrace,
    };
  }

  public formatFollowUpPrompt(
    dispatchResult: InternalBridgeDispatchResult,
    options: {
      pendingExternalCallsCount?: number;
      anchor: string;
    },
  ): string {
    const blocks: string[] = [];
    const total = dispatchResult.results.length;
    for (let idx = 0; idx < total; idx += 1) {
      const entry = dispatchResult.results[idx]!;
      const label =
        total > 1
          ? `Kết quả tra cứu #${idx + 1} (${entry.toolName}):`
          : `Kết quả tra cứu (${entry.toolName}):`;
      blocks.push(
        `${label}\n\`\`\`json\n${JSON.stringify(entry.payload)}\n\`\`\``,
      );
    }

    const mixedNotice =
      (options.pendingExternalCallsCount ?? 0) > 0
        ? "Các `<tool_call>` thực thi khác trong cùng tin nhắn vừa rồi chưa chạy — hãy gọi lại chúng sau khi xem thông tin dưới đây."
        : "";

    return [
      ...blocks,
      ...(mixedNotice ? [mixedNotice] : []),
      options.anchor,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private handleToolDescribe(
    call: StrictWebToolCall,
    context: InternalBridgeToolContext,
    maxChars: number,
  ): InternalBridgeToolResultEntry {
    const obj = parseCallArguments(call.arguments);
    const effectiveSettings =
      context.mcpSettings ?? mcpSettingsStore.getSnapshot().settings;
    const visibleTools = mcpSettingsStore.filterVisibleTools(
      context.activeTools,
      effectiveSettings,
    );

    const requestedNames = extractStringList(obj, ["names", "name", "tool"]);
    const server =
      typeof obj.server === "string"
        ? obj.server.trim()
        : typeof obj.namespace === "string"
          ? obj.namespace.trim()
          : "";
    const query = typeof obj.query === "string" ? obj.query.trim() : "";
    const limit =
      typeof obj.limit === "number" && Number.isFinite(obj.limit)
        ? Math.max(1, Math.min(Math.floor(obj.limit), 100))
        : 40;
    const wantsFullCatalog =
      obj.full === 1 || obj.full === true || obj.all === 1 || obj.all === true;
    const wantsListMode =
      obj.list === 1 ||
      obj.list === true ||
      obj.mode === "list" ||
      obj.mode === "summary" ||
      Boolean(server) ||
      Boolean(query) ||
      (requestedNames.length === 0 && !wantsFullCatalog);

    if (wantsListMode && !wantsFullCatalog && requestedNames.length === 0) {
      const summary = WebToolRegistry.listToolsSummary(visibleTools, {
        server: server || undefined,
        query: query || undefined,
        limit,
        deferredNamespaces: context.deferredNamespaces,
        mcpSettings: effectiveSettings,
      });

      // Fallback thông minh: nếu AI truyền server="<tên-tool>" (vd: server="web.run") không khớp server nào,
      // hoặc lọc server chỉ trả về đúng 1 lệnh duy nhất, trả thẳng full inputSchema để tránh tốn thêm 1 vòng web.
      if (server && summary.tools.length === 0) {
        const directLookup = WebToolRegistry.describeTools([server], visibleTools, {
          allowMcpShortNameFallback: effectiveSettings.shortNameFallback,
        });
        let fallbackFound = directLookup.found;
        if (fallbackFound.length === 0) {
          const lowerServer = server.toLowerCase();
          const prefixMatches = visibleTools
            .map((tool) => tool.identity.qualifiedName || tool.identity.name)
            .filter((wireName) => {
              const lower = wireName.toLowerCase();
              return (
                lower === lowerServer ||
                lower.startsWith(`${lowerServer}.`) ||
                lower.startsWith(`${lowerServer}__`)
              );
            });
          if (prefixMatches.length > 0 && prefixMatches.length <= 3) {
            fallbackFound = WebToolRegistry.describeTools(prefixMatches, visibleTools, {
              allowMcpShortNameFallback: effectiveSettings.shortNameFallback,
            }).found;
          }
        }
        if (fallbackFound.length > 0) {
          const cappedPayload = this.capToolDescribePayload(
            fallbackFound,
            [],
            maxChars,
            false,
            context.deferredNamespaces,
          );
          const describedNames = (
            Array.isArray(cappedPayload.found)
              ? (cappedPayload.found as Array<{ name?: string }>)
              : []
          )
            .map((item) => item.name)
            .filter((name): name is string => Boolean(name));
          return {
            toolName: INTERNAL_TOOL_DESCRIBE_NAME,
            requestedSummary: [`server->names:${server}`],
            payload: cappedPayload,
            describedToolNames: describedNames,
          };
        }
      } else if (
        server &&
        summary.tools.length >= 1 &&
        summary.tools.length <= 3 &&
        !summary.truncated
      ) {
        const toolNames = summary.tools.map((item) => item.name);
        const smallServerLookup = WebToolRegistry.describeTools(toolNames, visibleTools, {
          allowMcpShortNameFallback: effectiveSettings.shortNameFallback,
        });
        if (smallServerLookup.found.length > 0) {
          const cappedPayload = this.capToolDescribePayload(
            smallServerLookup.found,
            [],
            maxChars,
            false,
            context.deferredNamespaces,
          );
          const describedNames = (
            Array.isArray(cappedPayload.found)
              ? (cappedPayload.found as Array<{ name?: string }>)
              : []
          )
            .map((item) => item.name)
            .filter((name): name is string => Boolean(name));
          return {
            toolName: INTERNAL_TOOL_DESCRIBE_NAME,
            requestedSummary: [`server:${server}->${toolNames.join(",")}`],
            payload: cappedPayload,
            describedToolNames: describedNames,
          };
        }
      }

      const capped = this.capToolSummaryPayload(summary, maxChars);
      return {
        toolName: INTERNAL_TOOL_DESCRIBE_NAME,
        requestedSummary: [
          server ? `server:${server}` : query ? `query:${query}` : "list",
        ],
        payload: capped,
        describedToolNames: [],
      };
    }

    const effectiveNames = wantsFullCatalog
      ? ["*", ...requestedNames]
      : requestedNames;
    const lookup = WebToolRegistry.describeTools(effectiveNames, visibleTools, {
      allowMcpShortNameFallback: effectiveSettings.shortNameFallback,
    });

    const cappedPayload = this.capToolDescribePayload(
      lookup.found,
      lookup.notFound,
      maxChars,
      wantsFullCatalog,
      context.deferredNamespaces,
    );

    const describedNames = (
      Array.isArray(cappedPayload.found)
        ? (cappedPayload.found as Array<{ name?: string }>)
        : []
    )
      .map((item) => item.name)
      .filter((name): name is string => Boolean(name));

    return {
      toolName: INTERNAL_TOOL_DESCRIBE_NAME,
      requestedSummary: wantsFullCatalog ? ["*"] : requestedNames,
      payload: cappedPayload,
      describedToolNames: describedNames,
    };
  }

  private handleSkillDescribe(
    call: StrictWebToolCall,
    context: InternalBridgeToolContext,
    maxChars: number,
  ): InternalBridgeToolResultEntry {
    const obj = parseCallArguments(call.arguments);
    const snapshot = context.skillsSettings ? undefined : skillsStore.getSnapshot();
    const effectiveSettings =
      context.skillsSettings ?? snapshot!.settings;
    const directorySkills = skillsStore.getDirectorySkills(effectiveSettings);
    const mergedSkills = skillPromptBuilder.mergeSkills(
      context.availableSkills,
      directorySkills,
    );
    const visibleSkills = this.filterDiscoverableSkills(
      mergedSkills,
      effectiveSettings,
    );

    const requestedNames = extractStringList(obj, ["names", "name", "skill"]);
    const query = typeof obj.query === "string" ? obj.query.trim() : "";
    const wantsList =
      obj.list === 1 ||
      obj.list === true ||
      obj.mode === "list" ||
      requestedNames.length === 0;

    if (wantsList && requestedNames.length === 0) {
      const lowerQuery = query.toLowerCase();
      const filtered = lowerQuery
        ? visibleSkills.filter((skill) => {
            const hay = `${skill.name} ${skill.description} ${skill.source}`.toLowerCase();
            return hay.includes(lowerQuery);
          })
        : visibleSkills;

      const entries: Array<{
        name: string;
        source: string;
        description: string;
      }> = [];
      let usedChars = 160;
      let truncated = false;

      for (const skill of filtered) {
        const item = {
          name: skill.name,
          source: skill.source,
          description: compactDescription(skill.description),
        };
        const itemLen = JSON.stringify(item).length + 2;
        if (usedChars + itemLen > maxChars && entries.length > 0) {
          truncated = true;
          break;
        }
        entries.push(item);
        usedChars += itemLen;
      }

      return {
        toolName: INTERNAL_SKILL_DESCRIBE_NAME,
        requestedSummary: [query ? `query:${query}` : "list"],
        payload: {
          skills: entries,
          total: filtered.length,
          ...(truncated ? { truncated: true } : {}),
          hint: 'Gọi `skills.describe` với `{"names":["<tên-skill>"]}` để đọc toàn văn SKILL.md.',
        },
        describedToolNames: [],
      };
    }

    const readContent =
      context.readSkillContent ??
      ((absPath: string) => skillDirectoryScanner.readSkillContent(absPath));
    const skillByKey = new Map<string, HostSkillEntry>();
    for (const skill of visibleSkills) {
      const key = skill.name.trim().toLowerCase();
      if (key && !skillByKey.has(key)) {
        skillByKey.set(key, skill);
      }
    }

    const found: Array<{
      name: string;
      source: string;
      path: string;
      skillDir: string;
      body: string;
    }> = [];
    const notFound: Array<{ requestedName: string; suggestions: string[] }> = [];
    const perSkillBudget = Math.max(
      1_200,
      Math.min(
        DEFAULT_MAX_SKILL_BODY_CHARS,
        Math.floor((maxChars - 400) / Math.max(1, requestedNames.length)),
      ),
    );

    for (const rawName of requestedNames) {
      const cleanName = rawName.replace(/^[$@/]+/, "").trim();
      const lower = cleanName.toLowerCase();
      const matched = skillByKey.get(lower);
      if (!matched || !matched.absolutePath) {
        const suggestions = visibleSkills
          .map((s) => s.name)
          .filter(
            (name) =>
              name.toLowerCase().includes(lower) ||
              lower.includes(name.toLowerCase()),
          )
          .slice(0, 5);
        notFound.push({ requestedName: rawName, suggestions });
        continue;
      }

      const rawBody = readContent(matched.absolutePath);
      if (!rawBody) {
        notFound.push({
          requestedName: rawName,
          suggestions: [],
        });
        continue;
      }

      found.push({
        name: matched.name,
        source: matched.source,
        path: matched.absolutePath,
        skillDir: resolveSkillDir(matched.absolutePath),
        body: compactSkillBody(rawBody, perSkillBudget, matched.absolutePath),
      });
    }

    return {
      toolName: INTERNAL_SKILL_DESCRIBE_NAME,
      requestedSummary: requestedNames,
      payload: {
        found,
        ...(notFound.length > 0 ? { notFound } : {}),
      },
      describedToolNames: [],
    };
  }

  private filterDiscoverableSkills(
    mergedSkills: readonly HostSkillEntry[],
    settings: SkillsSettings,
  ): HostSkillEntry[] {
    if (!settings.enabled || mergedSkills.length === 0) return [];
    const disabledSet = new Set(
      settings.disabledSkills
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    );
    return mergedSkills.filter((skill) => {
      if (!settings.includeSystemSkills && skill.source === "system") {
        return false;
      }
      if (disabledSet.has(skill.name.trim().toLowerCase())) {
        return false;
      }
      return true;
    });
  }

  private capToolSummaryPayload(
    summary: ReturnType<typeof WebToolRegistry.listToolsSummary>,
    maxChars: number,
  ): Record<string, unknown> {
    const tools: McpToolSummaryEntry[] = [];
    let used = 240;
    let truncated = Boolean(summary.truncated);

    for (const item of summary.tools) {
      const len = JSON.stringify(item).length + 2;
      if (used + len > maxChars && tools.length > 0) {
        truncated = true;
        break;
      }
      tools.push(item);
      used += len;
    }

    const payload: Record<string, unknown> = {
      tools,
      total: summary.total,
      ...(truncated ? { truncated: true } : {}),
    };

    if (summary.deferredNamespaces && summary.deferredNamespaces.length > 0) {
      const deferred: Array<{ name: string; description?: string }> = [];
      for (const ns of summary.deferredNamespaces) {
        const len = JSON.stringify(ns).length + 2;
        if (used + len > maxChars && deferred.length > 0) {
          payload.deferredTruncated = true;
          break;
        }
        deferred.push(ns);
        used += len;
      }
      payload.deferredNamespaces = deferred;
    }

    payload.hint =
      'Gọi `tools.describe` với `{"names":["<tên-lệnh>"]}` để xem full inputSchema khi cần.';
    return payload;
  }

  private capToolDescribePayload(
    found: McpToolFullSpec[],
    notFound: Array<{ requestedName: string; suggestions: string[] }>,
    maxChars: number,
    includeDeferredHint: boolean,
    deferredNamespaces?: readonly string[],
  ): Record<string, unknown> {
    const keptFull: McpToolFullSpec[] = [];
    const overflowSummary: Array<{ name: string; description: string }> = [];
    let used = JSON.stringify({ notFound }).length + 200;

    for (const spec of found) {
      const serializedLen = JSON.stringify(spec).length + 2;
      if (used + serializedLen <= maxChars || keptFull.length === 0) {
        keptFull.push(spec);
        used += serializedLen;
      } else {
        overflowSummary.push({
          name: spec.name,
          description: compactDescription(spec.description),
        });
      }
    }

    const payload: Record<string, unknown> = {
      found: keptFull,
      notFound,
    };

    if (overflowSummary.length > 0) {
      payload.truncated = true;
      payload.remainingToolsSummary = overflowSummary;
      payload.note =
        'Một số lệnh còn lại được rút gọn để tránh vượt giới hạn ngữ cảnh; hãy gọi `tools.describe` với `{"names":["..."]}` cho đúng lệnh cần dùng.';
    }

    if (includeDeferredHint && deferredNamespaces && deferredNamespaces.length > 0) {
      payload.deferredNamespaces = deferredNamespaces.map((item) =>
        WebToolRegistry.parseDeferredNamespaceEntry(item),
      );
    }

    return payload;
  }
}

export const internalBridgeToolHandler = new InternalBridgeToolHandler();
