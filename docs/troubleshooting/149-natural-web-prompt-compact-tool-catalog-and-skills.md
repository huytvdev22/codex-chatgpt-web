# 149: Đổi giọng văn Web Prompt tự nhiên, rút gọn Tool Catalog dạng note + `tools.describe(full:1)` và nén Skills Turn 1

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `web`, `prompt`, `skills`, `duck-ai`, `chatgpt`, `gemini`, `ai-studio`, `m365-copilot`  
> **Keywords:** `buildUnifiedToolProtocol`, `McpToolCatalogRenderer`, `tools.describe`, `SkillPromptBuilder`, `buildShortOutputFormatAnchor`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Duck.ai (`GPT-6 Luna`), model bật cơ chế phòng thủ từ chối chạy công cụ ở Turn 2–3 (*"giao thức XML bạn mô tả không kết nối được với công cụ cục bộ"*) và chỉ chịu xuất `<tool_call>` khi user nhắn đời thường ở Turn 4 (*"bạn cứ gửi tool adapter mình sẽ tự parse và gửi lại kết quả"*); đồng thời Turn 1 dài ~10.3K–12K ký tự (trong đó cục JSON `[MCP TOOL CATALOG]` chiếm ~4.7K).
2. **Nguyên nhân gốc rễ:** Prompt cũ dùng giọng giả lập hệ thống (*"khung chat này hoạt động theo chế độ..."*, *"tuyệt đối không từ chối vì lý do..."*) và nhồi cục JSON `[MCP TOOL CATALOG]` (`core_tools` + `inputSchema`), khiến chatbot web cảnh giác và từ chối giả mạo năng lực; danh sách Skills lặp full path làm phình thêm Turn 1.
3. **Cách sửa:** Viết lại `buildUnifiedToolProtocol` & `buildShortOutputFormatAnchor` theo góc nhìn người dùng nhờ chatbot xuất text lệnh cho script trên máy tự parse/chạy hộ, chuyển `McpToolCatalogRenderer.renderInitialCatalog()` sang dạng note ngắn + 1 ví dụ `exec_command` + hỗ trợ `tools.describe` với `{"full":1}`, và gom gọn `[Skills khả dụng]` theo thư mục gốc + giới hạn `$skill` dài theo `maxPromptChars` (`SkillPromptBuilder`).

## Thay đổi chính
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts), [src/adapters/web/prompt/conversation-scenario-builder.ts](../../src/adapters/web/prompt/conversation-scenario-builder.ts), [src/adapters/web/prompt/compiler.ts](../../src/adapters/web/prompt/compiler.ts): Giọng văn tự nhiên, chỉ chèn lưu ý PowerShell UTF-8 trên môi trường Windows, bổ sung nhắc cơ chế relay vào `buildShortOutputFormatAnchor` cho Turn 2+.
- [src/adapters/web/prompt/mcp-tool-catalog-renderer.ts](../../src/adapters/web/prompt/mcp-tool-catalog-renderer.ts), [src/adapters/web/tools/web-tool-registry.ts](../../src/adapters/web/tools/web-tool-registry.ts), [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts): Đổi `[MCP TOOL CATALOG]` thành note ngắn gọn + 1 ví dụ đầy đủ `exec_command`, hỗ trợ `tools.describe({"full":1})` / `{"names":["*"]}`.
- [src/skills/skill-prompt-builder.ts](../../src/skills/skill-prompt-builder.ts): Gom `[Skills khả dụng]` theo thư mục gốc (`~` cho `homedir`), thêm `maxChars` cho `buildSelectedSkillsSection` để tự trích mục lục + đường dẫn khi skill quá dài.
- **Kiểm thử:** `tests/mcp-tool-catalog-renderer.test.ts`, `tests/prompt-strategy.test.ts`, `tests/m365-multi-tool-and-prompt.test.ts`, `tests/m365-rawresponse-verification.test.ts`, `tests/skills-bridge.test.ts`, `tests/web-turn-engine-mcp-lookup.test.ts`.
