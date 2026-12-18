# 212: Khôi phục link file tương đối bị Web AI viết lại (`?utm_source=chatgpt.com` / origin web) và chuẩn hóa inline file path

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `web`, `chatgpt`, `claude`, `gemini`, `ai-studio`, `m365-copilot`, `duck-ai`, `assistant`  
> **Keywords:** `utm_source=chatgpt.com`, `sanitizeWebMangledFileLinks`, `linkMarkdownInlineFilePaths`, `file-link-normalizer`, `htmlToMarkdown`, `strict-response-parser`

## ⚡ TL;DR
1. **Triệu chứng:** Khi trả lời bằng Markdown tự nhiên, ChatGPT Web tự biến các link tương đối (vd `[templates.ts — dòng 29](src/adapters/web/prompt/templates.ts#L29)`) thành URL web hỏng `https://src/...?utm_source=chatgpt.com#L29` ngay trong clipboard, còn đường fallback DOM (`htmlToMarkdown`) có thể dính origin provider hoặc hụt `href` tương đối, trong khi inline path dạng `` `src/app.ts:25` `` chỉ được link hóa ở nhánh DOM.
2. **Nguyên nhân gốc rễ:** Thiếu bộ hậu xử lý chuẩn hóa link file dùng chung cho cả nhánh `clipboard` và `dom` sau khi bỏ bắt buộc bọc 4-backtick `<webResponse>` ở Final Answer; `inlineFilePath` trong `markdown.ts` cũng chưa hỗ trợ `#Lline` và không loại đuôi thuần số như model slug `claude/haiku-5.5`.
3. **Cách sửa:** Tạo module leaf [src/adapters/web/file-link-normalizer.ts](../../src/adapters/web/file-link-normalizer.ts) với `sanitizeWebMangledFileLinks`, `linkMarkdownInlineFilePaths` và `isLikelyInlineFilePath`, tích hợp vào `normalizeFinalAnswerContent`, `htmlToMarkdown` và `AssistantResponseParser`, đồng thời cập nhật ví dụ prompt ưu tiên đường dẫn đầy đủ (`src/app.ts:25` / `[src/app.ts:25](src/app.ts#L25)`).

## Thay đổi chính
- [src/adapters/web/file-link-normalizer.ts](../../src/adapters/web/file-link-normalizer.ts):
  - `sanitizeWebMangledFileLinks()`: Khôi phục link file tương đối bị ChatGPT gắn `https://` + `?utm_source=chatgpt.com` (cả đường dẫn có thư mục lẫn file root như `package.json`, `README.md`) và gỡ origin web của các provider (`chatgpt.com`, `claude.ai`, `gemini.google.com`, `aistudio.google.com`, `m365.cloud.microsoft`, `copilot.cloud.microsoft`, `copilot.microsoft.com`, `duck.ai`, `duckduckgo.com`) khi bị ghép nhầm vào file cục bộ; bỏ qua fenced code, inline code, URL web thật có `utm_source=chatgpt.com` và route ứng dụng của provider (`/c/`, `/app/`...).
  - `linkMarkdownInlineFilePaths()`: Chuyển inline code đường dẫn file (``:line[:col]`` và ``#Lline``) ngoài code block/bảng GFM/link có sẵn thành `[đường_dẫn](<đường_dẫn>)` có escape `_`, `\`, `*` ở nhãn; `isLikelyInlineFilePath()` loại các model slug thuần số như `claude/haiku-5.5`, `chatgpt/gpt-6.2`.
- [src/adapters/web/markdown.ts](../../src/adapters/web/markdown.ts): Tái sử dụng `isLikelyInlineFilePath()` trong `inlineFilePath()` và chạy `sanitizeWebMangledFileLinks()` ở cuối `htmlToMarkdown()`.
- [src/adapters/web/protocol/strict-response-parser.ts](../../src/adapters/web/protocol/strict-response-parser.ts): Áp dụng `normalizeFinalAnswerFileLinks()` trong `normalizeFinalAnswerContent()` để thống nhất cả đường `clipboard` lẫn `dom`.
- [src/assistant/assistant-response-parser.ts](../../src/assistant/assistant-response-parser.ts): Áp dụng `sanitizeWebMangledFileLinks()` cho `final_answer` (không ép `linkMarkdownInlineFilePaths` cho Assistant/Telegram).
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts): Cập nhật ví dụ mention file sang dạng ưu tiên đường dẫn đầy đủ `` `src/app.ts:25` `` / `[src/app.ts:25](src/app.ts#L25)` để không mất đường dẫn thư mục nếu DOM sanitizer lột `href`.
- **Kiểm chứng Unit & Kiến trúc:**
  - [tests/web-file-link-normalizer.test.ts](../../tests/web-file-link-normalizer.test.ts), [tests/chatgpt-web-markdown.test.ts](../../tests/chatgpt-web-markdown.test.ts), [tests/m365-multi-tool-and-prompt.test.ts](../../tests/m365-multi-tool-and-prompt.test.ts), `m365-strict-response-protocol.test.ts`, `web-turn-engine.test.ts`: **112/112 pass** (482 assertions); thêm 10 file parser & assistant: **109/109 pass** (683 assertions).
  - `bun run check:architecture`: **PASS (0 cycles)**; `git diff --check`: **PASS**.
- **Kiểm chứng E2E trên Launcher build mới (`codex exec --sandbox read-only`):**
  - `chatgpt/auto` (9.7s): Dù `rawWebResponse` từ clipboard bị ChatGPT viết thành `https://src/...?utm_source=chatgpt.com`, kết quả Codex nhận về được khôi phục chuẩn `[templates.ts — dòng 29](src/adapters/web/prompt/templates.ts#L29)`, `[my_file_name.ts](src/adapters/web/my_file_name.ts)` và `[src/adapters/web/markdown.ts:103](<src/adapters/web/markdown.ts:103>)`.
  - `claude/haiku-5.5` (4.9s): Giữ chuẩn cả 3 dòng và tự chuyển `` `src/adapters/web/markdown.ts:103` `` thành `[src/adapters/web/markdown.ts:103](<src/adapters/web/markdown.ts:103>)`.
