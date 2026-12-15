#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function printHelp() {
  console.log(`Usage: node inspect-turn-trace.mjs [path/to/turn.json] [options]

Options:
  --dir <path>            Root config dir (default: $CODEX_CHATGPT_WEB_HOME or ~/.codex-m365-copilot)
  --trace <turnTraceId>   Find turn trace JSON matching meta.turnTraceId (exact or prefix)
  --conversation <id>     Inspect all turn traces matching conversationId (alias: --conv)
  --latest                Inspect the most recent turn trace file
  --provider <id>         Filter --latest / --trace search by meta.providerId
  --show-prompt <index>   Print full prompt text for attempt index (matches entry.attempt or 0-based index)
  --json                  Output JSON summary
  -h, --help              Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    dir: process.env.CODEX_CHATGPT_WEB_HOME || path.join(os.homedir(), ".codex-m365-copilot"),
    filePath: undefined,
    trace: undefined,
    conversation: undefined,
    latest: false,
    provider: undefined,
    showPrompt: undefined,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (arg === "--trace" && argv[i + 1]) {
      opts.trace = argv[++i].trim();
    } else if ((arg === "--conversation" || arg === "--conv") && argv[i + 1]) {
      opts.conversation = argv[++i].trim();
    } else if (arg === "--latest") {
      opts.latest = true;
    } else if (arg === "--provider" && argv[i + 1]) {
      opts.provider = argv[++i].trim();
    } else if (arg === "--show-prompt" && argv[i + 1]) {
      opts.showPrompt = Number.parseInt(argv[++i], 10);
    } else if (arg === "--json") {
      opts.json = true;
    } else if (!arg.startsWith("-") && !opts.filePath) {
      opts.filePath = arg;
    }
  }

  if (!opts.filePath && !opts.trace && !opts.conversation) {
    opts.latest = true;
  }
  return opts;
}

function listTurnTraceFiles(tracesRoot) {
  if (!fs.existsSync(tracesRoot)) return [];
  const files = [];
  for (const entry of fs.readdirSync(tracesRoot, { withFileTypes: true })) {
    const full = path.join(tracesRoot, entry.name);
    if (entry.isDirectory()) {
      for (const child of fs.readdirSync(full, { withFileTypes: true })) {
        if (child.isFile() && child.name.endsWith(".json")) {
          const childPath = path.join(full, child.name);
          files.push({
            filePath: childPath,
            mtimeMs: fs.statSync(childPath).mtimeMs,
          });
        }
      }
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      files.push({
        filePath: full,
        mtimeMs: fs.statSync(full).mtimeMs,
      });
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function resolveTraceFile(opts) {
  if (opts.filePath) {
    if (!fs.existsSync(opts.filePath)) {
      throw new Error(`Turn trace file not found: ${opts.filePath}`);
    }
    return opts.filePath;
  }

  const tracesRoot = path.join(opts.dir, "diagnostics", "turn-traces");
  const candidates = listTurnTraceFiles(tracesRoot);
  if (candidates.length === 0) {
    throw new Error(`No turn trace files found under: ${tracesRoot}`);
  }

  for (const candidate of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(candidate.filePath, "utf8"));
      const meta = data?.meta || {};
      if (opts.provider && meta.providerId !== opts.provider) continue;
      if (opts.trace) {
        const traceId = String(meta.turnTraceId || "");
        if (traceId === opts.trace || traceId.startsWith(opts.trace)) {
          return candidate.filePath;
        }
        continue;
      }
      if (opts.latest) {
        return candidate.filePath;
      }
    } catch {
      // Ignore malformed trace files
    }
  }

  throw new Error(
    opts.trace
      ? `No turn trace found matching traceId=${opts.trace}`
      : `No turn trace found${opts.provider ? ` for provider=${opts.provider}` : ""}`,
  );
}

function matchesConversationId(meta, needle) {
  const candidates = [meta?.activeConversationId, meta?.existingConversationId]
    .filter((v) => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  return candidates.some((id) => id === needle || id.startsWith(needle));
}

function resolveConversationTraceFiles(opts) {
  const tracesRoot = path.join(opts.dir, "diagnostics", "turn-traces");
  const candidates = listTurnTraceFiles(tracesRoot);
  if (candidates.length === 0) {
    throw new Error(`No turn trace files found under: ${tracesRoot}`);
  }

  const matched = [];
  for (const candidate of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(candidate.filePath, "utf8"));
      const meta = data?.meta || {};
      if (opts.provider && meta.providerId !== opts.provider) continue;
      if (!matchesConversationId(meta, opts.conversation)) continue;
      const capturedMs = meta.capturedAt ? Date.parse(meta.capturedAt) : Number.NaN;
      matched.push({
        filePath: candidate.filePath,
        data,
        sortMs: Number.isFinite(capturedMs) ? capturedMs : candidate.mtimeMs,
      });
    } catch {
      // Ignore malformed trace files
    }
  }

  if (matched.length === 0) {
    throw new Error(
      `No turn traces found matching conversationId=${opts.conversation}${opts.provider ? ` for provider=${opts.provider}` : ""}`,
    );
  }

  return matched.sort((a, b) => a.sortMs - b.sortMs);
}

function summarizeAttempts(attempts) {
  if (!Array.isArray(attempts)) return [];
  return attempts.map((item, idx) => ({
    index: idx,
    attempt: item.attempt ?? idx + 1,
    isRetry: Boolean(item.isRetry),
    promptLength: item.promptLength ?? (typeof item.prompt === "string" ? item.prompt.length : 0),
    durationMs: item.durationMs,
    rawWebResponse: item.rawWebResponse,
    sanitizedWebResponse: item.sanitizedWebResponse,
    parsedProtocolResult: item.parsedProtocolResult,
  }));
}

function buildTraceSummary(targetFile, data) {
  const attempts = Array.isArray(data.cookedPromptsByAttempt)
    ? data.cookedPromptsByAttempt
    : [];
  const rawReq = data.rawCodexRequest && typeof data.rawCodexRequest === "object"
    ? data.rawCodexRequest
    : {};
  const meta = data.meta && typeof data.meta === "object" ? data.meta : {};
  const reasoningVal =
    rawReq.reasoning && typeof rawReq.reasoning === "object"
      ? rawReq.reasoning.effort
      : rawReq.reasoning;
  const requestMeta = {
    endpoint: meta.endpoint ?? undefined,
    operation: meta.operation ?? undefined,
    reasoning: typeof reasoningVal === "string" ? reasoningVal : undefined,
    stream: typeof rawReq.stream === "boolean" ? rawReq.stream : undefined,
    launcherReused: typeof meta.launcherReused === "boolean" ? meta.launcherReused : undefined,
  };

  return {
    filePath: targetFile,
    meta,
    requestMeta,
    normalizedSummary: data.normalizedSummary || {},
    attempts: summarizeAttempts(attempts),
  };
}

function printTraceSummary(summary) {
  const m = summary.meta;
  const r = summary.requestMeta;
  const n = summary.normalizedSummary;
  console.log(`TraceFile:   ${summary.filePath}`);
  console.log(`CapturedAt:  ${m.capturedAt || "-"} | Status: ${m.finalStatus || "-"} | Duration: ${m.durationMs ?? "-"}ms`);
  console.log(`Provider:    ${m.providerId || "-"} (${m.modelId || "-"})${m.profileId ? ` | Profile: ${m.profileId}` : ""}`);
  console.log(`TraceId:     ${m.turnTraceId || "-"} | ConvId: ${m.activeConversationId || m.existingConversationId || "-"}`);
  console.log(`Request:     endpoint=${r.endpoint || "-"} | operation=${r.operation || "-"} | reasoning=${r.reasoning || "-"} | stream=${r.stream ?? "-"} | reused=${r.launcherReused ?? "-"}`);
  console.log(`Scenario:    ${n.scenario || "-"} | Tools: ${n.toolsCount ?? 0} | History: ${n.priorHistoryCount ?? 0} | ToolResults: ${n.trailingToolResultsCount ?? 0}`);
  if (n.metrics) {
    console.log(`Metrics:     ${JSON.stringify(n.metrics)}`);
  }
  if (m.error) {
    console.log(`--- Error ---\n${m.error}`);
  }
  console.log(`\nAttempts (${summary.attempts.length}):`);
  for (const att of summary.attempts) {
    const kind = att.parsedProtocolResult?.kind || "-";
    const code = att.parsedProtocolResult?.code ? `:${att.parsedProtocolResult.code}` : "";
    console.log(`  [Attempt ${att.attempt}] retry=${att.isRetry} promptLen=${att.promptLength} durationMs=${att.durationMs ?? "-"} parsed=${kind}${code}`);
    if (att.rawWebResponse !== undefined) {
      console.log(`    rawWebResponse: ${JSON.stringify(att.rawWebResponse)}`);
    }
    if (att.sanitizedWebResponse !== undefined && att.sanitizedWebResponse !== att.rawWebResponse) {
      console.log(`    sanitizedWebResponse: ${JSON.stringify(att.sanitizedWebResponse)}`);
    }
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.conversation) {
    const entries = resolveConversationTraceFiles(opts);
    const summaries = entries.map((e) => buildTraceSummary(e.filePath, e.data));
    if (opts.json) {
      console.log(JSON.stringify(summaries, null, 2));
      return;
    }
    console.log(`Conversation: ${opts.conversation} | Matched turns: ${summaries.length}`);
    summaries.forEach((summary, idx) => {
      console.log(`\n================ Turn ${idx + 1}/${summaries.length} ================`);
      printTraceSummary(summary);
    });
    return;
  }

  const targetFile = resolveTraceFile(opts);
  const data = JSON.parse(fs.readFileSync(targetFile, "utf8"));
  const attempts = Array.isArray(data.cookedPromptsByAttempt)
    ? data.cookedPromptsByAttempt
    : [];

  if (opts.showPrompt !== undefined && Number.isFinite(opts.showPrompt)) {
    const match =
      attempts.find((a) => a.attempt === opts.showPrompt) ||
      attempts[opts.showPrompt];
    if (!match) {
      console.error(`Attempt ${opts.showPrompt} not found (total attempts: ${attempts.length})`);
      process.exit(1);
    }
    console.log(match.prompt || "");
    return;
  }

  const summary = buildTraceSummary(targetFile, data);
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  printTraceSummary(summary);
}

main();
