import type { AppConfig } from "./config";

export const MANAGED_SCHEDULE_MCP_SERVER_NAME = "codex_schedule";
export const MANAGED_SCHEDULE_MCP_START =
  "# Managed by codex-chatgpt-web: asynchronous schedule tool for Codex Desktop, CLI, and VS Code.";
export const MANAGED_SCHEDULE_MCP_END =
  "# End codex-chatgpt-web schedule MCP server.";

export interface InstalledCodexScheduleMcp {
  serverName: string;
  command: string;
  args: string[];
  fragment: string;
}

function lineEnding(text: string): "\n" | "\r\n" | "\r" {
  return text.includes("\r\n") ? "\r\n" : text.includes("\n") ? "\n" : text.includes("\r") ? "\r" : "\n";
}

export function codexScheduleMcpCommand(
  config: Pick<AppConfig, "runtimeCommand">,
): { command: string; args: string[] } {
  const [command, ...rest] = config.runtimeCommand;
  if (!command) throw new Error("Runtime command is empty; cannot configure codex_schedule MCP server");
  return {
    command,
    args: [...rest, "mcp", "schedule"],
  };
}

export function installCodexScheduleMcp(
  text: string,
  config: Pick<AppConfig, "runtimeCommand"> | { scheduleMcpCommand: { command: string; args: string[] } },
): { text: string; installed?: InstalledCodexScheduleMcp } {
  if (text.includes(MANAGED_SCHEDULE_MCP_START) || text.includes(MANAGED_SCHEDULE_MCP_END)) {
    return { text };
  }
  const tableRegex = /^\s*\[mcp_servers\.codex_schedule\]\s*(?:#.*)?$/m;
  if (tableRegex.test(text)) {
    return { text };
  }

  const { command, args } = "scheduleMcpCommand" in config
    ? config.scheduleMcpCommand
    : codexScheduleMcpCommand(config);
  const ending = lineEnding(text);
  const core = [
    MANAGED_SCHEDULE_MCP_START,
    `[mcp_servers.${MANAGED_SCHEDULE_MCP_SERVER_NAME}]`,
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map(arg => JSON.stringify(arg)).join(", ")}]`,
    "tool_timeout_sec = 3660",
    MANAGED_SCHEDULE_MCP_END,
  ].join(ending);

  const leading = text.length === 0
    ? ""
    : text.endsWith(`${ending}${ending}`)
      ? ""
      : text.endsWith(ending)
        ? ending
        : `${ending}${ending}`;
  const trailing = text.length > 0 && text.endsWith(ending) ? ending : "";
  const fragment = `${leading}${core}${trailing}`;

  return {
    text: `${text}${fragment}`,
    installed: {
      serverName: MANAGED_SCHEDULE_MCP_SERVER_NAME,
      command,
      args,
      fragment,
    },
  };
}

export function restoreCodexScheduleMcp(
  text: string,
  installed?: InstalledCodexScheduleMcp,
): string {
  if (installed) {
    const exact = text.indexOf(installed.fragment);
    if (exact >= 0 && text.indexOf(installed.fragment, exact + 1) < 0) {
      return text.slice(0, exact) + text.slice(exact + installed.fragment.length);
    }
  }
  if (text.includes(MANAGED_SCHEDULE_MCP_START) && text.includes(MANAGED_SCHEDULE_MCP_END)) {
    const ending = lineEnding(text);
    const hadTrailingNewline = text.endsWith(ending);
    const startIndex = text.indexOf(MANAGED_SCHEDULE_MCP_START);
    const endIndex = text.indexOf(MANAGED_SCHEDULE_MCP_END) + MANAGED_SCHEDULE_MCP_END.length;
    const before = text.slice(0, startIndex).trimEnd();
    const after = text.slice(endIndex).trimStart();
    if (before && after) return `${before}${ending}${ending}${after}`;
    if (before) return `${before}${hadTrailingNewline ? ending : ""}`;
    return after;
  }
  return text;
}
