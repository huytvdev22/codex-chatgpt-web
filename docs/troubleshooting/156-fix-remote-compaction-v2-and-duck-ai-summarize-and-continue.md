# 156: Sửa lỗi `remote compaction v2 expected exactly one compaction output item` và tự động bấm `Summarize and Continue` khi Duck.ai chạm trần

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `duck-ai`, `responses-service`  
> **Keywords:** `remote compaction v2`, `compaction_trigger`, `x-codex-compact-v1`, `Summarize and Continue`, `DuckAiBrowserWorker`

## ⚡ TL;DR
1. **Triệu chứng:** Khi hội thoại Codex chạy dài với Duck.ai, Codex kích hoạt Remote Compaction v2 nhưng báo `Fatal error: remote compaction v2 expected exactly one compaction output item, got 0 from 1 output items`; đồng thời trên Duck.ai Web xuất hiện banner *"You've reached the maximum length for this chat"* kèm nút `Summarize and Continue` khóa ô nhập liệu.
2. **Nguyên nhân gốc rễ:** `ResponsesService.executeTurn()` gọi `bridgeToResponsesSSE` và `buildResponseJSON` mà **thiếu truyền tùy chọn `compaction`** (nên v2 compaction bị đóng gói thành `message` thường thay vì `{ type: "compaction", encrypted_content: "ocx1:..." }`); ngoài ra `DuckAiBrowserWorker` chưa tự bấm `Summarize and Continue` để mở khóa composer trên cùng `chatID`.
3. **Cách sửa:** Gắn header nội bộ `x-codex-compact-v1` ở `prepareCompactionRequest` (v1 unary) và bật `compaction: parsed._compactionRequest === true && parsed._compactionResponseFormat !== "message" && !isV1UnaryCompact` ở `ResponsesService.executeTurn`; đồng thời bổ sung `DuckAiBrowserWorker.ensureChatNotAtMaxLength()` gọi trước `captureResponseBaseline()` để tự bấm `Summarize and Continue` và chờ mở khóa `Reply...`.

## Thay đổi chính
- [src/services/responses-service.ts](../../src/services/responses-service.ts): Bật `compaction: emitV2CompactionItem` cho cả SSE lẫn JSON ở Remote Compaction v2, giữ nguyên hành vi plain message cho `/v1/responses/compact` (v1).
- [src/adapters/duck-ai/selectors.ts](../../src/adapters/duck-ai/selectors.ts) & [src/adapters/duck-ai/duck-ai-browser-worker.ts](../../src/adapters/duck-ai/duck-ai-browser-worker.ts): Bổ sung `summarizeAndContinueButton` và `ensureChatNotAtMaxLength()`.
- **Kiểm thử:** [tests/server-compaction.test.ts](../../tests/server-compaction.test.ts), [tests/duck-ai-browser-worker.test.ts](../../tests/duck-ai-browser-worker.test.ts).
