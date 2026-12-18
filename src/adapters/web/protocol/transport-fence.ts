/**
 * Bộ helper chuẩn hóa và tách transport fence (` ``` ` / ` ```` `) dùng chung cho cả
 * `parseStrictWebResponse` (Codex) và `AssistantResponseParser` (Assistant).
 *
 * Bảo đảm đồng nhất cơ chế:
 * - Khử escape Turndown (`<tool\_call>`, `\*`) khi đọc fallback từ DOM.
 * - Tách khối transport fence ngoài cùng (3 hoặc 4 backtick kèm `<webResponse>`).
 * - Gỡ code block minh họa và inline code trước khi quét control marker.
 * - Phát hiện JSON gọi công cụ trần đứng một mình.
 */

export const RESERVED_CONTROL_MARKER_REGEX =
  /(?:<\/?\s*(?:webResponse|tool_call|custom_tool_call|thought|thinking)\b|\*{3}\s*(?:Begin|End) Patch)/i;

export const EXECUTABLE_ACTION_MARKER_REGEX =
  /(?:<\/?\s*(?:tool_call|custom_tool_call)\b|\*{3}\s*(?:Begin|End) Patch)/i;

export const TRAILING_CLOSE_NOISE_PATTERN =
  "(?:[ \\t]*[A-Za-z0-9_.-]{1,24}|[ \\t]+[^\\r\\n`<>]{1,32})?(?:[ \\t\\r\\n]*`{3,4})?[ \\t]*";

export const FULL_TRANSPORT_FENCE_REGEX = new RegExp(
  `^(\`{3,4})(?:(?:markdown|md|xml|text|txt)?[ \\t]*\\r?\\n|[ \\t]*(?=<webResponse\\b))([\\s\\S]*?)(?:\\r?\\n[ \\t]*|(?<=<\\/\\s*webResponse\\s*>[ \\t]*))\`{3,4}${TRAILING_CLOSE_NOISE_PATTERN}$`,
  "i",
);

export const TRAILING_WEBRESPONSE_FENCE_REGEX = new RegExp(
  `(?:^|(?<!\`))((\`{3,4})(?:(?:markdown|md|xml|text|txt)?[ \\t]*\\r?\\n|[ \\t]*)(?=[ \\t]*<webResponse\\b)[\\s\\S]*<\\/\\s*webResponse\\s*>[ \\t]*(?:\\r?\\n[ \\t]*)?\`{3,4}${TRAILING_CLOSE_NOISE_PATTERN})$`,
  "i",
);

const ALLOWED_BARE_TOOL_JSON_KEYS = new Set(["name", "arguments", "id", "call_id"]);

/**
 * Turndown (`webHtmlToMarkdown`) thường escape ký tự `_` và `*` thành `\_` / `\*`
 * khi AI xuất XML tool call ngoài code fence hoặc bị đọc từ DOM fallback.
 * Chuẩn hóa các thẻ điều khiển + prefix mở thẻ để Gate và Parser nhận diện chính xác.
 */
export function normalizeEscapedToolMarkers(text: string): string {
  if (!text || (!text.includes("\\_") && !text.includes("\\*"))) {
    return text;
  }
  return text
    .replace(/<(\/?)\s*tool(?:\\?_)+call\b([^>]*)>/gi, "<$1tool_call$2>")
    .replace(
      /<(\/?)\s*custom(?:\\?_)+tool(?:\\?_)+call\b([^>]*)>/gi,
      (_, slash: string, attrs: string) => {
        const cleanAttrs = attrs.replace(/\\_/g, "_");
        return `<${slash}custom_tool_call${cleanAttrs}>`;
      },
    )
    .replace(/<(\/?)\s*tool(?:\\?_)+(?:c(?:a(?:l(?:l)?)?)?)?$/i, (m) =>
      m.replace(/\\_/g, "_"),
    )
    .replace(
      /<(\/?)\s*custom(?:\\?_)+(?:t(?:o(?:o(?:l(?:\\?_)+(?:c(?:a(?:l(?:l)?)?)?)?)?)?)?)?$/i,
      (m) => m.replace(/\\_/g, "_"),
    )
    .replace(/(^|\n)([ \t]*)\\\*\\\*\\\*/g, "$1$2***");
}

export function unescapeTurndownInsideToolTags(text: string): string {
  if (!text || (!text.includes("\\_") && !text.includes("\\*"))) {
    return text;
  }
  return text
    .replace(
      /<tool_call\b[^>]*>[\s\S]*?<\/\s*tool_call\s*>/gi,
      (block) => block.replace(/\\([_*])/g, "$1"),
    )
    .replace(
      /<custom_tool_call\b[^>]*>[\s\S]*?<\/\s*custom_tool_call\s*>/gi,
      (block) => block.replace(/\\([_*])/g, "$1"),
    );
}

export function hasUnbalancedClosingTripleFenceOutsidePatch(innerBody: string): boolean {
  let insideCustomTool = false;
  for (const line of innerBody.split(/\r?\n/)) {
    if (/<custom_tool_call\b/i.test(line)) {
      insideCustomTool = true;
    }
    if (!insideCustomTool && /^[ \t]*`{3}[ \t]*$/.test(line)) {
      return true;
    }
    if (/<\/\s*custom_tool_call\s*>/i.test(line)) {
      insideCustomTool = false;
    }
  }
  return false;
}

/**
 * Kiểm tra đoạn tiền tố trước trailing fence có đang mở dở một code block chưa đóng không,
 * tránh tách nhầm `<webResponse>` minh họa bên trong một code block lớn đang mở ở phía trên.
 */
export function hasUnclosedCodeFence(text: string): boolean {
  let activeFence: { char: "`" | "~"; len: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!activeFence) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch && (openMatch[1][0] !== "`" || !openMatch[2].includes("`"))) {
        activeFence = { char: openMatch[1][0] as "`" | "~", len: openMatch[1].length };
      }
      continue;
    }
    const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (
      closeMatch &&
      closeMatch[1][0] === activeFence.char &&
      closeMatch[1].length >= activeFence.len
    ) {
      activeFence = null;
    }
  }
  return activeFence !== null;
}

/**
 * Tách duy nhất 1 khối transport fence ở ngoài cùng:
 * - Khối 4-backtick (` ````...```` `): coi là transport fence (giữ nguyên chuẩn cũ).
 *   Nếu dòng đóng fence bị dính nhãn thừa (vd. ` ```` Grok`), chỉ chấp nhận khi bên trong
 *   là cặp thẻ `<webResponse>...</webResponse>` hoàn chỉnh.
 * - Khối 3-backtick (` ```...``` `): CHỈ coi là transport fence khi bên trong bắt đầu bằng `<webResponse\b`
 *   và không bị đóng sớm trước dòng cuối cùng (tránh khớp gộp nhiều code block rời nhau).
 */
export function extractOuterTransportFence(
  text: string,
): { fenceLen: 3 | 4; inner: string } | null {
  const webResponseLangMatch =
    /^(`{3,4})webResponse[ \t]*\r?\n([\s\S]*?)(?:\r?\n[ \t]*)\1[ \t]*$/i.exec(
      text,
    );
  if (webResponseLangMatch) {
    const fenceLen = webResponseLangMatch[1].length as 3 | 4;
    const rawInner = webResponseLangMatch[2];
    const innerTrimmed = rawInner.trim();
    if (fenceLen === 4 || !hasUnbalancedClosingTripleFenceOutsidePatch(rawInner)) {
      if (/^<webResponse\b[^>]*>[\s\S]*<\/\s*webResponse\s*>$/i.test(innerTrimmed)) {
        return { fenceLen, inner: innerTrimmed };
      }
      if (
        !/<\/?\s*webResponse\b/i.test(innerTrimmed) &&
        EXECUTABLE_ACTION_MARKER_REGEX.test(innerTrimmed)
      ) {
        return {
          fenceLen,
          inner: `<webResponse>\n${innerTrimmed}\n</webResponse>`,
        };
      }
    }
  }

  const match = FULL_TRANSPORT_FENCE_REGEX.exec(text);
  if (!match) return null;

  const fenceLen = match[1].length as 3 | 4;
  const rawInner = match[2];
  const innerTrimmed = rawInner.trim();
  const hasTrailingNoiseOnCloseLine =
    !match[0].endsWith(match[1]) &&
    !/\r?\n[ \t]*$/.test(match[0].slice(match[0].lastIndexOf(match[1]) + match[1].length));
  const hasCompleteEnvelope =
    /^<webResponse\b[^>]*>[\s\S]*<\/\s*webResponse\s*>$/i.test(innerTrimmed);

  if (hasTrailingNoiseOnCloseLine && !hasCompleteEnvelope) {
    return null;
  }

  if (fenceLen === 4) {
    return { fenceLen, inner: innerTrimmed };
  }

  if (!/^<webResponse\b/i.test(innerTrimmed)) {
    return null;
  }

  // Bảo vệ trường hợp có >= 2 block 3-backtick tách rời mà block đầu tình cờ mở đầu bằng <webResponse>.
  if (hasUnbalancedClosingTripleFenceOutsidePatch(rawInner)) {
    return null;
  }

  return { fenceLen, inner: innerTrimmed };
}

function isProtectedTransportCodeBlock(
  fenceChar: string,
  fenceLen: number,
  innerText: string,
): boolean {
  if (fenceChar !== "`") return false;
  if (fenceLen >= 4) {
    return RESERVED_CONTROL_MARKER_REGEX.test(innerText);
  }
  if (fenceLen === 3) {
    return (
      /^<webResponse\b/i.test(innerText.trim()) &&
      EXECUTABLE_ACTION_MARKER_REGEX.test(innerText)
    );
  }
  return false;
}

function buildProtectedFenceBody(info: string, bodyLines: string[]): string {
  if (/^<webResponse\b/i.test(info)) {
    return [info, ...bodyLines].join("\n");
  }
  if (/^webResponse\b/i.test(info)) {
    return ["<webResponse>", ...bodyLines].join("\n");
  }
  return bodyLines.join("\n");
}

function stripSafeInlineCodeSpans(line: string): string {
  return line.replace(/(`+)([^\r\n]*?)\1/g, (full, ticks: string, inner: string) => {
    if (ticks.length >= 3 && /<\/?\s*webResponse\b/i.test(inner)) {
      return full;
    }
    return "";
  });
}

/**
 * Loại bỏ các code block minh họa thông thường và inline code để kiểm tra control marker,
 * nhưng GIỮ NGUYÊN các transport block (` ````...```` ` chứa marker hoặc ` ``` ` mở đầu bằng `<webResponse>`
 * chứa action) để không bao giờ hạ cấp nhầm lời gọi công cụ bị dính rác ngoài fence thành `final_answer`.
 */
export function stripNonTransportCodeBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const keptLines: string[] = [];
  let activeFence: { char: "`" | "~"; len: number; info: string; lines: string[] } | null = null;

  for (const line of lines) {
    if (!activeFence) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const char = openMatch[1][0] as "`" | "~";
        const info = openMatch[2] || "";
        const infoTrimmed = info.trim();
        // Nếu info-string dính `<webResponse...` cùng dòng với dấu mở backtick, vẫn coi là block transport để kiểm tra tiếp.
        if (char !== "`" || !info.includes("`") || /^<webResponse\b/i.test(infoTrimmed)) {
          activeFence = {
            char,
            len: openMatch[1].length,
            info: infoTrimmed,
            lines: [line],
          };
          continue;
        }
      }
      keptLines.push(stripSafeInlineCodeSpans(line));
      continue;
    }

    activeFence.lines.push(line);
    const standardClose = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
    const gluedWebResponseClose =
      activeFence.char === "`"
        ? /<\/\s*webResponse\s*>[ \t]*(`{3,4})(?:[ \t]+[^\r\n`<>]{1,32})?[ \t]*$/i.exec(line)
        : null;
    const closeTicks = standardClose?.[1] ?? gluedWebResponseClose?.[1];
    if (
      closeTicks &&
      closeTicks[0] === activeFence.char &&
      closeTicks.length >= activeFence.len
    ) {
      const bodyLines = activeFence.lines.slice(1, -1);
      if (gluedWebResponseClose) {
        bodyLines.push(line.slice(0, line.lastIndexOf(closeTicks)));
      }
      const prefixedBody = buildProtectedFenceBody(activeFence.info, bodyLines);
      if (isProtectedTransportCodeBlock(activeFence.char, activeFence.len, prefixedBody)) {
        keptLines.push(...activeFence.lines);
      }
      activeFence = null;
    }
  }

  if (activeFence) {
    const bodyLines = activeFence.lines.slice(1);
    const prefixedBody = buildProtectedFenceBody(activeFence.info, bodyLines);
    if (isProtectedTransportCodeBlock(activeFence.char, activeFence.len, prefixedBody)) {
      keptLines.push(...activeFence.lines);
    }
  }

  return keptLines.join("\n");
}

export function toCanonicalQuadTransportFence(innerBody: string): string {
  return `\`\`\`\`markdown\n${innerBody.trim()}\n\`\`\`\``;
}

/**
 * Phát hiện chuỗi JSON gọi công cụ trần đứng một mình (`{"name":"...","arguments":{...}}`)
 * chưa được bọc trong `<webResponse><tool_call>...</tool_call></webResponse>`.
 */
export function isStandaloneBareToolCallJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.trim().length === 0) {
      return false;
    }
    if (
      !record.arguments ||
      typeof record.arguments !== "object" ||
      Array.isArray(record.arguments)
    ) {
      return false;
    }
    const keys = Object.keys(record);
    return keys.every((key) => ALLOWED_BARE_TOOL_JSON_KEYS.has(key));
  } catch {
    return false;
  }
}
