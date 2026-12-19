"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { writePrivateFileAtomic } = require("../infra/atomic-file.cjs");

const BUNDLE_FORMAT = "codex-hub-profiles";
const BUNDLE_VERSION = 1;
const MIN_PASSPHRASE_LENGTH = 6;
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9-]+$/;
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keyLen: 32 });
const PREFERENCE_KEYS = Object.freeze([
  "autoSwitchProfileOnQuotaLimit",
  "autoSwitchProfileOnAuthError",
  "autoSwitchProviders",
  "loadBalanceProfiles",
  "loadBalanceProviders",
]);

function normalizeSameSiteFromElectron(sameSite) {
  if (sameSite === "strict" || sameSite === "Strict") return "strict";
  if (sameSite === "lax" || sameSite === "Lax") return "lax";
  if (sameSite === "no_restriction" || sameSite === "None") return "no_restriction";
  return "unspecified";
}

function serializeElectronCookie(cookie) {
  if (!cookie || typeof cookie !== "object") return null;
  const name = typeof cookie.name === "string" ? cookie.name : "";
  const value = typeof cookie.value === "string" ? cookie.value : null;
  const rawDomain = typeof cookie.domain === "string" ? cookie.domain.trim() : "";
  if (!name || value === null || !rawDomain) return null;

  const cleanHost = rawDomain.replace(/^\.+/, "");
  if (!cleanHost) return null;

  const isHostPrefix = name.startsWith("__Host-");
  const isSecurePrefix = name.startsWith("__Secure-");
  const sameSite = normalizeSameSiteFromElectron(cookie.sameSite);
  const secure = Boolean(cookie.secure) || sameSite === "no_restriction" || isHostPrefix || isSecurePrefix;
  const cookiePath = isHostPrefix
    ? "/"
    : (typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/");
  const protocol = secure ? "https" : "http";

  const details = {
    url: `${protocol}://${cleanHost}${cookiePath}`,
    name,
    value,
    path: cookiePath,
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite,
  };

  if (!isHostPrefix && !cookie.hostOnly && rawDomain.startsWith(".")) {
    details.domain = rawDomain;
  } else if (!isHostPrefix && cookie.hostOnly === false && !rawDomain.startsWith(".")) {
    details.domain = `.${rawDomain}`;
  }
  if (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > 0) {
    details.expirationDate = cookie.expirationDate;
  }
  return details;
}

function validateImportedCookie(cookie) {
  if (!cookie || typeof cookie !== "object") return null;
  const name = typeof cookie.name === "string" ? cookie.name : "";
  const value = typeof cookie.value === "string" ? cookie.value : null;
  const url = typeof cookie.url === "string" ? cookie.url.trim() : "";
  if (!name || value === null || !url) return null;
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return null;

  const isHostPrefix = name.startsWith("__Host-");
  const isSecurePrefix = name.startsWith("__Secure-");
  const sameSite = normalizeSameSiteFromElectron(cookie.sameSite);
  const secure = Boolean(cookie.secure) || sameSite === "no_restriction" || isHostPrefix || isSecurePrefix;
  const details = {
    url: `${secure ? "https" : parsedUrl.protocol.replace(":", "")}://${parsedUrl.host}${isHostPrefix ? "/" : (typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/")}`,
    name,
    value,
    path: isHostPrefix ? "/" : (typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/"),
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite,
  };
  if (!isHostPrefix && typeof cookie.domain === "string" && cookie.domain.trim()) {
    details.domain = cookie.domain.trim();
  }
  if (Number.isFinite(cookie.expirationDate) && cookie.expirationDate > 0) {
    details.expirationDate = cookie.expirationDate;
  }
  return details;
}

function deriveKey(passphrase, salt, params = SCRYPT_PARAMS) {
  return crypto.scryptSync(passphrase, salt, params.keyLen || 32, {
    N: params.N || SCRYPT_PARAMS.N,
    r: params.r || SCRYPT_PARAMS.r,
    p: params.p || SCRYPT_PARAMS.p,
  });
}

function encryptPayload(payloadObj, passphrase) {
  const plaintext = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt, SCRYPT_PARAMS);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    crypto: {
      kdf: "scrypt",
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
      keyLen: SCRYPT_PARAMS.keyLen,
      salt: salt.toString("base64"),
      cipher: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
    },
    ciphertext: encrypted.toString("base64"),
  };
}

function decryptPayload(envelope, passphrase) {
  if (typeof passphrase !== "string" || !passphrase) {
    throw new Error("Passphrase is required to decrypt this profile bundle");
  }
  const meta = envelope?.crypto;
  if (!meta || meta.kdf !== "scrypt" || meta.cipher !== "aes-256-gcm") {
    throw new Error("Unsupported profile bundle encryption format");
  }
  const salt = Buffer.from(String(meta.salt || ""), "base64");
  const iv = Buffer.from(String(meta.iv || ""), "base64");
  const tag = Buffer.from(String(meta.tag || ""), "base64");
  const ciphertext = Buffer.from(String(envelope.ciphertext || ""), "base64");
  if (salt.length < 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Profile bundle encryption metadata is invalid or corrupted");
  }
  const key = deriveKey(passphrase, salt, {
    N: Number.isInteger(meta.N) && meta.N > 0 ? meta.N : SCRYPT_PARAMS.N,
    r: Number.isInteger(meta.r) && meta.r > 0 ? meta.r : SCRYPT_PARAMS.r,
    p: Number.isInteger(meta.p) && meta.p > 0 ? meta.p : SCRYPT_PARAMS.p,
    keyLen: Number.isInteger(meta.keyLen) && meta.keyLen === 32 ? meta.keyLen : SCRYPT_PARAMS.keyLen,
  });
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString("utf8"));
  } catch {
    throw new Error("Incorrect passphrase or corrupted profile bundle");
  }
}

function readBundleEnvelope(filePath) {
  let parsed;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Unable to read profile bundle: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || parsed.format !== BUNDLE_FORMAT || parsed.version !== BUNDLE_VERSION) {
    throw new Error("Selected file is not a valid Codex Hub profile bundle");
  }
  if (typeof parsed.encrypted !== "boolean") {
    throw new Error("Profile bundle is missing encryption header");
  }
  return parsed;
}

function normalizeSelectedMap(selectedProfiles) {
  if (!Array.isArray(selectedProfiles)) return null;
  const map = new Map();
  for (const item of selectedProfiles) {
    if (!item || typeof item !== "object") continue;
    const providerId = typeof item.providerId === "string" ? item.providerId.trim().toLowerCase() : "";
    const profileId = typeof item.profileId === "string" ? item.profileId.trim().toLowerCase() : "default";
    if (!PROVIDER_ID_PATTERN.test(providerId) || !PROFILE_ID_PATTERN.test(profileId)) continue;
    if (!map.has(providerId)) map.set(providerId, new Set());
    map.get(providerId).add(profileId);
  }
  return map;
}

/**
 * Đóng gói (Export) và khôi phục (Import) logical profile bundle (.codexprofiles):
 * chỉ xuất metadata cấu hình + decrypted cookies (tuỳ chọn localStorage),
 * bắt buộc mã hóa AES-256-GCM khi kèm session cookies.
 */
class ProfileBundleService {
  constructor({ logger = null } = {}) {
    this.logger = logger;
  }

  inspectBundleFile(filePath) {
    const envelope = readBundleEnvelope(filePath);
    const stats = fs.statSync(filePath);
    const summary = envelope.summary && typeof envelope.summary === "object" ? envelope.summary : {};
    return {
      filePath,
      fileSizeBytes: stats.size,
      format: envelope.format,
      version: envelope.version,
      encrypted: envelope.encrypted,
      includesSessions: envelope.includesSessions === true,
      exportedAt: typeof summary.exportedAt === "string" ? summary.exportedAt : null,
      sourcePlatform: typeof summary.sourcePlatform === "string" ? summary.sourcePlatform : null,
      providerCount: Number.isInteger(summary.providerCount) ? summary.providerCount : 0,
      profileCount: Number.isInteger(summary.profileCount) ? summary.profileCount : 0,
      providers: summary.providers && typeof summary.providers === "object" ? summary.providers : {},
    };
  }

  async exportBundle({
    filePath,
    browserHost,
    stateStore,
    includeSessions = false,
    includePreferences = true,
    passphrase = "",
    selectedProfiles = null,
    platform = process.platform,
  }) {
    if (!filePath || typeof filePath !== "string") {
      throw new Error("Export destination path is required");
    }
    if (!browserHost) {
      throw new Error("Browser host is unavailable");
    }
    const cleanPassphrase = typeof passphrase === "string" ? passphrase : "";
    if (includeSessions && cleanPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters when exporting sign-in sessions`);
    }

    const selectionMap = normalizeSelectedMap(selectedProfiles);
    const providersPayload = {};
    const providersSummary = {};
    let totalProfileCount = 0;
    let totalCookieCount = 0;

    const providerList = browserHost.providerRegistry?.list?.() || [];
    for (const providerObj of providerList) {
      if (!providerObj || !PROVIDER_ID_PATTERN.test(providerObj.id)) continue;
      if (providerObj.id === "duck-ai") continue;

      const supportsProfiles = Boolean(providerObj.isProfileSupported?.());
      const rawProfiles = supportsProfiles
        ? (providerObj.getProfiles?.() || [{ id: "default", name: "Default", authenticated: false }])
        : [{
          id: "default",
          name: providerObj.displayName || "Default",
          authenticated: Boolean(browserHost.authenticatedByProvider?.[providerObj.id]),
        }];

      const exportedProfiles = [];
      for (const profile of rawProfiles) {
        const cleanId = typeof profile?.id === "string" ? profile.id.trim().toLowerCase() : "default";
        if (!PROFILE_ID_PATTERN.test(cleanId)) continue;
        if (selectionMap && !selectionMap.get(providerObj.id)?.has(cleanId)) continue;

        const entry = {
          id: cleanId,
          name: typeof profile?.name === "string" && profile.name.trim()
            ? profile.name.trim().slice(0, 40)
            : (cleanId === "default" ? "Default" : cleanId),
          authenticated: profile?.authenticated === true,
          ...(profile?.disabled === true ? { disabled: true } : {}),
        };

        if (includeSessions) {
          const snapshotData = await browserHost.exportProfileSessionData?.(providerObj.id, cleanId);
          const rawCookies = Array.isArray(snapshotData?.cookies) ? snapshotData.cookies : [];
          const serializedCookies = rawCookies.map(serializeElectronCookie).filter(Boolean);
          entry.cookies = serializedCookies;
          totalCookieCount += serializedCookies.length;
          if (Array.isArray(snapshotData?.localStorage) && snapshotData.localStorage.length > 0) {
            entry.origin = snapshotData.origin || providerObj.origin || null;
            entry.localStorage = snapshotData.localStorage;
          }
        }

        exportedProfiles.push(entry);
        totalProfileCount += 1;
      }

      if (exportedProfiles.length === 0) continue;

      const activeId = supportsProfiles
        ? (providerObj.getActiveProfileId?.() || "default")
        : "default";
      providersPayload[providerObj.id] = {
        activeProfileId: exportedProfiles.some(p => p.id === activeId) ? activeId : exportedProfiles[0].id,
        profiles: exportedProfiles,
      };
      providersSummary[providerObj.id] = exportedProfiles.length;
    }

    if (totalProfileCount === 0) {
      throw new Error("Select at least one profile to export");
    }

    const preferences = {};
    if (includePreferences && stateStore) {
      const currentState = stateStore.read();
      for (const key of PREFERENCE_KEYS) {
        if (currentState[key] !== undefined) {
          preferences[key] = currentState[key];
        }
      }
    }

    const payload = {
      version: BUNDLE_VERSION,
      providers: providersPayload,
      ...(includePreferences ? { preferences } : {}),
    };

    const summary = {
      exportedAt: new Date().toISOString(),
      sourcePlatform: platform,
      providerCount: Object.keys(providersPayload).length,
      profileCount: totalProfileCount,
      providers: providersSummary,
    };

    const shouldEncrypt = includeSessions || cleanPassphrase.length > 0;
    const envelope = shouldEncrypt
      ? {
        format: BUNDLE_FORMAT,
        version: BUNDLE_VERSION,
        encrypted: true,
        includesSessions: includeSessions === true,
        summary,
        ...encryptPayload(payload, cleanPassphrase),
      }
      : {
        format: BUNDLE_FORMAT,
        version: BUNDLE_VERSION,
        encrypted: false,
        includesSessions: false,
        summary,
        payload,
      };

    writePrivateFileAtomic(filePath, `${JSON.stringify(envelope)}\n`);
    const fileSizeBytes = fs.statSync(filePath).size;

    this.logger?.info?.("browser.profiles_bundle_exported", {
      providerCount: summary.providerCount,
      profileCount: totalProfileCount,
      cookieCount: totalCookieCount,
      encrypted: shouldEncrypt,
      includesSessions: includeSessions === true,
      fileSizeBytes,
    });

    return {
      filePath,
      fileSizeBytes,
      encrypted: shouldEncrypt,
      includesSessions: includeSessions === true,
      providerCount: summary.providerCount,
      profileCount: totalProfileCount,
      cookieCount: totalCookieCount,
      providers: providersSummary,
    };
  }

  async importBundle({
    filePath,
    browserHost,
    stateStore,
    passphrase = "",
    mode = "merge",
    importSessions = true,
    importPreferences = true,
  }) {
    if (!filePath || typeof filePath !== "string") {
      throw new Error("Import file path is required");
    }
    if (!browserHost) {
      throw new Error("Browser host is unavailable");
    }
    if (mode !== "merge" && mode !== "replace") {
      throw new Error(`Unsupported import mode: ${mode}`);
    }

    const envelope = readBundleEnvelope(filePath);
    const payload = envelope.encrypted
      ? decryptPayload(envelope, passphrase)
      : envelope.payload;

    if (!payload || typeof payload !== "object" || !payload.providers || typeof payload.providers !== "object") {
      throw new Error("Profile bundle payload is invalid");
    }

    const results = [];
    const registry = browserHost.providerRegistry;
    let appliedPreferences = false;

    for (const [providerId, group] of Object.entries(payload.providers)) {
      if (!PROVIDER_ID_PATTERN.test(providerId) || !registry?.has?.(providerId)) {
        results.push({
          providerId,
          profileId: "default",
          name: providerId,
          action: "skipped",
          cookiesImported: 0,
          hasAuth: false,
          status: "skipped",
          error: "Provider is not supported on this version",
        });
        continue;
      }
      if (!group || typeof group !== "object" || !Array.isArray(group.profiles)) continue;

      const providerObj = registry.get(providerId);
      const supportsProfiles = Boolean(providerObj.isProfileSupported?.());
      const sanitizedEntries = [];
      const seenIds = new Set();

      for (const rawProfile of group.profiles) {
        if (!rawProfile || typeof rawProfile !== "object") continue;
        const cleanId = typeof rawProfile.id === "string" ? rawProfile.id.trim().toLowerCase() : "";
        if (!cleanId || !PROFILE_ID_PATTERN.test(cleanId) || seenIds.has(cleanId)) continue;
        if (!supportsProfiles && cleanId !== "default") continue;
        seenIds.add(cleanId);
        const rawName = typeof rawProfile.name === "string" ? rawProfile.name.trim().slice(0, 40) : "";
        const validCookies = Array.isArray(rawProfile.cookies)
          ? rawProfile.cookies.map(validateImportedCookie).filter(Boolean)
          : [];
        const validLocalStorage = Array.isArray(rawProfile.localStorage)
          ? rawProfile.localStorage.filter(item => item && typeof item.name === "string" && typeof item.value === "string")
          : [];
        sanitizedEntries.push({
          id: cleanId,
          name: rawName || (cleanId === "default" ? "Default" : cleanId),
          disabled: rawProfile.disabled === true,
          cookies: validCookies,
          localStorage: validLocalStorage,
          origin: typeof rawProfile.origin === "string" ? rawProfile.origin : providerObj.origin,
        });
      }

      if (sanitizedEntries.length === 0) continue;

      if (mode === "replace" && supportsProfiles) {
        const existingProfiles = providerObj.getProfiles?.() || [];
        const activeTargetId = typeof group.activeProfileId === "string" ? group.activeProfileId.trim().toLowerCase() : "default";
        const mergedConfig = sanitizedEntries.map(entry => ({
          id: entry.id,
          name: entry.name,
          authenticated: false,
        }));
        if (!mergedConfig.some(p => p.id === "default")) {
          mergedConfig.unshift({ id: "default", name: "Default", authenticated: false });
        }
        // Không xóa cưỡng bức profile đang chạy turn.
        const runningIds = existingProfiles
          .filter(p => browserHost.isProfileTurnRunning?.(providerId, p.id))
          .map(p => p.id);
        if (runningIds.length > 0) {
          throw new Error(`Cannot replace ${providerObj.displayName} profiles while a turn is running on: ${runningIds.join(", ")}`);
        }
        const keepIds = new Set(mergedConfig.map(p => p.id));
        for (const existing of existingProfiles) {
          if (existing.id !== "default" && !keepIds.has(existing.id)) {
            await browserHost.deleteProviderProfile(providerId, existing.id);
          }
        }
        providerObj.configureProfiles({
          activeProfileId: mergedConfig.some(p => p.id === activeTargetId) ? activeTargetId : "default",
          profiles: mergedConfig,
        });
        browserHost._persistProviderProfiles?.(providerObj);
      }

      for (const entry of sanitizedEntries) {
        const shouldApplyCookies = Boolean(envelope.includesSessions && importSessions && entry.cookies.length > 0);
        try {
          const outcome = await browserHost.applyImportedProfile({
            providerId,
            profileId: entry.id,
            name: entry.name,
            disabled: entry.disabled === true,
            cookies: shouldApplyCookies ? entry.cookies : null,
            localStorage: shouldApplyCookies ? entry.localStorage : null,
            origin: entry.origin,
          });
          results.push({
            providerId,
            profileId: entry.id,
            name: entry.name,
            action: outcome.action,
            cookiesImported: outcome.cookiesImported,
            hasAuth: outcome.hasAuth,
            status: shouldApplyCookies
              ? (outcome.hasAuth ? "ok" : "no_auth_cookies")
              : "config_only",
            needsChromeRefresh: Boolean(shouldApplyCookies && outcome.hasAuth && providerObj.supportsExternalChromeLogin?.()),
          });
        } catch (error) {
          results.push({
            providerId,
            profileId: entry.id,
            name: entry.name,
            action: "error",
            cookiesImported: 0,
            hasAuth: false,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    if (importPreferences && payload.preferences && typeof payload.preferences === "object" && stateStore) {
      const patch = {};
      for (const key of PREFERENCE_KEYS) {
        if (payload.preferences[key] !== undefined) {
          patch[key] = payload.preferences[key];
        }
      }
      if (Object.keys(patch).length > 0) {
        stateStore.update(patch);
        appliedPreferences = true;
      }
    }

    this.logger?.info?.("browser.profiles_bundle_imported", {
      mode,
      includesSessions: envelope.includesSessions === true,
      importSessions: Boolean(envelope.includesSessions && importSessions),
      appliedPreferences,
      totalProfiles: results.length,
      okCount: results.filter(r => r.status === "ok").length,
      errorCount: results.filter(r => r.status === "error").length,
    });

    return {
      mode,
      includesSessions: envelope.includesSessions === true,
      appliedPreferences,
      results,
      snapshot: browserHost.snapshot?.() ?? null,
    };
  }
}

module.exports = {
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  MIN_PASSPHRASE_LENGTH,
  ProfileBundleService,
  decryptPayload,
  encryptPayload,
  serializeElectronCookie,
  validateImportedCookie,
};
