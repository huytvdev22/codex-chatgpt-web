const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  AUTO_SWITCH_PROVIDERS,
  SESSION_REFRESH_REMINDER_INTERVAL_MS,
  createStateStore,
  nextSessionRefreshReminderAt,
  sanitizeAutoSwitchProviders,
  validateSidebarState,
} = require("../electron/infra/state-store.cjs");

test("launcher state persists onboarding, language, and autostart atomically", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-launcher-state-"));
  const file = path.join(root, "state.json");
  try {
    const store = createStateStore(file);
    assert.deepEqual(store.read(), {
      version: 1,
      language: null,
      onboardingComplete: false,
      githubOpened: false,
      xOpened: false,
      autoStart: true,
      keepRunningOnClose: true,
      showBrowserDuringTurns: true,
      muteAllAudio: true,
      lowResourceMode: false,
      autoSwitchProfileOnQuotaLimit: false,
      autoSwitchProfileOnAuthError: false,
      autoSwitchProviders: [...AUTO_SWITCH_PROVIDERS],
      loadBalanceProfiles: false,
      loadBalanceProviders: [...AUTO_SWITCH_PROVIDERS],
      experimentalBiggerContext: false,
      experimentalSkillAttachments: false,
      experimentalFreshConversationPerTurn: false,
      useSavedChats: false,
      browserSmokePassed: false,
      browserSmokeVersion: null,
      smokePassedByProvider: {},
      sidebarOpen: true,
      sidebarWidth: 252,
      sessionRefreshReminderAt: null,
      selectedProvider: "m365",
    });
    store.update({
      language: "en",
      onboardingComplete: true,
      keepRunningOnClose: false,
      browserSmokePassed: true,
      browserSmokeVersion: "0.2.0",
      smokePassedByProvider: { m365: { passed: true, version: "0.2.0" } },
    });
    assert.deepEqual(createStateStore(file).read(), {
      version: 1,
      language: "en",
      onboardingComplete: true,
      githubOpened: false,
      xOpened: false,
      autoStart: true,
      keepRunningOnClose: false,
      showBrowserDuringTurns: true,
      muteAllAudio: true,
      lowResourceMode: false,
      autoSwitchProfileOnQuotaLimit: false,
      autoSwitchProfileOnAuthError: false,
      autoSwitchProviders: [...AUTO_SWITCH_PROVIDERS],
      loadBalanceProfiles: false,
      loadBalanceProviders: [...AUTO_SWITCH_PROVIDERS],
      experimentalBiggerContext: false,
      experimentalSkillAttachments: false,
      experimentalFreshConversationPerTurn: false,
      useSavedChats: false,
      browserSmokePassed: true,
      browserSmokeVersion: "0.2.0",
      smokePassedByProvider: { m365: { passed: true, version: "0.2.0" } },
      sidebarOpen: true,
      sidebarWidth: 252,
      sessionRefreshReminderAt: null,
      selectedProvider: "m365",
    });
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(fs.readdirSync(root).some(name => name.includes(".tmp-")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sidebar state accepts only bounded native shell dimensions", () => {
  assert.deepEqual(validateSidebarState({ open: false, width: 300.4 }), {
    sidebarOpen: false,
    sidebarWidth: 300,
  });
  assert.throws(() => validateSidebarState({ open: "yes", width: 300 }), /invalid/);
  assert.throws(() => validateSidebarState({ open: true, width: 100 }), /between 240 and 420/);
  assert.throws(() => validateSidebarState({ open: true, width: 900 }), /between 240 and 420/);
});

test("every supported launcher language survives a state update and reload", () => {
  const languages = require("../electron/languages.json");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-locale-state-"));
  const file = path.join(root, "state.json");
  try {
    for (const language of Object.keys(languages)) {
      const store = createStateStore(file);
      store.update({ language, onboardingComplete: true });
      assert.equal(createStateStore(file).read().language, language);
      assert.equal(createStateStore(file).read().onboardingComplete, true);
    }
    for (const language of ["zh-CN", "ja", "ko", "zh-TW", "__proto__", "constructor", "unknown", [], {}]) {
      fs.writeFileSync(file, JSON.stringify({ version: 1, language, onboardingComplete: true }));
      const state = createStateStore(file).read();
      assert.equal(state.language, null);
      assert.equal(state.onboardingComplete, true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("persisted sidebar corruption is repaired without changing the rest of launcher state", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-sidebar-state-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      language: "en",
      onboardingComplete: "yes",
      autoStart: "yes",
      experimentalFreshConversationPerTurn: "true",
      bridgeEnabled: false,
      browserSmokePassed: "yes",
      browserSmokeVersion: { invalid: true },
      sidebarOpen: "yes",
      sidebarWidth: 900,
      sessionRefreshReminderAt: "not-a-date",
      coreSetupComplete: "yes",
    }));
    assert.deepEqual(createStateStore(file).read(), {
      version: 1,
      language: "en",
      onboardingComplete: false,
      githubOpened: false,
      xOpened: false,
      autoStart: true,
      keepRunningOnClose: true,
      showBrowserDuringTurns: true,
      muteAllAudio: true,
      lowResourceMode: false,
      autoSwitchProfileOnQuotaLimit: false,
      autoSwitchProfileOnAuthError: false,
      autoSwitchProviders: [...AUTO_SWITCH_PROVIDERS],
      loadBalanceProfiles: false,
      loadBalanceProviders: [...AUTO_SWITCH_PROVIDERS],
      experimentalBiggerContext: false,
      experimentalSkillAttachments: false,
      experimentalFreshConversationPerTurn: false,
      useSavedChats: false,
      browserSmokePassed: false,
      browserSmokeVersion: null,
      smokePassedByProvider: {},
      sidebarOpen: true,
      sidebarWidth: 252,
      sessionRefreshReminderAt: null,
      selectedProvider: "m365",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("legacy browserSmokePassed migrates into smokePassedByProvider and accepts custom providers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-state-migrate-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      browserSmokePassed: true,
      browserSmokeVersion: "0.1.9",
      selectedProvider: "gemini",
    }));
    const state = createStateStore(file, {
      defaultProvider: "m365",
      isValidProvider: (id) => id === "m365" || id === "gemini",
    }).read();
    assert.equal(state.selectedProvider, "gemini");
    assert.deepEqual(state.smokePassedByProvider, {
      gemini: { passed: true, version: "0.1.9" },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session refresh reminders are deferred by exactly 48 hours", () => {
  const now = Date.UTC(2026, 7, 5, 12, 0, 0);
  assert.equal(SESSION_REFRESH_REMINDER_INTERVAL_MS, 48 * 60 * 60 * 1000);
  assert.equal(nextSessionRefreshReminderAt(now), "2026-08-07T12:00:00.000Z");
  assert.throws(() => nextSessionRefreshReminderAt(Number.NaN), /must be finite/);
});

test("sanitizeAutoSwitchProviders và stateStore giữ tương thích ngược và lọc provider hợp lệ", () => {
  assert.deepEqual(sanitizeAutoSwitchProviders(undefined), ["ai-studio", "gemini", "chatgpt", "claude"]);
  assert.deepEqual(sanitizeAutoSwitchProviders(["Gemini", "unknown", "ai-studio", "gemini"]), [
    "gemini",
    "ai-studio",
  ]);
  assert.deepEqual(sanitizeAutoSwitchProviders([]), []);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-failover-state-"));
  const file = path.join(root, "state.json");
  try {
    const store = createStateStore(file);
    const updated = store.update({
      autoSwitchProfileOnAuthError: true,
      autoSwitchProviders: ["ai-studio", "invalid-provider", "chatgpt"],
    });
    assert.equal(updated.autoSwitchProfileOnAuthError, true);
    assert.deepEqual(updated.autoSwitchProviders, ["ai-studio", "chatgpt"]);
    const reloaded = createStateStore(file).read();
    assert.equal(reloaded.autoSwitchProfileOnAuthError, true);
    assert.deepEqual(reloaded.autoSwitchProviders, ["ai-studio", "chatgpt"]);

    const lbUpdated = store.update({
      loadBalanceProfiles: true,
      loadBalanceProviders: ["ai-studio", "invalid-provider"],
    });
    assert.equal(lbUpdated.loadBalanceProfiles, true);
    assert.deepEqual(lbUpdated.loadBalanceProviders, ["ai-studio"]);
    const lbReloaded = createStateStore(file).read();
    assert.equal(lbReloaded.loadBalanceProfiles, true);
    assert.deepEqual(lbReloaded.loadBalanceProviders, ["ai-studio"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sanitizeProviderProfiles preserves optional disabled flag for paused profiles", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-state-disabled-"));
  try {
    const filePath = path.join(dir, "launcher-state.json");
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      providerProfiles: {
        "ai-studio": {
          activeProfileId: "default",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "Paused Acc", authenticated: true, disabled: true },
            { id: "p3", name: "Active Acc", authenticated: true, disabled: false },
          ],
        },
      },
    }));
    const store = createStateStore(filePath);
    const profiles = store.read().providerProfiles["ai-studio"].profiles;
    assert.equal(profiles.find((p) => p.id === "default").disabled, undefined);
    assert.equal(profiles.find((p) => p.id === "p2").disabled, true);
    assert.equal(profiles.find((p) => p.id === "p3").disabled, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
