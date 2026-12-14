const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_STDERR_BYTES = 4 * 1024;
const MAX_TOOLS_PAGES = 10;
const MAX_TOOL_DESCRIPTION_CHARS = 200;

function resolveTimeoutMs(server, overrideMs) {
  if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.min(Math.max(Math.round(overrideMs), 1000), 60_000);
  }
  const startupSec = Number(server?.startupTimeoutSec || 15);
  return Math.min(Math.max(Math.round(startupSec * 1000), 5000), 30_000);
}

function normalizeToolEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  const rawDesc = typeof raw.description === "string"
    ? raw.description.replace(/\s+/g, " ").trim()
    : "";
  const description = rawDesc.length > MAX_TOOL_DESCRIPTION_CHARS
    ? `${rawDesc.slice(0, MAX_TOOL_DESCRIPTION_CHARS - 1).trimEnd()}…`
    : rawDesc;
  return { name, description };
}

function buildChildEnv(baseEnv, serverEnv) {
  const merged = { ...(baseEnv || process.env), ...(serverEnv || {}) };
  if (process.platform === "darwin") {
    const extras = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(os.homedir(), ".local", "bin"),
    ];
    const current = String(merged.PATH || "")
      .split(":")
      .filter(Boolean);
    for (const dir of extras) {
      if (!current.includes(dir)) current.push(dir);
    }
    merged.PATH = current.join(":");
  }
  return merged;
}

function parseSseOrJsonPayload(rawText, contentType = "") {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;

  if (!contentType.includes("text/event-stream") && !trimmed.startsWith("data:") && !trimmed.startsWith("event:")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  const events = trimmed.split(/\r?\n\r?\n/);
  let lastParsed = null;
  for (const block of events) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const parsed = JSON.parse(dataLines.join("\n"));
      if (parsed && typeof parsed === "object") {
        lastParsed = parsed;
      }
    } catch {
      // Ignore malformed SSE event chunks
    }
  }
  return lastParsed;
}

async function inspectStdioServer(server, timeoutMs, options = {}) {
  const startedAt = Date.now();
  const command = String(server.command || "").trim();
  if (!command) {
    return {
      ok: false,
      serverId: server.id,
      latencyMs: Date.now() - startedAt,
      tools: [],
      error: "Command is required for stdio MCP server.",
    };
  }

  const args = Array.isArray(server.args) ? server.args.map(String) : [];
  const cwd = server.cwd ? String(server.cwd) : undefined;
  const childEnv = buildChildEnv(options.env || process.env, server.env);

  let child = null;
  let rl = null;
  let stderrChunks = "";
  let overallTimer = null;
  let forceKillTimer = null;
  const pending = new Map();

  const rejectAll = (error) => {
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
  };

  try {
    child = spawn(command, args, {
      ...(cwd ? { cwd } : {}),
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const exitPromise = new Promise((_, reject) => {
      child.once("error", (err) => {
        const error = new Error(err?.message || String(err));
        rejectAll(error);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        const suffix = stderrChunks.trim() ? `: ${stderrChunks.trim()}` : "";
        const error = new Error(
          `Process exited (${code ?? signal ?? "unknown"})${suffix}`,
        );
        rejectAll(error);
        reject(error);
      });
    });
    // Prevent unhandled rejection if exit happens outside awaited promise
    exitPromise.catch(() => {});

    child.stderr?.on("data", (chunk) => {
      if (stderrChunks.length >= MAX_STDERR_BYTES) return;
      stderrChunks += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderrChunks.length);
    });

    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) {
        return;
      }
      const key = String(msg.id);
      const waiter = pending.get(key);
      if (!waiter) return;
      pending.delete(key);
      if (msg.error) {
        waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        waiter.resolve(msg.result || {});
      }
    });

    const timeoutPromise = new Promise((_, reject) => {
      overallTimer = setTimeout(() => {
        const error = new Error(`Timed out after ${timeoutMs}ms waiting for MCP server response.`);
        rejectAll(error);
        reject(error);
      }, timeoutMs);
    });

    const sendNotification = (method, params) => {
      if (!child?.stdin?.writable) return;
      const line = JSON.stringify({
        jsonrpc: "2.0",
        method,
        ...(params ? { params } : {}),
      });
      child.stdin.write(`${line}\n`);
    };

    const request = (id, method, params) => {
      const responsePromise = new Promise((resolve, reject) => {
        pending.set(String(id), { resolve, reject });
      });
      if (!child?.stdin?.writable) {
        return Promise.reject(new Error("MCP server stdin is not writable."));
      }
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params ? { params } : {}),
      });
      child.stdin.write(`${payload}\n`);
      return Promise.race([responsePromise, exitPromise, timeoutPromise]);
    };

    const initResult = await request(1, "initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "codex-hub", version: "1.0.0" },
    });

    sendNotification("notifications/initialized");

    const tools = [];
    let cursor = undefined;
    let nextId = 2;
    for (let page = 0; page < MAX_TOOLS_PAGES; page += 1) {
      const pageResult = await request(
        nextId++,
        "tools/list",
        cursor ? { cursor } : undefined,
      );
      const pageTools = Array.isArray(pageResult?.tools) ? pageResult.tools : [];
      for (const rawTool of pageTools) {
        const item = normalizeToolEntry(rawTool);
        if (item) tools.push(item);
      }
      cursor = typeof pageResult?.nextCursor === "string" && pageResult.nextCursor
        ? pageResult.nextCursor
        : undefined;
      if (!cursor) break;
    }

    const serverInfo = initResult?.serverInfo && typeof initResult.serverInfo === "object"
      ? {
          name: String(initResult.serverInfo.name || server.id),
          version: String(initResult.serverInfo.version || ""),
        }
      : undefined;

    return {
      ok: true,
      serverId: server.id,
      latencyMs: Date.now() - startedAt,
      ...(serverInfo ? { serverInfo } : {}),
      tools,
      ...(stderrChunks.trim() ? { stderrPreview: stderrChunks.trim() } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      serverId: server.id,
      latencyMs: Date.now() - startedAt,
      tools: [],
      error: error instanceof Error ? error.message : String(error),
      ...(stderrChunks.trim() ? { stderrPreview: stderrChunks.trim() } : {}),
    };
  } finally {
    if (overallTimer) clearTimeout(overallTimer);
    try { rl?.close(); } catch {}
    if (child && !child.killed && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      forceKillTimer = setTimeout(() => {
        if (child && child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 500);
      forceKillTimer.unref?.();
    }
  }
}

async function inspectHttpServer(server, timeoutMs, options = {}) {
  const startedAt = Date.now();
  const url = String(server.url || "").trim();
  if (!/^https?:\/\//i.test(url)) {
    return {
      ok: false,
      serverId: server.id,
      latencyMs: Date.now() - startedAt,
      tools: [],
      error: "A valid http:// or https:// URL is required for HTTP MCP server.",
    };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      serverId: server.id,
      latencyMs: Date.now() - startedAt,
      tools: [],
      error: "Fetch API is unavailable in this runtime.",
    };
  }

  const env = options.env || process.env;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(server.httpHeaders || {}),
  };

  if (server.envHttpHeaders && typeof server.envHttpHeaders === "object") {
    for (const [headerName, envVarName] of Object.entries(server.envHttpHeaders)) {
      const val = env[String(envVarName)];
      if (typeof val === "string" && val.length > 0) {
        headers[headerName] = val;
      }
    }
  }

  if (server.bearerTokenEnvVar) {
    const token = env[String(server.bearerTokenEnvVar)];
    if (typeof token === "string" && token.length > 0 && !headers.Authorization) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  let sessionId = null;

  const postJsonRpc = async (payload, isNotification = false) => {
    const reqHeaders = { ...headers };
    if (sessionId) reqHeaders["Mcp-Session-Id"] = sessionId;

    const response = await fetchImpl(url, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const respSession = response.headers?.get?.("mcp-session-id") || response.headers?.get?.("Mcp-Session-Id");
    if (respSession) sessionId = respSession;

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new Error(`HTTP ${response.status} ${response.statusText}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
    }

    if (isNotification || response.status === 202 || response.status === 204) {
      return null;
    }

    const contentType = response.headers?.get?.("content-type") || "";
    const text = await response.text();
    const parsed = parseSseOrJsonPayload(text, contentType);
    if (!parsed) {
      throw new Error("Received empty or non-JSON-RPC response from HTTP MCP server.");
    }
    if (parsed.error) {
      throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    }
    return parsed.result || {};
  };

  try {
    const initResult = await postJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "codex-hub", version: "1.0.0" },
      },
    });

    await postJsonRpc({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }, true).catch(() => {});

    const tools = [];
    let cursor = undefined;
    let nextId = 2;
    for (let page = 0; page < MAX_TOOLS_PAGES; page += 1) {
      const pageResult = await postJsonRpc({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/list",
        ...(cursor ? { params: { cursor } } : {}),
      });
      const pageTools = Array.isArray(pageResult?.tools) ? pageResult.tools : [];
      for (const rawTool of pageTools) {
        const item = normalizeToolEntry(rawTool);
        if (item) tools.push(item);
      }
      cursor = typeof pageResult?.nextCursor === "string" && pageResult.nextCursor
        ? pageResult.nextCursor
        : undefined;
      if (!cursor) break;
    }

    const serverInfo = initResult?.serverInfo && typeof initResult.serverInfo === "object"
      ? {
          name: String(initResult.serverInfo.name || server.id),
          version: String(initResult.serverInfo.version || ""),
        }
      : undefined;

    return {
      ok: true,
      serverId: server.id,
      latencyMs: Date.now() - startedAt,
      ...(serverInfo ? { serverInfo } : {}),
      tools,
    };
  } catch (error) {
    return {
      ok: false,
      serverId: server.id,
      latencyMs: Date.now() - startedAt,
      tools: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function inspectMcpServer(server, options = {}) {
  const timeoutMs = resolveTimeoutMs(server, options.timeoutMs);
  if (server?.transport === "http" || (server?.url && !server?.command)) {
    return inspectHttpServer(server, timeoutMs, options);
  }
  return inspectStdioServer(server, timeoutMs, options);
}

module.exports = {
  inspectMcpServer,
};
