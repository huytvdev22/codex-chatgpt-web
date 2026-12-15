const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_MAX_LIST_LIMIT = 2000;
const MAX_TURN_TRACE_SCAN_DIRS = 200;
const MAX_TURN_TRACE_SCAN_FILES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_MS = 7 * DAY_MS;

const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  enabled: true,
  maxFileMb: 10,
  retentionDays: 7,
  maxRecordKb: 256,
  updatedAt: null,
});

function clampInt(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function sanitizeDiagnosticsSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_SETTINGS };
  }
  const updatedAt =
    typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : null;
  return {
    version: 1,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SETTINGS.enabled,
    maxFileMb: clampInt(raw.maxFileMb, DEFAULT_SETTINGS.maxFileMb, 1, 100),
    retentionDays: clampInt(raw.retentionDays, DEFAULT_SETTINGS.retentionDays, 1, 90),
    maxRecordKb: clampInt(raw.maxRecordKb, DEFAULT_SETTINGS.maxRecordKb, 32, 2048),
    updatedAt,
  };
}

function isPathInside(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function parseJsonlRecord(line) {
  try {
    const parsed = JSON.parse(line);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.id !== "string" ||
      typeof parsed.timestamp !== "string" ||
      typeof parsed.providerId !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function resolveRecordCategory(record) {
  return typeof record.category === "string" && record.category.trim()
    ? record.category.trim()
    : "parse";
}

function resolveRecordSeverity(record) {
  if (typeof record.severity === "string" && record.severity.trim()) {
    return record.severity.trim();
  }
  if (record.resultKind === "protocol_error" || record.resultKind === "runtime_error") {
    return "error";
  }
  if (record.resultKind === "warning") return "warn";
  return "info";
}

function toListItem(record) {
  const {
    rawResponse,
    extractedResponse,
    normalizedResponse,
    stack,
    ...metadata
  } = record;
  return {
    ...metadata,
    category: resolveRecordCategory(record),
    severity: resolveRecordSeverity(record),
    hasRawPayload: Boolean(
      rawResponse !== undefined ||
      extractedResponse !== undefined ||
      normalizedResponse !== undefined ||
      stack !== undefined,
    ),
  };
}

function buildSearchHaystack(record) {
  return [
    record.traceId,
    record.conversationId,
    record.errorCode,
    record.errorMessage,
    record.preview,
    record.providerId,
    record.profileId,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

function readRecordAtOffset(filePath, byteOffset, byteLength) {
  if (!filePath || !Number.isFinite(byteOffset) || !Number.isFinite(byteLength) || byteLength <= 0) {
    return null;
  }
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(byteLength);
    const bytesRead = fs.readSync(fd, buffer, 0, byteLength, byteOffset);
    if (bytesRead <= 0) return null;
    const line = buffer.subarray(0, bytesRead).toString("utf8").trim();
    return line ? parseJsonlRecord(line) : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

class ResponseParseDiagnosticsStore {
  constructor(options = {}) {
    const coreHome = options.coreHome || "";
    this.filePath =
      options.filePath ||
      path.join(coreHome, "diagnostics", "response-parse.jsonl");
    this.settingsFilePath =
      options.settingsFilePath ||
      path.join(coreHome, "diagnostics-settings.json");
    this.turnTracesDir =
      options.turnTracesDir ||
      path.join(coreHome, "diagnostics", "turn-traces");
    this.explicitRetentionMs = Number.isFinite(options.retentionMs)
      ? options.retentionMs
      : null;
    this.maxListLimit = Number.isFinite(options.maxListLimit)
      ? Math.max(1, Math.min(DEFAULT_MAX_LIST_LIMIT, options.maxListLimit))
      : DEFAULT_MAX_LIST_LIMIT;
    this.now = typeof options.now === "function" ? options.now : () => new Date();
    this.storageError = false;
    this._indexCache = null;
    this._diskParseCount = 0;
  }

  getSettings() {
    if (!fs.existsSync(this.settingsFilePath)) {
      return { ...DEFAULT_SETTINGS };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsFilePath, "utf8"));
      return sanitizeDiagnosticsSettings(parsed);
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  saveSettings(patch = {}) {
    const current = this.getSettings();
    const merged = sanitizeDiagnosticsSettings({
      ...current,
      ...(patch && typeof patch === "object" ? patch : {}),
      updatedAt: this.now().toISOString(),
    });
    fs.mkdirSync(path.dirname(this.settingsFilePath), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(this.settingsFilePath, `${JSON.stringify(merged, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return this.list();
  }

  getCurrentDiskBytes() {
    let total = 0;
    for (const candidate of [`${this.filePath}.1`, this.filePath]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        total += fs.statSync(candidate).size;
      } catch {
        // Ignore stat error
      }
    }
    return total;
  }

  getFileFingerprint() {
    const files = [];
    let totalDiskBytes = 0;
    const signatureParts = [];
    for (const candidate of [`${this.filePath}.1`, this.filePath]) {
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) {
          signatureParts.push(`${candidate}:missing`);
          continue;
        }
        totalDiskBytes += stat.size;
        files.push({ filePath: candidate, size: stat.size, mtimeMs: stat.mtimeMs });
        signatureParts.push(`${candidate}:${stat.size}:${stat.mtimeMs}`);
      } catch {
        signatureParts.push(`${candidate}:missing`);
      }
    }
    return {
      signature: signatureParts.join("|"),
      files,
      totalDiskBytes,
    };
  }

  getIndexedEntries() {
    const fingerprint = this.getFileFingerprint();
    if (this._indexCache && this._indexCache.signature === fingerprint.signature) {
      return this._indexCache;
    }

    const entries = [];
    let hadReadError = false;
    this._diskParseCount += 1;

    for (const fileInfo of fingerprint.files) {
      try {
        const buf = fs.readFileSync(fileInfo.filePath);
        let pos = 0;
        const len = buf.length;
        while (pos < len) {
          let nl = buf.indexOf(0x0a, pos);
          if (nl === -1) nl = len;
          let lineEnd = nl;
          if (lineEnd > pos && buf[lineEnd - 1] === 0x0d) {
            lineEnd -= 1;
          }
          const byteLength = lineEnd - pos;
          if (byteLength > 0) {
            const lineStr = buf.subarray(pos, lineEnd).toString("utf8");
            if (lineStr.trim()) {
              const parsed = parseJsonlRecord(lineStr);
              if (parsed) {
                const tsMs = Date.parse(parsed.timestamp);
                if (Number.isFinite(tsMs)) {
                  entries.push({
                    id: parsed.id,
                    tsMs,
                    item: toListItem(parsed),
                    searchText: buildSearchHaystack(parsed),
                    filePath: fileInfo.filePath,
                    byteOffset: pos,
                    byteLength,
                  });
                }
              }
            }
          }
          pos = nl + 1;
        }
      } catch {
        hadReadError = true;
      }
    }

    this.storageError = hadReadError;
    this._indexCache = {
      signature: fingerprint.signature,
      entries,
      totalDiskBytes: fingerprint.totalDiskBytes,
    };
    return this._indexCache;
  }

  getRetainedEntries(nowMs, settings) {
    const retentionMs =
      this.explicitRetentionMs ?? settings.retentionDays * DAY_MS;
    const cache = this.getIndexedEntries();
    const retained = [];
    for (const entry of cache.entries) {
      if (nowMs - entry.tsMs > retentionMs) continue;
      retained.push(entry);
    }
    return {
      entries: retained.slice(-this.maxListLimit).reverse(),
      totalDiskBytes: cache.totalDiskBytes,
    };
  }

  list(filters = {}) {
    const nowMs = this.now().getTime();
    const settings = this.getSettings();
    const { entries: allEntries, totalDiskBytes } = this.getRetainedEntries(nowMs, settings);
    const providers = new Set();
    const categories = new Set();
    const errorCodes = new Set();
    let errors = 0;
    let runtimeErrors = 0;
    let warnings = 0;
    let toolCalls = 0;
    let finalAnswers = 0;
    let last24hErrors = 0;

    for (const entry of allEntries) {
      const record = entry.item;
      providers.add(record.providerId);
      categories.add(record.category);
      if (record.errorCode) errorCodes.add(record.errorCode);
      if (record.resultKind === "protocol_error" || record.resultKind === "runtime_error") {
        errors += 1;
        if (record.resultKind === "runtime_error") {
          runtimeErrors += 1;
        }
        if (nowMs - entry.tsMs <= DAY_MS) {
          last24hErrors += 1;
        }
      } else if (record.resultKind === "warning") {
        warnings += 1;
      } else if (record.resultKind === "tool_calls") {
        toolCalls += 1;
      } else if (record.resultKind === "final_answer") {
        finalAnswers += 1;
      }
    }

    const filtered = this.applyFilterEntries(allEntries, filters, nowMs);
    const totalFiltered = filtered.length;
    const hasPagination =
      Number.isFinite(filters.limit) && filters.limit > 0;
    const offset =
      Number.isFinite(filters.offset) && filters.offset >= 0
        ? Math.floor(filters.offset)
        : 0;
    const limit = hasPagination
      ? Math.max(1, Math.min(this.maxListLimit, Math.floor(filters.limit)))
      : totalFiltered;
    const pageEntries = hasPagination
      ? filtered.slice(offset, offset + limit)
      : offset > 0
        ? filtered.slice(offset)
        : filtered;

    return {
      records: pageEntries.map((entry) => entry.item),
      totalFiltered,
      offset,
      limit: hasPagination ? limit : undefined,
      hasMore: offset + pageEntries.length < totalFiltered,
      summary: {
        total: allEntries.length,
        errors,
        runtimeErrors,
        warnings,
        toolCalls,
        finalAnswers,
        last24hErrors,
        providers: [...providers].sort(),
        categories: [...categories].sort(),
        errorCodes: [...errorCodes].sort(),
      },
      filePath: this.filePath,
      storageError: this.storageError,
      settings,
      currentDiskBytes: totalDiskBytes,
    };
  }

  detail(recordId) {
    if (typeof recordId !== "string" || !recordId.trim()) return null;
    const cleanId = recordId.trim();
    const nowMs = this.now().getTime();
    const settings = this.getSettings();
    const { entries } = this.getRetainedEntries(nowMs, settings);
    const entry = entries.find((item) => item.id === cleanId);
    let found = null;
    if (entry) {
      const raw = readRecordAtOffset(entry.filePath, entry.byteOffset, entry.byteLength);
      if (raw && raw.id === cleanId) {
        found = raw;
      }
    }
    if (!found) {
      const records = this.readRetainedRecords();
      found = records.find((item) => item.id === cleanId) || null;
    }
    if (!found) return null;
    const record = {
      ...found,
      category: resolveRecordCategory(found),
      severity: resolveRecordSeverity(found),
    };

    const tracePath = this.resolveTurnTraceFile(record);
    let turnTraceAttempt = null;
    if (tracePath) {
      turnTraceAttempt = this.readTurnTraceAttempt(tracePath, record);
    }

    return {
      record,
      turnTraceAvailable: Boolean(tracePath),
      turnTracePath: tracePath,
      turnTraceAttempt,
    };
  }

  resolveOpenableTurnTracePath(recordId) {
    if (typeof recordId !== "string" || !recordId.trim()) return null;
    const cleanId = recordId.trim();
    const nowMs = this.now().getTime();
    const settings = this.getSettings();
    const { entries } = this.getRetainedEntries(nowMs, settings);
    const entry = entries.find((item) => item.id === cleanId);
    if (!entry) return null;
    return this.resolveTurnTraceFile(entry.item);
  }

  clear() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), {
        recursive: true,
        mode: 0o700,
      });
      fs.writeFileSync(this.filePath, "", { encoding: "utf8", mode: 0o600 });
      fs.rmSync(`${this.filePath}.1`, { force: true });
      this.storageError = false;
    } catch {
      this.storageError = true;
    }
    this._indexCache = null;
    return this.list();
  }

  readRetainedRecords() {
    const nowMs = this.now().getTime();
    const retentionMs =
      this.explicitRetentionMs ?? this.getSettings().retentionDays * DAY_MS;
    const records = [];
    for (const candidate of [`${this.filePath}.1`, this.filePath]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const lines = fs.readFileSync(candidate, "utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = parseJsonlRecord(line);
          if (!parsed) continue;
          const ts = Date.parse(parsed.timestamp);
          if (!Number.isFinite(ts)) continue;
          if (nowMs - ts > retentionMs) continue;
          records.push(parsed);
        }
        this.storageError = false;
      } catch {
        this.storageError = true;
      }
    }
    return records.slice(-this.maxListLimit).reverse();
  }

  applyFilters(records, filters, nowMs) {
    const entries = records.map((record) => ({
      item: {
        ...record,
        category: resolveRecordCategory(record),
      },
      tsMs: Date.parse(record.timestamp),
      searchText: buildSearchHaystack(record),
    }));
    return this.applyFilterEntries(entries, filters, nowMs).map((entry) => entry.item);
  }

  applyFilterEntries(entries, filters, nowMs) {
    const providerId =
      typeof filters.providerId === "string" && filters.providerId.trim()
        ? filters.providerId.trim()
        : null;
    const category =
      typeof filters.category === "string" && filters.category.trim()
        ? filters.category.trim()
        : null;
    const resultKind =
      typeof filters.resultKind === "string" && filters.resultKind.trim()
        ? filters.resultKind.trim()
        : null;
    const errorCode =
      typeof filters.errorCode === "string" && filters.errorCode.trim()
        ? filters.errorCode.trim()
        : null;
    const onlyRetries = filters.onlyRetries === true;
    const sinceMs =
      Number.isFinite(filters.sinceMs) && filters.sinceMs > 0
        ? filters.sinceMs
        : null;
    const query =
      typeof filters.query === "string" && filters.query.trim()
        ? filters.query.trim().toLowerCase()
        : null;

    return entries.filter((entry) => {
      const record = entry.item;
      if (providerId && record.providerId !== providerId) return false;
      if (category && record.category !== category) return false;
      if (resultKind && record.resultKind !== resultKind) return false;
      if (errorCode && record.errorCode !== errorCode) return false;
      if (onlyRetries && (!Number.isInteger(record.attempt) || record.attempt <= 1)) {
        return false;
      }
      if (sinceMs !== null) {
        if (!Number.isFinite(entry.tsMs) || nowMs - entry.tsMs > sinceMs) return false;
      }
      if (query) {
        if (!entry.searchText.includes(query)) return false;
      }
      return true;
    });
  }

  resolveTurnTraceFile(record) {
    if (!this.turnTracesDir) return null;
    if (typeof record.traceFilePath === "string" && record.traceFilePath.trim()) {
      const candidate = path.resolve(record.traceFilePath.trim());
      if (
        isPathInside(this.turnTracesDir, candidate) &&
        candidate.toLowerCase().endsWith(".json") &&
        fs.existsSync(candidate)
      ) {
        return candidate;
      }
    }

    const traceId = typeof record.traceId === "string" ? record.traceId.trim() : "";
    if (!traceId || !fs.existsSync(this.turnTracesDir)) return null;

    const traceSlug = traceId.slice(0, 12);
    let scannedDirs = 0;
    let scannedFiles = 0;
    let fallbackMatch = null;

    try {
      const entries = fs.readdirSync(this.turnTracesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (scannedDirs >= MAX_TURN_TRACE_SCAN_DIRS || scannedFiles >= MAX_TURN_TRACE_SCAN_FILES) {
          break;
        }
        const entryPath = path.join(this.turnTracesDir, entry.name);
        if (entry.isDirectory()) {
          scannedDirs += 1;
          let files;
          try {
            files = fs.readdirSync(entryPath, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const fileEntry of files) {
            if (scannedFiles >= MAX_TURN_TRACE_SCAN_FILES) break;
            if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) continue;
            scannedFiles += 1;
            const filePath = path.join(entryPath, fileEntry.name);
            if (!isPathInside(this.turnTracesDir, filePath)) continue;
            if (traceSlug && fileEntry.name.includes(traceSlug)) {
              const verified = this.readTraceMetaId(filePath);
              if (verified === traceId) return filePath;
              if (!fallbackMatch && !verified) fallbackMatch = filePath;
            }
          }
        } else if (entry.isFile() && entry.name.endsWith(".json")) {
          scannedFiles += 1;
          if (!isPathInside(this.turnTracesDir, entryPath)) continue;
          if (traceSlug && entry.name.includes(traceSlug)) {
            const verified = this.readTraceMetaId(entryPath);
            if (verified === traceId) return entryPath;
          }
        }
      }
    } catch {
      return null;
    }

    return fallbackMatch;
  }

  readTraceMetaId(filePath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return typeof parsed?.meta?.turnTraceId === "string"
        ? parsed.meta.turnTraceId
        : null;
    } catch {
      return null;
    }
  }

  readTurnTraceAttempt(tracePath, record) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tracePath, "utf8"));
      const attempts = Array.isArray(parsed?.cookedPromptsByAttempt)
        ? parsed.cookedPromptsByAttempt
        : [];
      if (attempts.length === 0) return null;

      let matched = null;
      if (Number.isInteger(record.attempt) && record.attempt >= 1) {
        matched =
          attempts[record.attempt - 1] ??
          attempts.find((item) => item?.attempt === record.attempt - 1) ??
          attempts.at(-1);
      } else {
        matched = attempts.at(-1);
      }
      if (!matched || typeof matched !== "object") return null;
      return {
        attempt: matched.attempt,
        isRetry: Boolean(matched.isRetry),
        rawWebResponse:
          typeof matched.rawWebResponse === "string"
            ? matched.rawWebResponse
            : undefined,
        sanitizedWebResponse:
          typeof matched.sanitizedWebResponse === "string"
            ? matched.sanitizedWebResponse
            : undefined,
        parsedProtocolResult: matched.parsedProtocolResult,
        durationMs:
          typeof matched.durationMs === "number" ? matched.durationMs : undefined,
        error: typeof matched.error === "string" ? matched.error : undefined,
      };
    } catch {
      return null;
    }
  }
}

function createResponseParseStore(options = {}) {
  return new ResponseParseDiagnosticsStore(options);
}

module.exports = {
  DEFAULT_MAX_LIST_LIMIT,
  DEFAULT_RETENTION_MS,
  ResponseParseDiagnosticsStore,
  createResponseParseStore,
  isPathInside,
};
