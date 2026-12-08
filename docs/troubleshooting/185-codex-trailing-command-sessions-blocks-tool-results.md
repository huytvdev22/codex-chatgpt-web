# 185: Không gửi `<tool_result>` ở turn sau khi Codex CLI chèn `<command_sessions>` sau `function_call_output` (`rp_681f9518`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `gemini`, `web`, `normalization`  
> **Keywords:** `CodexPayloadNormalizer`, `extractTrailingToolResults`, `command_sessions`, `exec.command_sessions`, `PURE_CONVERSATION`, `TOOL_RESULT_CONTINUATION`, `rp_681f9518`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Gemini Web (và mọi Web Adapter), ở lượt đầu tiên model gọi tool vẫn nhận `<tool_result>` bình thường, nhưng từ khi một lệnh `exec_command` chạy quá 10 giây sang phiên nền (`Process running with session ID ...`), mọi lượt gọi tool tiếp theo đều không gửi `<tool_result>` mà gửi lặp lại tin nhắn user trước đó (`rp_681f9518-5350-4347-9a62-6127fa7bf008`).
2. **Nguyên nhân gốc rễ:** Khi có background command session, Codex CLI tự chèn thêm một `message` có `role: "developer"` (`content_item_kinds: ["exec.command_sessions"]`, nội dung `<command_sessions>...</command_sessions>`) vào ngay **sau** `function_call_output` ở cuối `input`. Hàm `CodexPayloadNormalizer.extractTrailingToolResults()` khi quét ngược chỉ bỏ qua `compaction_trigger` / `context_compaction`, gặp `message` này liền `break` sớm khiến `trailingToolResults` rỗng (`[]`), làm `WebPromptSessionStore` + `ConversationScenarioBuilder` rơi về `PURE_CONVERSATION` và bỏ mất `<tool_result>`.
3. **Cách sửa:** Thêm helper `isTransparentTrailingControlItem()` trong `CodexPayloadNormalizer` để bỏ qua `compaction_trigger`, `context_compaction`, `additional_tools`, các `message` `developer`/`system` và internal system message của Codex (như `<command_sessions>`, `<image_resize_notice>`) khi quét ngược trailing tool outputs; đồng thời lọc `<command_sessions>` khỏi `isInternalSystemMessage()` và `sanitizeCodexBoilerplate()`.

## Thay đổi chính
- [src/adapters/web/normalization/codex-normalizer.ts](../../src/adapters/web/normalization/codex-normalizer.ts):
  - Thêm `"exec.command_sessions"` và tiền tố `"<command_sessions>"` vào `isInternalSystemMessage()`.
  - Bổ sung `isTransparentTrailingControlItem()` và dùng trong `extractTrailingToolResults()` để không dừng sớm khi `developer`/`system`/internal message nằm sau hoặc xen giữa các `*_output`.
- [src/adapters/web/normalization/instruction-sanitizer.ts](../../src/adapters/web/normalization/instruction-sanitizer.ts):
  - Loại bỏ block `<command_sessions>...</command_sessions>` và thẻ mồ côi `<command_sessions>` trong `sanitizeCodexBoilerplate()`.
- [tests/codex-payload-normalizer.test.ts](../../tests/codex-payload-normalizer.test.ts):
  - Bổ sung 3 test case: tái hiện `rp_681f9518` (kèm kiểm chứng `WebPromptCompiler` ra `TOOL_RESULT_CONTINUATION` + `<tool_result>`), thu đủ nhiều tool output xen kẽ harness message, và đảm bảo không nhận nhầm tool result cũ sau khi đã có `assistant`/`user` mới.
- **Kiểm chứng:**
  - `bun test tests/codex-payload-normalizer.test.ts`: `12 pass, 0 fail`.
  - `bun test tests/prompt-strategy.test.ts tests/web-prompt-core.test.ts tests/m365-conversation-scenarios.test.ts tests/assistant-prompt-and-parser.test.ts tests/duck-ai-compaction.test.ts`: `48 pass, 0 fail`.
