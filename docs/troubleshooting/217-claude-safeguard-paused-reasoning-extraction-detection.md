# 217: Nhận diện hộp `Paused` / `safeguards flagged` (`[reasoning_extraction]`) trên Claude Web & Tự phục hồi trên `caro-ai`

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `claude`, `web`, `diagnostics`, `errors`  
> **Keywords:** `Paused`, `safeguards flagged`, `reasoning_extraction`, `content_policy_violation`, `SAFEGUARD_BLOCKED`, `detectClaudeSafeguardPausedError`, `assertNotSafeguardPaused`

## ⚡ TL;DR
1. **Triệu chứng:** Claude Web cắt ngang câu trả lời đang stream (ví dụ `Board (row, col): O has G7 (6,6),`), hiện hộp `Paused` (*"Sonnet 5.5's safeguards flagged this message... Details: [reasoning_extraction]"*) và ẩn luôn ô composer khiến luồng Codex Hub tưởng phản hồi đã xong (hoặc timeout tìm composer) và client `caro-ai` kẹt retry trên thread bị khóa.
2. **Nguyên nhân gốc rễ:** `ClaudeDomObserver` & `ClaudeBrowserWorker` chưa quét hộp `Paused` / `safeguards flagged` / `reasoning_extraction` ngoài vùng tin nhắn; `errors.ts` & `runtime-error-classifier.ts` chưa phân loại riêng lỗi safeguard (dễ rơi vào `502 upstream_error`); còn `caro-ai` dùng `reasoning=low` + dán lặp đề bài/`"reason"` ở mọi lượt và không reset `conversation_key` khi thread bị khóa.
3. **Cách sửa:** Bổ sung `detectClaudeSafeguardPausedError` & quét DOM 2 tầng (notices + `createTreeWalker` bỏ qua `assistant-message`/`user-message`) trong `ClaudeDomObserver`, thêm `assertNotSafeguardPaused` trong `ClaudeBrowserWorker`, map sang HTTP `400 content_policy_violation` (`SAFEGUARD_BLOCKED`) và tối ưu prompt + tự động reset `conversation_key` ở `caro-ai`.

## Thay đổi chính
- [src/adapters/claude/claude-dom-observer.ts](../../src/adapters/claude/claude-dom-observer.ts) & [src/adapters/claude/index.ts](../../src/adapters/claude/index.ts): Thêm `CLAUDE_SAFEGUARD_PAUSED_REGEX`, `detectClaudeSafeguardPausedError`, `detectVisibleSafeguardError(page)` và fallback `TreeWalker` trong `captureStatus()` (chỉ quét ngoài `assistant-message`, `user-message`, `nav`, `aside`), mở rộng `CLAUDE_WEB_ERROR_REGEX`.
- [src/adapters/claude/claude-browser-worker.ts](../../src/adapters/claude/claude-browser-worker.ts): Thêm `assertNotSafeguardPaused(page)`, gọi sớm trong `prepareProvider()`, trong vòng chờ `waitForVisibleComposer()` và cuối `submitPrompt()`.
- [launcher/electron/browser/providers/claude/claude-smoke-tester.cjs](../../launcher/electron/browser/providers/claude/claude-smoke-tester.cjs): Mở rộng regex cảnh báo khớp `safeguards? flagged|reasoning_extraction`.
- [src/lib/errors.ts](../../src/lib/errors.ts) & [src/adapters/web/diagnostics/runtime-error-classifier.ts](../../src/adapters/web/diagnostics/runtime-error-classifier.ts): Thêm `isSafeguardPolicyMessage()` map sang HTTP `400` (`invalid_request_error`, code `content_policy_violation`) và Diagnostics `SAFEGUARD_BLOCKED` (không kích hoạt cooldown 429 hay auth failover 401).
- [tests/claude-adapter-contract.test.ts](../../tests/claude-adapter-contract.test.ts): Bổ sung test case cho `detectClaudeSafeguardPausedError`, `applyStatus` khi có copy button + text cụt, `detectVisibleSafeguardError` / `captureStatus` (có guard không bắt nhầm nội dung trong `assistant-message`/`user-message`), `assertNotSafeguardPaused`, `adapterFailureFromMessage` và `classifyRuntimeDiagnosticError`.
- `/Users/huytv/IdeaProjects/5.test-todo/caro-ai/app.js` & `/Users/huytv/IdeaProjects/5.test-todo/caro-ai/index.html`: Đổi mặc định `reasoning` sang `medium`, rút gọn prompt Turn 2+, đổi `"reason"` thành `"note"` kèm nhắc không in phân tích nháp, ghép `error.code` trong `callV2Response`, và tự động reset `conversation_key` + xóa `retryError` khi thread bị khóa/chặn để tiếp tục ở phiên chat mới.

## Kiểm chứng
- `bun test tests/claude-adapter-contract.test.ts tests/response-parse-diagnostics.test.ts`: **28/28 tests PASS** (248 expect() calls).
- `bun x tsc --noEmit`: 0 lỗi ở toàn bộ `src/` và `tests/claude-adapter-contract.test.ts` (chỉ còn 1 lỗi pre-existing tại `tests/release-runner-recovery.test.ts`).
- `node --check /Users/huytv/IdeaProjects/5.test-todo/caro-ai/app.js`: thoát code 0.
