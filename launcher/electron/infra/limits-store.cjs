const fs = require("node:fs");
const path = require("node:path");
const { writePrivateFileAtomic } = require("./atomic-file.cjs");

const DEFAULT_WARNING_THRESHOLD_PERCENT = 80;
const DEFAULT_CYCLE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXHAUSTED_STALE_MS = 6 * 60 * 60 * 1000;
const SUPPORTED_LIMIT_PROVIDERS = new Set(["chatgpt", "gemini"]);
const MONTH_INDEX_BY_TOKEN = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
  apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
  aug: 7, august: 7, sep: 8, sept: 8, september: 8,
  oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function parseOfflineClockTime(hourRaw, minuteRaw, meridiemRaw) {
  let hour = Number.parseInt(hourRaw, 10);
  const minute = Number.parseInt(minuteRaw, 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (meridiemRaw) {
    const meridiem = meridiemRaw.toLowerCase();
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute };
}

function parseOfflineResetAtMs(resetText, baseMs) {
  if (typeof resetText !== "string" || !resetText.trim() || !Number.isFinite(baseMs)) {
    return null;
  }
  const vnMatch = /(?:đặt\s+lại)\s+(?:vào\s+)?(\d{1,2})\s+thg\s+(\d{1,2})[,\s]+(?:lúc\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(resetText);
  const dmMatch = !vnMatch
    ? /(?:resets?|đặt\s+lại)\s+(?:on\s+|at\s+|vào\s+)?(\d{1,2})\s+([a-z]{3,9})[,\s]+(?:at\s+|lúc\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(resetText)
    : null;
  const mdMatch = !vnMatch && !dmMatch
    ? /(?:resets?|đặt\s+lại)\s+(?:on\s+|at\s+|vào\s+)?([a-z]{3,9})\s+(\d{1,2})[,\s]+(?:at\s+|lúc\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(resetText)
    : null;
  if (vnMatch || dmMatch || mdMatch) {
    const day = Number.parseInt(vnMatch ? vnMatch[1] : dmMatch ? dmMatch[1] : mdMatch[2], 10);
    const monthIndex = vnMatch
      ? Number.parseInt(vnMatch[2], 10) - 1
      : MONTH_INDEX_BY_TOKEN[(dmMatch ? dmMatch[2] : mdMatch[1]).toLowerCase()];
    const clock = parseOfflineClockTime(
      vnMatch ? vnMatch[3] : dmMatch ? dmMatch[3] : mdMatch[3],
      vnMatch ? vnMatch[4] : dmMatch ? dmMatch[4] : mdMatch[4],
      vnMatch ? vnMatch[5] : dmMatch ? dmMatch[5] : mdMatch[5],
    );
    if (monthIndex >= 0 && monthIndex <= 11 && day >= 1 && day <= 31 && clock) {
      const baseDate = new Date(baseMs);
      const target = new Date(baseDate.getFullYear(), monthIndex, day, clock.hour, clock.minute, 0, 0);
      if (target.getMonth() === monthIndex && target.getDate() === day) {
        if (target.getTime() < baseMs - 12 * 60 * 60 * 1000) {
          target.setFullYear(baseDate.getFullYear() + 1);
        }
        if (target.getTime() > baseMs) return target.getTime();
      }
    }
  }
  const timeOnly = /(?:resets?\s+at|đặt\s+lại\s+(?:vào\s+)?lúc)\s+(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(resetText);
  if (timeOnly) {
    const clock = parseOfflineClockTime(timeOnly[1], timeOnly[2], timeOnly[3]);
    if (clock) {
      const target = new Date(baseMs);
      target.setHours(clock.hour, clock.minute, 0, 0);
      if (target.getTime() <= baseMs) target.setDate(target.getDate() + 1);
      if (target.getTime() > baseMs) return target.getTime();
    }
  }
  return null;
}

function isOfflineExhaustedExpired(cached, nowMs) {
  if (!cached || cached.status !== "exhausted") return false;
  const checkedAtMs = typeof cached.checkedAt === "string" ? Date.parse(cached.checkedAt) : NaN;
  const buckets = Array.isArray(cached.buckets) ? cached.buckets : [];
  const exhaustedBuckets = buckets.filter(
    (b) => b && (b.severity === "exhausted" || (typeof b.percentUsed === "number" && b.percentUsed >= 100)),
  );
  if (exhaustedBuckets.length > 0) {
    return exhaustedBuckets.every((bucket) => {
      const resetAtMs = typeof bucket.resetAt === "string" && Number.isFinite(Date.parse(bucket.resetAt))
        ? Date.parse(bucket.resetAt)
        : parseOfflineResetAtMs(bucket.resetText, checkedAtMs)
          ?? (Number.isFinite(checkedAtMs) ? checkedAtMs + DEFAULT_EXHAUSTED_STALE_MS : NaN);
      return Number.isFinite(resetAtMs) && resetAtMs <= nowMs;
    });
  }
  return Number.isFinite(checkedAtMs) && checkedAtMs + DEFAULT_EXHAUSTED_STALE_MS <= nowMs;
}

function toRuntimeProviderId(providerId) {
  const clean = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
  if (clean === "m365") return "m365-copilot";
  return clean;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readOfflineLimitsFile(filePath) {
  const empty = { version: 1, updatedAt: null, entries: {} };
  if (!filePath || !fs.existsSync(filePath)) return empty;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!isPlainObject(raw)) return empty;
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
      entries: isPlainObject(raw.entries) ? raw.entries : {},
    };
  } catch {
    return empty;
  }
}

function readOfflineCycleUsageMap(limitsFilePath, nowMs) {
  const byProfileKey = new Map();
  if (!limitsFilePath) return byProfileKey;
  const cyclesFilePath = path.join(path.dirname(limitsFilePath), "profile-quota-cycles.json");
  if (!fs.existsSync(cyclesFilePath)) return byProfileKey;
  try {
    const raw = JSON.parse(fs.readFileSync(cyclesFilePath, "utf8"));
    if (!isPlainObject(raw) || !isPlainObject(raw.entries)) return byProfileKey;
    for (const rawEntry of Object.values(raw.entries)) {
      if (!isPlainObject(rawEntry)) continue;
      const providerId = typeof rawEntry.providerId === "string" ? rawEntry.providerId.trim().toLowerCase() : "";
      const profileId = typeof rawEntry.profileId === "string" && rawEntry.profileId.trim()
        ? rawEntry.profileId.trim().toLowerCase()
        : "default";
      const modelSlug = typeof rawEntry.modelSlug === "string" && rawEntry.modelSlug.trim()
        ? rawEntry.modelSlug.trim().toLowerCase()
        : "default";
      const cycleStartedAtMs = typeof rawEntry.cycleStartedAtMs === "number" && Number.isFinite(rawEntry.cycleStartedAtMs)
        ? rawEntry.cycleStartedAtMs
        : typeof rawEntry.cycleStartedAt === "string" && Number.isFinite(Date.parse(rawEntry.cycleStartedAt))
          ? Date.parse(rawEntry.cycleStartedAt)
          : NaN;
      if (!providerId || !Number.isFinite(cycleStartedAtMs)) continue;

      const pendingResetAtMs = typeof rawEntry.pendingResetAtMs === "number" && Number.isFinite(rawEntry.pendingResetAtMs)
        ? rawEntry.pendingResetAtMs
        : null;
      const hasPendingResetPassed =
        pendingResetAtMs !== null && nowMs >= pendingResetAtMs && cycleStartedAtMs < pendingResetAtMs;
      const hasDefaultWindowExpired =
        pendingResetAtMs === null && nowMs - cycleStartedAtMs >= DEFAULT_CYCLE_WINDOW_MS;
      if (hasPendingResetPassed || hasDefaultWindowExpired) continue;

      const tokensUsed = typeof rawEntry.tokensUsed === "number" && Number.isFinite(rawEntry.tokensUsed)
        ? Math.max(0, Math.round(rawEntry.tokensUsed))
        : 0;
      const turnsUsed = typeof rawEntry.turnsUsed === "number" && Number.isFinite(rawEntry.turnsUsed)
        ? Math.max(0, Math.round(rawEntry.turnsUsed))
        : 0;
      if (tokensUsed <= 0 && turnsUsed <= 0) continue;

      const profileKey = `${providerId}::${profileId}`;
      const list = byProfileKey.get(profileKey) ?? [];
      list.push({
        modelSlug,
        tokensUsed,
        turnsUsed,
        cycleStartedAt: typeof rawEntry.cycleStartedAt === "string"
          ? rawEntry.cycleStartedAt
          : new Date(cycleStartedAtMs).toISOString(),
        lastResetAt: typeof rawEntry.lastResetAt === "string" ? rawEntry.lastResetAt : null,
      });
      byProfileKey.set(profileKey, list);
    }
    for (const list of byProfileKey.values()) {
      list.sort((a, b) => b.tokensUsed - a.tokensUsed || b.turnsUsed - a.turnsUsed);
    }
  } catch {
    return byProfileKey;
  }
  return byProfileKey;
}

function buildOfflineLimitsSnapshot(filePath, providersList = []) {
  const file = readOfflineLimitsFile(filePath);
  const nowMs = Date.now();
  const cycleUsageMap = readOfflineCycleUsageMap(filePath, nowMs);
  const normalizedProviders = [];
  const seenProviderIds = new Set();

  for (const item of Array.isArray(providersList) ? providersList : []) {
    const runtimeId = toRuntimeProviderId(item?.id);
    if (!runtimeId || seenProviderIds.has(runtimeId)) continue;
    seenProviderIds.add(runtimeId);
    const activeId = item?.activeProfileId || "default";
    const profiles = Array.isArray(item?.profiles) && item.profiles.length > 0
      ? item.profiles.map((p) => ({
          id: p.id || "default",
          name: p.name || p.id || "Default",
          isActive: (p.id || "default") === activeId,
          authenticated: p.authenticated === true,
        }))
      : [{
          id: "default",
          name: "Default",
          isActive: true,
          authenticated: item?.authenticated === true,
        }];
    normalizedProviders.push({ runtimeId, profiles });
  }

  if (normalizedProviders.length === 0) {
    for (const runtimeId of ["m365-copilot", "ai-studio", "gemini", "chatgpt", "claude"]) {
      normalizedProviders.push({
        runtimeId,
        profiles: [{ id: "default", name: "Default", isActive: true, authenticated: false }],
      });
    }
  }

  const entries = [];
  for (const group of normalizedProviders) {
    const support = SUPPORTED_LIMIT_PROVIDERS.has(group.runtimeId) ? "supported" : "unsupported";
    for (const profile of group.profiles) {
      const entryKey = `${group.runtimeId}::${profile.id}`;
      const cached = file.entries[entryKey];
      const cycleUsage = cycleUsageMap.get(entryKey);
      const cycleUsagePatch = Array.isArray(cycleUsage) && cycleUsage.length > 0 ? { cycleUsage } : {};
      if (support === "unsupported") {
        if (
          profile.authenticated
          && cached
          && isPlainObject(cached)
          && cached.status === "exhausted"
          && cached.sourceKind === "dom-fallback"
        ) {
          const activeBuckets = Array.isArray(cached.buckets)
            ? cached.buckets.filter((b) => !b?.resetAt || Date.parse(b.resetAt) > nowMs)
            : [];
          if (activeBuckets.length > 0) {
            entries.push({
              providerId: group.runtimeId,
              profileId: profile.id,
              profileName: profile.name,
              isActive: profile.isActive,
              authenticated: profile.authenticated,
              support,
              status: "exhausted",
              planName: null,
              sourceUrl: cached.sourceUrl ?? null,
              sourceKind: "dom-fallback",
              scopeNote: cached.scopeNote ?? null,
              providerUpdatedText: cached.providerUpdatedText ?? null,
              buckets: activeBuckets,
              ...cycleUsagePatch,
              rawSummary: cached.rawSummary ?? null,
              checkedAt: cached.checkedAt ?? null,
              lastError: cached.lastError ?? null,
            });
            continue;
          }
        }
        entries.push({
          providerId: group.runtimeId,
          profileId: profile.id,
          profileName: profile.name,
          isActive: profile.isActive,
          authenticated: profile.authenticated,
          support,
          status: "unsupported",
          planName: null,
          sourceUrl: null,
          sourceKind: null,
          scopeNote: null,
          providerUpdatedText: null,
          buckets: [],
          ...cycleUsagePatch,
          rawSummary: null,
          checkedAt: null,
          lastError: null,
        });
        continue;
      }

      if (!cached || !isPlainObject(cached)) {
        entries.push({
          providerId: group.runtimeId,
          profileId: profile.id,
          profileName: profile.name,
          isActive: profile.isActive,
          authenticated: profile.authenticated,
          support,
          status: profile.authenticated ? "unchecked" : "signed_out",
          planName: null,
          sourceUrl: null,
          sourceKind: null,
          scopeNote: null,
          providerUpdatedText: null,
          buckets: [],
          ...cycleUsagePatch,
          rawSummary: null,
          checkedAt: null,
          lastError: null,
        });
        continue;
      }

      if (profile.authenticated && isOfflineExhaustedExpired(cached, nowMs)) {
        entries.push({
          providerId: group.runtimeId,
          profileId: profile.id,
          profileName: profile.name,
          isActive: profile.isActive,
          authenticated: profile.authenticated,
          support,
          status: "unchecked",
          planName: cached.planName ?? null,
          sourceUrl: cached.sourceUrl ?? null,
          sourceKind: cached.sourceKind ?? null,
          scopeNote: cached.scopeNote ?? null,
          providerUpdatedText: null,
          buckets: [],
          ...cycleUsagePatch,
          rawSummary: "Previous limit window has reset. Refresh to check current usage.",
          checkedAt: cached.checkedAt ?? null,
          lastError: null,
        });
        continue;
      }

      entries.push({
        providerId: group.runtimeId,
        profileId: profile.id,
        profileName: profile.name,
        isActive: profile.isActive,
        authenticated: profile.authenticated,
        support,
        status: profile.authenticated ? (cached.status || "unchecked") : "signed_out",
        planName: profile.authenticated ? (cached.planName ?? null) : null,
        sourceUrl: cached.sourceUrl ?? null,
        sourceKind: cached.sourceKind ?? null,
        scopeNote: cached.scopeNote ?? null,
        providerUpdatedText: cached.providerUpdatedText ?? null,
        buckets: profile.authenticated && Array.isArray(cached.buckets) ? cached.buckets : [],
        ...cycleUsagePatch,
        rawSummary: cached.rawSummary ?? null,
        checkedAt: cached.checkedAt ?? null,
        lastError: cached.lastError ?? null,
      });
    }
  }

  return {
    version: 1,
    updatedAt: file.updatedAt,
    configPath: filePath,
    warningThresholdPercent: DEFAULT_WARNING_THRESHOLD_PERCENT,
    entries,
  };
}

class LimitsStore {
  constructor({ limitsFilePath, getRuntimeConnection, getProvidersList }) {
    this.limitsFilePath = limitsFilePath;
    this.getRuntimeConnection = getRuntimeConnection;
    this.getProvidersList = getProvidersList;
  }

  async requestRuntime(method, endpoint, body, timeoutMs = 8_000) {
    const conn = this.getRuntimeConnection?.();
    if (!conn || !conn.host || !conn.port || !conn.controlToken) {
      return { connected: false };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`http://${conn.host}:${conn.port}${endpoint}`, {
        method,
        headers: {
          authorization: `Bearer ${conn.controlToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const message = payload?.error || `Runtime returned HTTP ${response.status}`;
        const err = new Error(message);
        err.statusCode = response.status;
        err.code = payload?.code;
        err.fromRuntimeHttp = true;
        throw err;
      }
      return { connected: true, payload };
    } catch (error) {
      if (error?.fromRuntimeHttp) throw error;
      return { connected: false, cause: error };
    } finally {
      clearTimeout(timer);
    }
  }

  async getSnapshot() {
    const remote = await this.requestRuntime("GET", "/admin/limits");
    if (remote.connected && remote.payload?.snapshot) {
      return remote.payload.snapshot;
    }
    return buildOfflineLimitsSnapshot(
      this.limitsFilePath,
      this.getProvidersList?.() ?? [],
    );
  }

  async refreshLimits({ providerId, profileId } = {}) {
    const body = {};
    if (typeof providerId === "string" && providerId.trim()) {
      body.providerId = providerId.trim();
    }
    if (typeof profileId === "string" && profileId.trim()) {
      body.profileId = profileId.trim();
    }
    const remote = await this.requestRuntime(
      "POST",
      "/admin/limits/refresh",
      body,
      90_000,
    );
    if (!remote.connected || !remote.payload?.snapshot) {
      throw new Error(
        "Local runtime is offline. Complete Setup or start the runtime before refreshing account limits.",
      );
    }
    return {
      snapshot: remote.payload.snapshot,
      results: remote.payload.results || [],
    };
  }

  clearSignedOut(providerId, profileId = "default") {
    if (!this.limitsFilePath || !fs.existsSync(this.limitsFilePath)) {
      return false;
    }
    const file = readOfflineLimitsFile(this.limitsFilePath);
    const cleanProvider = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
    const runtimeProvider = toRuntimeProviderId(cleanProvider);
    const cleanProfile = typeof profileId === "string" && profileId.trim()
      ? profileId.trim().toLowerCase()
      : "default";
    const candidateKeys = new Set([
      `${cleanProvider}::${cleanProfile}`,
      `${runtimeProvider}::${cleanProfile}`,
    ]);
    let changed = false;
    const nextEntries = { ...file.entries };
    for (const key of candidateKeys) {
      if (nextEntries[key]?.status === "signed_out") {
        delete nextEntries[key];
        changed = true;
      }
    }
    if (!changed) {
      return false;
    }
    writePrivateFileAtomic(
      this.limitsFilePath,
      `${JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        entries: nextEntries,
      }, null, 2)}\n`,
    );
    return true;
  }

  ensureConfigFileExists() {
    if (!fs.existsSync(this.limitsFilePath)) {
      writePrivateFileAtomic(
        this.limitsFilePath,
        `${JSON.stringify({ version: 1, updatedAt: null, entries: {} }, null, 2)}\n`,
      );
    }
    return this.limitsFilePath;
  }
}

function createLimitsStore(limitsFilePath, getRuntimeConnection, getProvidersList) {
  return new LimitsStore({ limitsFilePath, getRuntimeConnection, getProvidersList });
}

module.exports = {
  LimitsStore,
  buildOfflineLimitsSnapshot,
  createLimitsStore,
};
