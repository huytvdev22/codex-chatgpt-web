#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function printHelp() {
  console.log(`Usage: node inspect-diagnostics.mjs [options]

Options:
  --dir <path>          Root config dir (default: $CODEX_CHATGPT_WEB_HOME or ~/.codex-m365-copilot)
  --limits, --quotas    Inspect live account limits, active model cooldowns, and cycle usage
  --id <id1,id2>        Lookup record(s) by exact ID or prefix (repeatable, e.g. rp_f4601c76)
  --trace <traceId>     Show all records sharing a traceId (chronological order)
  --conversation <id>   Show all records sharing a conversationId (alias: --conv)
  --recent [N]          Show latest N records (default: 15)
  --provider <id>       Filter by providerId (duck-ai, chatgpt, gemini, ai-studio, m365-copilot...)
  --profile <id>        Filter by profileId (e.g. default, p2, p5)
  --category <cat>      Filter by category (parse, browser, quota, loop_guard, bridge)
  --errors-only         Only include error records (severity=error or protocol_error/runtime_error)
  --summary             Print aggregated counts by providerId, category, and errorCode
  --full                Include full rawResponse / extractedResponse / normalizedResponse / stack
  --json                Output machine-readable JSON
  -h, --help            Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    dir: process.env.CODEX_CHATGPT_WEB_HOME || path.join(os.homedir(), ".codex-m365-copilot"),
    limits: false,
    ids: [],
    trace: undefined,
    conversation: undefined,
    recent: undefined,
    provider: undefined,
    profile: undefined,
    category: undefined,
    errorsOnly: false,
    summary: false,
    full: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--limits" || arg === "--quotas") {
      opts.limits = true;
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (arg === "--id" && argv[i + 1]) {
      for (const part of argv[++i].split(",")) {
        const clean = part.trim();
        if (clean) opts.ids.push(clean);
      }
    } else if (arg === "--trace" && argv[i + 1]) {
      opts.trace = argv[++i].trim();
    } else if ((arg === "--conversation" || arg === "--conv") && argv[i + 1]) {
      opts.conversation = argv[++i].trim();
    } else if (arg === "--recent") {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        opts.recent = Number.parseInt(next, 10);
        i += 1;
      } else {
        opts.recent = 15;
      }
    } else if (arg === "--provider" && argv[i + 1]) {
      opts.provider = argv[++i].trim();
    } else if (arg === "--profile" && argv[i + 1]) {
      opts.profile = argv[++i].trim().toLowerCase();
    } else if (arg === "--category" && argv[i + 1]) {
      opts.category = argv[++i].trim();
    } else if (arg === "--errors-only") {
      opts.errorsOnly = true;
    } else if (arg === "--summary") {
      opts.summary = true;
    } else if (arg === "--full") {
      opts.full = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (!arg.startsWith("-") && opts.ids.length === 0 && arg.startsWith("rp_")) {
      opts.ids.push(arg);
    }
  }

  if (!opts.limits && opts.ids.length === 0 && !opts.trace && !opts.conversation && !opts.summary && opts.recent === undefined) {
    opts.recent = 15;
  }
  return opts;
}

function readRecords(configDir) {
  const diagDir = path.join(configDir, "diagnostics");
  const files = [
    path.join(diagDir, "response-parse.jsonl.1"),
    path.join(diagDir, "response-parse.jsonl"),
  ];
  const records = [];
  const loadedFiles = [];

  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    loadedFiles.push(file);
    const content = fs.readFileSync(file, "utf8");
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
          records.push(parsed);
        }
      } catch {
        // Ignore malformed lines
      }
    }
  }

  return { records, loadedFiles };
}

function isErrorRecord(record) {
  return (
    record.severity === "error" ||
    record.resultKind === "protocol_error" ||
    record.resultKind === "runtime_error"
  );
}

function filterRecords(records, opts) {
  return records.filter((rec) => {
    if (opts.provider && rec.providerId !== opts.provider) return false;
    if (opts.profile && String(rec.profileId || "").toLowerCase() !== opts.profile) return false;
    if (opts.category && (rec.category || "parse") !== opts.category) return false;
    if (opts.errorsOnly && !isErrorRecord(rec)) return false;
    return true;
  });
}

function formatRecordFull(rec) {
  const lines = [
    `================================================================`,
    `ID:             ${rec.id}`,
    `Timestamp:      ${rec.timestamp}`,
    `Provider:       ${rec.providerId} | Profile: ${rec.profileId || "-"} | Category: ${rec.category || "parse"} | Severity: ${rec.severity || "info"}`,
    `Result:         ${rec.resultKind}${rec.errorCode ? ` (${rec.errorCode})` : ""}`,
    `Attempt/Source: attempt=${rec.attempt ?? "-"} | source=${rec.source} | rawLength=${rec.rawLength ?? "-"} | parserMs=${rec.parserDurationMs ?? "-"}`,
    `Conversation:   ${rec.conversationId || "-"}`,
    `TraceId:        ${rec.traceId || "-"}`,
    `TraceFile:      ${rec.traceFilePath || "-"}`,
  ];
  if (rec.errorMessage) {
    lines.push(`--- errorMessage ---\n${rec.errorMessage}`);
  }
  if (rec.rawResponse !== undefined) {
    lines.push(`--- rawResponse (${rec.rawResponse.length} chars) ---\n${rec.rawResponse}`);
  } else if (rec.preview) {
    lines.push(`--- preview ---\n${rec.preview}`);
  }
  if (rec.extractedResponse !== undefined && rec.extractedResponse !== rec.rawResponse) {
    lines.push(`--- extractedResponse (${rec.extractedResponse.length} chars) ---\n${rec.extractedResponse}`);
  }
  if (rec.normalizedResponse !== undefined && rec.normalizedResponse !== rec.extractedResponse && rec.normalizedResponse !== rec.rawResponse) {
    lines.push(`--- normalizedResponse (${rec.normalizedResponse.length} chars) ---\n${rec.normalizedResponse}`);
  }
  if (rec.stack) {
    lines.push(`--- stack ---\n${rec.stack}`);
  }
  return lines.join("\n");
}

function formatRecordCompact(rec) {
  const preview = (rec.preview || rec.errorMessage || "").replace(/\s+/g, " ").slice(0, 110);
  return [
    rec.timestamp,
    rec.id,
    `[${rec.providerId}${rec.profileId ? `/${rec.profileId}` : ""}/${rec.category || "parse"}]`,
    `${rec.resultKind}${rec.errorCode ? `:${rec.errorCode}` : ""}`,
    `att=${rec.attempt ?? "-"}`,
    `trace=${rec.traceId || "-"}`,
    preview ? `| ${preview}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function buildSummary(records) {
  const byProvider = {};
  const byCategory = {};
  const byErrorCode = {};
  let totalErrors = 0;

  for (const rec of records) {
    const prov = rec.providerId || "unknown";
    const cat = rec.category || "parse";
    const err = isErrorRecord(rec);
    if (err) totalErrors += 1;

    byProvider[prov] ??= { total: 0, errors: 0 };
    byProvider[prov].total += 1;
    if (err) byProvider[prov].errors += 1;

    byCategory[cat] ??= { total: 0, errors: 0 };
    byCategory[cat].total += 1;
    if (err) byCategory[cat].errors += 1;

    if (rec.errorCode) {
      byErrorCode[rec.errorCode] = (byErrorCode[rec.errorCode] || 0) + 1;
    }
  }

  return {
    totalRecords: records.length,
    totalErrors,
    byProvider,
    byCategory,
    byErrorCode,
  };
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function toRuntimeProviderId(providerId) {
  const clean = String(providerId || "").trim().toLowerCase();
  return clean === "m365" ? "m365-copilot" : clean;
}

function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0m";
  const totalMinutes = Math.ceil(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}

function buildLimitsReport(opts) {
  const nowMs = Date.now();
  const filterProvider = opts.provider ? toRuntimeProviderId(opts.provider) : undefined;
  const filterProfile = opts.profile ? opts.profile.toLowerCase() : undefined;

  const limitsData = readJsonSafe(path.join(opts.dir, "provider-limits.json")) || {};
  const cooldownsData = readJsonSafe(path.join(opts.dir, "profile-cooldowns.json")) || {};
  const cyclesData = readJsonSafe(path.join(opts.dir, "profile-quota-cycles.json")) || {};
  const failoverSettings = readJsonSafe(path.join(opts.dir, "profile-failover-settings.json")) || {};
  const descriptor = readJsonSafe(path.join(opts.dir, "runtime", "launcher-browser.json")) || {};

  const byProvider = new Map();
  const ensureProvider = (rawProviderId) => {
    const providerId = toRuntimeProviderId(rawProviderId);
    if (!providerId) return null;
    if (filterProvider && providerId !== filterProvider) return null;
    if (!byProvider.has(providerId)) {
      byProvider.set(providerId, {
        providerId,
        activeProfileId: null,
        profiles: new Map(),
      });
    }
    return byProvider.get(providerId);
  };

  const ensureProfile = (providerBucket, rawProfileId, meta = {}) => {
    const profileId = String(rawProfileId || "default").trim().toLowerCase() || "default";
    if (filterProfile && profileId !== filterProfile) return null;
    if (!providerBucket.profiles.has(profileId)) {
      providerBucket.profiles.set(profileId, {
        profileId,
        profileName: meta.profileName || profileId,
        isActive: false,
        authenticated: meta.authenticated ?? null,
        status: "unchecked",
        planName: null,
        checkedAt: null,
        lastError: null,
        activeBuckets: [],
        cooldowns: [],
        cycleUsage: [],
      });
    }
    const target = providerBucket.profiles.get(profileId);
    if (meta.profileName) target.profileName = meta.profileName;
    if (typeof meta.authenticated === "boolean") target.authenticated = meta.authenticated;
    return target;
  };

  const descriptorProfiles = descriptor.providerProfiles && typeof descriptor.providerProfiles === "object"
    ? descriptor.providerProfiles
    : {};
  for (const [rawProviderId, group] of Object.entries(descriptorProfiles)) {
    const prov = ensureProvider(rawProviderId);
    if (!prov || !group || typeof group !== "object") continue;
    if (typeof group.activeProfileId === "string" && group.activeProfileId.trim()) {
      prov.activeProfileId = group.activeProfileId.trim().toLowerCase();
    }
    if (Array.isArray(group.profiles)) {
      for (const item of group.profiles) {
        if (!item || typeof item !== "object") continue;
        const prof = ensureProfile(prov, item.id, {
          profileName: item.name,
          authenticated: item.authenticated === true,
        });
        if (prof && prof.profileId === prov.activeProfileId) {
          prof.isActive = true;
        }
      }
    }
  }

  const limitEntries = limitsData.entries && typeof limitsData.entries === "object" ? limitsData.entries : {};
  for (const entry of Object.values(limitEntries)) {
    if (!entry || typeof entry !== "object") continue;
    const prov = ensureProvider(entry.providerId);
    if (!prov) continue;
    const prof = ensureProfile(prov, entry.profileId, { profileName: entry.profileName });
    if (!prof) continue;
    prof.planName = entry.planName ?? prof.planName;
    prof.checkedAt = entry.checkedAt ?? prof.checkedAt;
    prof.lastError = entry.lastError ?? prof.lastError;
    const rawBuckets = Array.isArray(entry.buckets) ? entry.buckets : [];
    const activeBuckets = rawBuckets.filter((b) => !String(b.id || "").startsWith("cooldown:"));
    prof.activeBuckets = activeBuckets;
    const isPassiveOnly =
      entry.status === "exhausted" &&
      rawBuckets.length > 0 &&
      activeBuckets.length === 0;
    if (!isPassiveOnly) {
      prof.status = entry.status || prof.status;
    }
  }

  const cooldownEntries = cooldownsData.entries && typeof cooldownsData.entries === "object" ? cooldownsData.entries : {};
  for (const entry of Object.values(cooldownEntries)) {
    if (!entry || typeof entry !== "object") continue;
    if (!Number.isFinite(entry.cooldownUntilMs) || entry.cooldownUntilMs <= nowMs) continue;
    const prov = ensureProvider(entry.providerId);
    if (!prov) continue;
    const prof = ensureProfile(prov, entry.profileId);
    if (!prof) continue;
    prof.cooldowns.push({
      modelSlug: entry.modelSlug || "default",
      exhaustedAt: entry.exhaustedAt || null,
      resetAt: entry.resetAt || new Date(entry.cooldownUntilMs).toISOString(),
      remainingMs: entry.cooldownUntilMs - nowMs,
      remainingText: formatDurationShort(entry.cooldownUntilMs - nowMs),
      reason: entry.reason || "",
    });
  }

  const cycleEntries = cyclesData.entries && typeof cyclesData.entries === "object" ? cyclesData.entries : {};
  for (const entry of Object.values(cycleEntries)) {
    if (!entry || typeof entry !== "object") continue;
    const prov = ensureProvider(entry.providerId);
    if (!prov) continue;
    const prof = ensureProfile(prov, entry.profileId);
    if (!prof) continue;
    const hasPendingReset = typeof entry.pendingResetAtMs === "number" && Number.isFinite(entry.pendingResetAtMs);
    if (hasPendingReset && entry.pendingResetAtMs <= nowMs) continue;
    const cycleStartedAtMs = typeof entry.cycleStartedAtMs === "number" ? entry.cycleStartedAtMs : Number.NaN;
    const cycleWindowMs = 24 * 60 * 60 * 1000;
    if (!hasPendingReset && Number.isFinite(cycleStartedAtMs) && nowMs - cycleStartedAtMs >= cycleWindowMs) continue;
    const tokensUsed = Number(entry.tokensUsed) || 0;
    const turnsUsed = Number(entry.turnsUsed) || 0;
    if (tokensUsed <= 0 && turnsUsed <= 0) continue;
    prof.cycleUsage.push({
      modelSlug: entry.modelSlug || "default",
      tokensUsed,
      turnsUsed,
      lastUsedAt: entry.lastUsedAt || null,
    });
  }

  const providers = [];
  for (const prov of byProvider.values()) {
    const profiles = [...prov.profiles.values()].map((prof) => {
      if (prof.status !== "signed_out" && prof.authenticated !== false) {
        if (prof.cooldowns.length > 0 && (prof.status === "unchecked" || prof.status === "ok")) {
          prof.status = "model_limited";
        }
      } else if (prof.authenticated === false && prof.status === "unchecked") {
        prof.status = "signed_out";
      }
      return prof;
    });
    const summary = {
      total: profiles.length,
      ready: profiles.filter((p) => p.status !== "exhausted" && p.status !== "signed_out" && p.cooldowns.length === 0).length,
      modelLimited: profiles.filter((p) => p.cooldowns.length > 0 && p.status !== "signed_out").length,
      exhausted: profiles.filter((p) => p.status === "exhausted").length,
      signedOut: profiles.filter((p) => p.status === "signed_out").length,
    };
    providers.push({
      providerId: prov.providerId,
      activeProfileId: prov.activeProfileId,
      summary,
      profiles,
    });
  }

  return {
    checkedAt: new Date(nowMs).toISOString(),
    configDir: opts.dir,
    failoverSettings: {
      autoSwitchProfileOnQuotaLimit: failoverSettings.autoSwitchProfileOnQuotaLimit ?? null,
      autoSwitchProfileOnAuthError: failoverSettings.autoSwitchProfileOnAuthError ?? null,
      autoSwitchProviders: Array.isArray(failoverSettings.autoSwitchProviders)
        ? failoverSettings.autoSwitchProviders
        : [],
      loadBalanceProfiles: failoverSettings.loadBalanceProfiles ?? null,
      loadBalanceProviders: Array.isArray(failoverSettings.loadBalanceProviders)
        ? failoverSettings.loadBalanceProviders
        : [],
    },
    providers,
  };
}

function printLimitsReport(report) {
  console.log(`ConfigDir: ${report.configDir}`);
  console.log(
    `Failover:  quota=${report.failoverSettings.autoSwitchProfileOnQuotaLimit ?? "-"} | auth=${report.failoverSettings.autoSwitchProfileOnAuthError ?? "-"} | providers=[${report.failoverSettings.autoSwitchProviders.join(", ")}]`,
  );
  console.log(
    `LoadBal:   enabled=${report.failoverSettings.loadBalanceProfiles ?? "-"} | providers=[${report.failoverSettings.loadBalanceProviders.join(", ")}]`,
  );
  if (report.providers.length === 0) {
    console.log("No matching provider limits or profiles found.");
    return;
  }
  for (const prov of report.providers) {
    console.log(
      `\n[${prov.providerId}] active=${prov.activeProfileId || "-"} | total=${prov.summary.total} | ready=${prov.summary.ready} | model_limited=${prov.summary.modelLimited} | exhausted=${prov.summary.exhausted} | signed_out=${prov.summary.signedOut}`,
    );
    for (const prof of prov.profiles) {
      const tags = [
        prof.isActive ? "ACTIVE" : null,
        prof.authenticated === false ? "auth=false" : prof.authenticated === true ? "auth=true" : null,
        prof.planName || null,
      ].filter(Boolean);
      console.log(
        `  - ${prof.profileId} (${prof.profileName}) | status=${prof.status}${tags.length > 0 ? ` | ${tags.join(", ")}` : ""}`,
      );
      for (const cd of prof.cooldowns) {
        const localReset = new Date(cd.resetAt).toLocaleString();
        console.log(
          `      [model_limit] ${cd.modelSlug}: resets in ${cd.remainingText} (${localReset} / ${cd.resetAt})`,
        );
      }
      for (const b of prof.activeBuckets) {
        const rem = b.remainingText || (typeof b.percentUsed === "number" ? `${100 - b.percentUsed}% left` : "-");
        const rst = b.resetText ? ` (${b.resetText})` : "";
        console.log(`      [quota] ${b.label}: ${rem}${rst}`);
      }
      for (const cy of prof.cycleUsage) {
        const usageText = cy.tokensUsed > 0 ? `${cy.tokensUsed.toLocaleString("en-US")} tok · ${cy.turnsUsed} turns` : `${cy.turnsUsed} turns`;
        console.log(`      [cycle] ${cy.modelSlug}: ${usageText}`);
      }
      if (prof.status === "signed_out" && prof.lastError) {
        console.log(`      [auth_error] ${prof.lastError}`);
      }
    }
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.limits) {
    const report = buildLimitsReport(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printLimitsReport(report);
    }
    return;
  }

  const { records: allRecords, loadedFiles } = readRecords(opts.dir);
  if (loadedFiles.length === 0) {
    console.error(`No response-parse.jsonl found under: ${path.join(opts.dir, "diagnostics")}`);
    process.exit(1);
  }

  if (opts.summary) {
    const filtered = filterRecords(allRecords, opts);
    const summary = { loadedFiles, ...buildSummary(filtered) };
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`Files: ${loadedFiles.join(", ")}`);
      console.log(`Total: ${summary.totalRecords} | Errors: ${summary.totalErrors}`);
      console.log("\nBy Provider:");
      for (const [k, v] of Object.entries(summary.byProvider)) {
        console.log(`  - ${k}: ${v.total} total, ${v.errors} errors`);
      }
      console.log("\nBy Category:");
      for (const [k, v] of Object.entries(summary.byCategory)) {
        console.log(`  - ${k}: ${v.total} total, ${v.errors} errors`);
      }
      if (Object.keys(summary.byErrorCode).length > 0) {
        console.log("\nBy ErrorCode:");
        for (const [k, v] of Object.entries(summary.byErrorCode).sort((a, b) => b[1] - a[1])) {
          console.log(`  - ${k}: ${v}`);
        }
      }
    }
    return;
  }

  let matched = [];
  let detailed = opts.full;

  if (opts.ids.length > 0) {
    detailed = true;
    matched = allRecords.filter((rec) =>
      opts.ids.some((needle) => rec.id === needle || rec.id.startsWith(needle)),
    );
  } else if (opts.trace) {
    matched = filterRecords(allRecords, opts).filter(
      (rec) => rec.traceId === opts.trace || (rec.traceId && rec.traceId.startsWith(opts.trace)),
    );
  } else if (opts.conversation) {
    matched = filterRecords(allRecords, opts).filter(
      (rec) =>
        rec.conversationId === opts.conversation ||
        (rec.conversationId && rec.conversationId.startsWith(opts.conversation)),
    );
  } else {
    const filtered = filterRecords(allRecords, opts);
    const limit = Math.max(1, opts.recent ?? 15);
    matched = filtered.slice(-limit).reverse();
  }

  if (opts.json) {
    console.log(JSON.stringify(matched, null, 2));
    return;
  }

  if (matched.length === 0) {
    console.log("No matching diagnostic records found.");
    return;
  }

  for (const rec of matched) {
    console.log(detailed ? formatRecordFull(rec) : formatRecordCompact(rec));
  }
}

main();
