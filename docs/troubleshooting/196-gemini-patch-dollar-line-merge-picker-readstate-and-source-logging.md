# 196: Chặn sớm `apply_patch` bị gộp dòng do `$...$`, truyền `responseSource`, vá timeout `readState` Mode Picker & làm mềm `CANNED_REFUSAL` trên Gemini Web

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `gemini`, `web`, `protocol`, `diagnostics`  
> **Keywords:** `apply_patch`, `$...$`, `INVALID_PATCH_GRAMMAR`, `responseSource`, `capability-picker`, `Timeout 1000ms exceeded`, `CANNED_REFUSAL`

## ⚡ TL;DR
1. **Triệu chứng:** Khi `gemini/4-neon` trả `apply_patch` chứa cặp `${...}` (`$...$`), nhiều dòng diff bị gộp thành 1 dòng khiến Codex lặp lỗi `apply_patch verification failed`; kèm `CANNED_REFUSAL` ở `TOOL_ERROR_FEEDBACK`, `MODEL_PICKER_ERROR` (`evaluate: Timeout 1000ms exceeded`), và `response-parse.jsonl` ghi cứng `source: "web"`.
2. **Nguyên nhân gốc rễ:** (a) Giao diện Gemini Web nén xuống dòng giữa các cặp `$...$` kể cả ở nhánh DOM `singleCodeBlockText` (`preBlocks.length === 1`), nhưng `validatePatchGrammar` chưa chặn sớm; (b) `GeminiBrowserWorker` chưa truyền `responseSource`; (c) `clickMenuItemWithFallback.readState` gọi `item.evaluate(..., { timeout: 1_000 })` sau khi menu đã đóng làm `item` bị detach và timeout; (d) `APPLY_PATCH_ERROR_RECOVERY_HINT` dùng cụm `TUYỆT ĐỐI KHÔNG` và backoff `CANNED_REFUSAL` không tăng khi lặp ở `attempt >= 2`.
3. **Cách sửa:** Bổ sung `hasCollapsedDiffNewlines` vào `validatePatchGrammar` + hướng dẫn chia hunk trong `buildFormatRetryPrompt`; truyền `responseSource` (`"clipboard"` / `"dom"`) trong `GeminiBrowserWorker`; kiểm tra `menu.isVisible()` trước/sau `item.evaluate` (tăng timeout lên `2_500ms`) + retry 1 nhịp ngắn sau `dismissGeminiDiscoveryDialogIfVisible` khi thiếu trigger; làm mềm `APPLY_PATCH_ERROR_RECOVERY_HINT` và nhân `1.5x` backoff ở `attempt >= 2`.

## Thay đổi chính
- [src/adapters/web/protocol/strict-response-parser.ts](../../src/adapters/web/protocol/strict-response-parser.ts): Thêm `hasCollapsedDiffNewlines` trong `validatePatchGrammar` để chặn sớm dòng `*** Update File:` bị gộp nhiều dòng diff với mã `INVALID_PATCH_GRAMMAR`.
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts): Bỏ `TUYỆT ĐỐI KHÔNG` khỏi `APPLY_PATCH_ERROR_RECOVERY_HINT` và bổ sung hướng dẫn tách hunk khi `buildFormatRetryPrompt` nhận lỗi gộp dòng diff.
- [src/adapters/gemini/gemini-browser-worker.ts](../../src/adapters/gemini/gemini-browser-worker.ts): Lưu `extractionSources` theo `Page` và truyền `responseSource` (`"clipboard"` / `"dom"`) qua `createResult()`.
- [src/adapters/gemini/capability-picker.ts](../../src/adapters/gemini/capability-picker.ts): Tăng timeout `readState` lên `2_500ms`, xử lý nhánh menu đã đóng khi `item` bị detach trong `clickMenuItemWithFallback`, và thử dismiss discovery dialog + re-poll ngắn nếu lần đầu không thấy trigger.
- [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts): Tăng hệ số backoff `1.5x` cho `CANNED_REFUSAL` khi `attempt >= 2` (giữ `0ms` khi cấu hình `[0, 0]`).
- **Kiểm chứng:** 116/116 unit tests liên quan PASS ([m365-strict-response-protocol.test.ts](../../tests/m365-strict-response-protocol.test.ts), [canned-refusal-and-tool-results.test.ts](../../tests/canned-refusal-and-tool-results.test.ts), [gemini-browser-worker.test.ts](../../tests/gemini-browser-worker.test.ts), [gemini-adapter.test.ts](../../tests/gemini-adapter.test.ts), [m365-conversation-scenarios.test.ts](../../tests/m365-conversation-scenarios.test.ts)) và `check:architecture` PASS (0 cycles).
