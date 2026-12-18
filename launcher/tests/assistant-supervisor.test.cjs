const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAssistantConfigStore } = require("../electron/infra/assistant-config-store.cjs");
const { AssistantSupervisor } = require("../electron/runtime/assistant-supervisor.cjs");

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
