# 155: Bắn thẳng `<tool_call>` lên Telegram khi AI mở/đóng fence dính liền ```` ```<webResponse> ```` / ```` </webResponse>``` ```` (`rp_35bf8be2`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `assistant`, `duck-ai`, `all-providers`  
> **Keywords:** `AssistantResponseParser`, `AssistantStreamGate`, `FULL_TRANSPORT_FENCE_REGEX`, `stripNonTransportCodeBlocks`, `rp_35bf8be2`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Duck.ai Assistant (`rp_35bf8be2`), model trả về ```` ```<webResponse>\n<tool_call>...</tool_call>\n</webResponse>``` ````; `AssistantResponseParser` phân loại nhầm thành `final_answer` và `AssistantStreamGate` stream nguyên cục `<tool_call>` lên Telegram thay vì thực thi tool.
2. **Nguyên nhân gốc rễ:** `FULL_TRANSPORT_FENCE_REGEX`, `TRAILING_WEBRESPONSE_FENCE_REGEX`, `stripOptionalOpeningWrappers` và `stripNonTransportCodeBlocks` đều đòi buộc xuống dòng ngay sau ` ``` ` mở và trước ` ``` ` đóng; khi `<webResponse>` dính liền sau backtick mở, `<webResponse>` bị coi là language info-string của code block thường rồi bị lược bỏ ở kiểm tra `RESERVED_CONTROL_MARKER_REGEX`.
3. **Cách sửa:** Hỗ trợ tùy chọn không xuống dòng khi backtick mở dính liền `<webResponse\b` hoặc backtick đóng dính liền `</webResponse>` trong cả `src/assistant/assistant-response-parser.ts` và `src/assistant/assistant-stream-gate.ts` (giữ nguyên hành vi cho mọi code block Markdown thông thường).

## Thay đổi chính
- [src/assistant/assistant-response-parser.ts](../../src/assistant/assistant-response-parser.ts): Cập nhật `FULL_TRANSPORT_FENCE_REGEX`, `TRAILING_WEBRESPONSE_FENCE_REGEX` và `stripNonTransportCodeBlocks` để không bỏ sót block có info-string `<webResponse...>` hoặc dòng đóng `</webResponse>``` `.
- [src/assistant/assistant-stream-gate.ts](../../src/assistant/assistant-stream-gate.ts): Cập nhật `OPTIONAL_OPEN_WRAPPERS`, `stripOptionalOpeningWrappers` và `findExecutableToolMarkerIndex` để giữ buffer và chặn stream ngay khi thấy ```` ```<webRe... ````.
- **Kiểm thử:** [tests/assistant-prompt-and-parser.test.ts](../../tests/assistant-prompt-and-parser.test.ts), [tests/assistant-stream-gate.test.ts](../../tests/assistant-stream-gate.test.ts).
