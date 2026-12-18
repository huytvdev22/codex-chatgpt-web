const UNAMBIGUOUS_LOCAL_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "cjs",
  "mjs",
  "json",
  "jsonc",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "yml",
  "yaml",
  "toml",
  "lock",
  "txt",
  "env",
  "xml",
  "sql",
  "prisma",
  "graphql",
  "gql",
  "vue",
  "svelte",
  "java",
  "kt",
  "kts",
  "swift",
  "cs",
  "cpp",
  "cc",
  "cxx",
  "hpp",
  "h",
  "c",
  "rb",
  "php",
  "lua",
  "dart",
  "zig",
  "conf",
  "ini",
  "cfg",
  "properties",
  "gradle",
  "csv",
  "tsv",
  "log",
]);

const WEB_PROVIDER_HOSTS = new Set([
  "chatgpt.com",
  "chat.openai.com",
  "claude.ai",
  "gemini.google.com",
  "aistudio.google.com",
  "m365.cloud.microsoft",
  "copilot.cloud.microsoft",
  "copilot.microsoft.com",
  "duck.ai",
  "duckduckgo.com",
]);

const PROVIDER_APP_ROUTE_PREFIX_REGEX =
  /^(?:c|g|app|prompts|chats|chat|share|auth|u|api|backend-api|cdn-cgi|assets|_next|static)\//i;
const PROVIDER_SEARCH_ROUTE_REGEX = /^search(?:\/|$)/i;
const TRAILING_LOCATION_REGEX = /(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
const HTTP_URL_PARTS_REGEX = /^https?:\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i;

function getBasenameFinalExtension(pathWithoutLocation: string): string {
  const separator = Math.max(
    pathWithoutLocation.lastIndexOf("/"),
    pathWithoutLocation.lastIndexOf("\\"),
  );
  const basename = separator >= 0 ? pathWithoutLocation.slice(separator + 1) : pathWithoutLocation;
  if (!basename || basename === "." || basename === "..") return "";
  if (!/\.[a-z\d][a-z\d._-]*$/i.test(basename)) return "";

  const lastDot = basename.lastIndexOf(".");
  if (lastDot <= 0 || lastDot >= basename.length - 1) return "";
  const finalExt = basename.slice(lastDot + 1);
  if (!/^[a-z\d_-]+$/i.test(finalExt) || !/[a-z]/i.test(finalExt)) {
    return "";
  }
  return finalExt.toLowerCase();
}

function hasLikelyLocalFileExtension(pathCandidate: string): boolean {
  const withoutLocation = pathCandidate.replace(TRAILING_LOCATION_REGEX, "");
  return getBasenameFinalExtension(withoutLocation) !== "";
}

function isUnambiguousFileExtension(pathCandidate: string): boolean {
  const withoutLocation = pathCandidate.replace(TRAILING_LOCATION_REGEX, "");
  const ext = getBasenameFinalExtension(withoutLocation);
  return ext !== "" && UNAMBIGUOUS_LOCAL_FILE_EXTENSIONS.has(ext);
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function labelMentionsExactFilename(label: string, filename: string): boolean {
  const escaped = escapeRegexLiteral(filename);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_.])${escaped}(?![\\p{L}\\p{N}_.])`, "iu");
  return pattern.test(label);
}

/**
 * Kiểm tra chuỗi inline code có phải là đường dẫn file cục bộ hợp lệ hay không
 * (hỗ trợ cả `:line[:col]` và `#Lline[-Lend]`, loại bỏ model slug có đuôi thuần số như `claude/haiku-5.5`).
 */
export function isLikelyInlineFilePath(candidate: string): boolean {
  if (!candidate || candidate !== candidate.trim()) return false;
  if (/[\s`<>()[\]]/.test(candidate)) return false;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(candidate)) return false;

  const withoutLocation = candidate.replace(TRAILING_LOCATION_REGEX, "");
  const separator = Math.max(
    withoutLocation.lastIndexOf("/"),
    withoutLocation.lastIndexOf("\\"),
  );
  if (separator < 0) return false;

  return getBasenameFinalExtension(withoutLocation) !== "";
}

/**
 * Escape các ký tự đặc biệt (`\`, `_`, `*`) khi dùng đường dẫn làm nhãn link Markdown
 * để trình render CommonMark/GFM không biến `_foo_` thành chữ nghiêng.
 */
export function escapeMarkdownFileLinkLabel(path: string): string {
  return path.replace(/([\\_*])/g, "\\$1");
}

interface ParsedInlineMarkdownLink {
  start: number;
  end: number;
  label: string;
  dest: string;
  hadAngles: boolean;
  suffixAfterDest: string;
}

function findClosingInlineCode(line: string, openIndex: number): { end: number; ticks: number } {
  let ticks = 0;
  while (line[openIndex + ticks] === "`") {
    ticks += 1;
  }
  let cursor = openIndex + ticks;
  while (cursor < line.length) {
    if (line[cursor] !== "`") {
      cursor += 1;
      continue;
    }
    let run = 0;
    while (line[cursor + run] === "`") {
      run += 1;
    }
    if (run === ticks) {
      return { end: cursor + run, ticks };
    }
    cursor += run;
  }
  return { end: -1, ticks };
}

function tryParseInlineMarkdownLink(line: string, startIndex: number): ParsedInlineMarkdownLink | null {
  if (line[startIndex] !== "[") return null;
  if (startIndex > 0 && line[startIndex - 1] === "\\") return null;

  let cursor = startIndex + 1;
  let bracketDepth = 1;
  while (cursor < line.length && bracketDepth > 0) {
    const ch = line[cursor];
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "`") {
      const { end } = findClosingInlineCode(line, cursor);
      if (end > cursor) {
        cursor = end;
        continue;
      }
      cursor += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) break;
    }
    cursor += 1;
  }

  if (bracketDepth !== 0 || line[cursor] !== "]" || line[cursor + 1] !== "(") {
    return null;
  }

  const label = line.slice(startIndex + 1, cursor);
  let destCursor = cursor + 2;
  while (destCursor < line.length && (line[destCursor] === " " || line[destCursor] === "\t")) {
    destCursor += 1;
  }
  if (destCursor >= line.length) return null;

  let hadAngles = false;
  let dest = "";
  let afterDestCursor = destCursor;

  if (line[destCursor] === "<") {
    hadAngles = true;
    const closeAngle = line.indexOf(">", destCursor + 1);
    if (closeAngle < 0) return null;
    dest = line.slice(destCursor + 1, closeAngle);
    afterDestCursor = closeAngle + 1;
  } else {
    let parenDepth = 0;
    let i = destCursor;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t") {
        break;
      }
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      i += 1;
    }
    dest = line.slice(destCursor, i);
    afterDestCursor = i;
  }

  if (!dest) return null;

  // Tìm dấu `)` đóng của link (cho phép kèm optional title sau khoảng trắng)
  let closeParen = afterDestCursor;
  if (line[closeParen] !== ")") {
    let inQuote: string | null = null;
    while (closeParen < line.length) {
      const ch = line[closeParen];
      if (ch === "\\" && inQuote) {
        closeParen += 2;
        continue;
      }
      if ((ch === '"' || ch === "'") && (!inQuote || inQuote === ch)) {
        inQuote = inQuote ? null : ch;
        closeParen += 1;
        continue;
      }
      if (!inQuote && ch === ")") {
        break;
      }
      closeParen += 1;
    }
  }

  if (line[closeParen] !== ")") return null;

  return {
    start: startIndex,
    end: closeParen + 1,
    label,
    dest,
    hadAngles,
    suffixAfterDest: line.slice(afterDestCursor, closeParen),
  };
}

function restoreMangledFileDestination(dest: string, label: string): string | null {
  const match = HTTP_URL_PARTS_REGEX.exec(dest.trim());
  if (!match) return null;

  const rawHost = match[1]!;
  const rawPath = match[2] ?? "";
  const rawQuery = match[3] ?? "";
  const rawHash = match[4] ?? "";
  const hostLower = rawHost.toLowerCase();

  // Case 1: ChatGPT Web viết lại link tương đối thành https://<dir-or-file>?utm_source=chatgpt.com
  const isChatGptRewrite =
    rawQuery.length > 1 &&
    new URLSearchParams(rawQuery.slice(1)).get("utm_source") === "chatgpt.com";
  if (isChatGptRewrite) {
    // Subcase 1a: đường dẫn có thư mục, thư mục đầu tiên bị biến thành host (không có dấu chấm)
    if (!rawHost.includes(".") && hostLower !== "localhost" && rawPath.length > 1) {
      const combinedPath = `${rawHost}${rawPath}`;
      if (hasLikelyLocalFileExtension(combinedPath)) {
        return `${combinedPath}${rawHash}`;
      }
    }

    // Subcase 1b: file ở thư mục gốc bị biến thành host (vd: package.json, index.html, README.md)
    if ((!rawPath || rawPath === "/") && hasLikelyLocalFileExtension(rawHost)) {
      if (
        isUnambiguousFileExtension(rawHost) ||
        labelMentionsExactFilename(label, rawHost)
      ) {
        return `${rawHost}${rawHash}`;
      }
    }
  }

  // Case 2: Provider Web origin bị DOM hoặc renderer ghép nhầm vào trước đường dẫn file cục bộ
  if (WEB_PROVIDER_HOSTS.has(hostLower) && rawPath.length > 1) {
    const strippedPath = rawPath.replace(/^\/+/, "");
    if (
      strippedPath &&
      !PROVIDER_APP_ROUTE_PREFIX_REGEX.test(strippedPath) &&
      !PROVIDER_SEARCH_ROUTE_REGEX.test(strippedPath) &&
      hasLikelyLocalFileExtension(strippedPath)
    ) {
      const hasDirectory = strippedPath.includes("/");
      if (
        hasDirectory ||
        isUnambiguousFileExtension(strippedPath) ||
        labelMentionsExactFilename(label, strippedPath)
      ) {
        return `${strippedPath}${rawHash}`;
      }
    }
  }

  return null;
}

function mapMarkdownLinesOutsideFences(
  markdown: string,
  mapLine: (line: string) => string,
): string {
  if (!markdown) return markdown;
  let openFence: { marker: "`" | "~"; length: number } | null = null;
  return markdown
    .split("\n")
    .map((line) => {
      if (openFence) {
        const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (
          closeMatch &&
          closeMatch[1]![0] === openFence.marker &&
          closeMatch[1]!.length >= openFence.length
        ) {
          openFence = null;
        }
        return line;
      }

      const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const info = openMatch[2] ?? "";
        if (marker[0] !== "`" || !info.includes("`")) {
          openFence = { marker: marker[0] as "`" | "~", length: marker.length };
          return line;
        }
      }

      return mapLine(line);
    })
    .join("\n");
}

function sanitizeLineFileLinks(line: string): string {
  let result = "";
  let index = 0;

  while (index < line.length) {
    const ch = line[index];
    if (ch === "`") {
      const { end } = findClosingInlineCode(line, index);
      if (end > index) {
        result += line.slice(index, end);
        index = end;
        continue;
      }
    }

    if (ch === "[") {
      const isImage = index > 0 && line[index - 1] === "!";
      const parsed = tryParseInlineMarkdownLink(line, index);
      if (parsed && !isImage) {
        const restored = restoreMangledFileDestination(parsed.dest, parsed.label);
        if (restored) {
          const formattedDest =
            parsed.hadAngles || /[\s()]/.test(restored) ? `<${restored}>` : restored;
          result += `[${parsed.label}](${formattedDest}${parsed.suffixAfterDest})`;
        } else {
          result += line.slice(parsed.start, parsed.end);
        }
        index = parsed.end;
        continue;
      }
    }

    result += ch;
    index += 1;
  }

  return result;
}

/**
 * Khôi phục các Markdown file link tương đối bị ChatGPT Web (`?utm_source=chatgpt.com`)
 * hoặc DOM sanitizer của các Web AI gắn prefix `https://...` / origin provider.
 * Bỏ qua hoàn toàn nội dung trong fenced code block và inline code.
 */
export function sanitizeWebMangledFileLinks(markdown: string): string {
  return mapMarkdownLinesOutsideFences(markdown, sanitizeLineFileLinks);
}

function linkLineInlineFilePaths(line: string): string {
  if (/^[ \t]*\|/.test(line)) {
    return line;
  }

  let result = "";
  let index = 0;

  while (index < line.length) {
    const ch = line[index];
    if (ch === "[") {
      const parsed = tryParseInlineMarkdownLink(line, index);
      if (parsed) {
        result += line.slice(parsed.start, parsed.end);
        index = parsed.end;
        continue;
      }
    }

    if (ch === "`") {
      const { end, ticks } = findClosingInlineCode(line, index);
      if (end > index) {
        const inner = line.slice(index + ticks, end - ticks);
        if (ticks === 1 && isLikelyInlineFilePath(inner)) {
          const target = inner.replaceAll("\\", "/");
          result += `[${escapeMarkdownFileLinkLabel(inner)}](<${target}>)`;
        } else {
          result += line.slice(index, end);
        }
        index = end;
        continue;
      }
    }

    result += ch;
    index += 1;
  }

  return result;
}

/**
 * Chuyển các inline code đường dẫn file hợp lệ (vd `` `src/app.ts:25` ``, `` `src/app.ts#L25` ``)
 * thành Markdown link chuẩn để IDE có thể click mở trực tiếp trên cả đường `clipboard` lẫn `dom`.
 */
export function linkMarkdownInlineFilePaths(markdown: string): string {
  return mapMarkdownLinesOutsideFences(markdown, linkLineInlineFilePaths);
}

/**
 * Chuẩn hóa toàn diện tham chiếu file trong Final Answer Markdown:
 * 1) Khôi phục link bị Web AI/ChatGPT viết lại thành URL web hỏng.
 * 2) Chuyển inline code đường dẫn file thành Markdown link chuẩn.
 */
export function normalizeFinalAnswerFileLinks(markdown: string): string {
  if (!markdown) return markdown;
  return linkMarkdownInlineFilePaths(sanitizeWebMangledFileLinks(markdown));
}
