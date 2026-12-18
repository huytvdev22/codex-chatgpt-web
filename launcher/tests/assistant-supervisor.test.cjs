const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAssistantConfigStore } = require("../electron/infra/assistant-config-store.cjs");
const { AssistantSupervisor } = require("../electron/runtime/assistant-supervisor.cjs");
const http = require("node:http");

test("AssistantSupervisor isolates DEV env, passes pair token via stdin (never argv), and shuts down cleanly", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-assistant-sup-"));
  try {
    const homeDir = path.join(root, "home");
    const coreHome = path.join(homeDir, ".codex-chatgpt-web-dev");
    const dataDir = path.join(coreHome, "assistant-data");
    const workspaceDir = path.join(coreHome, "assistant-workspace");
    const launcherUserData = path.join(coreHome, "launcher");
    fs.mkdirSync(launcherUserData, { recursive: true });

    const configStore = createAssistantConfigStore({ homeDir, dataDir, workspaceDir, coreHome });
    const spawnCalls = [];

    const fakeSpawn = (executable, args, options) => {
      spawnCalls.push({ executable, args, options });
      const child = new EventEmitter();
      child.pid = 42424;
      child.exitCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      let stdinBuf = "";
      child.stdin = {
        write(chunk) {
          stdinBuf += String(chunk);
        },
        end() {
          if (args.includes("pair-once")) {
            process.nextTick(() => {
              child.stdout.emit(
                "data",
                Buffer.from(JSON.stringify({ ok: true, pair: { botUsername: "test_bot", chatId: "1", userId: "2", stdinSeen: JSON.parse(stdinBuf).botToken } })),
              );
              child.exitCode = 0;
              child.emit("close", 0);
            });
          }
        },
      };
      child.kill = () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      };
      return child;
    };

    const supervisor = new AssistantSupervisor({
      app: { isPackaged: false },
      logger: { info() {}, warn() {}, error() {} },
      sourceRoot: path.resolve(__dirname, "../.."),
      runtimeRootProvider: () => null,
      launcherProfile: "development",
      coreHome,
      launcherUserData,
      configStore,
      gatewayUrlProvider: () => "http://127.0.0.1:17841",
      spawnImpl: fakeSpawn,
    });

    const pairResult = await supervisor.pairTelegram("999999:SUPER_SECRET_BOT_TOKEN");
    assert.equal(pairResult.ok, true);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].args.join(" ").includes("SUPER_SECRET_BOT_TOKEN"), false);
    assert.equal(spawnCalls[0].options.env.CODEX_ASSISTANT_DATA_DIR, dataDir);
    assert.equal(spawnCalls[0].options.env.CODEX_ASSISTANT_WORKSPACE_DIR, workspaceDir);
    assert.equal(spawnCalls[0].options.env.CODEX_CHATGPT_WEB_HOME, coreHome);
    assert.equal(pairResult.pair.stdinSeen, "999999:SUPER_SECRET_BOT_TOKEN");

    const state = await supervisor.getState();
    assert.equal(state.status, "stopped");
    assert.equal(state.isDevProfile, true);

    await supervisor.shutdown();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AssistantSupervisor sends string signals (SIGTERM -> SIGKILL) instead of invalid object on force terminate", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-assistant-kill-"));
  try {
    const homeDir = path.join(root, "home");
    const coreHome = path.join(homeDir, ".codex-chatgpt-web-dev");
    const dataDir = path.join(coreHome, "assistant-data");
    const workspaceDir = path.join(coreHome, "assistant-workspace");
    const launcherUserData = path.join(coreHome, "launcher");
    fs.mkdirSync(launcherUserData, { recursive: true });

    const configStore = createAssistantConfigStore({ homeDir, dataDir, workspaceDir, coreHome });
    const signalsSeen = [];
    let currentChild = null;
    const descriptorPath = path.join(launcherUserData, "assistant-control.json");

    // Start a tiny real localhost server to satisfy waitForControlReady
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, settings: {} }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.pid = 0; // force fallback or check kill(signal)
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (sig) => {
        signalsSeen.push(sig);
        return false;
      };
      currentChild = child;
      return child;
    };

    const supervisor = new AssistantSupervisor({
      app: { isPackaged: false },
      logger: { info() {}, warn() {}, error() {} },
      sourceRoot: path.resolve(__dirname, "../.."),
      runtimeRootProvider: () => null,
      launcherProfile: "development",
      coreHome,
      launcherUserData,
      configStore,
      spawnImpl: fakeSpawn,
    });

    // Inject fake running child with invalid pid to verify terminateChildTree calls child.kill(string)
    const fakeChild = fakeSpawn();
    fakeChild.kill = (sig) => {
      signalsSeen.push(sig);
      if (sig === "SIGKILL") {
        fakeChild.exitCode = 137;
      }
      return true;
    };
    await supervisor.terminateChildTree(fakeChild, 120);
    assert.deepEqual(signalsSeen, ["SIGTERM", "SIGKILL"]);

    // Verify cleanupStaleDaemons calls /control/shutdown when descriptor has a matching running pid
    let shutdownCalled = false;
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.url === "/control/shutdown") {
        shutdownCalled = true;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    // Use an unreachable-to-kill fake pid via isAssistantServePid mock to avoid killing test runner
    fs.writeFileSync(
      descriptorPath,
      JSON.stringify({ pid: 999999, port, token: "tok-test" }),
    );
    supervisor.isAssistantServePid = () => true;
    await supervisor.cleanupStaleDaemons();
    assert.equal(shutdownCalled, false); // processRunning(999999) is false so no signal sent

    await new Promise((resolve) => server.close(resolve));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AssistantSupervisor.cleanupStaleDaemons finds and kills orphan daemon matching --control-descriptor even without pid files", async () => {
  const { spawn } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-assistant-orphan-"));
  let orphanChild = null;
  try {
    const homeDir = path.join(root, "home");
    const coreHome = path.join(homeDir, ".codex-chatgpt-web-dev");
    const dataDir = path.join(coreHome, "assistant-data");
    const workspaceDir = path.join(coreHome, "assistant-workspace");
    const launcherUserData = path.join(coreHome, "launcher");
    fs.mkdirSync(launcherUserData, { recursive: true });

    const configStore = createAssistantConfigStore({ homeDir, dataDir, workspaceDir, coreHome });
    const descriptorPath = path.join(launcherUserData, "assistant-control.json");
    const otherDescriptorPath = path.join(root, "other-profile", "assistant-control.json");

    // Spawn a real dummy process so processRunning + process.kill verify genuine termination.
    orphanChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 5000)"], {
      detached: true,
      stdio: "ignore",
    });
    const orphanPid = orphanChild.pid;
    assert.ok(Number.isInteger(orphanPid) && orphanPid > 0);

    const fakeOtherPid = orphanPid + 100000;
    const supervisor = new AssistantSupervisor({
      app: { isPackaged: false },
      logger: { info() {}, warn() {}, error() {} },
      sourceRoot: path.resolve(__dirname, "../.."),
      runtimeRootProvider: () => null,
      launcherProfile: "development",
      coreHome,
      launcherUserData,
      configStore,
      listProcessesImpl: () => [
        `${orphanPid} bun run /repo/src/cli.ts assistant serve --control-descriptor ${descriptorPath}`,
        `${fakeOtherPid} bun run /repo/src/cli.ts assistant serve --control-descriptor ${otherDescriptorPath}`,
        `999991 bun run /repo/src/cli.ts serve`,
      ].join("\n"),
    });
    supervisor.isAssistantServePid = (pid) => pid === orphanPid;

    assert.deepEqual(supervisor.findOrphanAssistantPids(), [orphanPid]);
    await supervisor.cleanupStaleDaemons();

    // Give kernel a brief moment to reap the terminated process.
    let stillAlive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(orphanPid, 0);
        await new Promise((r) => setTimeout(r, 40));
      } catch {
        stillAlive = false;
        break;
      }
    }
    assert.equal(stillAlive, false, "Orphan daemon matching --control-descriptor must be killed");
  } finally {
    if (orphanChild?.pid) {
      try {
        process.kill(-orphanChild.pid, "SIGKILL");
      } catch {}
      try {
        process.kill(orphanChild.pid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
