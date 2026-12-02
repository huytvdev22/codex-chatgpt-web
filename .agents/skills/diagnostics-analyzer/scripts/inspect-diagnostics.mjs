#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function printHelp() {
  console.log(`Usage: node inspect-diagnostics.mjs [options]

Options:
  --dir <path>          Root config dir (default: $CODEX_CHATGPT_WEB_HOME or ~/.codex-m365-copilot)
  --id <id1,id2>        Lookup record(s) by exact ID or prefix (repeatable, e.g. rp_f4601c76)
  --trace <traceId>     Show all records sharing a traceId (chronological order)
  --recent [N]          Show latest N records (default: 15)
  --provider <id>       Filter by providerId (duck-ai, chatgpt, gemini, ai-studio, m365-copilot...)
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
    ids: [],
    trace: undefined,
    recent: undefined,
    provider: undefined,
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
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (arg === "--id" && argv[i + 1]) {
      for (const part of argv[++i].split(",")) {
        const clean = part.trim();
        if (clean) opts.ids.push(clean);
      }
    } else if (arg === "--trace" && argv[i + 1]) {
      opts.trace = argv[++i].trim();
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

  if (opts.ids.length === 0 && !opts.trace && !opts.summary && opts.recent === undefined) {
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
    `Provider:       ${rec.providerId} | Category: ${rec.category || "parse"} | Severity: ${rec.severity || "info"}`,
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
    `[${rec.providerId}/${rec.category || "parse"}]`,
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

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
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
