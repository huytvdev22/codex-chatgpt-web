# 208: Khắc phục báo lỗi oan `TOOL_ERROR_FEEDBACK` khi `exec_command` thoát `code 1` rỗng (`grep`/`rg` no-match) & đính kèm `callSummary` cho batch tool results

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `web`, `prompt`, `normalization`, `assistant`  
> **Keywords:** `TOOL_ERROR_FEEDBACK`, `TOOL_ERROR_FEEDBACK_PROMPT`, `isToolResultError`, `isSilentExitCodeOneOutput`, `callSummary`, `formatTrailingToolResultsSection`, `exec_command`, `exit code 1`

## ⚡ TL;DR
1. **Triệu chứng:** Khi batch nhiều `exec_command` có 1 lệnh tìm kiếm (`grep`/`rg`/`test`) trả về `Process exited with code 1` kèm `Output:` trống, cầu nối vẫn đẩy cả lượt vào `TOOL_ERROR_FEEDBACK` với câu thụ động *"bị báo lỗi... xem giúp mình nha!"*, đồng thời nhãn `Kết quả #N (exec_command):` thiếu tên lệnh nên model dễ dừng lại giải thích hoặc map nhầm lệnh khi output trống.
2. **Nguyên nhân gốc rễ:** `isToolResultError()` bắt cứng `/Process exited with code [1-9]\d*/` mà không loại trừ trường hợp `code 1` có phần `Output:` rỗng; `TOOL_ERROR_FEEDBACK_PROMPT` chưa định hướng hành động gọi `<tool_call>` tiếp; `CodexNormalizer.extractTrailingToolResults()` chỉ lưu `toolName` mà bỏ qua tóm tắt đối số/lệnh (`cmd`, `path`, file `apply_patch`).
3. **Cách sửa:** Thêm `isSilentExitCodeOneOutput()` trong `isToolResultError()` để chỉ giữ `TOOL_ERROR_FEEDBACK` cho lỗi thật (`code 1` có output, `code >= 2`, `Error:`, `apply_patch`/approval fail); viết lại `TOOL_ERROR_FEEDBACK_PROMPT` theo giọng *mình – bạn* chủ động đi tiếp bằng `<tool_call>`; trích `callSummary` (tối đa 72 ký tự) theo `call_id` trong `CodexNormalizer` và đính lên nhãn `Kết quả #N (tool — \`summary\`)` trong `formatTrailingToolResultsSection()`.

## Thay đổi chính
- [src/adapters/web/normalization/canonical-types.ts](../../src/adapters/web/normalization/canonical-types.ts), [src/adapters/web/normalization/codex-normalizer.ts](../../src/adapters/web/normalization/codex-normalizer.ts): Thêm trường tùy chọn `NormalizedToolResult.callSummary` và helper `extractToolCallSummary()` trích lệnh/đường dẫn (`cmd`, `command`, `path`, `file_path`, `query`, file `apply_patch`) theo `call_id`.
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts), [src/adapters/web/prompt/compiler.ts](../../src/adapters/web/prompt/compiler.ts), [src/adapters/web/prompt/index.ts](../../src/adapters/web/prompt/index.ts): Cập nhật `TOOL_ERROR_FEEDBACK_PROMPT` chủ động hành động; bổ sung `isSilentExitCodeOneOutput()` trong `isToolResultError()`; hiển thị `callSummary` trong `formatTrailingToolResultsSection()` (tự áp dụng cho cả `WebPromptCompiler` lẫn `AssistantPromptCompiler`).
- [tests/canned-refusal-and-tool-results.test.ts](../../tests/canned-refusal-and-tool-results.test.ts): Bổ sung test cho `callSummary`, `isSilentExitCodeOneOutput`, `isToolResultError` và `TOOL_ERROR_FEEDBACK_PROMPT`.
