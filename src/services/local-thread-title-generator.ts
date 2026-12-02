/**
 * Bộ sinh tiêu đề & mô tả cục bộ cho request nền `codex_output_schema` của Codex CLI,
 * tránh mở tab trình duyệt thừa và tránh xung đột rate-limit với turn chính.
 */

export interface LocalCodexThreadTitle {
  title: string;
  description: string;
}

const DEFAULT_THREAD_TITLE: LocalCodexThreadTitle = {
  title: "New chat",
  description: "New Codex conversation",
};

const MAX_TITLE_CHARS = 36;
const MAX_DESCRIPTION_CHARS = 100;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function collectRoleTexts(input: unknown): Array<{ role?: string; text: string }> {
  if (typeof input === "string") {
    return [{ text: input }];
  }
  if (!Array.isArray(input)) {
    return [];
  }

  const results: Array<{ role?: string; text: string }> = [];
  for (const item of input) {
    const obj = asRecord(item);
    if (!obj) continue;
    const role = typeof obj.role === "string" ? obj.role : undefined;
    if (typeof obj.content === "string") {
      results.push({ role, text: obj.content });
    } else if (Array.isArray(obj.content)) {
      for (const part of obj.content) {
        const partObj = asRecord(part);
        if (partObj && typeof partObj.text === "string") {
          results.push({ role, text: partObj.text });
        }
      }
    }
  }
  return results;
}

function stripContextWrappers(rawText: string): string {
  return rawText
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ")
    .replace(/<skills_instructions>[\s\S]*?<\/skills_instructions>/gi, " ")
    .replace(/<permissions\s+instructions>[\s\S]*?<\/permissions\s+instructions>/gi, " ")
    .replace(/<tools>[\s\S]*?<\/tools>/gi, " ")
    .replace(/<\/?image[^>]*>/gi, " ")
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, " $1 ")
    .replace(/[`*_~>#]/g, " ")
    .trim();
}

function extractPromptCandidate(raw: unknown): string {
  const obj = asRecord(raw);
  const items = collectRoleTexts(obj?.input);

  const titleInstructionItem = items.find((entry) =>
    /provide a short title for a task/i.test(entry.text),
  );
  if (titleInstructionItem) {
    const markerMatch = /\bUser prompt:\s*/i.exec(titleInstructionItem.text);
    if (markerMatch) {
      const extracted = titleInstructionItem.text
        .slice(markerMatch.index + markerMatch[0].length)
        .trim();
      if (extracted) return extracted;
    }
  }

  for (let i = items.length - 1; i >= 0; i--) {
    const entry = items[i];
    if (entry.role === "developer" || entry.role === "system") continue;
    if (/provide a short title for a task/i.test(entry.text)) continue;
    const cleaned = stripContextWrappers(entry.text);
    if (cleaned) return cleaned;
  }

  return "";
}

function normalizeInlineText(text: string): string {
  return text
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.,:;!?…]+$/g, "")
    .trim();
}

function truncateAtWordBoundary(text: string, maxChars: number): string {
  const clean = normalizeInlineText(text);
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;

  const slice = clean.slice(0, maxChars).trimEnd();
  const lastSpace = slice.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(maxChars * 0.45) ? slice.slice(0, lastSpace) : slice;
  return normalizeInlineText(boundary) || clean.slice(0, maxChars).trim();
}

function capitalizeFirst(text: string): string {
  if (!text) return text;
  const first = text.slice(0, 1).toLocaleUpperCase();
  return `${first}${text.slice(1)}`;
}

/**
 * Sinh `{ title, description }` cục bộ tuân thủ `codex_output_schema`
 * từ phần `User prompt:` trong payload nền của Codex CLI.
 */
export function generateLocalCodexThreadTitle(raw: unknown): LocalCodexThreadTitle {
  const candidate = extractPromptCandidate(raw);
  const cleaned = stripContextWrappers(candidate);
  if (!cleaned) {
    return { ...DEFAULT_THREAD_TITLE };
  }

  const firstMeaningfulLine =
    cleaned
      .split(/\r?\n/)
      .map((line) => normalizeInlineText(line))
      .find(Boolean) ?? "";

  const singleLineAll = normalizeInlineText(cleaned);
  const rawTitle = truncateAtWordBoundary(firstMeaningfulLine || singleLineAll, MAX_TITLE_CHARS);
  const title = capitalizeFirst(rawTitle) || DEFAULT_THREAD_TITLE.title;
  const description =
    truncateAtWordBoundary(singleLineAll, MAX_DESCRIPTION_CHARS) ||
    title ||
    DEFAULT_THREAD_TITLE.description;

  return { title, description };
}
