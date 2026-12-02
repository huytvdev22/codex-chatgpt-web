# 152: Chuyển giao tiếp Web Prompt sang phong cách mở lời tự nhiên, bỏ wrapper `[...]` và thẻ `<tool_result id="">` mồ côi

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `web`, `prompt`, `personalization`, `skills`, `all-providers`, `duck-ai`  
> **Keywords:** `buildUnifiedToolProtocol`, `buildPureConversationAnchor`, `WebPromptCompiler`, `ConversationScenarioBuilder`, `PersonalizationPromptBuilder`, `Customize Responses`

## ⚡ TL;DR
1. **Triệu chứng:** Dù đã đổi xưng hô "mình – bạn", tin nhắn Turn 1 (`5.735` ký tự) và Turn 2 vẫn có dày đặc nhãn ngoặc vuông `[...]`, câu *"developer instructions"*, thẻ `<tool_result id="">` mồ côi bọc `# Context from my IDE setup:` và lặp footer `--- Nhắc nhanh:`, khiến `GPT-6 Luna` trên Duck.ai cảnh giác coi như prompt injection/wrapper máy móc và phớt lờ ở Turn 1–2.
2. **Nguyên nhân gốc rễ:** Cấu trúc prompt còn mang hình thức system-prompt wrapper (đặt metadata/workspace memory lên trước câu hỏi thật của user ở Turn 2, bọc IDE context không có `callId` vào `<tool_result id="">`, lặp quy tắc 2 lần ở Turn 1).
3. **Cách sửa:** Bỏ toàn bộ tiêu đề ngoặc vuông `[...]` và giọng đặc tả hệ thống trong `templates.ts`, `compiler.ts`, `mcp-tool-catalog-renderer.ts`, `personalization-prompt-builder.ts` (+ `personalization-preview.ts`), `skill-prompt-builder.ts`; chỉ bọc `<tool_result>` khi có `callId`; bỏ lặp `SHORT_OUTPUT_FORMAT_ANCHOR` ở Turn 1 thường và đưa câu nói thật của user lên đầu ở `PURE_CONVERSATION` kèm câu mở ngoặc tự nhiên.

## Thay đổi chính
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts): Đổi `buildUnifiedToolProtocol` sang khung "soạn sẵn mẫu text JSON cho script cục bộ đọc" và rút `buildPureConversationAnchor` thành câu nhắc mở ngoặc nối trực tiếp sau câu hỏi của user.
- [src/adapters/web/prompt/compiler.ts](../../src/adapters/web/prompt/compiler.ts) & [src/adapters/web/prompt/conversation-scenario-builder.ts](../../src/adapters/web/prompt/conversation-scenario-builder.ts): Gỡ `<tool_result id="">` mồ côi ở Turn 1, bỏ lặp anchor Turn 1, đưa tin nhắn user lên đầu ở `PURE_CONVERSATION`.
- [src/adapters/web/prompt/mcp-tool-catalog-renderer.ts](../../src/adapters/web/prompt/mcp-tool-catalog-renderer.ts), [src/personalization/personalization-prompt-builder.ts](../../src/personalization/personalization-prompt-builder.ts), [launcher/src/personalization-preview.ts](../../launcher/src/personalization-preview.ts), [src/skills/skill-prompt-builder.ts](../../src/skills/skill-prompt-builder.ts): Đổi các nhãn tiêu đề sang câu tự nhiên (giữ parity 1:1 giữa runtime và Launcher preview).
- **Kiểm chứng:** 816/816 unit tests PASS, `check:architecture`, `typecheck`, `launcher:typecheck`, `build` PASS; user xác nhận test thực tế trên Duck.ai kết hợp `Customize Responses` chạy mượt ngay từ Turn 1–2 (`Worked for 30s`).
