import { expect, test } from "bun:test";
import { AssistantResponseParser } from "../src/assistant/assistant-response-parser";
import {
  linkMarkdownInlineFilePaths,
  normalizeFinalAnswerFileLinks,
  sanitizeWebMangledFileLinks,
} from "../src/adapters/web/file-link-normalizer";
import { htmlToMarkdown } from "../src/adapters/web/markdown";
import { parseStrictWebResponse } from "../src/adapters/web/protocol/strict-response-parser";

test("khôi phục các relative file link bị ChatGPT gắn https:// và ?utm_source=chatgpt.com", () => {
  const raw = [
    "1. Xem [templates.ts — dòng 29](https://src/adapters/web/prompt/templates.ts?utm_source=chatgpt.com#L29)",
    "2. Kiểm tra [my_file_name.ts](https://src/adapters/web/my_file_name.ts?utm_source=chatgpt.com)",
    "3. Tham chiếu [App.swift](https://Sources/App.swift?utm_source=chatgpt.com#L10)",
    "4. Root JSON [package.json — dòng 3](https://package.json?utm_source=chatgpt.com#L3)",
    "5. Root README [README.md](https://README.md?utm_source=chatgpt.com)",
  ].join("\n");

  expect(sanitizeWebMangledFileLinks(raw)).toBe([
    "1. Xem [templates.ts — dòng 29](src/adapters/web/prompt/templates.ts#L29)",
    "2. Kiểm tra [my_file_name.ts](src/adapters/web/my_file_name.ts)",
    "3. Tham chiếu [App.swift](Sources/App.swift#L10)",
    "4. Root JSON [package.json — dòng 3](package.json#L3)",
    "5. Root README [README.md](README.md)",
  ].join("\n"));
});

test("giữ nguyên URL web thật có ?utm_source=chatgpt.com và link trong code block/inline code", () => {
  const raw = [
    "Tài liệu [Python os](https://docs.python.org/3/library/os.html?utm_source=chatgpt.com)",
    "Trang chủ [React](https://react.dev?utm_source=chatgpt.com)",
    "Code inline: `[templates.ts](https://src/adapters/web/prompt/templates.ts?utm_source=chatgpt.com#L29)`",
    "",
    "```markdown",
    "[templates.ts](https://src/adapters/web/prompt/templates.ts?utm_source=chatgpt.com#L29)",
    "```",
  ].join("\n");

  expect(sanitizeWebMangledFileLinks(raw)).toBe(raw);
});

test("gỡ origin web provider ghép nhầm vào file cục bộ nhưng giữ route web thật của provider", () => {
  const raw = [
    "- M365: [app.ts](https://m365.cloud.microsoft/src/app.ts#L25)",
    "- ChatGPT file: [engine.ts](https://chatgpt.com/src/adapters/web/engine.ts#L10)",
    "- Gemini file: [markdown.ts](https://gemini.google.com/src/adapters/web/markdown.ts)",
    "- ChatGPT conv: [Hội thoại](https://chatgpt.com/c/abc-123)",
    "- Gemini conv: [Thread](https://gemini.google.com/app/xyz.json)",
  ].join("\n");

  expect(sanitizeWebMangledFileLinks(raw)).toBe([
    "- M365: [app.ts](src/app.ts#L25)",
    "- ChatGPT file: [engine.ts](src/adapters/web/engine.ts#L10)",
    "- Gemini file: [markdown.ts](src/adapters/web/markdown.ts)",
    "- ChatGPT conv: [Hội thoại](https://chatgpt.com/c/abc-123)",
    "- Gemini conv: [Thread](https://gemini.google.com/app/xyz.json)",
  ].join("\n"));
});

test("linkMarkdownInlineFilePaths chuyển inline path thành link và bỏ qua bảng, fenced code, model slug", () => {
  const input = [
    "Tham chiếu `src/adapters/web/markdown.ts:103`, `src/app.ts#L25`, và `src/app.ts#L25-L40`.",
    "File có dấu gạch dưới: `src/_private_/file_name.ts`.",
    "Đã là link sẵn: [`src/app.ts`](src/app.ts).",
    "Không link hóa model slug: `claude/haiku-5.5` và `chatgpt/gpt-6.2`.",
    "Không link hóa lệnh/URL: `bun test tests/example.test.ts` và `https://example.com/a.ts`.",
    "| File | Mô tả |",
    "| --- | --- |",
    "| `src/app.ts` | Bảng GFM giữ nguyên |",
    "",
    "```ts",
    "const sample = `src/app.ts:25`;",
    "```",
  ].join("\n");

  expect(linkMarkdownInlineFilePaths(input)).toBe([
    "Tham chiếu [src/adapters/web/markdown.ts:103](<src/adapters/web/markdown.ts:103>), [src/app.ts#L25](<src/app.ts#L25>), và [src/app.ts#L25-L40](<src/app.ts#L25-L40>).",
    "File có dấu gạch dưới: [src/\\_private\\_/file\\_name.ts](<src/_private_/file_name.ts>).",
    "Đã là link sẵn: [`src/app.ts`](src/app.ts).",
    "Không link hóa model slug: `claude/haiku-5.5` và `chatgpt/gpt-6.2`.",
    "Không link hóa lệnh/URL: `bun test tests/example.test.ts` và `https://example.com/a.ts`.",
    "| File | Mô tả |",
    "| --- | --- |",
    "| `src/app.ts` | Bảng GFM giữ nguyên |",
    "",
    "```ts",
    "const sample = `src/app.ts:25`;",
    "```",
  ].join("\n"));
});

test("parseStrictWebResponse và htmlToMarkdown chuẩn hóa đồng bộ Final Answer file links", () => {
  const parsed = parseStrictWebResponse([
    "1. Xem [templates.ts — dòng 29](https://src/adapters/web/prompt/templates.ts?utm_source=chatgpt.com#L29)",
    "2. Kiểm tra [my_file_name.ts](https://src/adapters/web/my_file_name.ts?utm_source=chatgpt.com)",
    "3. Tham chiếu `src/adapters/web/markdown.ts:103`",
  ].join("\n"));

  expect(parsed.kind).toBe("final_answer");
  if (parsed.kind === "final_answer") {
    expect(parsed.content).toBe([
      "1. Xem [templates.ts — dòng 29](src/adapters/web/prompt/templates.ts#L29)",
      "2. Kiểm tra [my_file_name.ts](src/adapters/web/my_file_name.ts)",
      "3. Tham chiếu [src/adapters/web/markdown.ts:103](<src/adapters/web/markdown.ts:103>)",
    ].join("\n"));
  }

  expect(
    htmlToMarkdown(
      '<p>Xem <a href="https://m365.cloud.microsoft/src/app.ts#L25">src/app.ts</a> và <code>src/app.ts#L25</code>.</p>',
    ),
  ).toBe("Xem [src/app.ts](src/app.ts#L25) và [src/app.ts#L25](<src/app.ts#L25>).");

  const assistantParsed = new AssistantResponseParser().parse(
    "Xem [templates.ts](https://src/adapters/web/prompt/templates.ts?utm_source=chatgpt.com#L29) và `src/app.ts:12`.",
  );
  expect(assistantParsed.kind).toBe("final_answer");
  if (assistantParsed.kind === "final_answer") {
    expect(assistantParsed.content).toBe(
      "Xem [templates.ts](src/adapters/web/prompt/templates.ts#L29) và `src/app.ts:12`.",
    );
  }

  expect(normalizeFinalAnswerFileLinks("")).toBe("");
});
