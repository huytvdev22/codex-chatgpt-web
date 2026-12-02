import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import { skillDirectoryScanner } from "./skill-directory-scanner";
import type {
  HostSkillEntry,
  SelectedSkillEntry,
  SkillSourceKind,
  SkillsSettings,
} from "./types";

const SOURCE_ORDER: Record<SkillSourceKind, number> = {
  workspace: 0,
  custom: 1,
  user: 2,
  unknown: 3,
  system: 4,
};

const SKILL_MENTION_REGEX =
  /(?:^|[\s([{"'`,;:])\$([a-zA-Z0-9][a-zA-Z0-9._-]{0,119})(?=$|[\s.,;:!?)\]}"'`/])/g;

function resolveSkillDir(filePath: string): string {
  if (!filePath) return "";
  if (filePath.includes("\\") && !filePath.includes("/")) {
    return win32.dirname(filePath);
  }
  return posix.dirname(filePath);
}

function compactHomePrefix(dirPath: string): string {
  const home = homedir();
  if (!home || !dirPath) return dirPath;
  if (dirPath === home) return "~";
  if (dirPath.startsWith(`${home}/`) || dirPath.startsWith(`${home}\\`)) {
    return `~${dirPath.slice(home.length)}`;
  }
  return dirPath;
}

function summarizeLongSkillBody(
  body: string,
  maxChars: number,
  skillPath?: string,
  skillDir?: string,
): string {
  if (body.length <= maxChars) return body;
  const headBudget = Math.max(400, Math.floor(maxChars * 0.45));
  const head = body.slice(0, headBudget).trimEnd();
  const headings = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^#{1,4}\s+\S/.test(line))
    .slice(0, 20);
  const toc =
    headings.length > 0
      ? `\n\n[Mục lục các phần còn lại của SKILL.md]:\n${headings.map((h) => `- ${h}`).join("\n")}`
      : "";
  const readHint = skillPath
    ? `\n\n[Skill dài (${body.length} ký tự) đã rút gọn cho phù hợp giới hạn khung chat; khi cần chi tiết mục nào hãy đọc thêm file ${skillPath}${skillDir ? ` (thư mục gốc: ${skillDir})` : ""}].`
    : `\n\n[Skill dài (${body.length} ký tự) đã được rút gọn cho phù hợp giới hạn khung chat].`;
  return `${head}${toc}${readHint}`;
}

/**
 * Biên dịch danh sách Skills khả dụng (dạng siêu tối giản `name -> path`),
 * hợp nhất nguồn Codex Host + Custom Skill Directories và tự nạp nội dung `$tên-skill`.
 */
export class SkillPromptBuilder {
  public mergeSkills(
    hostSkills: readonly HostSkillEntry[] | undefined,
    directorySkills: readonly HostSkillEntry[] | undefined,
  ): HostSkillEntry[] {
    const combined: HostSkillEntry[] = [
      ...(hostSkills ?? []),
      ...(directorySkills ?? []),
    ];
    if (combined.length === 0) return [];

    const sorted = [...combined].sort((a, b) => {
      const rankDiff = SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source];
      return rankDiff !== 0 ? rankDiff : 0;
    });

    const seen = new Set<string>();
    const merged: HostSkillEntry[] = [];
    for (const skill of sorted) {
      const key = skill.name.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(skill);
    }

    return merged;
  }

  public filterHostSkills(
    skills: readonly HostSkillEntry[] | undefined,
    settings: SkillsSettings,
  ): HostSkillEntry[] {
    if (!skills || skills.length === 0) return [];
    if (!settings.enabled || !settings.autoDiscoverHostSkills) return [];

    const disabledSet = new Set(
      settings.disabledSkills.map((item) => item.trim().toLowerCase()).filter(Boolean),
    );

    const filtered = skills.filter((skill) => {
      if (skill.allowImplicitInvocation === false) {
        return false;
      }
      if (!settings.includeSystemSkills && skill.source === "system") {
        return false;
      }
      if (disabledSet.has(skill.name.trim().toLowerCase())) {
        return false;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      const rankDiff = SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source];
      return rankDiff !== 0 ? rankDiff : 0;
    });
  }

  public extractExplicitSkillMentions(userInstruction: string | undefined): string[] {
    if (!userInstruction || !userInstruction.includes("$")) return [];
    const seen = new Set<string>();
    const names: string[] = [];
    SKILL_MENTION_REGEX.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = SKILL_MENTION_REGEX.exec(userInstruction)) !== null) {
      const candidate = (match[1] ?? "").trim();
      if (!candidate) continue;
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(candidate);
    }
    return names;
  }

  public resolveExplicitSkillMentions(
    userInstruction: string | undefined,
    mergedSkills: readonly HostSkillEntry[] | undefined,
    existingSelected: readonly SelectedSkillEntry[] | undefined,
    settings: SkillsSettings,
    readContent: (absolutePath: string) => string | null = (absolutePath) =>
      skillDirectoryScanner.readSkillContent(absolutePath),
  ): SelectedSkillEntry[] {
    const base = [...(existingSelected ?? [])];
    if (!settings.enabled || !userInstruction || !mergedSkills || mergedSkills.length === 0) {
      return base;
    }

    const mentionedNames = this.extractExplicitSkillMentions(userInstruction);
    if (mentionedNames.length === 0) {
      return base;
    }

    const disabledSet = new Set(
      settings.disabledSkills.map((item) => item.trim().toLowerCase()).filter(Boolean),
    );
    const alreadySelected = new Set(
      base.map((item) => item.name.trim().toLowerCase()).filter(Boolean),
    );
    const skillByName = new Map<string, HostSkillEntry>();
    for (const skill of mergedSkills) {
      const key = skill.name.trim().toLowerCase();
      if (key && !skillByName.has(key)) {
        skillByName.set(key, skill);
      }
    }

    for (const rawName of mentionedNames) {
      const key = rawName.toLowerCase();
      if (alreadySelected.has(key) || disabledSet.has(key)) continue;
      const matched = skillByName.get(key);
      if (!matched || !matched.absolutePath) continue;

      const body = readContent(matched.absolutePath);
      if (!body) continue;

      alreadySelected.add(key);
      base.push({
        name: matched.name,
        path: matched.absolutePath,
        body,
      });
    }

    return base;
  }

  public computeAvailableSkillsDigest(
    filteredSkills: readonly HostSkillEntry[],
    settings: SkillsSettings,
  ): string {
    if (!settings.enabled || !settings.autoDiscoverHostSkills || filteredSkills.length === 0) {
      return "";
    }
    const payload = filteredSkills.map((s) => ({
      name: s.name,
      path: s.absolutePath,
    }));
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
  }

  public buildAvailableSkillsSection(
    filteredSkills: readonly HostSkillEntry[],
  ): string {
    if (filteredSkills.length === 0) return "";

    const grouped = new Map<string, string[]>();
    const standalone: string[] = [];

    for (const skill of filteredSkills) {
      const absPath = skill.absolutePath || "";
      const isWin = absPath.includes("\\") && !absPath.includes("/");
      const pathMod = isWin ? win32 : posix;
      const baseFile = pathMod.basename(absPath);
      const skillFolder = pathMod.dirname(absPath);
      const folderName = pathMod.basename(skillFolder);
      const rootDir = pathMod.dirname(skillFolder);

      if (
        /^skill\.md$/i.test(baseFile) &&
        rootDir &&
        rootDir !== "." &&
        folderName.toLowerCase() === skill.name.trim().toLowerCase()
      ) {
        const displayRoot = compactHomePrefix(rootDir);
        const list = grouped.get(displayRoot) ?? [];
        list.push(skill.name);
        grouped.set(displayRoot, list);
      } else {
        standalone.push(`- ${skill.name} -> ${absPath}`);
      }
    }

    const lines: string[] = [];
    for (const [rootDir, names] of grouped.entries()) {
      lines.push(`- ${rootDir}: ${names.join(", ")}`);
    }
    lines.push(...standalone);

    return [
      "Các hướng dẫn kỹ năng (skills) có sẵn trên máy mình (chỉ cần đọc file `<thư_mục>/<tên>/SKILL.md` khi mình nhắc `$tên-skill` hoặc yêu cầu dùng skill):",
      ...lines,
    ].join("\n");
  }

  public computeSelectedSkillsDigest(
    selectedSkills: readonly SelectedSkillEntry[] | undefined,
    settings: SkillsSettings,
  ): string {
    if (!settings.enabled || !selectedSkills || selectedSkills.length === 0) {
      return "";
    }
    const active = this.filterSelectedSkills(selectedSkills, settings);
    if (active.length === 0) return "";
    return createHash("sha256")
      .update(JSON.stringify(active))
      .digest("hex")
      .slice(0, 16);
  }

  public buildSelectedSkillsSection(
    selectedSkills: readonly SelectedSkillEntry[] | undefined,
    settings: SkillsSettings,
    options?: { maxChars?: number },
  ): string {
    if (!settings.enabled || !selectedSkills || selectedSkills.length === 0) {
      return "";
    }
    const active = this.filterSelectedSkills(selectedSkills, settings);
    if (active.length === 0) return "";

    const perSkillBudget =
      options?.maxChars && options.maxChars > 0
        ? Math.max(800, Math.floor(options.maxChars / active.length))
        : undefined;

    const blocks = active.map((skill) => {
      const skillDir = skill.path ? resolveSkillDir(skill.path) || dirname(skill.path) : "";
      const metaLines = [`- Tên skill: ${skill.name}`];
      if (skill.path) {
        metaLines.push(`- Đường dẫn SKILL.md: ${skill.path}`);
      }
      if (skillDir && skillDir !== ".") {
        metaLines.push(`- Thư mục gốc skill (cho scripts/ hoặc references/ tương đối): ${skillDir}`);
      }
      const effectiveBody = perSkillBudget
        ? summarizeLongSkillBody(skill.body, perSkillBudget, skill.path, skillDir)
        : skill.body;
      return `${metaLines.join("\n")}\n\n${effectiveBody}`;
    });

    return [
      "[Skill được người dùng kích hoạt trực tiếp cho lượt này]:",
      blocks.join("\n\n---\n\n"),
    ].join("\n\n");
  }

  private filterSelectedSkills(
    selectedSkills: readonly SelectedSkillEntry[],
    settings: SkillsSettings,
  ): SelectedSkillEntry[] {
    const disabledSet = new Set(
      settings.disabledSkills.map((item) => item.trim().toLowerCase()).filter(Boolean),
    );
    return selectedSkills.filter(
      (skill) => !disabledSet.has(skill.name.trim().toLowerCase()),
    );
  }
}

export const skillPromptBuilder = new SkillPromptBuilder();
