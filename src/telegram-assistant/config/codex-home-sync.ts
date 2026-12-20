import fs from "node:fs";
import path from "node:path";
import type { ReasoningEffortLevel } from "../db/thread-store";
import type { AssistantPaths } from "./paths";
import { writePrivateFileAtomic, type AssistantSettings } from "./settings-store";

export interface CatalogModelInfo {
  slug: string;
  displayName: string;
  description: string;
  provider: string;
  isM365: boolean;
  supportedReasoningLevels: Array<{
    effort: ReasoningEffortLevel;
    description: string;
  }>;
}

export interface ManagedSkillInfo {
  name: string;
  description: string;
  source: "workspace" | "extra" | "host";
  sourceDir: string;
  skillDir: string;
  skillFilePath: string;
  enabled: boolean;
}

export interface HostSkillCandidate {
  name: string;
  description: string;
  skillDir: string;
  skillFilePath: string;
}

export interface AssistantMcpCommand {
  command: string;
  args: string[];
}

const GATEWAY_MODELS_CACHE_TTL_MS = 15_000;
const GATEWAY_MODELS_TIMEOUT_MS = 3_000;

function tomlString(value: string): string {
  return JSON.stringify(String(value ?? ""));
}

function tomlStringArray(values: string[]): string {
  return `[${values.map((v) => tomlString(v)).join(", ")}]`;
}

function sanitizeTomlKey(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_");
  return cleaned || "custom_mcp";
}

function formatTomlKey(raw: string): string {
  const key = String(raw ?? "");
  if (/^[A-Za-z0-9_-]+$/.test(key)) {
    return key;
  }
  return JSON.stringify(key);
}

export function resolveDefaultAssistantMcpCommand(): AssistantMcpCommand {
  const launcherEnv = process.env.CODEX_CHATGPT_WEB_LAUNCHER?.trim();
  const mainScript = process.argv[1] ? path.resolve(process.argv[1]) : "";
  if (mainScript && fs.existsSync(mainScript)) {
    return {
      command: process.execPath,
      args: mainScript.endsWith(".ts")
        ? ["run", mainScript, "mcp", "assistant-telegram"]
        : [mainScript, "mcp", "assistant-telegram"],
    };
  }
  if (launcherEnv) {
    return {
      command: launcherEnv,
      args: ["mcp", "assistant-telegram"],
    };
  }
  return {
    command: process.execPath,
    args: ["mcp", "assistant-telegram"],
  };
}

export function inferProviderFromSlug(slug: string): string {
  const clean = String(slug || "").trim();
  if (clean === "m365-copilot" || clean.startsWith("m365-copilot/")) {
    return "m365-copilot";
  }
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) {
    return clean.slice(0, slashIdx);
  }
  return "codex";
}

function readSkillDescription(skillMdPath: string): string {
  try {
    const raw = fs.readFileSync(skillMdPath, "utf8");
    const frontmatterMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (frontmatterMatch) {
      const descMatch = frontmatterMatch[1].match(/^description\s*:\s*(.+)$/m);
      if (descMatch) {
        return descMatch[1].trim().replace(/^["']|["']$/g, "").slice(0, 160);
      }
    }
    const firstTextLine = raw
      .replace(/^---[\s\S]*?---/, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => Boolean(line) && !line.startsWith("#"));
    return firstTextLine ? firstTextLine.slice(0, 160) : "";
  } catch {
    return "";
  }
}

function scanSkillRootDir(
  rootDir: string,
): Array<{ name: string; description: string; skillDir: string; skillFilePath: string }> {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: Array<{ name: string; description: string; skillDir: string; skillFilePath: string }> =
    [];
  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith(".")) continue;
    const candidateDir = path.join(rootDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(candidateDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const skillFilePath = path.join(candidateDir, "SKILL.md");
    if (!fs.existsSync(skillFilePath)) continue;
    found.push({
      name: entry.name,
      description: readSkillDescription(skillFilePath),
      skillDir: candidateDir,
      skillFilePath,
    });
  }

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeRawCatalogModels(
  rawList: Array<{
    id?: string;
    slug?: string;
    display_name?: string;
    displayName?: string;
    description?: string;
    supported_reasoning_levels?: Array<{
      effort?: string;
      description?: string;
    }>;
  }>,
  allowM365Copilot: boolean,
): CatalogModelInfo[] {
  const dedup = new Map<string, CatalogModelInfo>();
  for (const m of rawList) {
    const slug = String(m.slug || m.id || "").trim();
    if (!slug || dedup.has(slug)) continue;
    const provider = inferProviderFromSlug(slug);
    const isM365 = provider === "m365-copilot";
    if (!allowM365Copilot && isM365) continue;

    const supportedReasoningLevels = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
          .filter(
            (lvl): lvl is { effort: ReasoningEffortLevel; description?: string } =>
              lvl?.effort === "low" || lvl?.effort === "medium" || lvl?.effort === "high",
          )
          .map((lvl) => ({
            effort: lvl.effort,
            description: String(lvl.description || ""),
          }))
      : [];

    dedup.set(slug, {
      slug,
      displayName: String(m.display_name || m.displayName || slug),
      description: String(m.description || ""),
      provider,
      isM365,
      supportedReasoningLevels,
    });
  }
  return Array.from(dedup.values());
}

export class CodexHomeSynchronizer {
  private cachedModels: {
    baseUrl: string;
    fetchedAt: number;
    allModels: CatalogModelInfo[];
  } | null = null;
  private readonly assistantMcpCommand: AssistantMcpCommand;

  constructor(
    private readonly paths: AssistantPaths,
    assistantMcpCommandOrScript: AssistantMcpCommand | string,
    private readonly internalIpcUrlProvider: () => string,
    private readonly internalSecretProvider: () => string,
  ) {
    this.assistantMcpCommand =
      typeof assistantMcpCommandOrScript === "string"
        ? { command: process.execPath, args: [assistantMcpCommandOrScript] }
        : assistantMcpCommandOrScript;
  }

  readGatewayCatalog(allowM365Copilot: boolean): CatalogModelInfo[] {
    if (!fs.existsSync(this.paths.gatewayCatalogPath)) {
      return [];
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.paths.gatewayCatalogPath, "utf8")) as {
        models?: Array<{
          slug?: string;
          display_name?: string;
          description?: string;
          supported_reasoning_levels?: Array<{
            effort?: string;
            description?: string;
          }>;
        }>;
      };
      const models = Array.isArray(raw?.models) ? raw.models : [];
      return normalizeRawCatalogModels(models, allowM365Copilot);
    } catch {
      return [];
    }
  }

  async fetchGatewayModels(
    baseUrl: string,
    allowM365Copilot: boolean,
    forceRefresh = false,
  ): Promise<CatalogModelInfo[]> {
    const cleanBase = String(baseUrl || "").trim().replace(/\/+$/, "");
    if (!cleanBase) {
      return this.readGatewayCatalog(allowM365Copilot);
    }

    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedModels &&
      this.cachedModels.baseUrl === cleanBase &&
      now - this.cachedModels.fetchedAt < GATEWAY_MODELS_CACHE_TTL_MS
    ) {
      return this.cachedModels.allModels.filter((m) => allowM365Copilot || !m.isM365);
    }

    try {
      const res = await fetch(`${cleanBase}/clients/assistant/v1/models`, {
        method: "GET",
        signal: AbortSignal.timeout(GATEWAY_MODELS_TIMEOUT_MS),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          models?: Array<Record<string, unknown>>;
          data?: Array<Record<string, unknown>>;
        };
        const rawList = Array.isArray(json.models)
          ? json.models
          : Array.isArray(json.data)
            ? json.data
            : [];
        const allModels = normalizeRawCatalogModels(
          rawList as Parameters<typeof normalizeRawCatalogModels>[0],
          true,
        );
        if (allModels.length > 0) {
          this.cachedModels = {
            baseUrl: cleanBase,
            fetchedAt: now,
            allModels,
          };
          return allModels.filter((m) => allowM365Copilot || !m.isM365);
        }
      }
    } catch {
      // Fallback to catalog on disk when Gateway is offline.
    }

    return this.readGatewayCatalog(allowM365Copilot);
  }

  resolveEffectiveModel(settings: AssistantSettings): string {
    const cleanBase = settings.gateway.baseUrl.trim().replace(/\/+$/, "");
    const models =
      this.cachedModels && this.cachedModels.baseUrl === cleanBase
        ? this.cachedModels.allModels.filter(
            (m) => settings.gateway.allowM365Copilot || !m.isM365,
          )
        : this.readGatewayCatalog(settings.gateway.allowM365Copilot);

    const configured = settings.gateway.defaultModel.trim();
    if (configured) {
      if (
        settings.gateway.allowM365Copilot ||
        inferProviderFromSlug(configured) !== "m365-copilot"
      ) {
        return configured;
      }
    }
    if (models.length > 0) {
      return models[0].slug;
    }
    return "gemini/auto";
  }

  listHostCodexSkills(): HostSkillCandidate[] {
    return scanSkillRootDir(this.paths.hostCodexSkillsDir);
  }

  listManagedSkills(settings: AssistantSettings): ManagedSkillInfo[] {
    const disabledSet = new Set(settings.skills.disabledSkills ?? []);
    const byName = new Map<string, ManagedSkillInfo>();

    const registerFromDir = (
      rootDir: string,
      source: ManagedSkillInfo["source"],
      allowedNames?: Set<string>,
    ): void => {
      for (const item of scanSkillRootDir(rootDir)) {
        if (allowedNames && !allowedNames.has(item.name)) continue;
        if (byName.has(item.name)) continue;
        byName.set(item.name, {
          name: item.name,
          description: item.description,
          source,
          sourceDir: rootDir,
          skillDir: item.skillDir,
          skillFilePath: item.skillFilePath,
          enabled: !disabledSet.has(item.name),
        });
      }
    };

    registerFromDir(this.paths.assistantSkillsDir, "workspace");
    for (const extraDir of settings.skills.extraDirs ?? []) {
      registerFromDir(extraDir, "extra");
    }
    if (settings.skills.inheritHostCodexSkills) {
      const inheritedNames = new Set(settings.skills.inheritedHostSkillNames ?? []);
      if (inheritedNames.size > 0) {
        registerFromDir(this.paths.hostCodexSkillsDir, "host", inheritedNames);
      }
    }

    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  private syncAuthJson(): void {
    const targetAuth = path.join(this.paths.codexHomeDir, "auth.json");
    if (fs.existsSync(this.paths.hostCodexAuthPath)) {
      const content = fs.readFileSync(this.paths.hostCodexAuthPath, "utf8");
      writePrivateFileAtomic(targetAuth, content);
      return;
    }
    if (!fs.existsSync(targetAuth)) {
      writePrivateFileAtomic(
        targetAuth,
        `${JSON.stringify({ OPENAI_API_KEY: "codex-assistant-local-bridge" }, null, 2)}\n`,
      );
    }
  }

  private syncExecPolicyRules(managedSkills: ManagedSkillInfo[]): void {
    const rulesDir = path.join(this.paths.codexHomeDir, "rules");
    fs.mkdirSync(rulesDir, { recursive: true, mode: 0o700 });
    const rulesPath = path.join(rulesDir, "assistant.rules");

    const scriptPaths = new Set<string>([
      path.join(this.paths.hostCodexSkillsDir, "gemini-image", "scripts", "gemini-image.mjs"),
    ]);
    const managedGemini = managedSkills.find((s) => s.name === "gemini-image" && s.enabled);
    if (managedGemini) {
      scriptPaths.add(path.join(managedGemini.skillDir, "scripts", "gemini-image.mjs"));
    }

    const lines = ["# Quy tắc cho phép các script loopback tin cậy của Telegram Assistant"];
    for (const scriptPath of scriptPaths) {
      lines.push(
        `prefix_rule(pattern=["node", ${JSON.stringify(scriptPath)}], decision="allow", justification="Gọi Gemini Image bridge cục bộ trên 127.0.0.1")`,
      );
    }
    lines.push("");
    writePrivateFileAtomic(rulesPath, lines.join("\n"));
  }

  private syncSkills(settings: AssistantSettings): ManagedSkillInfo[] {
    fs.mkdirSync(this.paths.assistantSkillsDir, { recursive: true });
    const localSkillsDir = path.join(this.paths.codexHomeDir, "skills");
    fs.mkdirSync(localSkillsDir, { recursive: true, mode: 0o700 });

    const managed = this.listManagedSkills(settings);
    const enabledByName = new Map<string, ManagedSkillInfo>();
    for (const skill of managed) {
      if (skill.enabled) {
        enabledByName.set(skill.name, skill);
      }
    }

    for (const [name, skill] of enabledByName) {
      const linkPath = path.join(localSkillsDir, name);
      try {
        const stat = fs.lstatSync(linkPath);
        if (stat.isSymbolicLink()) {
          const currentTarget = fs.readlinkSync(linkPath);
          if (path.resolve(localSkillsDir, currentTarget) === path.resolve(skill.skillDir)) {
            continue;
          }
          fs.unlinkSync(linkPath);
        } else {
          fs.rmSync(linkPath, { recursive: true, force: true });
        }
      } catch {
        // Create symlink below.
      }
      fs.symlinkSync(skill.skillDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    }

    try {
      const existing = fs.readdirSync(localSkillsDir, { withFileTypes: true });
      for (const entry of existing) {
        if (entry.name.startsWith(".")) continue;
        if (enabledByName.has(entry.name)) continue;
        const targetPath = path.join(localSkillsDir, entry.name);
        try {
          if (fs.lstatSync(targetPath).isSymbolicLink()) {
            fs.unlinkSync(targetPath);
          }
        } catch {
          // Ignore unlink failure.
        }
      }
    } catch {
      // Ignore read failure.
    }

    return managed;
  }

  sync(settings: AssistantSettings): { effectiveModel: string; configTomlPath: string } {
    fs.mkdirSync(this.paths.codexHomeDir, { recursive: true, mode: 0o700 });

    this.syncAuthJson();
    const managedSkills = this.syncSkills(settings);
    this.syncExecPolicyRules(managedSkills);

    const effectiveModel = this.resolveEffectiveModel(settings);
    const cleanGatewayBase = settings.gateway.baseUrl.trim().replace(/\/+$/, "");
    const lines: string[] = [
      "# Tệp cấu hình được quản lý tự động bởi Telegram Assistant.",
      `model = ${tomlString(effectiveModel)}`,
      `model_reasoning_effort = ${tomlString(settings.gateway.reasoningEffort)}`,
      `openai_base_url = ${tomlString(`${cleanGatewayBase}/clients/assistant/v1`)}`,
    ];

    if (fs.existsSync(this.paths.gatewayCatalogPath)) {
      lines.push(`model_catalog_json = ${tomlString(this.paths.gatewayCatalogPath)}`);
    }

    lines.push(
      "",
      "[mcp_servers.assistant_telegram]",
      `command = ${tomlString(this.assistantMcpCommand.command)}`,
      `args = ${tomlStringArray(this.assistantMcpCommand.args)}`,
      "",
      "[mcp_servers.assistant_telegram.env]",
      `CODEX_ASSISTANT_IPC_URL = ${tomlString(this.internalIpcUrlProvider())}`,
      `CODEX_ASSISTANT_IPC_SECRET = ${tomlString(this.internalSecretProvider())}`,
    );

    for (const server of settings.mcp.servers) {
      if (!server.enabled) continue;
      const key = sanitizeTomlKey(server.id);
      const isHttp = server.transport === "http" || (Boolean(server.url) && !server.command);
      if (isHttp && server.url) {
        lines.push(
          "",
          `[mcp_servers.${key}]`,
          `url = ${tomlString(server.url)}`,
        );
        if (server.bearerTokenEnvVar) {
          lines.push(`bearer_token_env_var = ${tomlString(server.bearerTokenEnvVar)}`);
        }
        if (server.httpHeaders && Object.keys(server.httpHeaders).length > 0) {
          lines.push("", `[mcp_servers.${key}.http_headers]`);
          for (const [headerKey, headerVal] of Object.entries(server.httpHeaders)) {
            lines.push(`${formatTomlKey(headerKey)} = ${tomlString(headerVal)}`);
          }
        }
        if (server.envHttpHeaders && Object.keys(server.envHttpHeaders).length > 0) {
          lines.push("", `[mcp_servers.${key}.env_http_headers]`);
          for (const [headerKey, envName] of Object.entries(server.envHttpHeaders)) {
            lines.push(`${formatTomlKey(headerKey)} = ${tomlString(envName)}`);
          }
        }
        continue;
      }

      lines.push(
        "",
        `[mcp_servers.${key}]`,
        `command = ${tomlString(server.command)}`,
        `args = ${tomlStringArray(server.args)}`,
      );
      if (server.env && Object.keys(server.env).length > 0) {
        lines.push("", `[mcp_servers.${key}.env]`);
        for (const [envKey, envVal] of Object.entries(server.env)) {
          lines.push(`${sanitizeTomlKey(envKey)} = ${tomlString(envVal)}`);
        }
      }
    }

    const configTomlPath = path.join(this.paths.codexHomeDir, "config.toml");
    writePrivateFileAtomic(configTomlPath, `${lines.join("\n")}\n`);
    return { effectiveModel, configTomlPath };
  }
}
