# TODO: Sửa lỗi Remote Compaction v2 & lặp tin nhắn riêng cho Duck.ai Adapter

> **Nguyên tắc phạm vi (BẮT BUỘC):** Chỉ sửa cô lập trong `src/adapters/duck-ai/`, các file test tương ứng trong `tests/` và ghi nhận vào `docs/troubleshooting/`. **KHÔNG sửa** bất kỳ file dùng chung nào (`src/adapters/web/engine.ts`, `src/bridge.ts`, `src/adapters/web/prompt/*`, `src/adapters/web/normalization/*`) để đảm bảo **0% ảnh hưởng** tới các adapter khác (`m365-copilot`, `chatgpt`, `gemini`, `ai-studio`).

---

## 1. Tóm tắt nguyên nhân gốc rễ (từ Diagnostics & Turn Trace)

- **Triệu chứng:** Trên `duck-ai` (`duck-ai/gpt-6-luna`), sau khi model trả về `<webResponse><tool_call>...</tool_call></webResponse>` hợp lệ (thậm chí sau khi đã repair `MISSING_RESPONSE_ENVELOPE` thành công), Codex không chạy tool mà ngay ~90ms sau lại gửi lại tin nhắn gốc của user (ví dụ `"tự thêm log cho tôi đi"`) thành vòng lặp.
- **Nguyên nhân 1 (Kích hoạt compaction):**
  - Ở `turn-007` (`80%` → `102,400`) và `turn-008` (`84%` → `107,520`), `DuckAiBrowserWorker` trả `providerReportedTokens = { contextTokens, source: "duck-ai-dom" }` mà không có `beforeContextTokens`.
  - `WebTurnEngine` gán nhầm `turnDeltaTokens = 107,520` cho riêng 1 lượt và đẩy `sessionContextTokens` lên `112,892` → `120,342` (sát trần `context_window = 128,000`), khiến Codex Extension tự kích hoạt **Remote Compaction v2 mid-turn** (`"request_kind":"compaction"`, `"trigger":"auto"`, `"reason":"context_limit"`, đính `{"type":"compaction_trigger"}` ở cuối `input`).
- **Nguyên nhân 2 (Mất `tool_call` & lặp tin nhắn user):**
  - `DuckAiAdapter` hiện ủy quyền thẳng cho `WebTurnEngine`, không có nhánh xử lý `parsed._compactionRequest === true`.
  - Lượt có `compaction_trigger` vẫn bị gửi lên Duck.ai như `TOOL_RESULT_CONTINUATION` / `TOOL_ERROR_FEEDBACK` → Duck.ai trả về `<tool_call>` (0 `text_delta`).
  - `ResponsesService` bật `compaction: true` cho `bridgeToResponsesSSE`, nên bridge bỏ qua `tool_call` và trả về `{ type: "compaction", encrypted_content: "ocx1:" }` **rỗng**.
  - Codex tưởng compact xong → xóa lịch sử `assistant`/`function_call`/`function_call_output`, vứt `tool_call` mới nhận → 90ms sau gọi lại `/v1/responses` với `[user: "tự thêm log cho tôi đi", compaction: "ocx1:"]` → Duck.ai nhận lại nguyên câu user cũ.
- **Nguyên nhân 3 (Lỗi phụ gây `MISSING_RESPONSE_ENVELOPE` ở Ảnh 1):**
  - Khi model Duck.ai viết ```` ```<webResponse>\n<tool_call>...</webResponse> ````, Streamdown đưa `<webResponse>` lên header `[data-streamdown="code-block-header"]` (`data-language="<webResponse>"`).
  - `DuckAiDomObserver` và `DuckAiClipboardSalvage` xóa/bỏ qua header này nên làm mất thẻ mở `<webResponse>`.

---

## 2. Checklist công việc cần thực hiện (Cô lập 100% trong `duck-ai`)

### Bước 1: Tạo `DuckAiCompactionHandler` cô lập trong `src/adapters/duck-ai/duck-ai-compaction-handler.ts`
- [ ] Tạo class `DuckAiCompactionHandler` (tuân thủ SOLID & Pragmatic OOP):
  - `isAutoMidTurnCompaction(parsed, normalized, headers)`:
    - Trả `false` nếu `parsed._compactionRequest !== true` hoặc `headers?.get("x-codex-compact-v1") === "1"`.
    - Đọc `x-codex-turn-metadata` (từ `parsed._rawBody.client_metadata` hoặc `headers`): nếu `compaction?.trigger === "manual"` → `false`; nếu `compaction?.trigger === "auto"` → `true`.
    - Nếu `normalized.trailingToolResults.length > 0` → `true`.
    - Còn lại → `false`.
  - `buildLocalCompactionSummary(normalized)`:
    - Tạo bản tóm tắt checkpoint có cấu trúc gồm:
      1. Yêu cầu hiện tại (`normalized.latestUserInstruction`).
      2. Thư mục làm việc (`normalized.workspaceCwd` nếu có).
      3. Tối đa 6 bước gần đây từ `normalized.priorHistory` (rút gọn mỗi mục ≤ 350 ký tự).
      4. **Đầy đủ kết quả công cụ mới nhất** (`normalized.trailingToolResults`, đánh dấu `THÀNH CÔNG`/`LỖI`, cắt đầu-đuôi hợp lý trong ngân sách ~9,000 ký tự) để lượt kế tiếp không bị mất kết quả tool.
      5. Ghi chú tiếp tục bước kế tiếp mà không lặp lại bước đã xong.
  - `buildManualCompactionPrompt(normalized, isNewConversation, maxPromptChars)`:
    - Viết giọng tự nhiên ngôi **mình – bạn** (Quy tắc 10 `AGENTS.md`) yêu cầu Duck.ai tóm tắt tiến độ, file/lệnh đã làm, lỗi/ràng buộc và bước kế tiếp trong `<webResponse>...</webResponse>`, **tuyệt đối không xuất `<tool_call>` hay `<custom_tool_call>`**.
  - `extractTrailingCompactionSummary(parsed)`:
    - Kiểm tra `parsed._rawBody.input`: nếu không có `trailingToolResults` và có item `compaction` / `compaction_summary` nằm **SAU** user message cuối cùng, giải mã `encrypted_content` bằng `decodeCompactionSummary(...)`; trả về chuỗi text nếu không rỗng.
  - `buildPostCompactionContinuationPrompt(summary)`:
    - Dựng lời nhắn tiếp nối tự nhiên (ngôi mình – bạn) đính kèm checkpoint vừa giải mã + `SHORT_OUTPUT_FORMAT_ANCHOR` để gửi lên Duck.ai ở lượt kế tiếp thay vì lặp lại cộc lốc tin nhắn user gốc.

### Bước 2: Tích hợp vào `DuckAiAdapter` trong `src/adapters/duck-ai/index.ts`
- [ ] Export `DuckAiCompactionHandler` từ `src/adapters/duck-ai/index.ts`.
- [ ] Override `async runTurn(parsed, incoming, emit)` trong `DuckAiAdapter`:
  - Khi `parsed._compactionRequest === true`:
    - Chuẩn hóa payload qua `CodexPayloadNormalizer.normalize(...)`.
    - **Nếu `isAutoMidTurnCompaction === true`:** tạo `summary = buildLocalCompactionSummary(normalized)`, emit ngay `text_delta` + `done` (`finalText: summary`, `usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }`) trong <5ms, **không mở/gọi tab web**.
    - **Nếu manual compaction (`isAutoMidTurnCompaction === false`):** gọi `this.runManagedTurn(...)` với prompt từ `buildManualCompactionPrompt(...)` (trên cùng `conversationKey` / tab hiện tại nếu có); parse kết quả sạch `<webResponse>` (từ chối nếu chứa `<tool_call>`, fallback an toàn về `buildLocalCompactionSummary(normalized)` nếu model vẫn lỡ trả tool call hoặc chuỗi rỗng — đảm bảo **không bao giờ** phát `ocx1:` rỗng). Emit `text_delta` + `done`.
  - Khi không phải compaction turn → gọi `await super.runTurn(parsed, incoming, emit)`.
- [ ] Xử lý lượt tiếp nối ngay sau compaction trong `browser.executeTurn` của `DuckAiAdapter`:
  - Khi `attempt === 0 && !isNewConversation`: kiểm tra `trailingSummary = DuckAiCompactionHandler.extractTrailingCompactionSummary(parsed)`.
  - Nếu có `trailingSummary` (và không có `trailingToolResults`), thay `prompt` gửi xuống `worker.executeTurn` bằng `DuckAiCompactionHandler.buildPostCompactionContinuationPrompt(trailingSummary)` (vẫn giữ `clampDuckAiPromptLength`).
- [ ] Sửa `response.computeUsage` trong `DuckAiAdapter` (`src/adapters/duck-ai/index.ts`):
  - Nếu `providerReportedTokens?.source === "duck-ai-dom"` và `providerReportedTokens.beforeContextTokens === undefined`: bỏ `turnDeltaTokens` (`{ ...providerReportedTokens, turnDeltaTokens: undefined }`) trước khi gọi `computeAccurateTurnUsage(...)` để dùng `tiktoken` cho riêng lượt đó, không gán nhầm tổng `contextTokens` (`102,400` / `107,520`) làm token tiêu thụ của 1 lượt.

### Bước 3: Đo `beforeContextTokens` trong `src/adapters/duck-ai/duck-ai-browser-worker.ts`
- [ ] Thêm `private readonly beforeConversationLimitPercents = new WeakMap<DuckAiBrowserRunOptions, number>();`.
- [ ] Trong `prepareProvider()` (sau `await this.ensureChatNotAtMaxLength(...)`): đọc `beforePercent = await this.readConversationLimitPercent(page)` (best-effort) và lưu vào `beforeConversationLimitPercents` khi `beforePercent !== undefined && beforePercent > 0`.
- [ ] Trong `createResult()`: nếu có `beforePercent` hợp lệ (và `afterContextTokens >= beforeContextTokens`), gắn thêm `beforeContextTokens` vào `providerReportedTokens`. Khi không có `beforePercent` (tương thích ngược test cũ), giữ nguyên `{ contextTokens, source: "duck-ai-dom" }`.

### Bước 4: Khôi phục thẻ `<webResponse>` từ `code-block-header` / `data-language` trên Duck.ai
- [ ] Trong `src/adapters/duck-ai/duck-ai-dom-observer.ts`:
  - Export pure helper `restoreWebResponseOpeningTagFromCodeHeader(codeText: string, headerOrLangLabel: string): string`:
    - Nếu `headerOrLangLabel.trim()` là `<webResponse>` (case-insensitive), `codeText` chưa có `<webResponse>` nhưng có `</webResponse>` hoặc `<tool_call>` / `<custom_tool_call` → trả về `<webResponse>\n${codeText.trimStart()}`.
  - Trong `captureStatus()`: trước khi xóa `[data-streamdown="code-block-header"]`, đọc nhãn ngôn ngữ từ `data-language` hoặc text header; áp dụng logic khôi phục cho `<pre><code>` và `singleCodeBlockText`.
- [ ] Trong `src/adapters/duck-ai/duck-ai-clipboard-salvage.ts`:
  - Lưu thêm `singleCodeBlockLang` khi đánh dấu `singleCodeBlockOnly`.
  - Khi copy bằng nút `Copy code` (`candidate.usedCodeCopy === true`), áp dụng `restoreWebResponseOpeningTagFromCodeHeader(copied, markInfo.singleCodeBlockLang)`.

### Bước 5: Unit tests, chạy kiểm thử & ghi tài liệu Troubleshooting
- [ ] Tạo / bổ sung unit tests:
  - `tests/duck-ai-compaction.test.ts`:
    1. Auto mid-turn compaction (`compaction_trigger` + `trailingToolResults` hoặc `trigger: "auto"`): trả checkpoint cục bộ không rỗng chứa kết quả tool, **không** gọi browser/web worker.
    2. Manual `/compact` (`trigger: "manual"` hoặc `x-codex-compact-v1: 1`): gọi `runManagedTurn` với prompt compaction cấm `<tool_call>`, trả text tóm tắt sạch; nếu model vẫn trả `<tool_call>` hoặc rỗng → fallback về local checkpoint, không bao giờ emit rỗng.
    3. Lượt tiếp theo ngay sau compaction (`[user, compaction("ocx1:...")]`, `!isNewConversation`): prompt gửi lên Duck.ai chứa checkpoint & kết quả tool thay vì lặp cộc lốc tin nhắn user.
    4. `DuckAiAdapter` `computeUsage`: khi `duck-ai-dom` không có `beforeContextTokens` thì không nhảy `totalTokens = 107,520`.
  - Bổ sung test trong `tests/duck-ai-browser-worker.test.ts` (hoặc `tests/duck-ai-dom-observer.test.ts`):
    5. `restoreWebResponseOpeningTagFromCodeHeader` & DOM/clipboard khôi phục thẻ mở `<webResponse>` khi Streamdown đặt `<webResponse>` vào `code-block-header` / `data-language`.
    6. `DuckAiBrowserWorker` ghi nhận `beforeContextTokens` khi đọc được `%` trước lượt.
- [ ] Chạy test bằng Bun (`bun test tests/duck-ai-*.test.ts tests/server-compaction.test.ts tests/web-turn-engine.test.ts`) và kiểm tra typecheck (`bun run typecheck` hoặc `tsc --noEmit`).
- [ ] Kiểm tra `git diff --name-only` xác nhận **KHÔNG có file dùng chung nào bị sửa**.
- [ ] Tạo `docs/troubleshooting/161-duck-ai-compaction-loop-and-codeblock-header-webresponse.md` (trạng thái `⏳ Chờ User Test & Confirm`, có `⚡ TL;DR` 3 dòng) và cập nhật `docs/troubleshooting/README.md`.
