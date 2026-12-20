import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome, type AssistantPaths } from "./paths";

export interface McpServerEntry {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  preset: boolean;
  transport?: "stdio" | "http";
  command: string;
  args: string[];
  env?: Record<string, string>;
  url?: string;
  bearerTokenEnvVar?: string;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
}

function normalizeMcpHttpUrl(raw: unknown): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return value;
  } catch {
    return "";
  }
}

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([k, v]) => [String(k).trim(), String(v ?? "")] as const)
    .filter(([k]) => Boolean(k));
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

export interface AssistantSettings {
  version: 1;
  telegram: {
    botToken: string;
    botUsername: string;
    allowedChatId: string;
    allowedUserId: string;
    maxReplayAgeSec: number;
  };
  gateway: {
    baseUrl: string;
    allowM365Copilot: boolean;
    defaultModel: string;
    reasoningEffort: "low" | "medium" | "high";
    healthPollIntervalSec: number;
    limitWarnThresholdPercent: number;
  };
  security: {
    allowedRoots: string[];
    autoApproveMcpServers: string[];
  };
  mcp: {
    servers: McpServerEntry[];
  };
  skills: {
    inheritHostCodexSkills: boolean;
    inheritedHostSkillNames: string[];
    disabledSkills: string[];
    extraDirs: string[];
  };
  codex: {
    binaryPath: string;
  };
  launcher: {
    autoStart: boolean;
  };
  webUi: {
    host: string;
    port: number;
  };
}

export interface PublicAssistantSettings extends Omit<AssistantSettings, "telegram"> {
  telegram: Omit<AssistantSettings["telegram"], "botToken"> & {
    hasBotToken: boolean;
    botTokenMasked: string;
  };
}

export function getDefaultPresetMcpServers(homeDir = os.homedir()): McpServerEntry[] {
  return [
    {
      id: "daily-podcast-studio",
      name: "Daily Podcast Studio",
      description: "Điều khiển project, scenario và workflow podcast cục bộ.",
      enabled: false,
      preset: true,
      command: "node",
      args: [
        path.join(homeDir, "IdeaProjects", "1.dailypodcast-studio", "electron", "mcp", "dps-mcp-server.cjs"),
      ],
    },
    {
      id: "agent-desktop",
      name: "Agent Desktop",
      description: "Điều khiển giao diện ứng dụng desktop trên máy qua Accessibility tree.",
      enabled: false,
      preset: true,
      command: path.join(homeDir, ".local", "bin", "agent-desktop"),
      args: ["mcp"],
    },
  ];
}

export function createDefaultSettings(paths: AssistantPaths): AssistantSettings {
  const defaultGatewayBaseUrl =
    process.env.CODEX_ASSISTANT_GATEWAY_URL?.trim() || "http://127.0.0.1:17841";
  return {
    version: 1,
    telegram: {
      botToken: "",
      botUsername: "",
      allowedChatId: "",
      allowedUserId: "",
      maxReplayAgeSec: 300,
    },
    gateway: {
      baseUrl: defaultGatewayBaseUrl,
      allowM365Copilot: false,
      defaultModel: "",
      reasoningEffort: "medium",
      healthPollIntervalSec: 60,
      limitWarnThresholdPercent: 85,
    },
    security: {
      allowedRoots: [
        path.join(paths.homeDir, "Documents"),
        path.join(paths.homeDir, "Downloads"),
        path.join(paths.homeDir, "Desktop"),
      ],
      autoApproveMcpServers: ["assistant_telegram"],
    },
    mcp: {
      servers: getDefaultPresetMcpServers(paths.homeDir),
    },
    skills: {
      inheritHostCodexSkills: true,
      inheritedHostSkillNames: ["gemini-image"],
      disabledSkills: [],
      extraDirs: [],
    },
    codex: {
      binaryPath: "",
    },
    launcher: {
      autoStart: false,
    },
    webUi: {
      host: "127.0.0.1",
      port: 17920,
    },
  };
}

export function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on platforms/filesystems without POSIX chmod.
  }
  fs.renameSync(tmpPath, filePath);
}

export function maskSecret(value: string): string {
  const clean = String(value || "").trim();
  if (!clean) return "";
  if (clean.length <= 8) return "***";
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

export class SettingsStore {
  private readonly paths: AssistantPaths;
  private cached: AssistantSettings;

  constructor(paths: AssistantPaths) {
    this.paths = paths;
    this.cached = this.loadFromDisk();
  }

  private normalize(raw: unknown): AssistantSettings {
    const defaults = createDefaultSettings(this.paths);
    if (!raw || typeof raw !== "object") return defaults;
    const obj = raw as Record<string, unknown>;
    const tg = (obj.telegram && typeof obj.telegram === "object"
      ? obj.telegram
      : {}) as Record<string, unknown>;
    const gw = (obj.gateway && typeof obj.gateway === "object"
      ? obj.gateway
      : {}) as Record<string, unknown>;
    const sec = (obj.security && typeof obj.security === "object"
      ? obj.security
      : {}) as Record<string, unknown>;
    const mcp = (obj.mcp && typeof obj.mcp === "object"
      ? obj.mcp
      : {}) as Record<string, unknown>;
    const skills = (obj.skills && typeof obj.skills === "object"
      ? obj.skills
      : {}) as Record<string, unknown>;
    const codex = (obj.codex && typeof obj.codex === "object"
      ? obj.codex
      : {}) as Record<string, unknown>;
    const launcher = (obj.launcher && typeof obj.launcher === "object"
      ? obj.launcher
      : {}) as Record<string, unknown>;
    const webUi = (obj.webUi && typeof obj.webUi === "object"
      ? obj.webUi
      : {}) as Record<string, unknown>;

    const rawRoots = Array.isArray(sec.allowedRoots)
      ? sec.allowedRoots
      : defaults.security.allowedRoots;
    const allowedRoots = Array.from(
      new Set(
        rawRoots
          .map((item) => expandHome(String(item || ""), this.paths.homeDir))
          .filter(Boolean),
      ),
    );
    const rawAutoMcp = Array.isArray(sec.autoApproveMcpServers)
      ? sec.autoApproveMcpServers
      : defaults.security.autoApproveMcpServers;
    const autoApproveMcpServers = Array.from(
      new Set(rawAutoMcp.map((item) => String(item || "").trim()).filter(Boolean)),
    );

    const rawServers = Array.isArray(mcp.servers)
      ? mcp.servers
      : defaults.mcp.servers;
    const byId = new Map<string, McpServerEntry>();
    for (const preset of defaults.mcp.servers) {
      byId.set(preset.id, { ...preset });
    }
    for (const entry of rawServers) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const id = String(item.id || "").trim();
      if (!id) continue;
      const command = String(item.command || "").trim();
      const rawUrl = String(item.url || "").trim();
      const isHttp = item.transport === "http" || (Boolean(rawUrl) && !command);
      const existing = byId.get(id);

      if (isHttp) {
        const url = normalizeMcpHttpUrl(rawUrl);
        if (!url) continue;
        const bearerTokenEnvVar = String(item.bearerTokenEnvVar || "").trim();
        const httpHeaders = normalizeStringRecord(item.httpHeaders);
        const envHttpHeaders = normalizeStringRecord(item.envHttpHeaders);
        byId.set(id, {
          id,
          name: String(item.name || existing?.name || id).trim(),
          description: String(item.description || existing?.description || "").trim(),
          enabled: Boolean(item.enabled),
          preset: Boolean(existing?.preset ?? item.preset),
          transport: "http",
          command: "",
          args: [],
          url,
          ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
          ...(httpHeaders ? { httpHeaders } : {}),
          ...(envHttpHeaders ? { envHttpHeaders } : {}),
        });
        continue;
      }

      if (!command) continue;
      const env = normalizeStringRecord(item.env);
      byId.set(id, {
        id,
        name: String(item.name || existing?.name || id).trim(),
        description: String(item.description || existing?.description || "").trim(),
        enabled: Boolean(item.enabled),
        preset: Boolean(existing?.preset ?? item.preset),
        command,
        args: Array.isArray(item.args)
          ? item.args.map((a) => String(a))
          : existing?.args ?? [],
        ...(env ? { env } : {}),
      });
    }

    const effort = String(gw.reasoningEffort || defaults.gateway.reasoningEffort);
    const normalizedEffort: "low" | "medium" | "high" =
      effort === "low" || effort === "high" ? effort : "medium";

    return {
      version: 1,
      telegram: {
        botToken: String(tg.botToken || "").trim(),
        botUsername: String(tg.botUsername || "").trim(),
        allowedChatId: String(tg.allowedChatId || "").trim(),
        allowedUserId: String(tg.allowedUserId || "").trim(),
        maxReplayAgeSec: Math.max(
          30,
          Number(tg.maxReplayAgeSec ?? defaults.telegram.maxReplayAgeSec) || 300,
        ),
      },
      gateway: {
        baseUrl: String(gw.baseUrl || defaults.gateway.baseUrl)
          .trim()
          .replace(/\/+$/, ""),
        allowM365Copilot: Boolean(gw.allowM365Copilot),
        defaultModel: String(gw.defaultModel || "").trim(),
        reasoningEffort: normalizedEffort,
        healthPollIntervalSec: Math.max(
          15,
          Number(gw.healthPollIntervalSec ?? defaults.gateway.healthPollIntervalSec) || 60,
        ),
        limitWarnThresholdPercent: Math.min(
          99,
          Math.max(
            50,
            Number(gw.limitWarnThresholdPercent ?? defaults.gateway.limitWarnThresholdPercent) ||
              85,
          ),
        ),
      },
      security: {
        allowedRoots,
        autoApproveMcpServers,
      },
      mcp: {
        servers: Array.from(byId.values()),
      },
      skills: {
        inheritHostCodexSkills:
          typeof skills.inheritHostCodexSkills === "boolean"
            ? skills.inheritHostCodexSkills
            : defaults.skills.inheritHostCodexSkills,
        inheritedHostSkillNames: Array.isArray(skills.inheritedHostSkillNames)
          ? Array.from(
              new Set(
                skills.inheritedHostSkillNames
                  .map((name) => String(name || "").trim())
                  .filter(Boolean),
              ),
            )
          : defaults.skills.inheritedHostSkillNames,
        disabledSkills: Array.isArray(skills.disabledSkills)
          ? Array.from(
              new Set(
                skills.disabledSkills
                  .map((name) => String(name || "").trim())
                  .filter(Boolean),
              ),
            )
          : [],
        extraDirs: Array.isArray(skills.extraDirs)
          ? Array.from(
              new Set(
                skills.extraDirs
                  .map((d) => expandHome(String(d || ""), this.paths.homeDir))
                  .filter(Boolean),
              ),
            )
          : [],
      },
      codex: {
        binaryPath: String(codex.binaryPath || "").trim(),
      },
      launcher: {
        autoStart: Boolean(launcher.autoStart),
      },
      webUi: {
        host: String(webUi.host || defaults.webUi.host).trim() || "127.0.0.1",
        port: Math.max(1024, Math.min(65535, Number(webUi.port ?? defaults.webUi.port) || 17920)),
      },
    };
  }

  private loadFromDisk(): AssistantSettings {
    if (!fs.existsSync(this.paths.settingsPath)) {
      const initial = createDefaultSettings(this.paths);
      writePrivateFileAtomic(
        this.paths.settingsPath,
        `${JSON.stringify(initial, null, 2)}\n`,
      );
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.paths.settingsPath, "utf8");
      return this.normalize(JSON.parse(raw));
    } catch {
      return createDefaultSettings(this.paths);
    }
  }

  reloadFromDisk(): AssistantSettings {
    this.cached = this.loadFromDisk();
    return this.getInternal();
  }

  getInternal(): AssistantSettings {
    return structuredClone(this.cached);
  }

  getPublic(): PublicAssistantSettings {
    const internal = this.getInternal();
    const { botToken, ...restTelegram } = internal.telegram;
    return {
      ...internal,
      telegram: {
        ...restTelegram,
        hasBotToken: Boolean(botToken),
        botTokenMasked: maskSecret(botToken),
      },
    };
  }

  update(patch: {
    telegram?: Partial<AssistantSettings["telegram"]> & { clearBotToken?: boolean };
    gateway?: Partial<AssistantSettings["gateway"]>;
    security?: Partial<AssistantSettings["security"]>;
    mcp?: Partial<AssistantSettings["mcp"]>;
    skills?: Partial<AssistantSettings["skills"]>;
    codex?: Partial<AssistantSettings["codex"]>;
    launcher?: Partial<AssistantSettings["launcher"]>;
    webUi?: Partial<AssistantSettings["webUi"]>;
  }): AssistantSettings {
    const current = this.getInternal();

    let nextBotToken = current.telegram.botToken;
    if (patch.telegram?.clearBotToken) {
      nextBotToken = "";
    } else if (typeof patch.telegram?.botToken === "string") {
      const candidate = patch.telegram.botToken.trim();
      if (candidate && !candidate.includes("***")) {
        nextBotToken = candidate;
      }
    }

    const merged = this.normalize({
      ...current,
      telegram: {
        ...current.telegram,
        ...(patch.telegram ?? {}),
        botToken: nextBotToken,
      },
      gateway: {
        ...current.gateway,
        ...(patch.gateway ?? {}),
      },
      security: {
        ...current.security,
        ...(patch.security ?? {}),
      },
      mcp: {
        ...current.mcp,
        ...(patch.mcp ?? {}),
      },
      skills: {
        ...current.skills,
        ...(patch.skills ?? {}),
      },
      codex: {
        ...current.codex,
        ...(patch.codex ?? {}),
      },
      launcher: {
        ...current.launcher,
        ...(patch.launcher ?? {}),
      },
      webUi: {
        ...current.webUi,
        ...(patch.webUi ?? {}),
      },
    });

    writePrivateFileAtomic(
      this.paths.settingsPath,
      `${JSON.stringify(merged, null, 2)}\n`,
    );
    this.cached = merged;
    return this.getInternal();
  }
}
