const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");
const { inspectMcpServer } = require("./mcp-inspector.cjs");
const {
  isSensitiveKey,
  maskSensitiveMap,
  parseMcpServersFromToml,
  removeMcpServerFromToml,
  setMcpServerEnabledInToml,
  upsertMcpServerInToml,
} = require("./mcp-toml-codec.cjs");

const MANAGED_SERVER_IDS = new Set(["codex_schedule", "codex_telegram"]);
const SYSTEM_SERVER_IDS = new Set(["node_repl"]);
const VALID_SERVER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_MASK = "••••••";
const MAX_CACHED_TOOLS = 250;
const MAX_POLICY_LIST_TOOLS = 250;

function defaultMcpBridgeSettings() {
  return {
    version: 1,
    shortNameFallback: true,
    servers: {},
    updatedAt: null,
  };
}

function normalizeToolNameList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().slice(0, 160);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= MAX_POLICY_LIST_TOOLS) break;
  }
  return result;
}

function normalizeCachedTools(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const name = typeof item.name === "string" ? item.name.trim().slice(0, 160) : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description =
      typeof item.description === "string" ? item.description.trim().slice(0, 200) : "";
    result.push({ name, description });
    if (result.length >= MAX_CACHED_TOOLS) break;
  }
  return result;
}

function sanitizeServerPolicy(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      pinnedTools: [],
      hiddenTools: [],
      lastInspectedAt: null,
      lastError: null,
      lastLatencyMs: null,
      cachedTools: [],
    };
  }
  const pinnedTools = normalizeToolNameList(raw.pinnedTools);
  const pinnedSet = new Set(pinnedTools.map((t) => t.toLowerCase()));
  const hiddenTools = normalizeToolNameList(raw.hiddenTools).filter(
    (t) => !pinnedSet.has(t.toLowerCase()),
  );
  const lastInspectedAt =
    typeof raw.lastInspectedAt === "string" && Number.isFinite(Date.parse(raw.lastInspectedAt))
      ? raw.lastInspectedAt
      : null;
  const lastError =
    typeof raw.lastError === "string" && raw.lastError.trim()
      ? raw.lastError.trim().slice(0, 500)
      : null;
  const lastLatencyMs =
    typeof raw.lastLatencyMs === "number" && Number.isFinite(raw.lastLatencyMs) && raw.lastLatencyMs >= 0
      ? Math.round(raw.lastLatencyMs)
      : null;

  return {
    pinnedTools,
    hiddenTools,
    lastInspectedAt,
    lastError,
    lastLatencyMs,
    cachedTools: normalizeCachedTools(raw.cachedTools),
  };
}

function sanitizeMcpBridgeSettings(raw, { stampUpdatedAt = false } = {}) {
  const defaults = defaultMcpBridgeSettings();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }

  const servers = {};
  if (raw.servers && typeof raw.servers === "object" && !Array.isArray(raw.servers)) {
    for (const [serverId, entry] of Object.entries(raw.servers)) {
      const cleanedId = String(serverId || "").trim();
      if (!cleanedId) continue;
      servers[cleanedId] = sanitizeServerPolicy(entry);
    }
  }

  const updatedAt = stampUpdatedAt
    ? new Date().toISOString()
    : typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : null;

  return {
    version: 1,
    shortNameFallback: raw.shortNameFallback !== false,
    servers,
    updatedAt,
  };
}

function classifyServerOrigin(id) {
  if (MANAGED_SERVER_IDS.has(id)) return "managed";
  if (SYSTEM_SERVER_IDS.has(id)) return "system";
  return "user";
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

function resolveExternalSourceDefs({ homeDir, platform, env }) {
  const appData =
    typeof env?.APPDATA === "string" && env.APPDATA.trim()
      ? env.APPDATA.trim()
      : path.join(homeDir, "AppData", "Roaming");

  const claudeDesktopPaths =
    platform === "darwin"
      ? [path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json")]
      : platform === "win32"
        ? [path.join(appData, "Claude", "claude_desktop_config.json")]
        : [path.join(homeDir, ".config", "Claude", "claude_desktop_config.json")];

  return [
    {
      sourceId: "antigravity",
      label: "Antigravity",
      paths: [
        path.join(homeDir, ".gemini", "config", "mcp_config.json"),
        path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
      ],
    },
    {
      sourceId: "claude-desktop",
      label: "Claude Desktop",
      paths: claudeDesktopPaths,
    },
    {
      sourceId: "claude-code",
      label: "Claude Code",
      paths: [path.join(homeDir, ".claude.json")],
    },
    {
      sourceId: "cursor",
      label: "Cursor",
      paths: [path.join(homeDir, ".cursor", "mcp.json")],
    },
  ];
}

function convertExternalEntryToDraft(id, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cleanedId = String(id || "").trim();
  if (!VALID_SERVER_ID_RE.test(cleanedId)) return null;

  const url =
    typeof raw.url === "string"
      ? raw.url.trim()
      : typeof raw.serverUrl === "string"
        ? raw.serverUrl.trim()
        : "";
  const command = typeof raw.command === "string" ? raw.command.trim() : "";

  if (!command && !url) return null;

  const transport = url && !command ? "http" : "stdio";
  const enabled = raw.disabled === true || raw.enabled === false ? false : true;
  const args = Array.isArray(raw.args) ? raw.args.map((item) => String(item ?? "")).filter(Boolean) : [];
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";

  const env = {};
  if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
    for (const [k, v] of Object.entries(raw.env)) {
      if (v !== undefined && v !== null) env[String(k)] = String(v);
    }
  }

  const httpHeaders = {};
  if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
    for (const [k, v] of Object.entries(raw.headers)) {
      if (v !== undefined && v !== null) httpHeaders[String(k)] = String(v);
    }
  }

  return {
    id: cleanedId,
    transport,
    enabled,
    command: transport === "stdio" ? command : "",
    args: transport === "stdio" ? args : [],
    cwd: transport === "stdio" ? cwd : "",
    env,
    url: transport === "http" ? url : "",
    httpHeaders: transport === "http" ? httpHeaders : {},
    summary: transport === "http" ? url : [command, ...args].join(" "),
  };
}

function sanitizeDraft(rawDraft, existingRawServer) {
  if (!rawDraft || typeof rawDraft !== "object" || Array.isArray(rawDraft)) {
    throw new Error("MCP server payload must be an object");
  }
  const id = String(rawDraft.id || "").trim();
  if (!VALID_SERVER_ID_RE.test(id)) {
    throw new Error(
      "Server ID must start with a letter or number and contain only letters, numbers, dots, hyphens, or underscores (max 64 chars).",
    );
  }

  const origin = classifyServerOrigin(id);
  if (origin !== "user") {
    throw new Error(`Cannot modify ${origin} MCP server "${id}".`);
  }

  const transport = rawDraft.transport === "http" ? "http" : "stdio";
  const command = transport === "stdio" ? String(rawDraft.command || "").trim() : "";
  const url = transport === "http" ? String(rawDraft.url || "").trim() : "";

  if (transport === "stdio" && !command) {
    throw new Error("Command is required for stdio MCP servers.");
  }
  if (transport === "http" && !/^https?:\/\//i.test(url)) {
    throw new Error("URL must start with http:// or https:// for HTTP MCP servers.");
  }

  const preserveMasked = rawDraft.preserveMaskedEnv !== false;
  const existingEnv = existingRawServer?.env || {};
  const existingHeaders = existingRawServer?.httpHeaders || {};

  const resolveKvMap = (inputMap, existingMap) => {
    const out = {};
    if (!inputMap || typeof inputMap !== "object" || Array.isArray(inputMap)) {
      return out;
    }
    for (const [rawKey, rawVal] of Object.entries(inputMap)) {
      const key = String(rawKey || "").trim();
      if (!key) continue;
      const valStr = rawVal === undefined || rawVal === null ? "" : String(rawVal);
      if (
        preserveMasked &&
        valStr === SECRET_MASK &&
        isSensitiveKey(key) &&
        Object.prototype.hasOwnProperty.call(existingMap, key)
      ) {
        out[key] = existingMap[key];
      } else {
        out[key] = valStr;
      }
    }
    return out;
  };

  const toPosNum = (val) => {
    if (val === undefined || val === null || val === "") return null;
    const num = Number(val);
    return Number.isFinite(num) && num > 0 ? num : null;
  };

  const toList = (val) => {
    if (Array.isArray(val)) return val.map((v) => String(v ?? "").trim()).filter(Boolean);
    return [];
  };

  return {
    id,
    transport,
    enabled: rawDraft.enabled !== false,
    command,
    args: transport === "stdio" ? toList(rawDraft.args) : [],
    cwd: transport === "stdio" && typeof rawDraft.cwd === "string" ? rawDraft.cwd.trim() : "",
    env: resolveKvMap(rawDraft.env, existingEnv),
    envVars: toList(rawDraft.envVars),
    url,
    bearerTokenEnvVar:
      transport === "http" && typeof rawDraft.bearerTokenEnvVar === "string"
        ? rawDraft.bearerTokenEnvVar.trim()
        : "",
    httpHeaders: transport === "http" ? resolveKvMap(rawDraft.httpHeaders, existingHeaders) : {},
    envHttpHeaders: transport === "http" ? resolveKvMap(rawDraft.envHttpHeaders, {}) : {},
    startupTimeoutSec: toPosNum(rawDraft.startupTimeoutSec),
    toolTimeoutSec: toPosNum(rawDraft.toolTimeoutSec),
    enabledTools: toList(rawDraft.enabledTools),
    disabledTools: toList(rawDraft.disabledTools),
  };
}

function createMcpServersStore({
  codexConfigPath,
  settingsPath,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  inspector = inspectMcpServer,
}) {
  if (!codexConfigPath || !settingsPath) {
    throw new Error("createMcpServersStore requires codexConfigPath and settingsPath");
  }

  const readCodexToml = () => {
    try {
      if (!fs.existsSync(codexConfigPath)) return { exists: false, text: "" };
      return { exists: true, text: fs.readFileSync(codexConfigPath, "utf8") };
    } catch {
      return { exists: false, text: "" };
    }
  };

  const writeCodexToml = (nextText) => {
    const targetPath = resolveRealTargetPath(codexConfigPath);
    writePrivateFileAtomic(targetPath, nextText);
  };

  const readSettings = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (!parsed || parsed.version !== 1) return defaultMcpBridgeSettings();
      return sanitizeMcpBridgeSettings(parsed);
    } catch {
      return defaultMcpBridgeSettings();
    }
  };

  const writeSettings = (next) => {
    const sanitized = sanitizeMcpBridgeSettings(next, { stampUpdatedAt: true });
    writePrivateFileAtomic(settingsPath, `${JSON.stringify(sanitized, null, 2)}\n`);
    return sanitized;
  };

  const detectExternalSources = (configuredIds) => {
    const defs = resolveExternalSourceDefs({ homeDir, platform, env });
    const seenRealFiles = new Set();
    const sources = [];

    for (const def of defs) {
      for (const candidatePath of def.paths) {
        if (!fs.existsSync(candidatePath)) continue;
        let realPath = candidatePath;
        try {
          realPath = fs.realpathSync(candidatePath);
        } catch {
          continue;
        }
        const dedupKey = platform === "win32" || platform === "darwin"
          ? realPath.toLowerCase()
          : realPath;
        if (seenRealFiles.has(dedupKey)) continue;
        seenRealFiles.add(dedupKey);

        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(realPath, "utf8"));
        } catch {
          continue;
        }

        const mcpServers = parsed?.mcpServers;
        if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
          continue;
        }

        const servers = [];
        for (const [id, entry] of Object.entries(mcpServers)) {
          const draft = convertExternalEntryToDraft(id, entry);
          if (!draft) continue;
          const origin = classifyServerOrigin(draft.id);
          if (origin !== "user") continue;
          servers.push({
            id: draft.id,
            transport: draft.transport,
            enabled: draft.enabled,
            summary: draft.summary,
            command: draft.command,
            args: draft.args,
            cwd: draft.cwd,
            env: maskSensitiveMap(draft.env),
            url: draft.url,
            httpHeaders: maskSensitiveMap(draft.httpHeaders),
            alreadyConfigured: configuredIds.has(draft.id),
            _rawDraft: draft,
          });
        }

        if (servers.length > 0) {
          sources.push({
            sourceId: def.sourceId,
            label: def.label,
            filePath: candidatePath,
            resolvedPath: realPath,
            servers,
          });
        }
      }
    }

    return sources;
  };

  const buildPublicExternalSources = (sources) =>
    sources.map((source) => ({
      sourceId: source.sourceId,
      label: source.label,
      filePath: source.filePath,
      resolvedPath: source.resolvedPath,
      servers: source.servers.map(({ _rawDraft, ...rest }) => rest),
    }));

  const readSnapshot = () => {
    const toml = readCodexToml();
    const rawServers = parseMcpServersFromToml(toml.text);
    const settings = readSettings();
    const configuredIds = new Set(rawServers.map((s) => s.id));

    const servers = rawServers.map((raw) => {
      const origin = classifyServerOrigin(raw.id);
      const policy = sanitizeServerPolicy(settings.servers[raw.id]);
      const maskedEnvKeys = Object.keys(raw.env || {}).filter(isSensitiveKey);
      const maskedHeaderKeys = Object.keys(raw.httpHeaders || {}).filter(isSensitiveKey);

      return {
        ...raw,
        env: maskSensitiveMap(raw.env),
        httpHeaders: maskSensitiveMap(raw.httpHeaders),
        origin,
        editable: origin === "user",
        deletable: origin === "user",
        toggleable: origin !== "system",
        maskedEnvKeys,
        maskedHeaderKeys,
        policy: {
          pinnedTools: policy.pinnedTools,
          hiddenTools: policy.hiddenTools,
        },
        lastInspectedAt: policy.lastInspectedAt,
        lastError: policy.lastError,
        lastLatencyMs: policy.lastLatencyMs,
        cachedTools: policy.cachedTools,
      };
    });

    const externalSources = buildPublicExternalSources(detectExternalSources(configuredIds));

    return {
      codexConfigPath,
      settingsPath,
      codexConfigExists: toml.exists,
      servers,
      settings,
      externalSources,
    };
  };

  return {
    codexConfigPath,
    settingsPath,

    read() {
      return readSnapshot();
    },

    saveServer(rawDraft) {
      const toml = readCodexToml();
      const existingServers = parseMcpServersFromToml(toml.text);
      const existing = existingServers.find((s) => s.id === String(rawDraft?.id || "").trim());
      const normalized = sanitizeDraft(rawDraft, existing);
      const nextToml = upsertMcpServerInToml(toml.text, normalized);
      writeCodexToml(nextToml);
      return readSnapshot();
    },

    toggleServer(id, enabled) {
      const serverId = String(id || "").trim();
      if (!serverId) throw new Error("Server ID is required");
      const origin = classifyServerOrigin(serverId);
      if (origin === "system") {
        throw new Error(`Cannot toggle system MCP server "${serverId}".`);
      }
      const toml = readCodexToml();
      const nextToml = setMcpServerEnabledInToml(toml.text, serverId, Boolean(enabled));
      writeCodexToml(nextToml);
      return readSnapshot();
    },

    deleteServer(id) {
      const serverId = String(id || "").trim();
      if (!serverId) throw new Error("Server ID is required");
      const origin = classifyServerOrigin(serverId);
      if (origin !== "user") {
        throw new Error(`Cannot delete ${origin} MCP server "${serverId}".`);
      }
      const toml = readCodexToml();
      const nextToml = removeMcpServerFromToml(toml.text, serverId);
      writeCodexToml(nextToml);

      const settings = readSettings();
      if (Object.prototype.hasOwnProperty.call(settings.servers, serverId)) {
        delete settings.servers[serverId];
        writeSettings(settings);
      }
      return readSnapshot();
    },

    importFromExternal(sourceId, serverNames) {
      const toml = readCodexToml();
      const existingServers = parseMcpServersFromToml(toml.text);
      const configuredIds = new Set(existingServers.map((s) => s.id));
      const sources = detectExternalSources(configuredIds);
      const matchedSource = sources.find((s) => s.sourceId === sourceId);
      if (!matchedSource) {
        throw new Error(`External MCP source "${sourceId}" was not found.`);
      }

      const targetNames = Array.isArray(serverNames) && serverNames.length > 0
        ? new Set(serverNames.map((n) => String(n || "").trim()))
        : null;

      let nextToml = toml.text;
      const importedIds = [];
      for (const candidate of matchedSource.servers) {
        if (targetNames && !targetNames.has(candidate.id)) continue;
        if (classifyServerOrigin(candidate.id) !== "user") continue;
        const normalized = sanitizeDraft(candidate._rawDraft, null);
        nextToml = upsertMcpServerInToml(nextToml, normalized);
        importedIds.push(candidate.id);
      }

      if (importedIds.length > 0) {
        writeCodexToml(nextToml);
      }

      return {
        importedIds,
        snapshot: readSnapshot(),
      };
    },

    async testServer(id) {
      const serverId = String(id || "").trim();
      if (!serverId) throw new Error("Server ID is required");
      const toml = readCodexToml();
      const rawServers = parseMcpServersFromToml(toml.text);
      const target = rawServers.find((s) => s.id === serverId);
      if (!target) {
        throw new Error(`MCP server "${serverId}" was not found in config.toml.`);
      }

      const result = await inspector(target, { env });
      const settings = readSettings();
      const prevPolicy = sanitizeServerPolicy(settings.servers[serverId]);
      const nowIso = new Date().toISOString();

      settings.servers[serverId] = {
        ...prevPolicy,
        lastInspectedAt: nowIso,
        lastLatencyMs: typeof result.latencyMs === "number" ? result.latencyMs : null,
        lastError: result.ok ? null : String(result.error || "Unknown MCP inspection error"),
        cachedTools: result.ok ? normalizeCachedTools(result.tools) : prevPolicy.cachedTools,
      };
      writeSettings(settings);

      return {
        result,
        snapshot: readSnapshot(),
      };
    },

    saveBridgePolicy(patch) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new Error("MCP bridge policy payload must be an object");
      }
      const settings = readSettings();

      if (typeof patch.shortNameFallback === "boolean") {
        settings.shortNameFallback = patch.shortNameFallback;
      }

      if (typeof patch.serverId === "string" && patch.serverId.trim()) {
        const serverId = patch.serverId.trim();
        const prev = sanitizeServerPolicy(settings.servers[serverId]);
        const pinnedTools =
          patch.pinnedTools !== undefined
            ? normalizeToolNameList(patch.pinnedTools)
            : prev.pinnedTools;
        const pinnedSet = new Set(pinnedTools.map((t) => t.toLowerCase()));
        const rawHidden =
          patch.hiddenTools !== undefined
            ? normalizeToolNameList(patch.hiddenTools)
            : prev.hiddenTools;
        const hiddenTools = rawHidden.filter((t) => !pinnedSet.has(t.toLowerCase()));

        settings.servers[serverId] = {
          ...prev,
          pinnedTools,
          hiddenTools,
        };
      }

      writeSettings(settings);
      return readSnapshot();
    },

    resolveEditableConfigPath() {
      const targetPath = resolveRealTargetPath(codexConfigPath);
      if (!fs.existsSync(targetPath)) {
        writePrivateFileAtomic(targetPath, "");
      }
      return targetPath;
    },
  };
}

module.exports = {
  MANAGED_SERVER_IDS,
  SECRET_MASK,
  SYSTEM_SERVER_IDS,
  createMcpServersStore,
  defaultMcpBridgeSettings,
  sanitizeMcpBridgeSettings,
};
