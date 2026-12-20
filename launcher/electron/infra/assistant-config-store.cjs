const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");

const DEFAULT_MEMORY_CONTENT = {
  profile: [
    "# Hồ sơ người dùng (Profile)",
    "",
    "- **Cách xưng hô:** Bạn / Tôi",
    "- **Ngôn ngữ ưu tiên:** Tiếng Việt (giữ nguyên tên symbol, API, tên tệp bằng tiếng Anh)",
    "- **Múi giờ:** Asia/Ho_Chi_Minh (UTC+7)",
    "",
  ].join("\n"),
  preferences: [
    "# Quy tắc làm việc của Trợ lý",
    "",
    "1. Chỉ tự do ghi/tạo tệp nháp trong `~/CodexAssistant/`. Khi cần chỉnh sửa hoặc di chuyển tệp trong `~/Documents`, `~/Downloads`, `~/Desktop`, thực hiện cẩn trọng và ưu tiên đưa tệp cần bỏ vào `~/CodexAssistant/.trash/` hoặc thùng rác hệ thống thay vì xóa vĩnh viễn (`rm -rf` / `Remove-Item`).",
    "2. Trả lời ngắn gọn, đi thẳng vào kết quả phù hợp đọc trên màn hình điện thoại (Telegram).",
    "3. Khi người dùng yêu cầu \"nhớ giúp tôi ...\", hãy cập nhật có cấu trúc vào `~/CodexAssistant/memory/notes.md`.",
    "4. Khi cần gửi tệp hoặc ảnh kết quả về Telegram cho người dùng, gọi tool `telegram_send_file` hoặc `telegram_send_photo` thuộc MCP `assistant_telegram` và truyền đúng `threadToken` của cuộc trò chuyện hiện tại.",
    "",
  ].join("\n"),
  notes: [
    "# Ghi chú dài hạn",
    "",
    "<!-- Trợ lý cập nhật các thông tin người dùng dặn ghi nhớ tại đây -->",
    "",
  ].join("\n"),
};

function expandHome(rawPath, homeDir = os.homedir()) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function maskSecret(value) {
  const clean = String(value || "").trim();
  if (!clean) return "";
  if (clean.length <= 8) return "***";
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

function inferProviderFromSlug(slug) {
  const clean = String(slug || "").trim();
  if (clean === "m365-copilot" || clean.startsWith("m365-copilot/")) {
    return "m365-copilot";
  }
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) return clean.slice(0, slashIdx);
  return "codex";
}

function getDefaultPresetMcpServers(homeDir = os.homedir()) {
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

function createDefaultSettings({ homeDir, defaultGatewayBaseUrl = "http://127.0.0.1:17841" }) {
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
        path.join(homeDir, "Documents"),
        path.join(homeDir, "Downloads"),
        path.join(homeDir, "Desktop"),
      ],
      autoApproveMcpServers: ["assistant_telegram"],
    },
    mcp: {
      servers: getDefaultPresetMcpServers(homeDir),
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

function listNvmBinDirs(homeDir) {
  const nvmVersionsDir = path.join(homeDir, ".nvm", "versions", "node");
  try {
    if (!fs.existsSync(nvmVersionsDir)) return [];
    const dirs = fs
      .readdirSync(nvmVersionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return dirs.map((version) => path.join(nvmVersionsDir, version, "bin"));
  } catch {
    return [];
  }
}

function inspectCodexBinary(configuredPath, {
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  extraSearchDirs = null,
} = {}) {
  const names = platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat", "codex"] : ["codex"];
  const sep = platform === "win32" ? ";" : ":";
  const defaultExtra = Array.isArray(extraSearchDirs)
    ? extraSearchDirs
    : platform === "darwin"
      ? [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          path.join(homeDir, ".local", "bin"),
          path.join(homeDir, ".npm-global", "bin"),
          path.join(homeDir, ".volta", "bin"),
          path.join(homeDir, ".bun", "bin"),
          ...listNvmBinDirs(homeDir),
        ]
      : platform === "win32"
        ? [
            path.join(env.APPDATA || path.join(homeDir, "AppData", "Roaming"), "npm"),
            path.join(env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"), "Programs", "codex"),
            path.join(homeDir, ".local", "bin"),
            path.join(homeDir, ".bun", "bin"),
          ]
        : [
            "/usr/local/bin",
            "/usr/bin",
            path.join(homeDir, ".local", "bin"),
            path.join(homeDir, ".npm-global", "bin"),
            ...listNvmBinDirs(homeDir),
          ];

  let resolvedPath = null;
  let source = "missing";
  let error = null;

  const cleanConfigured = String(configuredPath || "").trim();
  if (cleanConfigured) {
    const expanded = expandHome(cleanConfigured, homeDir);
    if (isExecutableFile(expanded, platform)) {
      resolvedPath = expanded;
      source = "configured";
    } else {
      error = `Configured Codex CLI binary was not found or is not executable: ${expanded}`;
    }
  } else {
    const pathDirs = String(env.PATH || "")
      .split(sep)
      .map((item) => item.trim())
      .filter(Boolean);
    for (const dir of pathDirs) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isExecutableFile(candidate, platform)) {
          resolvedPath = candidate;
          source = "path";
          break;
        }
      }
      if (resolvedPath) break;
    }
    if (!resolvedPath) {
      for (const dir of defaultExtra) {
        for (const name of names) {
          const candidate = path.join(dir, name);
          if (isExecutableFile(candidate, platform)) {
            resolvedPath = candidate;
            source = "discovered";
            break;
          }
        }
        if (resolvedPath) break;
      }
    }
    if (!resolvedPath) {
      error = "Codex CLI (`codex`) was not found on PATH or common install locations.";
    }
  }

  if (!resolvedPath) {
    return { found: false, path: null, version: null, source: "missing", error };
  }

  try {
    const augmentedPath = Array.from(
      new Set([
        ...String(env.PATH || "").split(sep).map((s) => s.trim()).filter(Boolean),
        ...defaultExtra,
      ]),
    ).join(sep);
    const out = execFileSync(resolvedPath, ["--version"], {
      encoding: "utf8",
      timeout: 4000,
      shell: platform === "win32" && /\.(cmd|bat)$/i.test(resolvedPath),
      env: { ...env, PATH: augmentedPath },
    }).trim();
    return {
      found: true,
      path: resolvedPath,
      version: out.split(/\r?\n/)[0]?.trim() || out || null,
      source,
    };
  } catch (err) {
    return {
      found: true,
      path: resolvedPath,
      version: null,
      source,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function readSkillDescription(skillMdPath) {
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

function scanSkillRootDir(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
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

function createAssistantConfigStore({
  homeDir = os.homedir(),
  dataDir,
  workspaceDir,
  coreHome,
  gatewayUrlProvider = () => "http://127.0.0.1:17841",
} = {}) {
  const settingsPath = path.join(dataDir, "config.json");
  const databasePath = path.join(dataDir, "assistant.db");
  const memoryDir = path.join(workspaceDir, "memory");
  const assistantSkillsDir = path.join(workspaceDir, "skills");
  const hostCodexSkillsDir = path.join(homeDir, ".codex", "skills");
  const catalogPath = path.join(coreHome, "catalog.json");

  function normalize(raw) {
    const defaults = createDefaultSettings({
      homeDir,
      defaultGatewayBaseUrl: gatewayUrlProvider() || "http://127.0.0.1:17841",
    });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;

    const tg = raw.telegram && typeof raw.telegram === "object" ? raw.telegram : {};
    const gw = raw.gateway && typeof raw.gateway === "object" ? raw.gateway : {};
    const sec = raw.security && typeof raw.security === "object" ? raw.security : {};
    const mcp = raw.mcp && typeof raw.mcp === "object" ? raw.mcp : {};
    const skills = raw.skills && typeof raw.skills === "object" ? raw.skills : {};
    const codex = raw.codex && typeof raw.codex === "object" ? raw.codex : {};
    const launcher = raw.launcher && typeof raw.launcher === "object" ? raw.launcher : {};
    const webUi = raw.webUi && typeof raw.webUi === "object" ? raw.webUi : {};

    const rawRoots = Array.isArray(sec.allowedRoots) ? sec.allowedRoots : defaults.security.allowedRoots;
    const allowedRoots = Array.from(
      new Set(rawRoots.map((item) => expandHome(String(item || ""), homeDir)).filter(Boolean)),
    );
    const rawAutoMcp = Array.isArray(sec.autoApproveMcpServers)
      ? sec.autoApproveMcpServers
      : defaults.security.autoApproveMcpServers;
    const autoApproveMcpServers = Array.from(
      new Set(rawAutoMcp.map((item) => String(item || "").trim()).filter(Boolean)),
    );

    const rawServers = Array.isArray(mcp.servers) ? mcp.servers : defaults.mcp.servers;
    const byId = new Map();
    for (const preset of defaults.mcp.servers) {
      byId.set(preset.id, { ...preset });
    }
    for (const entry of rawServers) {
      if (!entry || typeof entry !== "object") continue;
      const id = String(entry.id || "").trim();
      if (!id) continue;
      const command = String(entry.command || "").trim();
      const rawUrl = String(entry.url || "").trim();
      const isHttp = entry.transport === "http" || (Boolean(rawUrl) && !command);
      const existing = byId.get(id);

      if (isHttp) {
        let validUrl = "";
        try {
          const parsed = new URL(rawUrl);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            validUrl = rawUrl;
          }
        } catch {
          validUrl = "";
        }
        if (!validUrl) continue;
        const bearerTokenEnvVar = String(entry.bearerTokenEnvVar || "").trim();
        const normalizeRecord = (rec) => {
          if (!rec || typeof rec !== "object" || Array.isArray(rec)) return undefined;
          const entries = Object.entries(rec)
            .map(([k, v]) => [String(k).trim(), String(v ?? "")])
            .filter(([k]) => Boolean(k));
          return entries.length > 0 ? Object.fromEntries(entries) : undefined;
        };
        const httpHeaders = normalizeRecord(entry.httpHeaders);
        const envHttpHeaders = normalizeRecord(entry.envHttpHeaders);
        byId.set(id, {
          id,
          name: String(entry.name || existing?.name || id).trim(),
          description: String(entry.description || existing?.description || "").trim(),
          enabled: Boolean(entry.enabled),
          preset: Boolean(existing?.preset ?? entry.preset),
          transport: "http",
          command: "",
          args: [],
          url: validUrl,
          ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
          ...(httpHeaders ? { httpHeaders } : {}),
          ...(envHttpHeaders ? { envHttpHeaders } : {}),
        });
        continue;
      }

      if (!command) continue;
      byId.set(id, {
        id,
        name: String(entry.name || existing?.name || id).trim(),
        description: String(entry.description || existing?.description || "").trim(),
        enabled: Boolean(entry.enabled),
        preset: Boolean(existing?.preset ?? entry.preset),
        command,
        args: Array.isArray(entry.args) ? entry.args.map((a) => String(a)) : (existing?.args ?? []),
        ...(entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
          ? {
              env: Object.fromEntries(
                Object.entries(entry.env).map(([k, v]) => [String(k), String(v ?? "")]),
              ),
            }
          : {}),
      });
    }

    const effort = String(gw.reasoningEffort || defaults.gateway.reasoningEffort);
    const normalizedEffort = effort === "low" || effort === "high" ? effort : "medium";

    return {
      version: 1,
      telegram: {
        botToken: String(tg.botToken || "").trim(),
        botUsername: String(tg.botUsername || "").trim(),
        allowedChatId: String(tg.allowedChatId || "").trim(),
        allowedUserId: String(tg.allowedUserId || "").trim(),
        maxReplayAgeSec: Math.max(30, Number(tg.maxReplayAgeSec ?? defaults.telegram.maxReplayAgeSec) || 300),
      },
      gateway: {
        baseUrl: String(gw.baseUrl || defaults.gateway.baseUrl).trim().replace(/\/+$/, ""),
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
            Number(gw.limitWarnThresholdPercent ?? defaults.gateway.limitWarnThresholdPercent) || 85,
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
          ? Array.from(new Set(skills.inheritedHostSkillNames.map((n) => String(n || "").trim()).filter(Boolean)))
          : defaults.skills.inheritedHostSkillNames,
        disabledSkills: Array.isArray(skills.disabledSkills)
          ? Array.from(new Set(skills.disabledSkills.map((n) => String(n || "").trim()).filter(Boolean)))
          : [],
        extraDirs: Array.isArray(skills.extraDirs)
          ? Array.from(new Set(skills.extraDirs.map((d) => expandHome(String(d || ""), homeDir)).filter(Boolean)))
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

  function readInternalSettings() {
    if (!fs.existsSync(settingsPath)) {
      return createDefaultSettings({
        homeDir,
        defaultGatewayBaseUrl: gatewayUrlProvider() || "http://127.0.0.1:17841",
      });
    }
    try {
      const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      return normalize(raw);
    } catch {
      return createDefaultSettings({
        homeDir,
        defaultGatewayBaseUrl: gatewayUrlProvider() || "http://127.0.0.1:17841",
      });
    }
  }

  function readPublicSettings() {
    const internal = readInternalSettings();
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

  function updateSettings(patch = {}) {
    const current = readInternalSettings();
    let nextBotToken = current.telegram.botToken;
    if (patch.telegram?.clearBotToken) {
      nextBotToken = "";
    } else if (typeof patch.telegram?.botToken === "string") {
      const candidate = patch.telegram.botToken.trim();
      if (candidate && !candidate.includes("***")) {
        nextBotToken = candidate;
      }
    }

    const merged = normalize({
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

    writePrivateFileAtomic(settingsPath, `${JSON.stringify(merged, null, 2)}\n`);
    return readPublicSettings();
  }

  function shouldAutoStart() {
    if (!fs.existsSync(settingsPath)) return false;
    const internal = readInternalSettings();
    return Boolean(
      internal.launcher.autoStart &&
      internal.telegram.botToken &&
      internal.telegram.allowedChatId,
    );
  }

  function readMemories() {
    const readOne = (name) => {
      const filePath = path.join(memoryDir, `${name}.md`);
      if (!fs.existsSync(filePath)) return DEFAULT_MEMORY_CONTENT[name];
      try {
        return fs.readFileSync(filePath, "utf8");
      } catch {
        return DEFAULT_MEMORY_CONTENT[name];
      }
    };
    return {
      profile: readOne("profile"),
      preferences: readOne("preferences"),
      notes: readOne("notes"),
    };
  }

  function writeMemory(name, content) {
    if (name !== "profile" && name !== "preferences" && name !== "notes") {
      throw new Error("Invalid memory file target");
    }
    fs.mkdirSync(memoryDir, { recursive: true });
    const target = path.join(memoryDir, `${name}.md`);
    fs.writeFileSync(target, `${String(content ?? "").trimEnd()}\n`, "utf8");
    return readMemories();
  }

  function listSkillsSnapshot() {
    const settings = readInternalSettings();
    const disabledSet = new Set(settings.skills.disabledSkills ?? []);
    const byName = new Map();

    const registerFromDir = (rootDir, source, allowedNames = null) => {
      for (const item of scanSkillRootDir(rootDir)) {
        if (allowedNames && !allowedNames.has(item.name)) continue;
        if (byName.has(item.name)) continue;
        byName.set(item.name, {
          ...item,
          source,
          sourceDir: rootDir,
          enabled: !disabledSet.has(item.name),
        });
      }
    };

    registerFromDir(assistantSkillsDir, "workspace");
    for (const extraDir of settings.skills.extraDirs ?? []) {
      registerFromDir(extraDir, "extra");
    }
    if (settings.skills.inheritHostCodexSkills) {
      const inheritedNames = new Set(settings.skills.inheritedHostSkillNames ?? []);
      if (inheritedNames.size > 0) {
        registerFromDir(hostCodexSkillsDir, "host", inheritedNames);
      }
    }

    return {
      workspaceSkillsDir: assistantSkillsDir,
      hostCodexSkillsDir,
      skills: Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name)),
      hostSkills: scanSkillRootDir(hostCodexSkillsDir),
    };
  }

  function readCatalogModels(allowM365Copilot) {
    if (!fs.existsSync(catalogPath)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      const models = Array.isArray(raw?.models) ? raw.models : [];
      const dedup = new Map();
      for (const m of models) {
        const slug = String(m.slug || m.id || "").trim();
        if (!slug || dedup.has(slug)) continue;
        const provider = inferProviderFromSlug(slug);
        const isM365 = provider === "m365-copilot";
        if (!allowM365Copilot && isM365) continue;
        dedup.set(slug, {
          slug,
          displayName: String(m.display_name || m.displayName || slug),
          description: String(m.description || ""),
          provider,
          isM365,
          supportedReasoningLevels: Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels
            : [],
        });
      }
      return Array.from(dedup.values());
    } catch {
      return [];
    }
  }

  function getHardDenylistSummary() {
    return [
      "~/.ssh",
      "~/.gnupg",
      "~/.aws",
      "~/.kube",
      "~/.codex",
      "~/.codex-assistant",
      "~/.codex-m365-copilot",
      "~/Library/Keychains",
      ".env*, *.pem, *.key, *.p12, *.pfx, id_rsa*, *secret*, *credential*",
    ];
  }

  function resolveEffectiveModel(settings, models) {
    const configured = String(settings.gateway.defaultModel || "").trim();
    if (configured) {
      if (settings.gateway.allowM365Copilot || inferProviderFromSlug(configured) !== "m365-copilot") {
        return configured;
      }
    }
    if (models.length > 0) return models[0].slug;
    return "gemini/auto";
  }

  return {
    paths: {
      homeDir,
      dataDir,
      workspaceDir,
      codexHomeDir: path.join(dataDir, "codex-home"),
      assistantSkillsDir,
      hostCodexSkillsDir,
      memoryDir,
      settingsPath,
      databasePath,
      catalogPath,
    },
    readInternalSettings,
    readPublicSettings,
    updateSettings,
    shouldAutoStart,
    readMemories,
    writeMemory,
    listSkillsSnapshot,
    readCatalogModels,
    resolveEffectiveModel,
    getHardDenylistSummary,
    inspectCodexBinary: (configuredPath) =>
      inspectCodexBinary(configuredPath ?? readInternalSettings().codex.binaryPath, { homeDir }),
  };
}

module.exports = {
  createAssistantConfigStore,
  inspectCodexBinary,
  maskSecret,
};
