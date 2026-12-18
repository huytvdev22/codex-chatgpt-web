const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAssistantConfigStore, maskSecret } = require("../electron/infra/assistant-config-store.cjs");

test("AssistantConfigStore lazy-inits without writing files on read and masks secrets on update", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-assistant-cfg-"));
  try {
    const homeDir = path.join(root, "home");
    const dataDir = path.join(homeDir, ".codex-assistant");
    const workspaceDir = path.join(homeDir, "CodexAssistant");
    const coreHome = path.join(homeDir, ".codex-m365-copilot");
    fs.mkdirSync(coreHome, { recursive: true });
    fs.writeFileSync(
      path.join(coreHome, "catalog.json"),
      JSON.stringify({
        models: [
          { slug: "m365-copilot", display_name: "M365" },
          { slug: "gemini/auto", display_name: "Gemini Auto" },
        ],
      }),
      "utf8",
    );

    const store = createAssistantConfigStore({ homeDir, dataDir, workspaceDir, coreHome });

    // Reading before configuration must not create config.json on disk.
    const initial = store.readPublicSettings();
    assert.equal(initial.telegram.hasBotToken, false);
    assert.equal(initial.launcher.autoStart, false);
    assert.equal(fs.existsSync(store.paths.settingsPath), false);
    assert.equal(store.shouldAutoStart(), false);

    // Filtered catalog hides m365-copilot by default.
    const models = store.readCatalogModels(false);
    assert.deepEqual(models.map((m) => m.slug), ["gemini/auto"]);

    // Saving token masks it in public view and keeps real token internally.
    const updated = store.updateSettings({
      telegram: {
        botToken: "123456789:ABCDEFGH_SECRET_TOKEN",
        allowedChatId: "1001",
      },
      launcher: { autoStart: true },
    });
    assert.equal(fs.existsSync(store.paths.settingsPath), true);
    assert.equal(updated.telegram.hasBotToken, true);
    assert.equal(updated.telegram.botTokenMasked, maskSecret("123456789:ABCDEFGH_SECRET_TOKEN"));
    assert.equal("botToken" in updated.telegram, false);
    assert.equal(store.shouldAutoStart(), true);

    // Masked string passed back from UI must not overwrite the real token.
    store.updateSettings({
      telegram: { botToken: updated.telegram.botTokenMasked },
    });
    assert.equal(store.readInternalSettings().telegram.botToken, "123456789:ABCDEFGH_SECRET_TOKEN");

    // Memory files write and read cleanly.
    const mem = store.writeMemory("notes", "# Notes\n- Remember milk");
    assert.match(mem.notes, /Remember milk/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
