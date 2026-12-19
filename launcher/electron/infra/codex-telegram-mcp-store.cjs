const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");

const MANAGED_TELEGRAM_MCP_SERVER_NAME = "codex_telegram";
const MANAGED_TELEGRAM_MCP_START =
  "# Managed by codex-chatgpt-web: Telegram notification & file delivery MCP for Codex Desktop, CLI, and VS Code.";
const MANAGED_TELEGRAM_MCP_END =
  "# End codex-chatgpt-web telegram MCP server.";

function lineEnding(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function resolveRealTargetPath(filePath) {
  if (fs.existsSync(filePath)) {
    try {
      return fs.realpathSync(filePath);
    } catch {
      return filePath;
    }
  }
  return filePath;
}

function isExecutableFile(candidate, platform = process.platform) {
  if (!candidate) return false;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableCommand(
  command,
  { homeDir = os.homedir(), env = process.env, platform = process.platform } = {},
) {
  const clean = String(command || "").trim();
  if (!clean) return "";
  if (clean.includes("/") || clean.includes("\\")) {
    return clean;
  }

  const isBun = clean.toLowerCase() === "bun" || clean.toLowerCase() === "bun.exe";
  const binNames = platform === "win32" && !clean.toLowerCase().endsWith(".exe")
    ? [`${clean}.exe`, clean]
    : [clean];

  const candidates = [];
  if (isBun) {
    const explicit = env?.CODEX_CHATGPT_WEB_BUN?.trim() || env?.CODEX_WEB_GPT_BUN?.trim();
    if (explicit) candidates.push(explicit);
  }

  const pathEntries = String(env?.PATH || "")
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
  for (const dir of pathEntries) {
    for (const binName of binNames) {
      candidates.push(path.join(dir, binName));
    }
  }

  if (isBun) {
    for (const binName of binNames) {
      candidates.push(path.join(homeDir, ".bun", "bin", binName));
      candidates.push(path.join(homeDir, ".local", "bin", binName));
      if (platform !== "win32") {
        candidates.push(path.join("/opt/homebrew/bin", binName));
        candidates.push(path.join("/usr/local/bin", binName));
      }
    }
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }
  return clean;
}

function hasManagedMarkers(text) {
  return text.includes(MANAGED_TELEGRAM_MCP_START) && text.includes(MANAGED_TELEGRAM_MCP_END);
}

function hasAnyTelegramTable(text) {
  return /^\s*\[mcp_servers\.codex_telegram\]\s*(?:#.*)?$/m.test(text);
}

function parseAllowedChatIds(rawAllowedChatId) {
  const seen = new Set();
  const result = [];
  for (const part of String(rawAllowedChatId || "").split(/[,\s]+/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

function restoreManagedBlock(text) {
  if (!hasManagedMarkers(text)) {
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

function installManagedBlock(text, { command, args, dataDir }) {
  if (!command || !String(command).trim()) {
    throw new Error("Runtime command is empty; cannot configure codex_telegram MCP server");
  }
  if (!hasManagedMarkers(text) && hasAnyTelegramTable(text)) {
    throw new Error(
      "codex_telegram is already configured manually in ~/.codex/config.toml without managed markers.",
    );
  }

  const stripped = restoreManagedBlock(text).text;
  const ending = lineEnding(text || stripped);
  const cleanDataDir = String(dataDir || "").trim();

  const lines = [
    MANAGED_TELEGRAM_MCP_START,
    `[mcp_servers.${MANAGED_TELEGRAM_MCP_SERVER_NAME}]`,
    `command = ${JSON.stringify(String(command))}`,
    `args = [${(Array.isArray(args) ? args : []).map((arg) => JSON.stringify(String(arg))).join(", ")}]`,
    "tool_timeout_sec = 60",
  ];
  if (cleanDataDir) {
    lines.push(
      "",
      `[mcp_servers.${MANAGED_TELEGRAM_MCP_SERVER_NAME}.env]`,
      `CODEX_ASSISTANT_DATA_DIR = ${JSON.stringify(cleanDataDir)}`,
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

function createCodexTelegramMcpStore({
  codexConfigPath,
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
}) {
  if (!codexConfigPath) {
    throw new Error("createCodexTelegramMcpStore requires codexConfigPath");
  }

  const readConfigText = () => {
    try {
      if (!fs.existsSync(codexConfigPath)) return "";
      return fs.readFileSync(codexConfigPath, "utf8");
    } catch {
      return "";
    }
  };

  const inspect = ({ publicSettings } = {}) => {
    const text = readConfigText();
    const managed = hasManagedMarkers(text);
    const enabled = managed || hasAnyTelegramTable(text);
    const allowedChatIds = parseAllowedChatIds(publicSettings?.telegram?.allowedChatId || "");
    const configured = Boolean(publicSettings?.telegram?.hasBotToken) && allowedChatIds.length > 0;
    return {
      enabled,
      managed,
      configPath: codexConfigPath,
      configured,
      defaultChatId: allowedChatIds[0] || null,
      allowedChatIds,
    };
  };

  const setEnabled = (enabled, { command, args, dataDir } = {}) => {
    const currentText = readConfigText();
    if (enabled) {
      const resolvedCommand = resolveExecutableCommand(command, { homeDir, env, platform });
      const outcome = installManagedBlock(currentText, {
        command: resolvedCommand,
        args,
        dataDir,
      });
      if (outcome.changed || !fs.existsSync(codexConfigPath)) {
        writePrivateFileAtomic(resolveRealTargetPath(codexConfigPath), outcome.text);
      }
      return { changed: outcome.changed };
    }

    if (!hasManagedMarkers(currentText) && hasAnyTelegramTable(currentText)) {
      throw new Error(
        "codex_telegram is configured manually in ~/.codex/config.toml without managed markers; remove it manually in the MCP Servers tab.",
      );
    }

    const outcome = restoreManagedBlock(currentText);
    if (outcome.changed) {
      writePrivateFileAtomic(resolveRealTargetPath(codexConfigPath), outcome.text);
    }
    return { changed: outcome.changed };
  };

  return {
    inspect,
    setEnabled,
  };
}

module.exports = {
  MANAGED_TELEGRAM_MCP_END,
  MANAGED_TELEGRAM_MCP_SERVER_NAME,
  MANAGED_TELEGRAM_MCP_START,
  createCodexTelegramMcpStore,
  parseAllowedChatIds,
  resolveExecutableCommand,
};
