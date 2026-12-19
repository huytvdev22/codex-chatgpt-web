const MARKDOWN_V2_SPECIAL_CHARS = /([_*[\]()~`>#+\-=|{}.!\\])/g;

export function escapeMarkdownV2Text(text: string): string {
  return String(text || "").replace(MARKDOWN_V2_SPECIAL_CHARS, "\\$1");
}

function escapeMarkdownV2Code(text: string): string {
  return String(text || "").replace(/([`\\])/g, "\\$1");
}

function escapeMarkdownV2Url(url: string): string {
  return String(url || "").replace(/([)\\])/g, "\\$1");
}

function formatInlineMarkdownV2(line: string): string {
  const segments: string[] = [];
  let cursor = 0;

  // Tokenize inline code, links, bold, strikethrough, and italic in left-to-right order.
  const tokenPattern =
    /`([^`\n]+)`|\[([^\]\n]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|_([^_\n]+)_/g;

  for (const match of line.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      segments.push(escapeMarkdownV2Text(line.slice(cursor, index)));
    }

    if (match[1] !== undefined) {
      segments.push(`\`${escapeMarkdownV2Code(match[1])}\``);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      segments.push(`[${escapeMarkdownV2Text(match[2])}](${escapeMarkdownV2Url(match[3])})`);
    } else if (match[4] !== undefined) {
      segments.push(`*${escapeMarkdownV2Text(match[4])}*`);
    } else if (match[5] !== undefined) {
      segments.push(`*${escapeMarkdownV2Text(match[5])}*`);
    } else if (match[6] !== undefined) {
      segments.push(`~${escapeMarkdownV2Text(match[6])}~`);
    } else if (match[7] !== undefined) {
      segments.push(`_${escapeMarkdownV2Text(match[7])}_`);
    } else if (match[8] !== undefined) {
      segments.push(`_${escapeMarkdownV2Text(match[8])}_`);
    }

    cursor = index + match[0].length;
  }

  if (cursor < line.length) {
    segments.push(escapeMarkdownV2Text(line.slice(cursor)));
  }

  return segments.join("");
}

function formatProseBlock(block: string): string {
  const lines = block.split(/\r?\n/);
  const output: string[] = [];

  for (const line of lines) {
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      output.push(`*${escapeMarkdownV2Text(headingMatch[1].trim())}*`);
      continue;
    }

    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      output.push(`>${formatInlineMarkdownV2(quoteMatch[1])}`);
      continue;
    }

    const bulletMatch = line.match(/^(\s*)[-*]\s+(.*)$/);
    if (bulletMatch) {
      output.push(`${bulletMatch[1]}• ${formatInlineMarkdownV2(bulletMatch[2])}`);
      continue;
    }

    output.push(formatInlineMarkdownV2(line));
  }

  return output.join("\n");
}

/**
 * Pure Markdown -> Telegram MarkdownV2 converter without remark/unified tree dependencies.
 */
export function convertMarkdownToTelegramV2(markdown: string): string | null {
  const source = String(markdown || "").trim();
  if (!source) return null;

  try {
    const parts: string[] = [];
    const fenceRegex = /```([A-Za-z0-9_+-]*)\r?\n([\s\S]*?)```/g;
    let cursor = 0;

    for (const match of source.matchAll(fenceRegex)) {
      const index = match.index ?? 0;
      if (index > cursor) {
        parts.push(formatProseBlock(source.slice(cursor, index)));
      }
      const lang = (match[1] || "").replace(/[^A-Za-z0-9_+-]/g, "");
      const body = escapeMarkdownV2Code(match[2].replace(/\r?\n$/, ""));
      parts.push(`\`\`\`${lang}\n${body}\n\`\`\``);
      cursor = index + match[0].length;
    }

    if (cursor < source.length) {
      parts.push(formatProseBlock(source.slice(cursor)));
    }

    const result = parts.join("").trim();
    return result || null;
  } catch {
    return null;
  }
}
