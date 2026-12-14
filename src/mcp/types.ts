export interface McpCachedToolInfo {
  name: string;
  description: string;
}

export interface McpServerBridgePolicy {
  pinnedTools: string[];
  hiddenTools: string[];
  lastInspectedAt?: string | null;
  lastError?: string | null;
  lastLatencyMs?: number | null;
  cachedTools?: McpCachedToolInfo[];
}

export interface McpBridgeSettings {
  version: 1;
  shortNameFallback: boolean;
  servers: Record<string, McpServerBridgePolicy>;
  updatedAt: string | null;
}

export function createDefaultMcpBridgeSettings(): McpBridgeSettings {
  return {
    version: 1,
    shortNameFallback: true,
    servers: {},
    updatedAt: null,
  };
}
