const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  maskSensitiveMap,
  parseMcpServersFromToml,
  removeMcpServerFromToml,
  setMcpServerEnabledInToml,
  upsertMcpServerInToml,
} = require("../electron/infra/mcp-toml-codec.cjs");
const { inspectMcpServer } = require("../electron/infra/mcp-inspector.cjs");
const { createMcpServersStore, SECRET_MASK } = require("../electron/infra/mcp-servers-store.cjs");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-mcp-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-mcp-test-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SAMPLE_CONFIG_TOML = [
  "# Top-level comment",
  'model = "gemini/4-neon"',
  "",
  "[features]",
  "multi_agent = true # keep comment",
  "",
  "# Managed by codex-chatgpt-web: release the exact Responses request",
  "[[hooks.Interrupt]]",
  "",
  "[[hooks.Interrupt.hooks]]",
  'type = "command"',
  'command = "bun run hook"',
  "",
  "[mcp_servers.node_repl]",
  "args = []",
  'command = "/Applications/ChatGPT.app/node_repl"',
  'env_vars = ["CODEX_APP_RUNTIME_CLI_PATH"]',
  "startup_timeout_sec = 120",
  "",
  "[mcp_servers.node_repl.env]",
  'CODEX_HOME = "/Users/demo/.codex"',
  "",
  "# Managed by codex-chatgpt-web: asynchronous schedule tool",
  "[mcp_servers.codex_schedule]",
  'command = "/Users/demo/.local/bin/bun"',
  'args = [',
  '  "/repo/src/cli.ts",',
  '  "mcp",',
  '  "schedule",',
  "]",
  "tool_timeout_sec = 3660",
  "# End codex-chatgpt-web schedule MCP server.",
  "",
  '[mcp_servers."remote-http"]',
  "enabled = false",
  'url = "https://mcp.example.com/v1"',
  'bearer_token_env_var = "MY_TOKEN"',
  'http_headers = { "X-Team" = "core" }',
  "",
].join("\n");

test("mcp-toml-codec parses stdio, multiline args, subtables, and quoted http tables", () => {
  const parsed = parseMcpServersFromToml(SAMPLE_CONFIG_TOML);
  assert.equal(parsed.length, 3);

  const repl = parsed.find((s) => s.id === "node_repl");
  assert.equal(repl.transport, "stdio");
  assert.equal(repl.command, "/Applications/ChatGPT.app/node_repl");
  assert.equal(repl.startupTimeoutSec, 120);
  assert.deepEqual(repl.env, { CODEX_HOME: "/Users/demo/.codex" });

  const schedule = parsed.find((s) => s.id === "codex_schedule");
  assert.equal(schedule.enabled, true);
  assert.deepEqual(schedule.args, ["/repo/src/cli.ts", "mcp", "schedule"]);
  assert.equal(schedule.toolTimeoutSec, 3660);

  const remote = parsed.find((s) => s.id === "remote-http");
  assert.equal(remote.transport, "http");
  assert.equal(remote.enabled, false);
  assert.equal(remote.url, "https://mcp.example.com/v1");
  assert.equal(remote.bearerTokenEnvVar, "MY_TOKEN");
  assert.deepEqual(remote.httpHeaders, { "X-Team": "core" });
});

test("mcp-toml-codec preserves unrelated sections, comments, and CRLF when upserting/toggling/removing", () => {
  const crlfSource = SAMPLE_CONFIG_TOML.replace(/\n/g, "\r\n");

  const added = upsertMcpServerInToml(crlfSource, {
    id: "daily-podcast-studio",
    transport: "stdio",
    enabled: true,
    command: "node",
    args: ["/path/to/dps-mcp-server.cjs"],
    env: { DPS_API_KEY: "secret-123", DPS_ENV: "prod" },
  });
  assert.ok(added.includes("\r\n"));
  assert.ok(added.includes("# Top-level comment"));
  assert.ok(added.includes("[[hooks.Interrupt]]"));
  assert.ok(added.includes("# End codex-chatgpt-web schedule MCP server."));
  assert.ok(added.includes('[mcp_servers.daily-podcast-studio]\r\ncommand = "node"'));
  assert.ok(added.includes('[mcp_servers.daily-podcast-studio.env]\r\nDPS_API_KEY = "secret-123"'));

  const toggled = setMcpServerEnabledInToml(added, "codex_schedule", false);
  assert.ok(toggled.includes("# End codex-chatgpt-web schedule MCP server."));
  assert.equal(
    parseMcpServersFromToml(toggled).find((s) => s.id === "codex_schedule").enabled,
    false,
  );

  const removed = removeMcpServerFromToml(toggled, "daily-podcast-studio");
  assert.equal(parseMcpServersFromToml(removed).some((s) => s.id === "daily-podcast-studio"), false);
  assert.ok(removed.includes("[[hooks.Interrupt]]"));
  assert.ok(removed.includes("[mcp_servers.node_repl.env]"));
});

test("maskSensitiveMap redacts secret-looking keys", () => {
  assert.deepEqual(
    maskSensitiveMap({
      OPENAI_API_KEY: "sk-123",
      AUTH_TOKEN: "tok",
      NODE_ENV: "production",
    }),
    {
      OPENAI_API_KEY: SECRET_MASK,
      AUTH_TOKEN: SECRET_MASK,
      NODE_ENV: "production",
    },
  );
});

test("mcp-servers-store manages permissions, masks secrets, dedups external symlinks, and imports", () => {
  withTempDir((dir) => {
    const homeDir = path.join(dir, "home");
    const codexDir = path.join(homeDir, ".codex");
    const antigravityConfigDir = path.join(homeDir, ".gemini", "config");
    const antigravityLinkDir = path.join(homeDir, ".gemini", "antigravity");
    const coreHome = path.join(dir, "core");

    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(antigravityConfigDir, { recursive: true });
    fs.mkdirSync(antigravityLinkDir, { recursive: true });
    fs.mkdirSync(coreHome, { recursive: true });

    const codexConfigPath = path.join(codexDir, "config.toml");
    fs.writeFileSync(codexConfigPath, SAMPLE_CONFIG_TOML, "utf8");

    const realMcpJson = path.join(antigravityConfigDir, "mcp_config.json");
    fs.writeFileSync(
      realMcpJson,
      JSON.stringify({
        mcpServers: {
          "daily-podcast-studio": {
            command: "node",
            args: ["/app/dps-mcp-server.cjs"],
            env: { DPS_SECRET_TOKEN: "super-secret-value", LOG_LEVEL: "info" },
          },
          "remote-http": {
            url: "https://mcp.example.com/v1",
          },
        },
      }),
      "utf8",
    );

    const linkedMcpJson = path.join(antigravityLinkDir, "mcp_config.json");
    try {
      fs.symlinkSync(realMcpJson, linkedMcpJson);
    } catch {
      // Ignore if platform restricts symlinks
    }

    const store = createMcpServersStore({
      codexConfigPath,
      settingsPath: path.join(coreHome, "mcp-settings.json"),
      homeDir,
      platform: "darwin",
      env: {},
    });

    const initial = store.read();
    assert.equal(initial.externalSources.length, 1);
    assert.equal(initial.externalSources[0].sourceId, "antigravity");
    assert.equal(initial.externalSources[0].servers.length, 2);
    assert.equal(initial.externalSources[0].servers[0].env.DPS_SECRET_TOKEN, SECRET_MASK);

    const schedule = initial.servers.find((s) => s.id === "codex_schedule");
    const repl = initial.servers.find((s) => s.id === "node_repl");
    assert.equal(schedule.origin, "managed");
    assert.equal(schedule.deletable, false);
    assert.equal(schedule.toggleable, true);
    assert.equal(repl.origin, "system");
    assert.equal(repl.toggleable, false);

    assert.throws(() => store.deleteServer("codex_schedule"), /Cannot delete managed/);
    assert.throws(() => store.toggleServer("node_repl", false), /Cannot toggle system/);

    const imported = store.importFromExternal("antigravity", ["daily-podcast-studio"]);
    assert.deepEqual(imported.importedIds, ["daily-podcast-studio"]);

    const afterImport = imported.snapshot;
    const dps = afterImport.servers.find((s) => s.id === "daily-podcast-studio");
    assert.equal(dps.origin, "user");
    assert.equal(dps.env.DPS_SECRET_TOKEN, SECRET_MASK);
    assert.deepEqual(dps.maskedEnvKeys, ["DPS_SECRET_TOKEN"]);

    // Updating without modifying masked secret preserves original value in config.toml
    store.saveServer({
      id: "daily-podcast-studio",
      transport: "stdio",
      enabled: true,
      command: "node",
      args: ["/app/dps-mcp-server.cjs", "--verbose"],
      env: { DPS_SECRET_TOKEN: SECRET_MASK, LOG_LEVEL: "debug" },
      preserveMaskedEnv: true,
    });
    const rawTomlAfterEdit = fs.readFileSync(codexConfigPath, "utf8");
    assert.ok(rawTomlAfterEdit.includes('DPS_SECRET_TOKEN = "super-secret-value"'));
    assert.ok(rawTomlAfterEdit.includes('LOG_LEVEL = "debug"'));

    const afterPolicy = store.saveBridgePolicy({
      shortNameFallback: false,
      serverId: "daily-podcast-studio",
      pinnedTools: ["dps_workflow_start", "dps_get_system_status"],
      hiddenTools: ["dps_get_system_status", "dps_test_run_workflow_mock"],
    });
    const dpsPolicy = afterPolicy.servers.find((s) => s.id === "daily-podcast-studio").policy;
    assert.equal(afterPolicy.settings.shortNameFallback, false);
    assert.deepEqual(dpsPolicy.pinnedTools, ["dps_workflow_start", "dps_get_system_status"]);
    // Overlapping item stays pinned and is stripped from hiddenTools
    assert.deepEqual(dpsPolicy.hiddenTools, ["dps_test_run_workflow_mock"]);
  });
});

test("inspectMcpServer discovers tools from stdio MCP server and caches results in store", async () => {
  await withTempDirAsync(async (dir) => {
    const serverScript = path.join(dir, "fake-mcp.cjs");
    fs.writeFileSync(
      serverScript,
      `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-dps", version: "1.2.3" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "dps_get_system_status", description: "Check DPS status" },
          { name: "dps_workflow_start", description: "Start a workflow" },
        ],
      },
    }) + "\\n");
  }
});
      `.trim(),
      "utf8",
    );

    const codexConfigPath = path.join(dir, "config.toml");
    const settingsPath = path.join(dir, "mcp-settings.json");
    const store = createMcpServersStore({
      codexConfigPath,
      settingsPath,
      homeDir: dir,
      inspector: inspectMcpServer,
    });

    store.saveServer({
      id: "fake-dps",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [serverScript],
    });

    const outcome = await store.testServer("fake-dps");
    assert.equal(outcome.result.ok, true);
    assert.equal(outcome.result.serverInfo.name, "fake-dps");
    assert.equal(outcome.result.tools.length, 2);

    const inspected = outcome.snapshot.servers.find((s) => s.id === "fake-dps");
    assert.equal(inspected.lastError, null);
    assert.equal(inspected.cachedTools.length, 2);

    store.saveServer({
      id: "broken-mcp",
      transport: "stdio",
      enabled: true,
      command: path.join(dir, "does-not-exist-bin"),
      args: [],
    });
    const failedOutcome = await store.testServer("broken-mcp");
    assert.equal(failedOutcome.result.ok, false);
    assert.ok(failedOutcome.result.error);
  });
});
