import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NormalizedTool } from "../adapters/web/normalization/canonical-types";
import { getConfigDir } from "../config";
import {
  createDefaultMcpBridgeSettings,
  type McpBridgeSettings,
  type McpCachedToolInfo,
  type McpServerBridgePolicy,
} from "./types";

export interface McpSettingsSnapshot {
  settings: McpBridgeSettings;
  filePath: string;
}

export interface ExtractedMcpToolIdentity {
  serverId?: string;
  shortName: string;
  qualifiedName: string;
}

interface CachedMcpSettingsState {
  filePath: string;
  mtimeMs: number;
  size: number;
  snapshot: McpSettingsSnapshot;
}

const MAX_POLICY_TOOLS = 250;
const MCP_WIRE_NAME_RE = /^mcp__([a-zA-Z0-9._-]+?)__(.+)$/;

function normalizeServerKey(serverId: string): string {
  return serverId.trim().toLowerCase().replace(/-/g, "_");
}

function normalizeToolList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().slice(0, 160);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_POLICY_TOOLS) break;
  }
  return out;
}

function normalizeCachedTools(raw: unknown): McpCachedToolInfo[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: McpCachedToolInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 160) : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description =
      typeof obj.description === "string" ? obj.description.trim().slice(0, 200) : "";
    out.push({ name, description });
    if (out.length >= MAX_POLICY_TOOLS) break;
  }
  return out;
}

function sanitizeServerPolicy(raw: unknown): McpServerBridgePolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { pinnedTools: [], hiddenTools: [] };
  }
  const obj = raw as Record<string, unknown>;
  const pinnedTools = normalizeToolList(obj.pinnedTools);
  const pinnedSet = new Set(pinnedTools.map((t) => t.toLowerCase()));
  const hiddenTools = normalizeToolList(obj.hiddenTools).filter(
    (t) => !pinnedSet.has(t.toLowerCase()),
  );
  const policy: McpServerBridgePolicy = {
    pinnedTools,
    hiddenTools,
  };
  if (typeof obj.lastInspectedAt === "string" && Number.isFinite(Date.parse(obj.lastInspectedAt))) {
    policy.lastInspectedAt = obj.lastInspectedAt;
  }
  if (typeof obj.lastError === "string" && obj.lastError.trim()) {
    policy.lastError = obj.lastError.trim().slice(0, 500);
  }
  if (typeof obj.lastLatencyMs === "number" && Number.isFinite(obj.lastLatencyMs) && obj.lastLatencyMs >= 0) {
    policy.lastLatencyMs = Math.round(obj.lastLatencyMs);
  }
  if (Array.isArray(obj.cachedTools)) {
    policy.cachedTools = normalizeCachedTools(obj.cachedTools);
  }
  return policy;
}

export function sanitizeMcpBridgeSettings(raw: unknown): McpBridgeSettings {
  const defaults = createDefaultMcpBridgeSettings();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const servers: Record<string, McpServerBridgePolicy> = {};
  if (obj.servers && typeof obj.servers === "object" && !Array.isArray(obj.servers)) {
    for (const [serverId, entry] of Object.entries(obj.servers as Record<string, unknown>)) {
      const cleanedId = serverId.trim();
      if (!cleanedId) continue;
      servers[cleanedId] = sanitizeServerPolicy(entry);
    }
  }
  const updatedAt =
    typeof obj.updatedAt === "string" && Number.isFinite(Date.parse(obj.updatedAt))
      ? obj.updatedAt
      : null;

  return {
    version: 1,
    shortNameFallback: obj.shortNameFallback !== false,
    servers,
    updatedAt,
  };
}

/**
 * Kho đọc & hot-reload cấu hình tối ưu Web Bridge cho MCP (`<configDir>/mcp-settings.json`),
 * quản lý `shortNameFallback`, `pinnedTools` (Core Tier) và `hiddenTools` (ẩn khỏi prompt Turn 1).
 */
export class McpSettingsStore {
  private cache: CachedMcpSettingsState | null = null;

  constructor(private readonly customFilePath?: string) {}

  public resolveFilePath(): string {
    return this.customFilePath ?? join(getConfigDir(), "mcp-settings.json");
  }

  public getSnapshot(): McpSettingsSnapshot {
    const filePath = this.resolveFilePath();
    if (!existsSync(filePath)) {
      this.cache = null;
      return { settings: createDefaultMcpBridgeSettings(), filePath };
    }

    try {
      const stats = statSync(filePath);
      if (
        this.cache &&
        this.cache.filePath === filePath &&
        this.cache.mtimeMs === stats.mtimeMs &&
        this.cache.size === stats.size
      ) {
        return this.cache.snapshot;
      }

      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      const settings = sanitizeMcpBridgeSettings(parsed);
      const snapshot: McpSettingsSnapshot = { settings, filePath };
      this.cache = {
        filePath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        snapshot,
      };
      return snapshot;
    } catch {
      this.cache = null;
      return { settings: createDefaultMcpBridgeSettings(), filePath };
    }
  }

  public clearCache(): void {
    this.cache = null;
  }

  public extractMcpShortName(rawName: string): string | undefined {
    const clean = rawName.startsWith("functions.")
      ? rawName.slice("functions.".length)
      : rawName;
    const match = MCP_WIRE_NAME_RE.exec(clean);
    return match?.[2] ? match[2] : undefined;
  }

  public extractMcpToolIdentity(
    tool: NormalizedTool,
    settings?: McpBridgeSettings,
  ): ExtractedMcpToolIdentity {
    const qualifiedName = tool.identity.qualifiedName || tool.identity.name;
    const namespace = tool.identity.namespace;
    if (namespace) {
      return {
        serverId: namespace,
        shortName: tool.identity.name,
        qualifiedName,
      };
    }

    const match = MCP_WIRE_NAME_RE.exec(tool.identity.name);
    if (match?.[1] && match[2]) {
      return {
        serverId: match[1],
        shortName: match[2],
        qualifiedName,
      };
    }

    const activeSettings = settings ?? this.getSnapshot().settings;
    const dotIndex = tool.identity.name.indexOf(".");
    if (dotIndex > 0) {
      const prefix = tool.identity.name.slice(0, dotIndex);
      const rest = tool.identity.name.slice(dotIndex + 1);
      if (rest && this.resolveMatchingPolicies(prefix, activeSettings).length > 0) {
        return {
          serverId: prefix,
          shortName: rest,
          qualifiedName,
        };
      }
    }

    return {
      shortName: tool.identity.name,
      qualifiedName,
    };
  }

  public isToolHidden(tool: NormalizedTool, settings?: McpBridgeSettings): boolean {
    const activeSettings = settings ?? this.getSnapshot().settings;
    if (Object.keys(activeSettings.servers).length === 0) return false;
    const identity = this.extractMcpToolIdentity(tool, activeSettings);
    if (!identity.serverId) return false;

    const policies = this.resolveMatchingPolicies(identity.serverId, activeSettings);
    if (policies.length === 0) return false;

    const candidates = new Set([
      identity.shortName.toLowerCase(),
      tool.identity.name.toLowerCase(),
      identity.qualifiedName.toLowerCase(),
    ]);
    return policies.some((policy) =>
      policy.hiddenTools.some((entry) => candidates.has(entry.toLowerCase())),
    );
  }

  public isToolPinned(tool: NormalizedTool, settings?: McpBridgeSettings): boolean {
    const activeSettings = settings ?? this.getSnapshot().settings;
    if (Object.keys(activeSettings.servers).length === 0) return false;
    if (this.isToolHidden(tool, activeSettings)) return false;

    const identity = this.extractMcpToolIdentity(tool, activeSettings);
    if (!identity.serverId) return false;

    const policies = this.resolveMatchingPolicies(identity.serverId, activeSettings);
    if (policies.length === 0) return false;

    const candidates = new Set([
      identity.shortName.toLowerCase(),
      tool.identity.name.toLowerCase(),
      identity.qualifiedName.toLowerCase(),
    ]);
    return policies.some((policy) =>
      policy.pinnedTools.some((entry) => candidates.has(entry.toLowerCase())),
    );
  }

  public filterVisibleTools(
    tools: readonly NormalizedTool[],
    settings?: McpBridgeSettings,
  ): NormalizedTool[] {
    const activeSettings = settings ?? this.getSnapshot().settings;
    if (Object.keys(activeSettings.servers).length === 0) {
      return [...tools];
    }
    return tools.filter((tool) => !this.isToolHidden(tool, activeSettings));
  }

  private resolveMatchingPolicies(
    serverId: string,
    settings: McpBridgeSettings,
  ): McpServerBridgePolicy[] {
    const exact = settings.servers[serverId];
    if (exact) return [exact];

    const normalizedTarget = normalizeServerKey(serverId);
    const matches: McpServerBridgePolicy[] = [];
    for (const [key, policy] of Object.entries(settings.servers)) {
      if (normalizeServerKey(key) === normalizedTarget) {
        matches.push(policy);
      }
    }
    return matches;
  }
}

export const mcpSettingsStore = new McpSettingsStore();
