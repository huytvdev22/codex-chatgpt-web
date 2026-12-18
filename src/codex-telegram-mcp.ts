import type { AppConfig } from "./config";

export const MANAGED_TELEGRAM_MCP_SERVER_NAME = "codex_telegram";
export const MANAGED_TELEGRAM_MCP_START =
  "# Managed by codex-chatgpt-web: Telegram notification & file delivery MCP for Codex Desktop, CLI, and VS Code.";
export const MANAGED_TELEGRAM_MCP_END =
  "# End codex-chatgpt-web telegram MCP server.";

export interface InstallCodexTelegramMcpOptions {
  command: string;
  args: string[];
  dataDir?: string;
}

function lineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function hasUnmanagedTelegramTable(text: string): boolean {
  if (text.includes(MANAGED_TELEGRAM_MCP_START) || text.includes(MANAGED_TELEGRAM_MCP_END)) {
    return false;
  }
  return /^\s*\[mcp_servers\.codex_telegram\]\s*(?:#.*)?$/m.test(text);
}

export function codexTelegramMcpCommand(
  config: Pick<AppConfig, "runtimeCommand">,
): { command: string; args: string[] } {
  const [command, ...rest] = config.runtimeCommand;
  if (!command) {
    throw new Error("Runtime command is empty; cannot configure codex_telegram MCP server");
  }
  return {
    command,
    args: [...rest, "mcp", "telegram"],
  };
}

export function isCodexTelegramMcpInstalled(text: string): boolean {
  if (text.includes(MANAGED_TELEGRAM_MCP_START) && text.includes(MANAGED_TELEGRAM_MCP_END)) {
    return true;
  }
  return /^\s*\[mcp_servers\.codex_telegram\]\s*(?:#.*)?$/m.test(text);
}

export function restoreCodexTelegramMcp(text: string): { text: string; changed: boolean } {
  if (!text.includes(MANAGED_TELEGRAM_MCP_START) || !text.includes(MANAGED_TELEGRAM_MCP_END)) {
    return { text, changed: false };
  }
  const ending = lineEnding(text);
  const hadTrailingNewline = text.endsWith(ending);
  const startIndex = text.indexOf(MANAGED_TELEGRAM_MCP_START);
  const endIndex = text.indexOf(MANAGED_TELEGRAM_MCP_END) + MANAGED_TELEGRAM_MCP_END.length;
  if (endIndex <= startIndex) {
    return { text, changed: false };
  }
  const before = text.slice(0, startIndex).trimEnd();
  const after = text.slice(endIndex).trimStart();
  let nextText = "";
  if (before && after) {
    nextText = `${before}${ending}${ending}${after}`;
  } else if (before) {
    nextText = `${before}${hadTrailingNewline ? ending : ""}`;
  } else {
    nextText = after;
  }
  return {
    text: nextText,
    changed: nextText !== text,
  };
}

export function installCodexTelegramMcp(
  text: string,
  options: InstallCodexTelegramMcpOptions,
): { text: string; changed: boolean } {
  if (!options.command?.trim()) {
    throw new Error("Runtime command is empty; cannot configure codex_telegram MCP server");
  }
  if (hasUnmanagedTelegramTable(text)) {
    return { text, changed: false };
  }

  const stripped = restoreCodexTelegramMcp(text).text;
  const ending = lineEnding(text || stripped);
  const dataDir = String(options.dataDir || "").trim();

  const lines = [
    MANAGED_TELEGRAM_MCP_START,
    `[mcp_servers.${MANAGED_TELEGRAM_MCP_SERVER_NAME}]`,
    `command = ${JSON.stringify(options.command)}`,
    `args = [${options.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    "tool_timeout_sec = 60",
  ];
  if (dataDir) {
    lines.push(
      "",
      `[mcp_servers.${MANAGED_TELEGRAM_MCP_SERVER_NAME}.env]`,
      `CODEX_ASSISTANT_DATA_DIR = ${JSON.stringify(dataDir)}`,
    );
  }
  lines.push(MANAGED_TELEGRAM_MCP_END);

  const core = lines.join(ending);
  const leading = stripped.length === 0
    ? ""
    : stripped.endsWith(`${ending}${ending}`)
      ? ""
      : stripped.endsWith(ending)
        ? ending
        : `${ending}${ending}`;
  const trailing = stripped.length > 0 && !stripped.endsWith(ending) ? "" : ending;
  const nextText = `${stripped}${leading}${core}${trailing}`;

  return {
    text: nextText,
    changed: nextText !== text,
  };
}
