# 150: Chặn chatbot web bảo user tự chạy lệnh thủ công ở Turn 2+ sau lượt chào hỏi

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `web`, `prompt`, `duck-ai`, `chatgpt`, `gemini`, `ai-studio`, `m365-copilot`  
> **Keywords:** `buildUnifiedToolProtocol`, `buildShortOutputFormatAnchor`, `exec_command`, `tool_call`

## ⚡ TL;DR
1. **Triệu chứng:** Khi Turn 1 user chỉ chào (`"xin chào"`), sang Turn 2 (`"review nhanh codebase"`), model trên Duck.ai (`GPT-6 Luna`) không từ chối giao thức nữa nhưng lại bảo user tự chạy lệnh `find ...` rồi gửi lại kết quả; chỉ đến khi user nhắc *"bạn gửi lại lệnh thì script mình mới chạy được chứ"* mới chịu xuất `<tool_call>`.
2. **Nguyên nhân gốc rễ:** `buildUnifiedToolProtocol` nhấn mạnh *"bạn không tự truy cập được máy mình"* mà chưa cấm rõ hành vi bảo người dùng tự chạy lệnh/copy-paste kết quả, và `buildShortOutputFormatAnchor` ở Turn 2+ nhắc `<tool_call>` chung chung thiếu ví dụ JSON 1 dòng.
3. **Cách sửa:** Thêm câu chặn bảo user tự chạy lệnh/copy-paste trong `buildUnifiedToolProtocol` và cập nhật `buildShortOutputFormatAnchor` (`src/adapters/web/prompt/templates.ts`) kèm mẫu `<tool_call>{"name":"exec_command","arguments":{"cmd":"..."}}</tool_call>` + lời nhắc không bảo user chạy tay.

## Thay đổi chính
- [src/adapters/web/prompt/templates.ts](../../src/adapters/web/prompt/templates.ts): Bổ sung chỉ dẫn trực diện ở cả `buildUnifiedToolProtocol` và `buildShortOutputFormatAnchor`.
- [tests/m365-multi-tool-and-prompt.test.ts](../../tests/m365-multi-tool-and-prompt.test.ts): Kiểm tra sự hiện diện của câu chặn chạy tay và mẫu `<tool_call>` 1 dòng trong `UNIFIED_TOOL_PROTOCOL` và `SHORT_OUTPUT_FORMAT_ANCHOR`.
