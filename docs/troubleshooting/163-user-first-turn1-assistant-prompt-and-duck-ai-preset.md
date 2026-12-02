# 163: Đồng bộ Turn 1 User-first, gỡ negative priming cho `codex-assistant` và nâng cấp preset Duck.ai Assistant

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `assistant`, `duck-ai`, `all-providers`  
> **Keywords:** `AssistantPromptCompiler`, `buildAssistantProtocol`, `AssistantToolCatalogRenderer`, `DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS`, `FIRST_HANDSHAKE`

## ⚡ TL;DR
1. **Triệu chứng:** Turn 1 (`FIRST_HANDSHAKE`) của `codex-assistant` vẫn đặt giao thức, catalog, hướng dẫn/ghi nhớ Trợ lý và lịch sử trước câu hỏi thật của user, đồng thời còn cụm negative priming (*"bạn không cần quyền truy cập trực tiếp vào máy"*), dễ gây từ chối tool call trên model nhẹ.
2. **Nguyên nhân gốc rễ:** `AssistantPromptCompiler` mới chuyển sang User-first ở Turn 2 `CONVERSATION` (#154) nhưng chưa đồng bộ cho Turn 1 `FIRST_HANDSHAKE` và preset Duck.ai Assistant như cải tiến #162 bên `WebPromptCompiler`.
3. **Cách sửa:** Đặt tin nhắn thật của user lên dòng đầu tiên của `FIRST_HANDSHAKE` trong `AssistantPromptCompiler`, nối ngay sau bằng `Lưu ý:` (giữ nguyên giao thức Hybrid: Final Answer Markdown tự nhiên cho Telegram, chỉ bọc `<webResponse>` khi gọi tool) + môi trường + `Các lệnh cầu nối hỗ trợ:`, đẩy ngữ cảnh tham khảo xuống cuối và cập nhật `DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS` (`448 <= 500` ký tự).

## Thay đổi chính
- [src/assistant/assistant-prompt-compiler.ts](../../src/assistant/assistant-prompt-compiler.ts): Chuyển `FIRST_HANDSHAKE` sang User-first, bỏ nhãn `"Mở đầu câu chuyện:"`, đẩy `developerRules` / `availableSkills` / `priorHistory` xuống dưới cùng.
- [src/assistant/assistant-prompt-templates.ts](../../src/assistant/assistant-prompt-templates.ts): Rút gọn `buildAssistantProtocol` sang khối `Lưu ý:`, gỡ negative priming, bảo toàn quy tắc Hybrid + ví dụ codeblock `<tool_call>` + `Deferred` (`tool_search`) + chặn MCP nội bộ web (`Automations`, `Plugin_Management`); thêm `ASSISTANT_TOOL_TURN_ANCHOR` chốt cuối lượt `TOOL_RESULT_CONTINUATION` nhắc bọc `codeblock \`\`\`markdown` để tránh `GPT-6 Luna` xuất XML/JSON trần bị Duck.ai nuốt thẻ.
- [src/assistant/assistant-tool-catalog-renderer.ts](../../src/assistant/assistant-tool-catalog-renderer.ts): Đồng bộ tiêu đề catalog thành `Các lệnh cầu nối hỗ trợ:`, rút gọn mô tả dài của `Deferred` (`mcp__agent_desktop`, cắt mô tả quá `60` ký tự).
- [src/adapters/duck-ai/customize-responses-helper.ts](../../src/adapters/duck-ai/customize-responses-helper.ts): Bổ sung dòng mở đầu `"Bạn không cần công cụ, chỉ cần trả lời theo giao thức tool call khi cần thao tác máy."` vào `DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS` (`448` ký tự).
- **Kiểm chứng:** 24/24 unit tests ([tests/assistant-prompt-and-parser.test.ts](../../tests/assistant-prompt-and-parser.test.ts), [tests/duck-ai-customize-responses.test.ts](../../tests/duck-ai-customize-responses.test.ts)) PASS, `typecheck`, `check:architecture`, `build` PASS.
