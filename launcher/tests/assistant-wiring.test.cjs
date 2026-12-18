const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const launcherRoot = path.resolve(__dirname, "..");
const appSource = fs.readFileSync(path.join(launcherRoot, "src", "App.tsx"), "utf8");
const preloadSource = fs.readFileSync(path.join(launcherRoot, "electron", "preload.cjs"), "utf8");
const ipcRouterSource = fs.readFileSync(path.join(launcherRoot, "electron", "app", "ipc-router.cjs"), "utf8");
const mainSource = fs.readFileSync(path.join(launcherRoot, "electron", "main.cjs"), "utf8");
const surfaceSource = fs.readFileSync(
  path.join(launcherRoot, "src", "components", "assistant", "AssistantSurface.tsx"),
  "utf8",
);

test("Telegram Assistant surface and IPC channels are fully wired", () => {
  assert.match(appSource, /import \{ AssistantSurface \} from "\.\/components\/assistant\/AssistantSurface"/);
  assert.match(appSource, /navigateSurface\("assistant"\)/);
  assert.match(appSource, /surface === "assistant"/);
  assert.match(surfaceSource, /getAssistantState/);
  assert.match(surfaceSource, /startAssistant/);
  assert.match(surfaceSource, /stopAssistant/);
  assert.match(surfaceSource, /restartAssistant/);
  assert.match(surfaceSource, /saveAssistantSettings/);

  const requiredChannels = [
    "launcher:assistant-get-state",
    "launcher:assistant-start",
    "launcher:assistant-stop",
    "launcher:assistant-restart",
    "launcher:assistant-save-settings",
    "launcher:assistant-set-codex-mcp",
    "launcher:assistant-pair-telegram",
    "launcher:assistant-refresh-gateway",
    "launcher:assistant-get-skills",
    "launcher:assistant-get-memory",
    "launcher:assistant-save-memory",
    "launcher:assistant-get-threads",
    "launcher:assistant-get-audit",
    "launcher:assistant-pick-directory",
    "launcher:assistant-pick-codex-binary",
    "launcher:assistant-open-path",
    "launcher:assistant-state",
  ];
  for (const channel of requiredChannels) {
    assert.ok(preloadSource.includes(channel), `preload.cjs must wire ${channel}`);
    assert.ok(
      ipcRouterSource.includes(channel) || mainSource.includes(channel),
      `Electron main/ipc-router must wire ${channel}`,
    );
  }
});
