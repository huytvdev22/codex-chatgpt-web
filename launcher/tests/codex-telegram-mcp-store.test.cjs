const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createCodexTelegramMcpStore,
  resolveExecutableCommand,
} = require("../electron/infra/codex-telegram-mcp-store.cjs");
const { createMcpServersStore } = require("../electron/infra/mcp-servers-store.cjs");

test("CodexTelegramMcpStore toggles [mcp_servers.codex_telegram] and integrates with McpServersStore", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-tg-mcp-store-"));
  try {
    const codexConfigPath = path.join(root, ".codex", "config.toml");
    const mcpSettingsPath = path.join(root, ".codex-m365-copilot", "mcp-settings.json");
    const assistantDataDir = path.join(root, ".codex-assistant-dev");
    fs.mkdirSync(path.dirname(codexConfigPath), { recursive: true });
    fs.writeFileSync(
      codexConfigPath,
      'model = "gpt-5.4"\n\n[mcp_servers.other_tool]\ncommand = "node"\nargs = ["tool.js"]\n',
      "utf8",
    );

    const tgStore = createCodexTelegramMcpStore({ codexConfigPath });
    const mcpStore = createMcpServersStore({ codexConfigPath, settingsPath: mcpSettingsPath, homeDir: root });

    const notConfigured = tgStore.inspect({
      publicSettings: { telegram: { hasBotToken: false, allowedChatId: "" } },
    });
    assert.equal(notConfigured.enabled, false);
    assert.equal(notConfigured.configured, false);
    assert.equal(notConfigured.defaultChatId, null);

    const publicSettings = {
      telegram: { hasBotToken: true, allowedChatId: "1681666674, -1006026158968" },
    };

    tgStore.setEnabled(true, {
      command: "/usr/local/bin/bun",
      args: ["run", "/repo/src/cli.ts", "mcp", "telegram"],
      dataDir: assistantDataDir,
    });

    const afterEnable = tgStore.inspect({ publicSettings });
    assert.equal(afterEnable.enabled, true);
    assert.equal(afterEnable.managed, true);
    assert.equal(afterEnable.configured, true);
    assert.equal(afterEnable.defaultChatId, "1681666674");
    assert.deepEqual(afterEnable.allowedChatIds, ["1681666674", "-1006026158968"]);

    const snapshot = mcpStore.read();
    const managedEntry = snapshot.servers.find((s) => s.id === "codex_telegram");
    assert.ok(managedEntry, "codex_telegram must appear in McpServersStore");
    assert.equal(managedEntry.origin, "managed");
    assert.equal(managedEntry.enabled, true);
    assert.equal(managedEntry.command, "/usr/local/bin/bun");
    assert.deepEqual(managedEntry.args, ["run", "/repo/src/cli.ts", "mcp", "telegram"]);
    assert.equal(managedEntry.env.CODEX_ASSISTANT_DATA_DIR, assistantDataDir);

    tgStore.setEnabled(false);
    const afterDisable = tgStore.inspect({ publicSettings });
    assert.equal(afterDisable.enabled, false);
    assert.equal(afterDisable.managed, false);

    const afterDisableSnapshot = mcpStore.read();
    assert.equal(afterDisableSnapshot.servers.some((s) => s.id === "codex_telegram"), false);
    assert.equal(afterDisableSnapshot.servers.some((s) => s.id === "other_tool"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CodexTelegramMcpStore refuses to remove manually defined codex_telegram block without managed markers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-tg-mcp-manual-"));
  try {
    const codexConfigPath = path.join(root, "config.toml");
    fs.writeFileSync(
      codexConfigPath,
      '[mcp_servers.codex_telegram]\ncommand = "custom"\n',
      "utf8",
    );
    const tgStore = createCodexTelegramMcpStore({ codexConfigPath });
    const status = tgStore.inspect({
      publicSettings: { telegram: { hasBotToken: true, allowedChatId: "123" } },
    });
    assert.equal(status.enabled, true);
    assert.equal(status.managed, false);

    assert.throws(() => tgStore.setEnabled(false), /manually/i);
    assert.throws(() => tgStore.setEnabled(true, { command: "bun", args: [] }), /manually/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CodexTelegramMcpStore resolves bare bun binary to an absolute executable path", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-tg-mcp-bun-"));
  try {
    const homeDir = path.join(root, "home");
    const codexConfigPath = path.join(homeDir, ".codex", "config.toml");
    const fakeLocalBin = path.join(homeDir, ".local", "bin");
    const fakeBunPath = path.join(fakeLocalBin, process.platform === "win32" ? "bun.exe" : "bun");
    fs.mkdirSync(fakeLocalBin, { recursive: true });
    fs.writeFileSync(fakeBunPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    assert.equal(resolveExecutableCommand("bun", { homeDir, env: { PATH: "" } }), fakeBunPath);

    const tgStore = createCodexTelegramMcpStore({ codexConfigPath, homeDir, env: { PATH: "" } });
    tgStore.setEnabled(true, {
      command: "bun",
      args: ["run", "/repo/src/cli.ts", "mcp", "telegram"],
    });
    const written = fs.readFileSync(codexConfigPath, "utf8");
    assert.ok(written.includes(`command = ${JSON.stringify(fakeBunPath)}`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
