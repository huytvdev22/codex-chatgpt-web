# 151: Xử lý cục bộ request `thread_title` không mở tab web và tách riêng `PURE_CONVERSATION_ANCHOR`

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `duck-ai`, `web`, `prompt`, `responses-service`  
> **Keywords:** `isCodexThreadTitleRequest`, `generateLocalCodexThreadTitle`, `RATE_LIMIT`, `PURE_CONVERSATION_ANCHOR`, `rp_562cf85c`

## ⚡ TL;DR
1. **Triệu chứng:** Khi user gõ tin nhắn đầu (`"hi bạn"`), Codex CLI gửi song song turn chính và request nền `thread_title` (`codex_output_schema`) nặng `4.833` ký tự lên Duck.ai, gây lỗi `RATE_LIMIT` (`Too many requests`, `rp_562cf85c`); đồng thời ở Turn 2 (`PURE_CONVERSATION`), chatbot vẫn báo *"Mình không thể đọc trực tiếp thư mục..."* dù Turn 1 đã giới thiệu cầu nối.
2. **Nguyên nhân gốc rễ:** Request nền `thread_title` mở thêm cold tab thứ 2 đụng rate-limit turn chính và mang theo 3.6K boilerplate hướng dẫn của Codex; còn `buildPureConversationAnchor()` dùng chung footer `--- Nhắc nhanh:` y hệt Turn 1 khiến model bị nhờn (banner blindness) và quay về phản xạ từ chối đọc thư mục.
3. **Cách sửa:** Bổ sung `generateLocalCodexThreadTitle()` trong `src/services/local-thread-title-generator.ts` để `ResponsesService` tổng hợp ngay JSON `{title, description}` cục bộ (`0` tab web, tắt qua `CODEX_WEB_GPT_REMOTE_THREAD_TITLE=1`), và tách riêng `buildPureConversationAnchor()` trong `src/adapters/web/prompt/templates.ts` với lời nhắc trực diện không báo mất quyền truy cập máy kèm ví dụ `<tool_call>` 1 dòng.

## Thay đổi chính
- [src/services/local-thread-title-generator.ts](../../src/services/local-thread-title-generator.ts): Trích xuất phần sau `User prompt:`, lọc tag XML/markdown thừa, cắt theo ranh giới từ (`title <= 36`, `description <= 100`).
- [src/services/responses-service.ts](../../src/services/responses-service.ts): Nhánh `useLocalThreadTitle` đẩy trực tiếp `text_delta` + `done` qua pipeline SSE/JSON chuẩn mà không khởi tạo adapter hay mở tab trình duyệt.
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts): Tách riêng nội dung `buildPureConversationAnchor()` cho kịch bản `PURE_CONVERSATION` (Turn 2+).
- **Kiểm thử:** `tests/responses-service-title-reroute.test.ts`, `tests/m365-multi-tool-and-prompt.test.ts`, `tests/m365-conversation-scenarios.test.ts`, full suite.
