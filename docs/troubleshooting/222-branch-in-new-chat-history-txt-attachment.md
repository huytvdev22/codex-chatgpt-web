# 222. Branch in new chat: Đóng gói lịch sử dài ra file `.txt` đính kèm & khử nhiễu 3 tầng

> **Trạng thái:** ✅ Đã Confirm  
> **Providers:** `all-providers` (ưu tiên đính kèm `.txt`: `gemini`, `chatgpt`, `claude`, `m365-copilot`), `web`, `prompt`, `attachments`

## ⚡ TL;DR
- **Triệu chứng:** Khi Codex Desktop **Branch in new chat** (`Continued from chat`) từ cuộc trò chuyện dài, toàn bộ `priorHistory` (gồm cả JSON tool output rất lớn) bị nhồi thẳng vào ô chat và bị Budget Guard `slice(-allowedHistoryChars)` cắt cụt phần đầu (mất mục tiêu gốc).
- **Nguyên nhân gốc rễ:** `WebPromptCompiler` đưa nguyên văn `priorHistory` vào inline prompt ở `isNewConversation = true`, chưa nén tool output cũ/thẻ XML giao thức, và các adapter chỉ mới hỗ trợ đính kèm ảnh (chưa có đường đính kèm tệp văn bản `.txt`).
- **Cách sửa:** Triển khai `PriorHistoryPackager` 3 tầng — (1) trung hòa thẻ XML giao thức cũ & nén tool output cũ quá dài, (2) đóng gói in-memory `conversation-history.txt` (`Buffer` UTF-8) kèm anchor mục tiêu đầu + vài lượt gần nhất inline khi vượt ngưỡng trên `gemini`/`chatgpt`/`claude`/`m365-copilot`, (3) fallback thông minh `trimHeadTail` (giữ ~25% đầu + ~75% cuối) nếu upload `.txt` lỗi hoặc provider chưa hỗ trợ.

## Thay đổi chính
- `src/adapters/web/normalization/canonical-types.ts`: Thêm `NormalizedDocumentAttachment`.
- `src/adapters/web/prompt/templates.ts`: Thêm `buildHistoryAttachmentPointer` (giọng "mình – bạn").
- `src/adapters/web/prompt/prior-history-packager.ts`: Class `PriorHistoryPackager` xử lý sanitize XML, nén tool output cũ (`1.600` chars), đóng gói `conversation-history.txt` (in-memory, cap `1.5M` chars), chọn anchor mục tiêu đầu + tail gần nhất (`<= 4` lượt, `8.000` chars) và `trimHeadTail`.
- `src/adapters/web/prompt/compiler.ts` & `compile-prompt.ts`: Tích hợp `priorHistoryPackager`, trả về `documentAttachments` và `fallbackPromptWithoutDocuments`, nâng cấp Budget Guard sang `trimHeadTail`.
- `src/adapters/web/definition.ts` & `src/adapters/web/engine.ts`: Thêm `supportsTextDocumentAttachment`, truyền `documentAttachments` + `fallbackPromptWithoutDocuments` ở lần thử đầu (`isFirstExternalAttempt`).
- `src/adapters/{gemini,chatgpt,claude,m365-copilot}/`: Bổ sung selector `documentFileInput` (tránh `accept*="image"`), method `attachDocuments`, bật `supportsTextDocumentAttachment: true`, kiểm tra giới hạn 3 file/lượt trên M365 Copilot và tự động fallback sang `fallbackPromptWithoutDocuments` nếu upload thất bại.

## Kiểm thử
- `tests/prior-history-packager.test.ts` (9 test cases): kiểm chứng sanitize XML, nén JSON tool output cũ, đóng gói `.txt` in-memory, `trimHeadTail`, `WebPromptCompiler` (`isNewConversation=true/false`), `attachDocuments` trên Gemini/ChatGPT/Claude và fallback khi upload lỗi trên `GeminiBrowserWorker`.
- Các suite liên quan (`gemini-attachments`, `m365-attachments`, `web-prompt-core`, `web-turn-engine`, `gemini-browser-worker`, `chatgpt-browser-worker`, `claude-adapter-contract`, `prompt-strategy`, `m365-conversation-scenarios`, `m365-multi-tool-and-prompt`, `openapi-spec`) đều PASS.
