const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  ProfileBundleService,
  serializeElectronCookie,
  validateImportedCookie,
} = require("../electron/browser/profile-bundle-service.cjs");

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-profile-bundle-"));
}

function createFakeStateStore(initial = {}) {
  let state = {
    autoSwitchProfileOnQuotaLimit: false,
    autoSwitchProfileOnAuthError: false,
    autoSwitchProviders: ["ai-studio", "gemini", "chatgpt", "claude"],
    loadBalanceProfiles: false,
    loadBalanceProviders: ["ai-studio", "gemini", "chatgpt", "claude"],
    ...initial,
  };
  return {
    read: () => structuredClone(state),
    update: (patch) => {
      state = { ...state, ...patch };
      return structuredClone(state);
    },
  };
}

function createFakeProvider(id, displayName, { supportsProfiles = true, profiles = null, usesExternal = true } = {}) {
  let list = profiles
    ? profiles.map((p) => ({ ...p }))
    : [{ id: "default", name: "Default", authenticated: false }];
  let activeProfileId = list[0]?.id || "default";
  return {
    id,
    displayName,
    origin: `https://${id}.example.com`,
    isProfileSupported: () => supportsProfiles,
    supportsExternalChromeLogin: () => usesExternal,
    getProfiles: () => list.map((p) => ({ ...p })),
    getActiveProfileId: () => activeProfileId,
    configureProfiles: (group) => {
      list = group.profiles.map((p) => ({ ...p }));
      activeProfileId = group.activeProfileId || "default";
    },
    renameProfile: (profileId, name) => {
      const target = list.find((p) => p.id === profileId);
      if (target) target.name = name;
    },
    deleteProfile: (profileId) => {
      list = list.filter((p) => p.id !== profileId);
    },
    hasExternalAuthSessionCookies: (cookies) => cookies.some((c) => c.name === "SID"),
  };
}

function createFakeBrowserHost(providers, sessionCookiesByKey = {}, runningKeys = new Set()) {
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const importedByKey = new Map();
  const deleted = [];
  return {
    providerRegistry: {
      list: () => providers,
      has: (id) => providerMap.has(id),
      get: (id) => providerMap.get(id),
    },
    authenticatedByProvider: {},
    deleted,
    importedByKey,
    isProfileTurnRunning: (providerId, profileId) => runningKeys.has(`${providerId}:${profileId}`),
    async exportProfileSessionData(providerId, profileId) {
      return {
        origin: providerMap.get(providerId)?.origin || null,
        cookies: sessionCookiesByKey[`${providerId}:${profileId}`] || [],
        localStorage: [{ name: "theme", value: "dark" }],
      };
    },
    async applyImportedProfile({ providerId, profileId, name, cookies }) {
      const provider = providerMap.get(providerId);
      let action = "updated";
      if (provider.isProfileSupported()) {
        const current = provider.getProfiles();
        const existing = current.find((p) => p.id === profileId);
        if (!existing) {
          provider.configureProfiles({
            activeProfileId: provider.getActiveProfileId(),
            profiles: [...current, { id: profileId, name, authenticated: false }],
          });
          action = "created";
        } else if (profileId !== "default" && name) {
          provider.renameProfile(profileId, name);
        }
      }
      const cookiesImported = Array.isArray(cookies) ? cookies.length : 0;
      const hasAuth = Array.isArray(cookies) && provider.hasExternalAuthSessionCookies(cookies);
      if (Array.isArray(cookies)) {
        importedByKey.set(`${providerId}:${profileId}`, cookies);
      }
      return { action, cookiesImported, hasAuth };
    },
    async deleteProviderProfile(providerId, profileId) {
      deleted.push(`${providerId}:${profileId}`);
      providerMap.get(providerId)?.deleteProfile(profileId);
    },
    snapshot: () => ({ ok: true }),
  };
}

test("serializeElectronCookie and validateImportedCookie handle __Host- and domain cookies safely", () => {
  const hostCookie = serializeElectronCookie({
    name: "__Host-session",
    value: "abc123",
    domain: "claude.ai",
    hostOnly: true,
    path: "/ignored",
    secure: false,
    httpOnly: true,
    sameSite: "lax",
  });
  assert.equal(hostCookie.url, "https://claude.ai/");
  assert.equal(hostCookie.path, "/");
  assert.equal(hostCookie.secure, true);
  assert.equal(hostCookie.domain, undefined);

  const domainCookie = serializeElectronCookie({
    name: "SID",
    value: "xyz",
    domain: ".google.com",
    hostOnly: false,
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "no_restriction",
    expirationDate: 1999999999,
  });
  assert.equal(domainCookie.domain, ".google.com");
  assert.equal(domainCookie.expirationDate, 1999999999);
  assert.deepEqual(validateImportedCookie(domainCookie), domainCookie);
  assert.equal(validateImportedCookie({ name: "bad", value: "v", url: "javascript:alert(1)" }), null);
});

test("exportBundle refuses unencrypted session export and round-trips encrypted cookies cleanly", async () => {
  const dir = createTempDir();
  try {
    const filePath = path.join(dir, "profiles.codexprofiles");
    const sourceProvider = createFakeProvider("ai-studio", "Google AI Studio", {
      profiles: [
        { id: "default", name: "Default", authenticated: true },
        { id: "p2", name: "Work Gmail", authenticated: true },
      ],
    });
    const sourceHost = createFakeBrowserHost([sourceProvider], {
      "ai-studio:default": [{ name: "SID", value: "secret-1", domain: ".google.com", hostOnly: false, secure: true, httpOnly: true }],
      "ai-studio:p2": [{ name: "SID", value: "secret-2", domain: ".google.com", hostOnly: false, secure: true, httpOnly: true }],
    });
    const sourceState = createFakeStateStore({ loadBalanceProfiles: true });
    const service = new ProfileBundleService();

    await assert.rejects(
      () => service.exportBundle({ filePath, browserHost: sourceHost, stateStore: sourceState, includeSessions: true, passphrase: "123" }),
      /at least 6 characters/,
    );

    const exported = await service.exportBundle({
      filePath,
      browserHost: sourceHost,
      stateStore: sourceState,
      includeSessions: true,
      passphrase: "correct-horse-battery",
    });
    assert.equal(exported.encrypted, true);
    assert.equal(exported.includesSessions, true);
    assert.equal(exported.profileCount, 2);
    assert.equal(exported.cookieCount, 2);

    // Raw file must not leak cookie values or profile names.
    const rawText = fs.readFileSync(filePath, "utf8");
    assert.equal(rawText.includes("secret-1"), false);
    assert.equal(rawText.includes("Work Gmail"), false);

    // Inspect works without passphrase.
    const inspection = service.inspectBundleFile(filePath);
    assert.equal(inspection.encrypted, true);
    assert.equal(inspection.includesSessions, true);
    assert.equal(inspection.profileCount, 2);

    // Wrong passphrase fails.
    const targetProvider = createFakeProvider("ai-studio", "Google AI Studio", {
      profiles: [
        { id: "default", name: "Default", authenticated: false },
        { id: "p9", name: "Existing Local", authenticated: true },
      ],
    });
    const targetHost = createFakeBrowserHost([targetProvider]);
    const targetState = createFakeStateStore({ loadBalanceProfiles: false });

    await assert.rejects(
      () => service.importBundle({ filePath, browserHost: targetHost, stateStore: targetState, passphrase: "wrong-password" }),
      /Incorrect passphrase/,
    );

    // Merge preserves local p9 and creates p2 with its decrypted cookies.
    const merged = await service.importBundle({
      filePath,
      browserHost: targetHost,
      stateStore: targetState,
      passphrase: "correct-horse-battery",
      mode: "merge",
    });
    assert.equal(merged.appliedPreferences, true);
    assert.equal(targetState.read().loadBalanceProfiles, true);
    assert.equal(targetProvider.getProfiles().some((p) => p.id === "p9"), true);
    assert.equal(targetProvider.getProfiles().some((p) => p.id === "p2" && p.name === "Work Gmail"), true);
    assert.equal(targetHost.importedByKey.get("ai-studio:p2")[0].value, "secret-2");
    assert.equal(merged.results.every((r) => r.status === "ok" && r.needsChromeRefresh === true), true);

    // Replace removes p9 since it is not in bundle.
    await service.importBundle({
      filePath,
      browserHost: targetHost,
      stateStore: targetState,
      passphrase: "correct-horse-battery",
      mode: "replace",
    });
    assert.deepEqual(targetHost.deleted, ["ai-studio:p9"]);
    assert.equal(targetProvider.getProfiles().some((p) => p.id === "p9"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config-only export works without passphrase and replace blocks running turns", async () => {
  const dir = createTempDir();
  try {
    const filePath = path.join(dir, "config.codexprofiles");
    const sourceProvider = createFakeProvider("claude", "Claude", {
      profiles: [{ id: "default", name: "Default", authenticated: true }],
    });
    const sourceHost = createFakeBrowserHost([sourceProvider]);
    const service = new ProfileBundleService();

    const exported = await service.exportBundle({
      filePath,
      browserHost: sourceHost,
      stateStore: createFakeStateStore(),
      includeSessions: false,
    });
    assert.equal(exported.encrypted, false);
    assert.equal(exported.includesSessions, false);
    assert.equal(exported.cookieCount, 0);

    const targetProvider = createFakeProvider("claude", "Claude", {
      profiles: [
        { id: "default", name: "Default", authenticated: false },
        { id: "p2", name: "Busy", authenticated: true },
      ],
    });
    const busyHost = createFakeBrowserHost([targetProvider], {}, new Set(["claude:p2"]));
    await assert.rejects(
      () => service.importBundle({ filePath, browserHost: busyHost, stateStore: createFakeStateStore(), mode: "replace" }),
      /while a turn is running/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
