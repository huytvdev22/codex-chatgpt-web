const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { redactText } = require("../infra/logging.cjs");
const {
  DETACH_OWNED_CHILD,
  processRunning,
  terminateOwnedProcessTree,
} = require("./process-tree.cjs");
const { runtimeInvocation } = require("./runtime-command.cjs");
const { parseAllowedChatIds } = require("../infra/codex-telegram-mcp-store.cjs");
const { windowsTrustEnvironment } = require("../infra/windows-trust.cjs");

const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_PER_WINDOW = 3;
const CONTROL_READY_TIMEOUT_MS = 15_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function collectLines(stream, onLine) {
  let buffered = "";
  stream.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    for (;;) {
      const nl = buffered.indexOf("\n");
      if (nl < 0) break;
      const line = buffered.slice(0, nl).trimEnd();
      buffered = buffered.slice(nl + 1);
      if (line) onLine(line);
    }
  });
  stream.on("end", () => {
    const line = buffered.trim();
    if (line) onLine(line);
  });
}

class AssistantSupervisor {
  constructor({
    app,
    logger,
    sourceRoot,
    runtimeRootProvider,
    launcherProfile,
    coreHome,
    launcherUserData,
    configStore,
    codexTelegramMcpStore = null,
    gatewayUrlProvider = () => "http://127.0.0.1:17841",
    onStateChanged = null,
    spawnImpl = spawn,
    fetchImpl = globalThis.fetch,
    listProcessesImpl = null,
  }) {
    this.app = app;
    this.logger = logger;
    this.sourceRoot = sourceRoot;
    this.runtimeRootProvider = runtimeRootProvider;
    this.launcherProfile = launcherProfile;
    this.coreHome = coreHome;
    this.launcherUserData = launcherUserData;
    this.configStore = configStore;
    this.codexTelegramMcpStore = codexTelegramMcpStore;
    this.gatewayUrlProvider = gatewayUrlProvider;
    this.onStateChanged = onStateChanged;
    this.spawnImpl = spawnImpl;
    this.fetchImpl = fetchImpl;
    this.listProcessesImpl = listProcessesImpl;

    this.status = "stopped";
    this.child = null;
    this.pid = null;
    this.startedAt = null;
    this.lastError = null;
    this.controlPort = null;
    this.controlToken = null;
    this.stopping = false;
    this.startPromise = null;
    this.stopPromise = null;
    this.restartTimestamps = [];
    this.descriptorPath = path.join(launcherUserData, "assistant-control.json");
    this.logFilePath = path.join(launcherUserData, "logs", "assistant-daemon.log");
    this.logStream = null;
  }

  isRunning() {
    return this.status === "running" && Boolean(this.child && this.child.exitCode === null);
  }

  buildChildEnv() {
    return {
      ...process.env,
      ...windowsTrustEnvironment(),
      CODEX_ASSISTANT_DATA_DIR: this.configStore.paths.dataDir,
      CODEX_ASSISTANT_WORKSPACE_DIR: this.configStore.paths.workspaceDir,
      CODEX_CHATGPT_WEB_HOME: this.coreHome,
      CODEX_ASSISTANT_GATEWAY_URL: this.gatewayUrlProvider() || "http://127.0.0.1:17841",
    };
  }

  runtimeCommand(args) {
    return runtimeInvocation({
      app: this.app,
      sourceRoot: this.sourceRoot,
      installedRuntimeRoot: this.runtimeRootProvider?.(),
      args,
    });
  }

  writeDaemonLog(streamLabel, line) {
    const clean = redactText(line);
    if (!this.logStream) {
      try {
        fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true, mode: 0o700 });
        this.logStream = fs.createWriteStream(this.logFilePath, { flags: "a", mode: 0o600 });
      } catch {
        return;
      }
    }
    this.logStream.write(`[${new Date().toISOString()}] [${streamLabel}] ${clean}\n`);
  }

  emitStateChange() {
    if (!this.onStateChanged) return;
    void this.getState().then((snapshot) => {
      this.onStateChanged?.(snapshot);
    }).catch(() => {});
  }

  async callControlApi(method, endpoint, body = undefined, timeoutMs = 8000) {
    if (!this.controlPort || !this.controlToken) {
      throw new Error("Assistant daemon control channel is not connected");
    }
    const res = await this.fetchImpl(`http://127.0.0.1:${this.controlPort}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.controlToken}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = await res.json();
    if (!res.ok || payload.ok === false) {
      throw new Error(payload.error || `Control API failed (${res.status})`);
    }
    return payload;
  }

  async waitForControlReady(child) {
    const deadline = Date.now() + CONTROL_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Telegram Assistant exited prematurely (code=${child.exitCode})`);
      }
      if (fs.existsSync(this.descriptorPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(this.descriptorPath, "utf8"));
          if (parsed.pid === child.pid && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.token) {
            this.controlPort = parsed.port;
            this.controlToken = parsed.token;
            await this.callControlApi("GET", "/control/settings", undefined, 3000);
            return;
          }
        } catch {
          // Descriptor may still be settling; retry briefly.
        }
      }
      await sleep(120);
    }
    throw new Error("Timed out waiting for Telegram Assistant control server to become ready");
  }

  isAssistantServePid(pid) {
    if (!Number.isInteger(pid) || pid < 1 || pid === process.pid) return false;
    if (!processRunning(pid)) return false;
    if (process.platform === "win32") {
      return true;
    }
    try {
      const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
        encoding: "utf8",
        timeout: 1500,
      }).trim();
      return cmd.includes("assistant") && cmd.includes("serve");
    } catch {
      return false;
    }
  }

  async terminateChildTree(child, graceMs = 800) {
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      terminateOwnedProcessTree(child, "SIGTERM");
    } catch {}
    const deadline = Date.now() + Math.max(100, graceMs);
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (Number.isInteger(child.pid) && child.pid > 0 && !processRunning(child.pid)) return;
      await sleep(60);
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        terminateOwnedProcessTree(child, "SIGKILL");
      } catch {}
    }
  }

  findOrphanAssistantPids() {
    if (!this.listProcessesImpl && process.platform === "win32") {
      return [];
    }
    let output = "";
    try {
      output = this.listProcessesImpl
        ? String(this.listProcessesImpl() || "")
        : execFileSync("ps", ["-eo", "pid=,command="], {
            encoding: "utf8",
            timeout: 2000,
          });
    } catch {
      return [];
    }

    const descriptorFlag = `--control-descriptor ${this.descriptorPath}`;
    const pids = [];
    for (const rawLine of output.split(/\r?\n/)) {
      const match = rawLine.match(/^\s*(\d+)\s+(.+)$/);
      if (!match) continue;
      const pid = Number.parseInt(match[1], 10);
      const command = match[2];
      if (!Number.isInteger(pid) || pid < 1 || pid === process.pid || pid === this.child?.pid) {
        continue;
      }
      if (command.includes("assistant") && command.includes("serve") && command.includes(descriptorFlag)) {
        pids.push(pid);
      }
    }
    return pids;
  }

  async cleanupStaleDaemons() {
    const candidates = new Map();
    if (fs.existsSync(this.descriptorPath)) {
      try {
        const desc = JSON.parse(fs.readFileSync(this.descriptorPath, "utf8"));
        if (Number.isInteger(desc?.pid) && desc.pid > 0) {
          candidates.set(desc.pid, {
            pid: desc.pid,
            port: Number.isInteger(desc.port) ? desc.port : null,
            token: typeof desc.token === "string" ? desc.token : null,
            trustedDescriptor: true,
          });
        }
      } catch {}
    }

    const pidFilePath = path.join(this.configStore.paths.dataDir, "daemon.pid");
    if (fs.existsSync(pidFilePath)) {
      try {
        const parsedPid = Number.parseInt(fs.readFileSync(pidFilePath, "utf8").trim(), 10);
        if (Number.isInteger(parsedPid) && parsedPid > 0 && !candidates.has(parsedPid)) {
          candidates.set(parsedPid, {
            pid: parsedPid,
            port: null,
            token: null,
            trustedDescriptor: false,
          });
        }
      } catch {}
    }

    for (const orphanPid of this.findOrphanAssistantPids()) {
      if (!candidates.has(orphanPid)) {
        candidates.set(orphanPid, {
          pid: orphanPid,
          port: null,
          token: null,
          trustedDescriptor: false,
        });
      }
    }

    for (const candidate of candidates.values()) {
      const { pid, port, token, trustedDescriptor } = candidate;
      if (pid === process.pid || !processRunning(pid)) continue;
      if (!this.isAssistantServePid(pid)) continue;

      if (trustedDescriptor && port && token) {
        try {
          await this.fetchImpl(`http://127.0.0.1:${port}/control/shutdown`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: "{}",
            signal: AbortSignal.timeout(1200),
          });
        } catch {}
      }

      const stopDeadline = Date.now() + 700;
      while (Date.now() < stopDeadline && processRunning(pid)) {
        await sleep(60);
      }

      if (processRunning(pid)) {
        for (const sig of ["SIGTERM", "SIGKILL"]) {
          if (!processRunning(pid)) break;
          if (process.platform === "win32") {
            try {
              terminateOwnedProcessTree({ pid, exitCode: null, signalCode: null, kill: () => false }, sig);
            } catch {}
          } else {
            let killedGroup = false;
            try {
              process.kill(-pid, sig);
              killedGroup = true;
            } catch {}
            if (!killedGroup || processRunning(pid)) {
              try {
                process.kill(pid, sig);
              } catch {}
            }
          }
          if (sig === "SIGTERM") {
            const sigDeadline = Date.now() + 600;
            while (Date.now() < sigDeadline && processRunning(pid)) {
              await sleep(60);
            }
          }
        }
      }

      this.logger?.info?.("assistant.stale_daemon_cleaned", { pid });
    }
  }

  async start() {
    if (this.status === "running" && this.child && this.child.exitCode === null) {
      return this.getState();
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.#startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async #startInternal() {
    if (this.stopPromise) {
      await this.stopPromise;
    }
    const settings = this.configStore.readInternalSettings();
    const codexCheck = this.configStore.inspectCodexBinary(settings.codex.binaryPath);
    if (!codexCheck.found) {
      this.status = "error";
      this.lastError = codexCheck.error || "Codex CLI (`codex`) not found.";
      this.emitStateChange();
      throw new Error(this.lastError);
    }

    this.stopping = false;
    this.status = "starting";
    this.lastError = null;
    this.controlPort = null;
    this.controlToken = null;
    await this.cleanupStaleDaemons();
    try {
      if (fs.existsSync(this.descriptorPath)) fs.unlinkSync(this.descriptorPath);
    } catch {}
    this.emitStateChange();

    const invocation = this.runtimeCommand([
      "assistant",
      "serve",
      "--control-descriptor",
      this.descriptorPath,
    ]);

    const child = this.spawnImpl(invocation.executable, invocation.args, {
      cwd: invocation.cwd,
      env: this.buildChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: DETACH_OWNED_CHILD,
      windowsHide: true,
    });
    this.child = child;
    this.pid = child.pid ?? null;

    collectLines(child.stdout, (line) => this.writeDaemonLog("stdout", line));
    collectLines(child.stderr, (line) => this.writeDaemonLog("stderr", line));

    child.on("exit", (code, signal) => {
      const wasIntentional = this.stopping;
      if (this.child === child) {
        this.child = null;
        this.pid = null;
        this.controlPort = null;
        this.controlToken = null;
      }
      if (wasIntentional) {
        this.status = "stopped";
        this.startedAt = null;
        this.emitStateChange();
        return;
      }

      const reason = `Telegram Assistant exited unexpectedly (code=${code}, signal=${signal})`;
      this.logger?.warn?.("assistant.daemon_exited", { code, signal });
      const now = Date.now();
      this.restartTimestamps = this.restartTimestamps.filter((ts) => now - ts < RESTART_WINDOW_MS);
      if (this.status === "running" && this.restartTimestamps.length < MAX_RESTARTS_PER_WINDOW) {
        this.restartTimestamps.push(now);
        this.status = "starting";
        this.lastError = `${reason}; restarting...`;
        this.emitStateChange();
        setTimeout(() => {
          if (!this.stopping) {
            void this.start().catch(() => {});
          }
        }, 1200);
        return;
      }

      this.status = "error";
      this.startedAt = null;
      this.lastError = reason;
      this.emitStateChange();
    });

    try {
      await this.waitForControlReady(child);
      this.status = "running";
      this.startedAt = new Date().toISOString();
      this.lastError = null;
      this.emitStateChange();
      return this.getState();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.stopping = true;
      await this.terminateChildTree(child, 800).catch(() => {});
      this.stopping = false;
      this.child = null;
      this.pid = null;
      this.controlPort = null;
      this.controlToken = null;
      this.status = "error";
      this.lastError = message;
      this.emitStateChange();
      throw error;
    }
  }

  async stop({ timeoutMs = 4000 } = {}) {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.#stopInternal({ timeoutMs }).finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  async #stopInternal({ timeoutMs = 4000 } = {}) {
    this.stopping = true;
    this.restartTimestamps = [];
    const activeChild = this.child;
    if (!activeChild) {
      this.status = "stopped";
      this.pid = null;
      this.startedAt = null;
      this.controlPort = null;
      this.controlToken = null;
      this.emitStateChange();
      return this.getState();
    }

    this.status = "stopping";
    this.emitStateChange();

    if (this.controlPort && this.controlToken) {
      try {
        await this.callControlApi("POST", "/control/shutdown", {}, 1500);
      } catch {}
    }

    const exitedCleanly = await new Promise((resolve) => {
      if (activeChild.exitCode !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), Math.max(500, timeoutMs));
      activeChild.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    if (!exitedCleanly) {
      await this.terminateChildTree(activeChild, 800).catch(() => {});
    }

    try {
      if (fs.existsSync(this.descriptorPath)) fs.unlinkSync(this.descriptorPath);
    } catch {}

    this.child = null;
    this.pid = null;
    this.startedAt = null;
    this.controlPort = null;
    this.controlToken = null;
    this.status = "stopped";
    this.emitStateChange();
    return this.getState();
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  async shutdown({ timeoutMs = 3000 } = {}) {
    await this.stop({ timeoutMs });
    if (this.logStream) {
      try {
        this.logStream.end();
      } catch {}
      this.logStream = null;
    }
  }

  async runOneShotCli(args, { stdinPayload = null, timeoutMs = 70_000 } = {}) {
    const invocation = this.runtimeCommand(args);
    return new Promise((resolve, reject) => {
      const child = this.spawnImpl(invocation.executable, invocation.args, {
        cwd: invocation.cwd,
        env: this.buildChildEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new Error(`Assistant command timed out: ${args.join(" ")}`));
      }, timeoutMs);

      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(redactText(stderr.trim() || stdout.trim() || `Command exited with code ${code}`)));
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          reject(new Error(`Invalid JSON output from assistant CLI: ${stdout.slice(0, 200)}`));
        }
      });

      if (stdinPayload !== null) {
        child.stdin.write(typeof stdinPayload === "string" ? stdinPayload : JSON.stringify(stdinPayload));
      }
      child.stdin.end();
    });
  }

  async getState() {
    const publicSettings = this.configStore.readPublicSettings();
    const internalSettings = this.configStore.readInternalSettings();
    const codexBinary = this.configStore.inspectCodexBinary(internalSettings.codex.binaryPath);
    const offlineModels = this.configStore.readCatalogModels(internalSettings.gateway.allowM365Copilot);
    const offlineEffectiveModel = this.configStore.resolveEffectiveModel(internalSettings, offlineModels);

    if (this.isRunning() && this.controlPort && this.controlToken) {
      try {
        const live = await this.callControlApi("GET", "/control/status", undefined, 4000);
        return {
          status: this.status,
          pid: this.pid,
          startedAt: this.startedAt,
          lastError: this.lastError,
          isDevProfile: this.launcherProfile === "development",
          paths: this.configStore.paths,
          settings: publicSettings,
          codexBinary: live.codexBinary || codexBinary,
          daemon: live.daemon,
          telegram: live.telegram,
          codex: live.codex,
          activeTurns: live.activeTurns || [],
          pendingApprovals: live.pendingApprovals ?? 0,
          gateway: live.gateway,
          models: Array.isArray(live.models) ? live.models : offlineModels,
          effectiveModel: live.effectiveModel || offlineEffectiveModel,
          hardDenylist: live.hardDenylist || this.configStore.getHardDenylistSummary(),
          codexMcp: this.codexTelegramMcpStore
            ? this.codexTelegramMcpStore.inspect({ publicSettings })
            : null,
        };
      } catch (err) {
        this.logger?.warn?.("assistant.control_status_failed", {
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      status: this.status,
      pid: this.pid,
      startedAt: this.startedAt,
      lastError: this.lastError,
      isDevProfile: this.launcherProfile === "development",
      paths: this.configStore.paths,
      settings: publicSettings,
      codexBinary,
      daemon: {
        pid: this.pid,
        uptimeSec: 0,
        workspaceDir: this.configStore.paths.workspaceDir,
        assistantSkillsDir: this.configStore.paths.assistantSkillsDir,
        codexHomeDir: this.configStore.paths.codexHomeDir,
      },
      telegram: {
        state: "stopped",
        botUsername: publicSettings.telegram.botUsername || null,
        lastError: null,
        offset: 0,
      },
      codex: {
        running: false,
        initialized: false,
        pid: null,
        lastError: null,
        commandPath: codexBinary.path,
      },
      activeTurns: [],
      pendingApprovals: 0,
      gateway: {
        checkedAt: null,
        online: false,
        version: null,
        activeHttpTurns: 0,
        activeBrowserTurns: 0,
        error: "Assistant daemon is stopped",
        profileIssues: [],
        limitWarnings: [],
      },
      models: offlineModels,
      effectiveModel: offlineEffectiveModel,
      hardDenylist: this.configStore.getHardDenylistSummary(),
      codexMcp: this.codexTelegramMcpStore
        ? this.codexTelegramMcpStore.inspect({ publicSettings })
        : null,
    };
  }

  async setCodexMcpEnabled(enabled) {
    if (!this.codexTelegramMcpStore) {
      throw new Error("codex_telegram MCP store is unavailable");
    }
    const publicSettings = this.configStore.readPublicSettings();
    const wantsEnable = Boolean(enabled);
    if (wantsEnable) {
      const allowedChatIds = parseAllowedChatIds(publicSettings.telegram.allowedChatId);
      if (!publicSettings.telegram.hasBotToken || allowedChatIds.length === 0) {
        throw new Error(
          "Pair a Telegram bot and configure an Allowed Chat ID before enabling codex_telegram MCP.",
        );
      }
    }
    const invocation = this.runtimeCommand(["mcp", "telegram"]);
    this.codexTelegramMcpStore.setEnabled(wantsEnable, {
      command: invocation.executable,
      args: invocation.args,
      dataDir: this.configStore.paths.dataDir,
    });
    const codexMcp = this.codexTelegramMcpStore.inspect({ publicSettings });
    this.emitStateChange();
    return {
      ok: true,
      codexMcp,
    };
  }

  async saveSettings(patch) {
    const updated = this.configStore.updateSettings(patch);
    if (this.isRunning() && this.controlPort && this.controlToken) {
      await this.callControlApi("POST", "/control/reload", {}, 5000);
    }
    this.emitStateChange();
    return updated;
  }

  async pairTelegram(botToken) {
    const cleanToken = String(botToken || "").trim();
    if (this.isRunning() && this.controlPort && this.controlToken) {
      const res = await this.callControlApi("POST", "/control/telegram/pair", { botToken: cleanToken }, 65_000);
      this.emitStateChange();
      return res;
    }
    const tokenToUse = cleanToken || this.configStore.readInternalSettings().telegram.botToken;
    if (!tokenToUse) {
      throw new Error("Enter a Telegram Bot Token first.");
    }
    const res = await this.runOneShotCli(["assistant", "pair-once", "--timeout-sec", "60"], {
      stdinPayload: { botToken: tokenToUse },
      timeoutMs: 70_000,
    });
    this.emitStateChange();
    return {
      ...res,
      settings: this.configStore.readPublicSettings(),
    };
  }

  async refreshGateway() {
    if (!this.isRunning() || !this.controlPort || !this.controlToken) {
      return { ok: false, gateway: null };
    }
    const res = await this.callControlApi("POST", "/control/gateway/refresh", {}, 8000);
    this.emitStateChange();
    return res;
  }

  async listThreads() {
    if (this.isRunning() && this.controlPort && this.controlToken) {
      const res = await this.callControlApi("GET", "/control/threads", undefined, 5000);
      return res.threads || [];
    }
    if (!fs.existsSync(this.configStore.paths.databasePath)) return [];
    const inspected = await this.runOneShotCli(["assistant", "inspect", "--threads", "--audit-limit", "1"], {
      timeoutMs: 10_000,
    });
    return inspected.threads || [];
  }

  async listAuditLogs(limit = 120) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 120));
    if (this.isRunning() && this.controlPort && this.controlToken) {
      const res = await this.callControlApi("GET", `/control/audit?limit=${safeLimit}`, undefined, 5000);
      return res.logs || [];
    }
    if (!fs.existsSync(this.configStore.paths.databasePath)) return [];
    const inspected = await this.runOneShotCli(["assistant", "inspect", "--audit-limit", String(safeLimit)], {
      timeoutMs: 10_000,
    });
    return inspected.logs || [];
  }
}

module.exports = {
  AssistantSupervisor,
};
