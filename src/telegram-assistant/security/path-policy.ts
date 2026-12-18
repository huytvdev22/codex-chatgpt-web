import fs from "node:fs";
import path from "node:path";
import { expandHome, type AssistantPaths } from "../config/paths.js";

export type PathTier = "workspace" | "allowed_root" | "denied";

export interface PathCheckResult {
  allowed: boolean;
  tier: PathTier;
  resolvedPath: string;
  reason?: string;
}

const HARD_DENY_SEGMENT_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /secret/i,
  /credential/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
];

function isSubPathOrEqual(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Giải quyết realpath an toàn kể cả khi tệp đích chưa tồn tại
 * (resolve thư mục cha gần nhất còn tồn tại rồi ghép phần đuôi).
 */
export function resolveSafeRealPath(rawTarget: string, homeDir: string): string {
  const expanded = expandHome(rawTarget, homeDir);
  if (!expanded) return "";

  const abs = path.resolve(expanded);
  const missingTail: string[] = [];
  let cursor = abs;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingTail.length > 0
        ? path.join(real, ...missingTail.reverse())
        : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export class PathPolicy {
  private readonly paths: AssistantPaths;
  private readonly denyRoots: string[];
  private allowedRootsProvider: () => string[];

  constructor(paths: AssistantPaths, allowedRootsProvider: () => string[]) {
    this.paths = paths;
    this.allowedRootsProvider = allowedRootsProvider;
    this.denyRoots = [
      path.join(paths.homeDir, ".ssh"),
      path.join(paths.homeDir, ".gnupg"),
      path.join(paths.homeDir, ".aws"),
      path.join(paths.homeDir, ".kube"),
      path.join(paths.homeDir, ".codex"),
      path.join(paths.homeDir, ".codex-m365-copilot"),
      paths.dataDir,
      path.join(paths.homeDir, "Library", "Keychains"),
      path.join(paths.homeDir, "Library", "Application Support", "Google", "Chrome"),
    ].map((p) => resolveSafeRealPath(p, paths.homeDir));
  }

  getHardDenylistSummary(): string[] {
    return [
      "~/.ssh",
      "~/.gnupg",
      "~/.aws",
      "~/.kube",
      "~/.codex",
      "~/.codex-assistant",
      "~/.codex-m365-copilot",
      "~/Library/Keychains",
      ".env*, *.pem, *.key, *.p12, *.pfx, id_rsa*, *secret*, *credential*",
    ];
  }

  private matchesHardDeny(resolvedPath: string): string | null {
    for (const deniedRoot of this.denyRoots) {
      if (deniedRoot && isSubPathOrEqual(resolvedPath, deniedRoot)) {
        return `Đường dẫn nằm trong vùng cấm cứng (${deniedRoot}).`;
      }
    }

    const segments = resolvedPath.split(path.sep).filter(Boolean);
    for (const seg of segments) {
      for (const pattern of HARD_DENY_SEGMENT_PATTERNS) {
        if (pattern.test(seg)) {
          return `Tên tệp/thư mục "${seg}" thuộc Hard Denylist nhạy cảm.`;
        }
      }
    }

    return null;
  }

  checkPath(rawTarget: string): PathCheckResult {
    const resolvedPath = resolveSafeRealPath(rawTarget, this.paths.homeDir);
    if (!resolvedPath) {
      return {
        allowed: false,
        tier: "denied",
        resolvedPath: "",
        reason: "Đường dẫn trống hoặc không hợp lệ.",
      };
    }

    const denyReason = this.matchesHardDeny(resolvedPath);
    if (denyReason) {
      return {
        allowed: false,
        tier: "denied",
        resolvedPath,
        reason: denyReason,
      };
    }

    const workspaceReal = resolveSafeRealPath(this.paths.workspaceDir, this.paths.homeDir);
    if (isSubPathOrEqual(resolvedPath, workspaceReal)) {
      return {
        allowed: true,
        tier: "workspace",
        resolvedPath,
      };
    }

    const allowedRoots = this.allowedRootsProvider()
      .map((r) => resolveSafeRealPath(r, this.paths.homeDir))
      .filter(Boolean);

    for (const root of allowedRoots) {
      if (isSubPathOrEqual(resolvedPath, root)) {
        return {
          allowed: true,
          tier: "allowed_root",
          resolvedPath,
        };
      }
    }

    return {
      allowed: false,
      tier: "denied",
      resolvedPath,
      reason: "Đường dẫn nằm ngoài ~/CodexAssistant và danh sách Allowed Roots.",
    };
  }

  checkTelegramSend(rawTarget: string, { maxBytes = 49 * 1024 * 1024 } = {}): PathCheckResult {
    const base = this.checkPath(rawTarget);
    if (!base.allowed) return base;

    try {
      const stat = fs.statSync(base.resolvedPath);
      if (!stat.isFile()) {
        return {
          allowed: false,
          tier: "denied",
          resolvedPath: base.resolvedPath,
          reason: "Đích không phải tệp tin hợp lệ.",
        };
      }
      if (stat.size > maxBytes) {
        return {
          allowed: false,
          tier: "denied",
          resolvedPath: base.resolvedPath,
          reason: `Kích thước tệp (${Math.round(stat.size / (1024 * 1024))}MB) vượt giới hạn Telegram (~49MB).`,
        };
      }
      return base;
    } catch {
      return {
        allowed: false,
        tier: "denied",
        resolvedPath: base.resolvedPath,
        reason: "Không tìm thấy tệp hoặc không có quyền đọc.",
      };
    }
  }

  /**
   * Kiểm tra tệp trước khi gửi từ Codex Desktop/CLI qua MCP `codex_telegram`.
   * Vẫn chặn cứng Hard Denylist, nhưng cho phép tệp thuộc repo bất kỳ hoặc `/tmp`
   * thay vì ép buộc nằm trong `~/CodexAssistant`.
   */
  checkCodexTelegramSend(rawTarget: string, { maxBytes = 49 * 1024 * 1024 } = {}): PathCheckResult {
    const resolvedPath = resolveSafeRealPath(rawTarget, this.paths.homeDir);
    if (!resolvedPath) {
      return {
        allowed: false,
        tier: "denied",
        resolvedPath: "",
        reason: "Đường dẫn trống hoặc không hợp lệ.",
      };
    }

    const denyReason = this.matchesHardDeny(resolvedPath);
    if (denyReason) {
      return {
        allowed: false,
        tier: "denied",
        resolvedPath,
        reason: denyReason,
      };
    }

    try {
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) {
        return {
          allowed: false,
          tier: "denied",
          resolvedPath,
          reason: "Đích không phải tệp tin hợp lệ.",
        };
      }
      if (stat.size > maxBytes) {
        return {
          allowed: false,
          tier: "denied",
          resolvedPath,
          reason: `Kích thước tệp (${Math.round(stat.size / (1024 * 1024))}MB) vượt giới hạn Telegram (~49MB).`,
        };
      }
      return {
        allowed: true,
        tier: "allowed_root",
        resolvedPath,
      };
    } catch {
      return {
        allowed: false,
        tier: "denied",
        resolvedPath,
        reason: "Không tìm thấy tệp hoặc không có quyền đọc.",
      };
    }
  }
}
