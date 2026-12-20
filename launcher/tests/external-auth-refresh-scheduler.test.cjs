"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  DEFAULT_PROACTIVE_REFRESH_PROVIDERS,
  ExternalAuthRefreshScheduler,
} = require("../electron/browser/external-auth-refresh-scheduler.cjs");

function createFakeHost({
  now = 10_000_000,
  profilesByProvider = {},
  explicitlySignedOut = [],
  persistentProfiles = [],
  lastRefreshed = {},
  runningTabs = [],
  refreshHandler = async () => ({ refreshed: true, cookieCount: 10 }),
} = {}) {
  const persistentSet = new Set(persistentProfiles);
  const signedOutSet = new Set(explicitlySignedOut);
  const refreshedMap = new Map(Object.entries(lastRefreshed));
  const providers = new Map();

  for (const [providerId, profiles] of Object.entries(profilesByProvider)) {
    providers.set(providerId, {
      id: providerId,
      supportsExternalChromeLogin: () => true,
      isProfileSupported: () => true,
      getProfiles: () => profiles,
    });
  }

  const refreshCalls = [];
  const host = {
    destroyed: false,
    loginOperation: null,
    manualOperation: null,
    explicitlySignedOutProfiles: signedOutSet,
    externalProfileLastRefreshedAt: refreshedMap,
    turnTabs: new Map(runningTabs.map((tab, idx) => [`t-${idx}`, tab])),
    providerRegistry: {
      has: (id) => providers.has(id),
      get: (id) => providers.get(id) || null,
    },
    externalChromeLogin: {
      getState: () => null,
      hasPersistentProfile: (providerId, profileId) => persistentSet.has(`${providerId}::${profileId}`),
    },
    trySilentRefreshExternalProfile: async (providerId, profileId, options) => {
      refreshCalls.push({ providerId, profileId, options });
      const res = await refreshHandler(providerId, profileId, options);
      if (res?.refreshed) {
        refreshedMap.set(`${providerId}::${profileId}`, now);
      }
      return res;
    },
  };

  return { host, refreshCalls, signedOutSet, refreshedMap };
}

test("ExternalAuthRefreshScheduler chỉ chọn ai-studio & gemini đủ điều kiện, bỏ qua chatgpt/signedOut/mới refresh/bận", async () => {
  const now = 10_000_000;
  const staleAfterMs = 45 * 60 * 1000;
  const { host, refreshCalls } = createFakeHost({
    now,
    profilesByProvider: {
      "ai-studio": [
        { id: "default", name: "A1", authenticated: true },
        { id: "p2", name: "A2", authenticated: false },
      ],
      gemini: [
        { id: "default", name: "G1", authenticated: true, signedOut: true },
        { id: "p2", name: "G2", authenticated: true },
        { id: "p3", name: "G3", authenticated: true },
        { id: "p4", name: "G4", authenticated: true },
        { id: "p5", name: "G5", authenticated: true },
      ],
      chatgpt: [
        { id: "default", name: "C1", authenticated: true },
      ],
    },
    explicitlySignedOut: ["gemini::p4"],
    persistentProfiles: [
      "ai-studio::default",
      "gemini::default",
      "gemini::p2",
      "gemini::p3",
      "gemini::p4",
      "chatgpt::default",
    ],
    lastRefreshed: {
      "gemini::p3": now - 10 * 60 * 1000, // mới refresh 10 phút trước -> bỏ qua
    },
    runningTabs: [
      { provider: "gemini", profileId: "p2", status: "running" },
    ],
  });

  const logs = [];
  const scheduler = new ExternalAuthRefreshScheduler({
    host,
    logger: {
      info: (event, detail) => logs.push({ level: "info", event, detail }),
      warn: (event, detail) => logs.push({ level: "warn", event, detail }),
    },
    staleAfterMs,
    perProfileGapMs: 0,
    nowFn: () => now,
  });

  assert.deepEqual(DEFAULT_PROACTIVE_REFRESH_PROVIDERS, ["ai-studio", "gemini"]);

  const summary = await scheduler.runSweep("interval");
  assert.equal(summary.skipped, false);
  assert.equal(summary.targets, 2); // ai-studio::default, gemini::p2
  assert.equal(summary.attempted, 1); // chỉ ai-studio::default (gemini::p2 đang bận)
  assert.equal(summary.refreshed, 1);
  assert.equal(summary.skippedCount, 1);
  assert.deepEqual(refreshCalls, [
    {
      providerId: "ai-studio",
      profileId: "default",
      options: {
        proactive: true,
        preserveExistingStorage: true,
        cooldownMs: 0,
      },
    },
  ]);
  assert.equal(
    logs.some((entry) => entry.event === "browser.proactive_auth_refresh_skipped_busy" && entry.detail?.profileId === "p2"),
    true,
  );
});

test("ExternalAuthRefreshScheduler chống chồng lấn, kích hoạt khi powerMonitor resume và dọn sạch khi stop()", async () => {
  const now = 20_000_000;
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const { host, refreshCalls } = createFakeHost({
    now,
    profilesByProvider: {
      gemini: [{ id: "default", name: "G1", authenticated: true }],
    },
    persistentProfiles: ["gemini::default"],
    refreshHandler: async () => {
      await firstGate;
      return { refreshed: true };
    },
  });

  const powerMonitor = new EventEmitter();
  const scheduledTimeouts = [];
  const clearedTimeouts = [];
  const scheduledIntervals = [];
  const clearedIntervals = [];

  const scheduler = new ExternalAuthRefreshScheduler({
    host,
    powerMonitor,
    intervalMs: 60_000,
    startupDelayMs: 5_000,
    resumeDelayMs: 2_000,
    perProfileGapMs: 0,
    nowFn: () => now,
    setTimeoutFn: (fn, ms) => {
      const handle = { fn, ms, unref() {} };
      scheduledTimeouts.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      clearedTimeouts.push(handle);
    },
    setIntervalFn: (fn, ms) => {
      const handle = { fn, ms, unref() {} };
      scheduledIntervals.push(handle);
      return handle;
    },
    clearIntervalFn: (handle) => {
      clearedIntervals.push(handle);
    },
  });

  scheduler.start();
  assert.equal(scheduledIntervals.length, 1);
  assert.equal(scheduledTimeouts.length, 1);
  assert.equal(scheduledTimeouts[0].ms, 5_000);
  assert.equal(powerMonitor.listenerCount("resume"), 1);

  // Chạy 2 sweep song song -> sweep thứ 2 bị skip do in_flight
  const sweep1 = scheduler.runSweep("startup");
  const sweep2 = await scheduler.runSweep("interval");
  assert.deepEqual(sweep2, { skipped: true, reason: "in_flight" });

  releaseFirst();
  const res1 = await sweep1;
  assert.equal(res1.refreshed, 1);
  assert.equal(refreshCalls.length, 1);

  // Giả lập sự kiện wake từ sleep -> đặt timer resumeDelayMs
  powerMonitor.emit("resume");
  assert.equal(scheduledTimeouts.length, 2);
  assert.equal(scheduledTimeouts[1].ms, 2_000);

  scheduler.stop();
  assert.equal(clearedIntervals.length, 1);
  assert.equal(clearedTimeouts.includes(scheduledTimeouts[1]), true);
  assert.equal(powerMonitor.listenerCount("resume"), 0);

  const afterStop = await scheduler.runSweep("interval");
  assert.deepEqual(afterStop, { skipped: true, reason: "stopped" });
});

test("ExternalAuthRefreshScheduler bỏ qua proactive sweep khi bật lowResourceMode trừ khi force=true", async () => {
  const now = 10_000_000;
  const { host, refreshCalls } = createFakeHost({
    now,
    profilesByProvider: {
      gemini: [{ id: "default", name: "G1", authenticated: true }],
    },
    persistentProfiles: ["gemini::default"],
  });
  host.lowResourceMode = true;
  const scheduler = new ExternalAuthRefreshScheduler({
    host,
    nowFn: () => now,
    perProfileGapMs: 0,
  });

  const skipped = await scheduler.runSweep("startup");
  assert.deepEqual(skipped, { skipped: true, reason: "low_resource_mode" });
  assert.equal(refreshCalls.length, 0);

  const forced = await scheduler.runSweep("manual", { force: true });
  assert.equal(forced.skipped, false);
  assert.equal(forced.refreshed, 1);
  assert.equal(refreshCalls.length, 1);

  host.lowResourceMode = false;
  const resumed = await scheduler.runSweep("interval");
  assert.equal(resumed.skipped, false);
  assert.equal(refreshCalls.length, 1);
});
