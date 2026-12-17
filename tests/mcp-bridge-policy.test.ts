import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NormalizedTool } from "../src/adapters/web/normalization/canonical-types";
import { mcpToolCatalogRenderer } from "../src/adapters/web/prompt/mcp-tool-catalog-renderer";
import { WebToolRegistry } from "../src/adapters/web/tools/web-tool-registry";
import { McpSettingsStore, createDefaultMcpBridgeSettings } from "../src/mcp";
import type { CodexTool } from "../src/types";

function makeMcpTool(name: string, description: string, namespace?: string): NormalizedTool {
  return {
    kind: "function",
    identity: {
      name,
      ...(namespace ? { namespace } : {}),
      qualifiedName: namespace ? `${namespace}.${name}` : name,
    },
    description,
    rawParameters: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID" },
      },
      required: ["projectId"],
    },
  };
}

describe("MCP Bridge Policy & Short-Name Fallback", () => {
  test("McpSettingsStore hot-reloads mcp-settings.json and matches hyphen/underscore server IDs", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-mcp-settings-"));
    try {
      const filePath = join(dir, "mcp-settings.json");
      const store = new McpSettingsStore(filePath);
      expect(store.getSnapshot().settings.shortNameFallback).toBe(true);

      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          shortNameFallback: false,
          servers: {
            "daily-podcast-studio": {
              pinnedTools: ["dps_workflow_start"],
              hiddenTools: ["dps_test_run_workflow_mock"],
            },
          },
          updatedAt: new Date().toISOString(),
        }),
        "utf8",
      );

      const snapshot = store.getSnapshot();
      expect(snapshot.settings.shortNameFallback).toBe(false);

      // Codex can replace "-" with "_" in mcp__<server>__<tool>
      const pinnedTool = makeMcpTool(
        "mcp__daily_podcast_studio__dps_workflow_start",
        "Start workflow",
      );
      const hiddenTool = makeMcpTool(
        "mcp__daily-podcast-studio__dps_test_run_workflow_mock",
        "Mock workflow",
      );
      const normalTool = makeMcpTool(
        "mcp__daily-podcast-studio__dps_project_list",
        "List projects",
      );

      expect(store.isToolPinned(pinnedTool, snapshot.settings)).toBe(true);
      expect(store.isToolHidden(hiddenTool, snapshot.settings)).toBe(true);
      expect(store.isToolHidden(normalTool, snapshot.settings)).toBe(false);

      const visible = store.filterVisibleTools(
        [pinnedTool, hiddenTool, normalTool],
        snapshot.settings,
      );
      expect(visible.map((t) => t.identity.name)).toEqual([
        "mcp__daily_podcast_studio__dps_workflow_start",
        "mcp__daily-podcast-studio__dps_project_list",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebToolRegistry matches unique MCP short names safely and rejects ambiguous suffixes", () => {
    const clientTools: CodexTool[] = [
      {
        name: "mcp__daily-podcast-studio__dps_workflow_start",
        description: "Start DPS workflow",
        parameters: {},
      },
      {
        name: "mcp__server_a__search",
        description: "Search A",
        parameters: {},
      },
      {
        name: "mcp__server_b__search",
        description: "Search B",
        parameters: {},
      },
    ];

    const matchedUnique = WebToolRegistry.findMatchingClientTool(
      "dps_workflow_start",
      clientTools,
      { allowMcpShortNameFallback: true },
    );
    expect(matchedUnique?.name).toBe("mcp__daily-podcast-studio__dps_workflow_start");

    const disabledFallback = WebToolRegistry.findMatchingClientTool(
      "dps_workflow_start",
      clientTools,
      { allowMcpShortNameFallback: false },
    );
    expect(disabledFallback).toBeUndefined();

    // Two servers share suffix "search" -> refuse ambiguous short name
    const ambiguous = WebToolRegistry.findMatchingClientTool(
      "search",
      clientTools,
      { allowMcpShortNameFallback: true },
    );
    expect(ambiguous).toBeUndefined();

    // Full name still matches cleanly
    const exactSecond = WebToolRegistry.findMatchingClientTool(
      "mcp__server_b__search",
      clientTools,
      { allowMcpShortNameFallback: true },
    );
    expect(exactSecond?.name).toBe("mcp__server_b__search");
  });

  test("WebToolRegistry.describeTools resolves unique MCP short names", () => {
    const tools: NormalizedTool[] = [
      makeMcpTool("mcp__daily-podcast-studio__dps_workflow_start", "Start DPS workflow"),
      makeMcpTool("mcp__server_a__ping", "Ping A"),
      makeMcpTool("mcp__server_b__ping", "Ping B"),
    ];

    const unique = WebToolRegistry.describeTools(["dps_workflow_start"], tools, {
      allowMcpShortNameFallback: true,
    });
    expect(unique.found).toHaveLength(1);
    expect(unique.found[0]?.name).toBe("mcp__daily-podcast-studio__dps_workflow_start");

    const ambiguous = WebToolRegistry.describeTools(["ping"], tools, {
      allowMcpShortNameFallback: true,
    });
    expect(ambiguous.found).toHaveLength(0);
    expect(ambiguous.notFound).toHaveLength(1);
  });

  test("McpToolCatalogRenderer promotes pinned tools to Core Tier and hides hidden tools", () => {
    const tools: NormalizedTool[] = [
      makeMcpTool("exec_command", "Run shell command"),
      makeMcpTool("mcp__daily-podcast-studio__dps_workflow_start", "Start DPS workflow"),
      makeMcpTool("mcp__daily-podcast-studio__dps_project_list", "List DPS projects"),
      makeMcpTool("mcp__daily-podcast-studio__dps_test_run_workflow_mock", "Mock run"),
    ];

    const settings = {
      ...createDefaultMcpBridgeSettings(),
      servers: {
        "daily-podcast-studio": {
          pinnedTools: ["dps_workflow_start"],
          hiddenTools: ["dps_test_run_workflow_mock"],
        },
      },
    };

    const rendered = mcpToolCatalogRenderer.renderInitialCatalog({
      tools,
      mcpSettings: settings,
    });

    // Pinned tool appears in Core list with parameter list (`projectId*`)
    expect(rendered).toContain(
      "- `mcp__daily-podcast-studio__dps_workflow_start` (`projectId*`): Start DPS workflow",
    );
    // Unpinned tool remains in Extended line
    expect(rendered).toContain("Lệnh mở rộng đơn lẻ");
    expect(rendered).toContain("`mcp__daily-podcast-studio__dps_project_list`");
    // Hidden tool is omitted completely
    expect(rendered).not.toContain("dps_test_run_workflow_mock");
  });
});
