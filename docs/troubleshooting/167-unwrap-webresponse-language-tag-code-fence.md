# 167: Báo `MISSING_RESPONSE_ENVELOPE` khi Gemini Web dùng `webResponse` làm nhãn ngôn ngữ codeblock (`rp_31774117`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `gemini`, `web`, `assistant`, `protocol`  
> **Keywords:** `MISSING_RESPONSE_ENVELOPE`, `unwrapTransportFence`, `extractOuterTransportFence`, `parseStrictWebResponse`, `AssistantResponseParser`, `webResponse`

## ⚡ TL;DR
1. **Triệu chứng:** Khi dùng Gemini Web (`Auto / Light`) qua Codex hoặc `codex-assistant`, nhiều lượt xuất ```` ```webResponse\n<tool_call>...</tool_call>\n``` ```` bị từ chối `MISSING_RESPONSE_ENVELOPE` (`rp_31774117`, `rp_05522442`) dẫn đến lặp retry hoặc đứt stream.
2. **Nguyên nhân gốc rễ:** Model web dùng `webResponse` làm **nhãn ngôn ngữ** của code block thay vì đặt cặp thẻ `<webResponse>...</webResponse>` bên trong ```` ```markdown ````, trong khi `unwrapTransportFence()` và `extractOuterTransportFence()` trước đó chỉ gỡ fence khi bên trong đã bắt đầu bằng thẻ `<webResponse>`.
3. **Cách sửa:** Bổ sung bước nhận diện duy nhất 1 khối ```` ```webResponse ... ``` ```` (hoặc ```` ````webResponse ````) trong cả `unwrapTransportFence()` (`strict-response-parser.ts`) và `extractOuterTransportFence()` (`assistant-response-parser.ts`), tự bọc lại thành `<webResponse>...</webResponse>` khi chưa có thẻ và chặn nuốt gộp 2 khối tách rời nhau (trừ ```` ``` ```` hợp lệ nằm bên trong `<custom_tool_call name="apply_patch">`).

## Thay đổi chính
- [src/adapters/web/protocol/strict-response-parser.ts](../../src/adapters/web/protocol/strict-response-parser.ts): Hỗ trợ mở vỏ `^(\`{3,4})webResponse\r?\n...\r?\n\1$` trong `unwrapTransportFence()` kèm guard `hasInternalFenceClose` (trừ vùng `apply_patch`).
- [src/assistant/assistant-response-parser.ts](../../src/assistant/assistant-response-parser.ts): Hỗ trợ khối ```` ```webResponse ```` chứa action marker trong `extractOuterTransportFence()`, dùng lại `hasUnbalancedClosingTripleFenceOutsidePatch`.
- **Kiểm chứng:** 67/67 unit tests ([tests/m365-strict-response-protocol.test.ts](../../tests/m365-strict-response-protocol.test.ts), [tests/assistant-prompt-and-parser.test.ts](../../tests/assistant-prompt-and-parser.test.ts)) PASS, `typecheck`, `check:architecture`, `build` PASS.
