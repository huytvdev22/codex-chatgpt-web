import path from "node:path";
import type { v2 } from "./protocol/index.js";

export type TurnActivityKind =
  | "read"
  | "listFiles"
  | "search"
  | "command"
  | "fileChange"
  | "mcp"
  | "webSearch";

export type TurnActivityStatus = "running" | "completed" | "failed" | "declined";

export interface TurnActivityItem {
  id: string;
  kind: TurnActivityKind;
  status: TurnActivityStatus;
  label: string;
  rawCommand?: string;
  exitCode?: number | null;
  durationMs?: number | null;
  errorOutput?: string;
  detail?: string;
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(bot)?\d{6,12}:[A-Za-z0-9_-]{20,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
];

export function truncateActivityText(text: string, maxChars: number): string {
  const clean = String(text || "").trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 3)}...`;
}

export function sanitizeActivityText(text: string, workspaceDir?: string): string {
  let out = String(text || "");
  if (workspaceDir) {
    const cleanRoot = path.resolve(workspaceDir);
    out = out.split(`${cleanRoot}${path.sep}`).join("");
    out = out.split(`${cleanRoot}/`).join("");
    out = out.split(cleanRoot).join(".");
  }
  const homeDir = process.env.HOME || process.env.USERPROFILE;
  if (homeDir) {
    const cleanHome = path.resolve(homeDir);
    out = out.split(`${cleanHome}${path.sep}`).join("~/");
    out = out.split(`${cleanHome}/`).join("~/");
    out = out.split(cleanHome).join("~");
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix) => (prefix ? `${prefix}***` : "***"));
  }
  return out;
}

export function compactActivityPath(targetPath: string, workspaceDir?: string): string {
  const clean = String(targetPath || "").trim();
  if (!clean) return ".";
  if (workspaceDir) {
    const resolvedRoot = path.resolve(workspaceDir);
    const resolvedTarget = path.isAbsolute(clean)
      ? path.resolve(clean)
      : path.resolve(resolvedRoot, clean);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel === "") return ".";
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replaceAll("\\", "/");
    }
  }
  return sanitizeActivityText(clean, workspaceDir);
}

export function unwrapShellCommand(command: string): string {
  let clean = String(command || "").trim();
  const wrapperMatch = clean.match(
    /^(?:\/bin\/(?:ba|z)?sh|bash|zsh|sh)\s+(?:-[a-zA-Z]*c)\s+([\s\S]+)$/,
  );
  if (wrapperMatch) {
    clean = wrapperMatch[1].trim();
    if (
      (clean.startsWith("'") && clean.endsWith("'")) ||
      (clean.startsWith('"') && clean.endsWith('"'))
    ) {
      clean = clean.slice(1, -1).trim();
    }
  }
  return clean.replace(/\s+/g, " ");
}

export function formatDurationShort(ms: number): string {
  const safeMs = Math.max(0, Number(ms) || 0);
  if (safeMs < 1000) {
    return `${(safeMs / 1000).toFixed(1)}s`;
  }
  if (safeMs < 60_000) {
    return `${(safeMs / 1000).toFixed(1)}s`;
  }
  const totalSec = Math.round(safeMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function buildCommandActivityDescriptor(
  params: {
    command?: string;
    commandActions?: v2.CommandAction[];
  },
  workspaceDir?: string,
): { kind: TurnActivityKind; label: string; rawCommand: string } {
  const rawUnwrapped = sanitizeActivityText(
    unwrapShellCommand(params.command || ""),
    workspaceDir,
  );
  const rawCommand = truncateActivityText(rawUnwrapped, 300);
  const actions = Array.isArray(params.commandActions) ? params.commandActions : [];

  if (actions.length > 0) {
    const reads = actions.filter(
      (a): a is Extract<v2.CommandAction, { type: "read" }> => a.type === "read",
    );
    if (reads.length === actions.length) {
      const names = Array.from(
        new Set(reads.map((a) => compactActivityPath(a.path || a.name, workspaceDir))),
      );
      const preview = names.slice(0, 2).join(", ");
      const extra = names.length > 2 ? ` (+${names.length - 2})` : "";
      return {
        kind: "read",
        label: `📖 Đọc ${truncateActivityText(preview, 52)}${extra}`,
        rawCommand,
      };
    }

    const first = actions[0];
    if (first.type === "read") {
      return {
        kind: "read",
        label: `📖 Đọc ${truncateActivityText(compactActivityPath(first.path || first.name, workspaceDir), 56)}`,
        rawCommand,
      };
    }
    if (first.type === "listFiles") {
      const dir = first.path ? compactActivityPath(first.path, workspaceDir) : ".";
      return {
        kind: "listFiles",
        label: `📂 Liệt kê ${truncateActivityText(dir, 52)}`,
        rawCommand,
      };
    }
    if (first.type === "search") {
      const q = first.query ? truncateActivityText(sanitizeActivityText(first.query, workspaceDir), 30) : "";
      const dir = first.path ? compactActivityPath(first.path, workspaceDir) : "";
      const parts = [q ? `"${q}"` : "", dir ? `trong ${truncateActivityText(dir, 24)}` : ""].filter(Boolean);
      return {
        kind: "search",
        label: `🔎 Tìm ${parts.join(" ") || "tệp"}`,
        rawCommand,
      };
    }
  }

  return {
    kind: "command",
    label: `⚡ ${truncateActivityText(rawUnwrapped || "Chạy lệnh", 58)}`,
    rawCommand,
  };
}

export function buildFileChangeActivityDescriptor(
  changes: Array<{ path?: string }> | undefined,
  workspaceDir?: string,
): { label: string; detail: string } {
  const paths = Array.from(
    new Set(
      (changes ?? [])
        .map((c) => compactActivityPath(String(c?.path || ""), workspaceDir))
        .filter((p) => p && p !== "."),
    ),
  );
  if (paths.length === 0) {
    return { label: "✏️ Chỉnh sửa tệp", detail: "" };
  }
  const preview = paths.slice(0, 2).join(", ");
  const extra = paths.length > 2 ? ` (+${paths.length - 2})` : "";
  return {
    label: `✏️ Sửa ${truncateActivityText(preview, 52)}${extra}`,
    detail: paths.join(", "),
  };
}

export function trimErrorOutputTail(output: string | null | undefined, workspaceDir?: string): string {
  const clean = sanitizeActivityText(String(output || "").trim(), workspaceDir);
  if (!clean) return "";
  const maxChars = 2400;
  if (clean.length <= maxChars) return clean;
  return `...\n${clean.slice(-(maxChars - 4))}`;
}
