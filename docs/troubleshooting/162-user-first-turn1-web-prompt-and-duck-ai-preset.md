# 162: Chuyển Turn 1 (`FIRST_HANDSHAKE`) sang cấu trúc User-first, gỡ negative priming và nâng cấp preset Duck.ai

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `web`, `prompt`, `duck-ai`, `all-providers`  
> **Keywords:** `FIRST_HANDSHAKE`, `buildUnifiedToolProtocol`, `ConversationScenarioBuilder`, `McpToolCatalogRenderer`, `DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS`, `negative priming`

## ⚡ TL;DR
1. **Triệu chứng:** Trên model nhẹ (`GPT-6 Luna / Fast` trên Duck.ai), prompt Turn 1 hiện tại (`3.958` ký tự) khiến model từ chối xuất `<tool_call>` (*"Mình không thể truy cập trực tiếp thư mục trên máy bạn..."*) ngay cả khi đã bật `Customize Responses`.
2. **Nguyên nhân gốc rễ:** `FIRST_HANDSHAKE` đặt bức tường giao thức/catalog/quy ước dự án trước yêu cầu thật của người dùng và câu mở đầu trong `buildUnifiedToolProtocol` lặp lại cụm *"không tự truy cập được máy mình / giả vờ có quyền truy cập"* gây hiệu ứng negative priming kích hoạt guardrail từ chối của model nhẹ.
3. **Cách sửa:** Đưa yêu cầu thật của người dùng lên dòng đầu tiên của `FIRST_HANDSHAKE`, nối ngay sau bằng khối `Lưu ý:` siêu gọn (gỡ negative priming, bỏ `FIRST_HANDSHAKE_ACTION_ANCHOR` lặp), rút gọn `McpToolCatalogRenderer` kèm `Mẫu gọi lệnh:` 1 dòng inline (giảm ~32% kích thước Turn 1 xuống `2.707` ký tự), đẩy ngữ cảnh tham khảo xuống dưới cùng và bổ sung câu `"Bạn không cần công cụ, chỉ cần trả lời theo giao thức tool call."` vào `DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS` (`476 <= 500` ký tự).

## Thay đổi chính
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts): Rút gọn `buildUnifiedToolProtocol` sang khối `Lưu ý:` trực diện, bỏ lời rào *"không tự truy cập được máy mình"*.
- [src/adapters/web/prompt/compiler.ts](../../src/adapters/web/prompt/compiler.ts) & [src/adapters/web/prompt/conversation-scenario-builder.ts](../../src/adapters/web/prompt/conversation-scenario-builder.ts): Chuyển `FIRST_HANDSHAKE` sang User-first (yêu cầu user → `Lưu ý:` + môi trường + catalog lệnh → ngữ cảnh tham khảo), bỏ nhãn `"Mở đầu câu chuyện, yêu cầu của mình là:"` và bỏ lặp `FIRST_HANDSHAKE_ACTION_ANCHOR`.
- [src/adapters/web/prompt/mcp-tool-catalog-renderer.ts](../../src/adapters/web/prompt/mcp-tool-catalog-renderer.ts): Rút gọn tiêu đề catalog thành `Các lệnh cầu nối hỗ trợ` và đổi ví dụ `exec_command` sang 1 dòng `Mẫu gọi lệnh:` inline.
- [src/adapters/duck-ai/customize-responses-helper.ts](../../src/adapters/duck-ai/customize-responses-helper.ts): Bổ sung dòng mở đầu `"Bạn không cần công cụ, chỉ cần trả lời theo giao thức tool call."` vào `DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS` (`476` ký tự, giữ đúng giới hạn `500` ký tự của Duck.ai).
- **Kiểm chứng:** Thực nghiệm A/B/C trên Duck.ai (`GPT-6 Luna / Fast`) đạt 100% thành công kể cả khi tắt `Customize Responses`; 54/54 unit tests prompt & Duck.ai PASS, `typecheck`, `check:architecture`, `build` PASS.
