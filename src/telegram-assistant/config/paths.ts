import os from "node:os";
import path from "node:path";

export interface AssistantPaths {
  homeDir: string;
  dataDir: string;
  codexHomeDir: string;
  workspaceDir: string;
  assistantSkillsDir: string;
  inboxDir: string;
  memoryDir: string;
  outputsDir: string;
  trashDir: string;
  databasePath: string;
  settingsPath: string;
  pidFilePath: string;
  logFilePath: string;
  gatewayCatalogPath: string;
  hostCodexAuthPath: string;
  hostCodexSkillsDir: string;
}

export function expandHome(rawPath: string, homeDir = os.homedir()): string {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function resolveAssistantPaths(options: {
  homeDir?: string;
  dataDir?: string;
  workspaceDir?: string;
  gatewayHomeDir?: string;
} = {}): AssistantPaths {
  const homeDir = options.homeDir ?? os.homedir();
  const dataDir = path.resolve(
    options.dataDir ??
      process.env.CODEX_ASSISTANT_DATA_DIR ??
      path.join(homeDir, ".codex-assistant"),
  );
  const workspaceDir = path.resolve(
    options.workspaceDir ??
      process.env.CODEX_ASSISTANT_WORKSPACE_DIR ??
      path.join(homeDir, "CodexAssistant"),
  );
  const gatewayHomeDir = options.gatewayHomeDir
    ? path.resolve(options.gatewayHomeDir)
    : process.env.CODEX_CHATGPT_WEB_HOME?.trim()
      ? expandHome(process.env.CODEX_CHATGPT_WEB_HOME.trim(), homeDir)
      : path.join(homeDir, ".codex-m365-copilot");

  return {
    homeDir,
    dataDir,
    codexHomeDir: path.join(dataDir, "codex-home"),
    workspaceDir,
    assistantSkillsDir: path.join(workspaceDir, "skills"),
    inboxDir: path.join(workspaceDir, "inbox"),
    memoryDir: path.join(workspaceDir, "memory"),
    outputsDir: path.join(workspaceDir, "outputs"),
    trashDir: path.join(workspaceDir, ".trash"),
    databasePath: path.join(dataDir, "assistant.db"),
    settingsPath: path.join(dataDir, "config.json"),
    pidFilePath: path.join(dataDir, "daemon.pid"),
    logFilePath: path.join(dataDir, "daemon.log"),
    gatewayCatalogPath: path.join(gatewayHomeDir, "catalog.json"),
    hostCodexAuthPath: path.join(homeDir, ".codex", "auth.json"),
    hostCodexSkillsDir: path.join(homeDir, ".codex", "skills"),
  };
}
