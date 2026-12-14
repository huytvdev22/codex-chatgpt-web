const SENSITIVE_KEY_PATTERN = /(key|token|secret|password|passwd|auth|cookie|credential)/i;

const KNOWN_MCP_SUBTABLES = new Set(["env", "http_headers", "env_http_headers"]);

function detectLineEnding(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function isSensitiveKey(key) {
  return typeof key === "string" && SENSITIVE_KEY_PATTERN.test(key);
}

function maskSensitiveMap(record) {
  const result = {};
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return result;
  }
  for (const [key, value] of Object.entries(record)) {
    result[key] = isSensitiveKey(key) ? "••••••" : String(value ?? "");
  }
  return result;
}

function formatTomlKey(key) {
  const raw = String(key ?? "");
  if (/^[A-Za-z0-9_-]+$/.test(raw)) {
    return raw;
  }
  return JSON.stringify(raw);
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitDottedPath(rawHeaderBody) {
  const segments = [];
  let i = 0;
  const len = rawHeaderBody.length;
  while (i < len) {
    while (i < len && /\s/.test(rawHeaderBody[i])) i += 1;
    if (i >= len) break;
    const ch = rawHeaderBody[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let escaped = false;
      while (j < len) {
        const c = rawHeaderBody[j];
        if (escaped) {
          escaped = false;
          j += 1;
          continue;
        }
        if (quote === '"' && c === "\\") {
          escaped = true;
          j += 1;
          continue;
        }
        if (c === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      const token = rawHeaderBody.slice(i, j);
      if (quote === '"') {
        try {
          segments.push(String(JSON.parse(token)));
        } catch {
          segments.push(token.slice(1, -1));
        }
      } else {
        segments.push(token.slice(1, -1));
      }
      i = j;
    } else {
      let j = i;
      while (j < len && rawHeaderBody[j] !== "." && !/\s/.test(rawHeaderBody[j])) {
        j += 1;
      }
      segments.push(rawHeaderBody.slice(i, j));
      i = j;
    }
    while (i < len && /\s/.test(rawHeaderBody[i])) i += 1;
    if (i < len && rawHeaderBody[i] === ".") {
      i += 1;
    } else {
      break;
    }
  }
  return segments;
}

function parseTableHeader(line) {
  const clean = stripTomlComment(line).trim();
  if (!clean.startsWith("[") || !clean.endsWith("]")) return null;
  if (clean.startsWith("[[") && clean.endsWith("]]")) {
    return { isArrayTable: true, segments: splitDottedPath(clean.slice(2, -2).trim()) };
  }
  return { isArrayTable: false, segments: splitDottedPath(clean.slice(1, -1).trim()) };
}

function findTopLevelEquals(line) {
  let quote = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "#") return -1;
    else if (ch === "=" && bracketDepth === 0 && braceDepth === 0) return i;
  }
  return -1;
}

function delimiterBalance(raw) {
  let quote = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      while (i < raw.length && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
  }
  return { bracketDepth, braceDepth };
}

function decodeTomlKeyToken(rawKey) {
  const key = rawKey.trim();
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  if (key.startsWith('"') && key.endsWith('"')) {
    try {
      const parsed = JSON.parse(key);
      return typeof parsed === "string" ? parsed : key.slice(1, -1);
    } catch {
      return key.slice(1, -1);
    }
  }
  if (key.startsWith("'") && key.endsWith("'")) {
    return key.slice(1, -1);
  }
  return key;
}

function parseTomlValue(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;

  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }

  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }

  const numericCandidate = trimmed.replace(/_/g, "");
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(numericCandidate)) {
    const parsed = Number(numericCandidate);
    if (Number.isFinite(parsed)) return parsed;
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseTomlArray(trimmed.slice(1, -1));
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return parseTomlInlineTable(trimmed.slice(1, -1));
  }

  return trimmed;
}

function splitTopLevelItems(inner) {
  const items = [];
  let start = 0;
  let quote = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      while (i < inner.length && inner[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "," && bracketDepth === 0 && braceDepth === 0) {
      const piece = stripCommentsMultiLine(inner.slice(start, i)).trim();
      if (piece) items.push(piece);
      start = i + 1;
    }
  }
  const tail = stripCommentsMultiLine(inner.slice(start)).trim();
  if (tail) items.push(tail);
  return items;
}

function stripCommentsMultiLine(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => stripTomlComment(line))
    .join("\n");
}

function parseTomlArray(inner) {
  const parts = splitTopLevelItems(inner);
  return parts
    .map((part) => parseTomlValue(part))
    .filter((item) => item !== undefined);
}

function parseTomlInlineTable(inner) {
  const table = {};
  const parts = splitTopLevelItems(inner);
  for (const part of parts) {
    const eqIndex = findTopLevelEquals(part);
    if (eqIndex < 0) continue;
    const key = decodeTomlKeyToken(part.slice(0, eqIndex));
    const value = parseTomlValue(part.slice(eqIndex + 1));
    if (key) {
      table[key] = value;
    }
  }
  return table;
}

function scanMcpSections(lines) {
  const sections = [];
  let current = null;

  for (let i = 0; i < lines.length; i += 1) {
    const header = parseTableHeader(lines[i]);
    if (header) {
      if (current) {
        current.endLine = i;
        sections.push(current);
        current = null;
      }
      if (
        !header.isArrayTable &&
        header.segments[0] === "mcp_servers" &&
        header.segments.length >= 2 &&
        header.segments.length <= 3
      ) {
        const serverId = header.segments[1];
        const subtable = header.segments[2] || null;
        if (!subtable || KNOWN_MCP_SUBTABLES.has(subtable)) {
          current = {
            serverId,
            subtable,
            startLine: i,
            endLine: lines.length,
          };
        }
      }
    }
  }

  if (current) {
    sections.push(current);
  }
  return sections;
}

function collectSectionAssignments(lines, startLine, endLine) {
  const entries = [];
  let i = startLine + 1;
  while (i < endLine) {
    const rawLine = lines[i];
    const eqIndex = findTopLevelEquals(rawLine);
    if (eqIndex < 0) {
      i += 1;
      continue;
    }
    const key = decodeTomlKeyToken(rawLine.slice(0, eqIndex));
    const firstPart = stripTomlComment(rawLine.slice(eqIndex + 1));
    let combined = firstPart;
    let endRow = i;
    let balance = delimiterBalance(combined);
    while ((balance.bracketDepth > 0 || balance.braceDepth > 0) && endRow + 1 < endLine) {
      endRow += 1;
      combined += `\n${stripTomlComment(lines[endRow])}`;
      balance = delimiterBalance(combined);
    }
    const value = parseTomlValue(combined);
    entries.push({ key, value, startRow: i, endRow });
    i = endRow + 1;
  }
  return entries;
}

function toStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? "")).filter(Boolean);
}

function toStringRecord(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return result;
  }
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    result[k] = String(v);
  }
  return result;
}

function toOptionalPositiveNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value;
}

function normalizeServerEntry(raw) {
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  const transport = raw.transport === "http" || (url && !command) ? "http" : "stdio";

  return {
    id: String(raw.id || "").trim(),
    transport,
    enabled: raw.enabled !== false,
    command: transport === "stdio" ? command : "",
    args: transport === "stdio" ? toStringArray(raw.args) : [],
    cwd: transport === "stdio" && typeof raw.cwd === "string" ? raw.cwd.trim() : "",
    env: toStringRecord(raw.env),
    envVars: toStringArray(raw.envVars),
    url: transport === "http" ? url : "",
    bearerTokenEnvVar:
      transport === "http" && typeof raw.bearerTokenEnvVar === "string"
        ? raw.bearerTokenEnvVar.trim()
        : "",
    httpHeaders: transport === "http" ? toStringRecord(raw.httpHeaders) : {},
    envHttpHeaders: transport === "http" ? toStringRecord(raw.envHttpHeaders) : {},
    startupTimeoutSec: toOptionalPositiveNumber(raw.startupTimeoutSec),
    toolTimeoutSec: toOptionalPositiveNumber(raw.toolTimeoutSec),
    enabledTools: toStringArray(raw.enabledTools),
    disabledTools: toStringArray(raw.disabledTools),
  };
}

function parseMcpServersFromToml(content) {
  if (typeof content !== "string" || !content.trim()) {
    return [];
  }
  const lines = content.split(/\r?\n/);
  const sections = scanMcpSections(lines);
  const byId = new Map();

  const ensureRecord = (id) => {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        env: {},
        envVars: [],
        url: "",
        bearerTokenEnvVar: "",
        httpHeaders: {},
        envHttpHeaders: {},
        startupTimeoutSec: null,
        toolTimeoutSec: null,
        enabledTools: [],
        disabledTools: [],
      });
    }
    return byId.get(id);
  };

  for (const section of sections) {
    const rec = ensureRecord(section.serverId);
    const assignments = collectSectionAssignments(lines, section.startLine, section.endLine);

    if (!section.subtable) {
      for (const { key, value } of assignments) {
        switch (key) {
          case "enabled":
            if (typeof value === "boolean") rec.enabled = value;
            break;
          case "command":
            if (typeof value === "string") rec.command = value;
            break;
          case "args":
            rec.args = toStringArray(value);
            break;
          case "cwd":
            if (typeof value === "string") rec.cwd = value;
            break;
          case "env":
            rec.env = { ...rec.env, ...toStringRecord(value) };
            break;
          case "env_vars":
            rec.envVars = toStringArray(value);
            break;
          case "url":
            if (typeof value === "string") rec.url = value;
            break;
          case "bearer_token_env_var":
            if (typeof value === "string") rec.bearerTokenEnvVar = value;
            break;
          case "http_headers":
            rec.httpHeaders = { ...rec.httpHeaders, ...toStringRecord(value) };
            break;
          case "env_http_headers":
            rec.envHttpHeaders = { ...rec.envHttpHeaders, ...toStringRecord(value) };
            break;
          case "startup_timeout_sec":
            rec.startupTimeoutSec = toOptionalPositiveNumber(value);
            break;
          case "tool_timeout_sec":
            rec.toolTimeoutSec = toOptionalPositiveNumber(value);
            break;
          case "enabled_tools":
            rec.enabledTools = toStringArray(value);
            break;
          case "disabled_tools":
            rec.disabledTools = toStringArray(value);
            break;
          default:
            break;
        }
      }
    } else if (section.subtable === "env") {
      for (const { key, value } of assignments) {
        if (value !== undefined && value !== null) {
          rec.env[key] = String(value);
        }
      }
    } else if (section.subtable === "http_headers") {
      for (const { key, value } of assignments) {
        if (value !== undefined && value !== null) {
          rec.httpHeaders[key] = String(value);
        }
      }
    } else if (section.subtable === "env_http_headers") {
      for (const { key, value } of assignments) {
        if (value !== undefined && value !== null) {
          rec.envHttpHeaders[key] = String(value);
        }
      }
    }
  }

  return Array.from(byId.values()).map(normalizeServerEntry);
}

function serializeStringArray(items) {
  return `[${items.map((item) => JSON.stringify(String(item))).join(", ")}]`;
}

function serializeMcpServerBlock(rawServer, ending = "\n") {
  const server = normalizeServerEntry(rawServer);
  const key = formatTomlKey(server.id);
  const lines = [`[mcp_servers.${key}]`];

  if (server.enabled === false) {
    lines.push("enabled = false");
  }

  if (server.transport === "http") {
    lines.push(`url = ${JSON.stringify(server.url)}`);
    if (server.bearerTokenEnvVar) {
      lines.push(`bearer_token_env_var = ${JSON.stringify(server.bearerTokenEnvVar)}`);
    }
  } else {
    lines.push(`command = ${JSON.stringify(server.command)}`);
    if (server.args.length > 0) {
      lines.push(`args = ${serializeStringArray(server.args)}`);
    }
    if (server.cwd) {
      lines.push(`cwd = ${JSON.stringify(server.cwd)}`);
    }
  }

  if (server.envVars.length > 0) {
    lines.push(`env_vars = ${serializeStringArray(server.envVars)}`);
  }
  if (server.startupTimeoutSec !== null) {
    lines.push(`startup_timeout_sec = ${server.startupTimeoutSec}`);
  }
  if (server.toolTimeoutSec !== null) {
    lines.push(`tool_timeout_sec = ${server.toolTimeoutSec}`);
  }
  if (server.enabledTools.length > 0) {
    lines.push(`enabled_tools = ${serializeStringArray(server.enabledTools)}`);
  }
  if (server.disabledTools.length > 0) {
    lines.push(`disabled_tools = ${serializeStringArray(server.disabledTools)}`);
  }

  const pushSubtable = (subtableName, map) => {
    const entries = Object.entries(map).filter(([k]) => Boolean(k));
    if (entries.length === 0) return;
    lines.push("");
    lines.push(`[mcp_servers.${key}.${subtableName}]`);
    for (const [entryKey, entryVal] of entries) {
      lines.push(`${formatTomlKey(entryKey)} = ${JSON.stringify(String(entryVal))}`);
    }
  };

  pushSubtable("env", server.env);
  if (server.transport === "http") {
    pushSubtable("http_headers", server.httpHeaders);
    pushSubtable("env_http_headers", server.envHttpHeaders);
  }

  return lines.join(ending);
}

function collapseExcessBlankLines(lines) {
  const out = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line.trim() === "") {
      blankRun += 1;
      if (blankRun <= 1) out.push("");
    } else {
      blankRun = 0;
      out.push(line);
    }
  }
  while (out.length > 0 && out[0].trim() === "") out.shift();
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return out;
}

function trimTrailingBlankRange(lines, startLine, endLine) {
  let effectiveEnd = endLine;
  while (effectiveEnd > startLine + 1 && lines[effectiveEnd - 1].trim() === "") {
    effectiveEnd -= 1;
  }
  return effectiveEnd;
}

function upsertMcpServerInToml(content, rawServer) {
  const ending = detectLineEnding(content || "");
  const hadTrailingNewline = typeof content === "string" && content.endsWith("\n");
  const normalizedBlock = serializeMcpServerBlock(rawServer, ending);
  const blockLines = normalizedBlock.split(ending);

  if (typeof content !== "string" || content.trim() === "") {
    return `${normalizedBlock}${ending}`;
  }

  const lines = content.split(/\r?\n/);
  const matching = scanMcpSections(lines).filter((sec) => sec.serverId === rawServer.id);

  if (matching.length === 0) {
    const base = content.replace(/(?:\r?\n)+$/, "");
    return `${base}${ending}${ending}${normalizedBlock}${ending}`;
  }

  const first = matching[0];
  const replaceSet = new Set(matching.slice(1));
  const nextLines = [];
  let i = 0;

  while (i < lines.length) {
    if (i === first.startLine) {
      nextLines.push(...blockLines);
      const effectiveEnd = trimTrailingBlankRange(lines, first.startLine, first.endLine);
      // Preserve any single blank separator before the following unrelated section
      i = effectiveEnd;
      continue;
    }

    const secondary = Array.from(replaceSet).find((sec) => sec.startLine === i);
    if (secondary) {
      i = secondary.endLine;
      continue;
    }

    nextLines.push(lines[i]);
    i += 1;
  }

  const result = nextLines.join(ending).replace(new RegExp(`(?:${ending === "\r\n" ? "\\r\\n" : "\\n"}){3,}`, "g"), `${ending}${ending}`);
  return hadTrailingNewline || result.length > 0
    ? `${result.replace(/(?:\r?\n)+$/, "")}${ending}`
    : result;
}

function setMcpServerEnabledInToml(content, serverId, enabled) {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error(`MCP server "${serverId}" was not found in config.toml`);
  }
  const ending = detectLineEnding(content);
  const hadTrailingNewline = content.endsWith("\n");
  const lines = content.split(/\r?\n/);
  const primary = scanMcpSections(lines).find(
    (sec) => sec.serverId === serverId && !sec.subtable,
  );
  if (!primary) {
    throw new Error(`MCP server "${serverId}" was not found in config.toml`);
  }

  const assignments = collectSectionAssignments(lines, primary.startLine, primary.endLine);
  const enabledAssign = assignments.find((a) => a.key === "enabled");

  if (enabledAssign) {
    const rawLine = lines[enabledAssign.startRow];
    const hashIndex = findInlineCommentIndex(rawLine);
    const commentSuffix = hashIndex >= 0 ? ` ${rawLine.slice(hashIndex).trimStart()}` : "";
    const indent = rawLine.match(/^\s*/)?.[0] || "";
    lines[enabledAssign.startRow] = `${indent}enabled = ${enabled ? "true" : "false"}${commentSuffix}`;
  } else {
    lines.splice(primary.startLine + 1, 0, `enabled = ${enabled ? "true" : "false"}`);
  }

  const joined = lines.join(ending);
  return hadTrailingNewline && !joined.endsWith(ending) ? `${joined}${ending}` : joined;
}

function findInlineCommentIndex(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return i;
  }
  return -1;
}

function removeMcpServerFromToml(content, serverId) {
  if (typeof content !== "string" || !content.trim()) {
    return content || "";
  }
  const ending = detectLineEnding(content);
  const hadTrailingNewline = content.endsWith("\n");
  const lines = content.split(/\r?\n/);
  const matching = scanMcpSections(lines).filter((sec) => sec.serverId === serverId);
  if (matching.length === 0) {
    return content;
  }

  const removeMask = new Array(lines.length).fill(false);
  for (const sec of matching) {
    for (let i = sec.startLine; i < sec.endLine; i += 1) {
      removeMask[i] = true;
    }
  }

  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!removeMask[i]) kept.push(lines[i]);
  }

  const collapsed = collapseExcessBlankLines(kept);
  if (collapsed.length === 0) return "";
  return `${collapsed.join(ending)}${hadTrailingNewline ? ending : ""}`;
}

module.exports = {
  formatTomlKey,
  isSensitiveKey,
  maskSensitiveMap,
  parseMcpServersFromToml,
  serializeMcpServerBlock,
  upsertMcpServerInToml,
  setMcpServerEnabledInToml,
  removeMcpServerFromToml,
};
