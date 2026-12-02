# 154: Tinh chỉnh gọn nhẹ & tự nhiên cho prompt `codex-assistant` (bỏ wrapper `[...]`, gỡ `<tool_result id="">`, thêm nhắc nhẹ Turn 2)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `assistant`, `all-providers`, `duck-ai`, `chatgpt`, `gemini`, `m365-copilot`  
> **Keywords:** `AssistantPromptCompiler`, `AssistantToolCatalogRenderer`, `buildAssistantProtocol`, `ASSISTANT_CONVERSATION_HINT`

## ⚡ TL;DR
1. **Triệu chứng:** Prompt `codex-assistant` vẫn còn các nhãn ngoặc vuông `[TOOL CATALOG]` / `[Môi trường]` / `[Yêu cầu hiện tại]`, bọc `<tool_result id="">` mồ côi ở Turn 1 khi `callId` rỗng, chưa giới hạn `maxChars` cho `$skill` dài, và Turn 2 `CONVERSATION` chưa đặt câu hỏi user lên đầu kèm nhắc nhẹ `<tool_call>` cho các provider không có `Customize Responses`.
2. **Nguyên nhân gốc rễ:** `AssistantPromptCompiler` chưa đồng bộ các cải tiến giao tiếp tự nhiên và nén skills vừa áp dụng thành công bên `WebPromptCompiler`.
3. **Cách sửa:** Bỏ vỏ bọc `[...]` trong `assistant-prompt-compiler.ts`, `assistant-prompt-templates.ts`, `assistant-tool-catalog-renderer.ts`; chỉ bọc `<tool_result>` khi có `callId`; dùng `skillPromptBuilder.buildAvailableSkillsSection` + truyền `maxChars` cho `buildSelectedSkillsSection`; đưa tin nhắn user lên đầu ở Turn 2 `CONVERSATION` kèm 1 dòng `ASSISTANT_CONVERSATION_HINT` siêu gọn.

## Thay đổi chính
- [src/assistant/assistant-prompt-templates.ts](../../src/assistant/assistant-prompt-templates.ts): Thêm vế chặn "đừng bảo mình tự chạy tay" vào `buildAssistantProtocol`, thêm `ASSISTANT_CONVERSATION_HINT` 1 dòng gọn nhẹ.
- [src/assistant/assistant-prompt-compiler.ts](../../src/assistant/assistant-prompt-compiler.ts) & [src/assistant/assistant-tool-catalog-renderer.ts](../../src/assistant/assistant-tool-catalog-renderer.ts): Bỏ tiêu đề ngoặc vuông, bỏ `<tool_result id="">` mồ côi, gom skills theo thư mục gốc + giới hạn `maxChars` cho `$skill`, đưa tin nhắn user lên đầu ở `CONVERSATION`.
- **Kiểm thử:** [tests/assistant-prompt-and-parser.test.ts](../../tests/assistant-prompt-and-parser.test.ts).
