import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CodexBinaryInspection {
  found: boolean;
  path: string | null;
  version: string | null;
  source: "configured" | "path" | "discovered" | "missing";
  error?: string;
}

function isExecutableFile(candidate: string, platform = process.platform): boolean {
  if (!candidate) return false;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function compareSemverDirNames(left: string, right: string): number {
  const parse = (value: string) =>
    value
      .replace(/^v/i, "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return right.localeCompare(left);
}

function candidateNamesForPlatform(platform = process.platform): string[] {
  return platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat", "codex"] : ["codex"];
}

function listNvmBinDirs(homeDir: string): string[] {
  const nvmVersionsDir = path.join(homeDir, ".nvm", "versions", "node");
  try {
    if (!fs.existsSync(nvmVersionsDir)) return [];
    const dirs = fs
      .readdirSync(nvmVersionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareSemverDirNames);
    return dirs.map((version) => path.join(nvmVersionsDir, version, "bin"));
  } catch {
    return [];
  }
}

export class CodexBinaryResolver {
  constructor(
    private readonly options: {
      homeDir?: string;
      platform?: NodeJS.Platform;
      env?: NodeJS.ProcessEnv;
      extraSearchDirs?: string[];
    } = {},
  ) {}

  private get homeDir(): string {
    return this.options.homeDir ?? os.homedir();
  }

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  private get env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  getExtraSearchDirs(): string[] {
    if (Array.isArray(this.options.extraSearchDirs)) {
      return Array.from(new Set(this.options.extraSearchDirs.filter(Boolean)));
    }
    const dirs: string[] = [];
    if (this.platform === "darwin") {
      dirs.push(
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        path.join(this.homeDir, ".local", "bin"),
        path.join(this.homeDir, ".npm-global", "bin"),
        path.join(this.homeDir, ".volta", "bin"),
        path.join(this.homeDir, ".bun", "bin"),
        path.join(this.homeDir, ".asdf", "shims"),
        ...listNvmBinDirs(this.homeDir),
      );
    } else if (this.platform === "win32") {
      const appData = this.env.APPDATA || path.join(this.homeDir, "AppData", "Roaming");
      const localAppData = this.env.LOCALAPPDATA || path.join(this.homeDir, "AppData", "Local");
      dirs.push(
        path.join(appData, "npm"),
        path.join(localAppData, "Programs", "codex"),
        path.join(localAppData, "Volta", "bin"),
        path.join(this.homeDir, ".local", "bin"),
        path.join(this.homeDir, ".bun", "bin"),
      );
    } else {
      dirs.push(
        "/usr/local/bin",
        "/usr/bin",
        path.join(this.homeDir, ".local", "bin"),
        path.join(this.homeDir, ".npm-global", "bin"),
        path.join(this.homeDir, ".volta", "bin"),
        path.join(this.homeDir, ".bun", "bin"),
        ...listNvmBinDirs(this.homeDir),
      );
    }
    return Array.from(new Set(dirs.filter(Boolean)));
  }

  buildAugmentedPath(basePath = this.env.PATH || ""): string {
    const sep = this.platform === "win32" ? ";" : ":";
    const current = String(basePath || "")
      .split(sep)
      .map((item) => item.trim())
      .filter(Boolean);
    const merged = Array.from(new Set([...current, ...this.getExtraSearchDirs()]));
    return merged.join(sep);
  }

  resolve(configuredPath?: string): {
    path: string | null;
    source: "configured" | "path" | "discovered" | "missing";
    error?: string;
  } {
    const cleanConfigured = String(configuredPath || "").trim();
    if (cleanConfigured) {
      const expanded =
        cleanConfigured.startsWith("~/") || cleanConfigured.startsWith("~\\")
          ? path.join(this.homeDir, cleanConfigured.slice(2))
          : path.resolve(cleanConfigured);
      if (isExecutableFile(expanded, this.platform)) {
        return { path: expanded, source: "configured" };
      }
      return {
        path: null,
        source: "missing",
        error: `Configured Codex CLI binary was not found or is not executable: ${expanded}`,
      };
    }

    const names = candidateNamesForPlatform(this.platform);
    const sep = this.platform === "win32" ? ";" : ":";
    const pathDirs = String(this.env.PATH || "")
      .split(sep)
      .map((item) => item.trim())
      .filter(Boolean);

    for (const dir of pathDirs) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isExecutableFile(candidate, this.platform)) {
          return { path: candidate, source: "path" };
        }
      }
    }

    for (const dir of this.getExtraSearchDirs()) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isExecutableFile(candidate, this.platform)) {
          return { path: candidate, source: "discovered" };
        }
      }
    }

    return {
      path: null,
      source: "missing",
      error: "Codex CLI (`codex`) was not found on PATH or common install locations.",
    };
  }

  inspect(configuredPath?: string): CodexBinaryInspection {
    const resolved = this.resolve(configuredPath);
    if (!resolved.path) {
      return {
        found: false,
        path: null,
        version: null,
        source: "missing",
        ...(resolved.error ? { error: resolved.error } : {}),
      };
    }

    try {
      const stdout = execFileSync(resolved.path, ["--version"], {
        encoding: "utf8",
        timeout: 4000,
        shell: this.platform === "win32" && /\.(cmd|bat)$/i.test(resolved.path),
        env: {
          ...this.env,
          PATH: this.buildAugmentedPath(this.env.PATH),
        },
      }).trim();
      const firstLine = stdout.split(/\r?\n/)[0]?.trim() || stdout;
      return {
        found: true,
        path: resolved.path,
        version: firstLine || null,
        source: resolved.source,
      };
    } catch (error) {
      return {
        found: true,
        path: resolved.path,
        version: null,
        source: resolved.source,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
