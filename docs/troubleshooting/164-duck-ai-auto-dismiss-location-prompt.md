# 164: Tự động bấm `Don't Use` khi Duck.ai hiển thị thẻ hỏi vị trí và siết `navigate` cho phiên mới

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `duck-ai`, `assistant`, `web`  
> **Keywords:** `dismissLocationPromptIfVisible`, `Don't Use`, `Use Location`, `DuckAiBrowserWorker`, `navigate`, `ASSISTANT_CONVERSATION_HINT`

## ⚡ TL;DR
1. **Triệu chứng:** Khi Duck.ai hiển thị thẻ *"Before continuing... Use your approximate location for more accurate results?"* kèm hai nút `Use Location` / `Don't Use`, luồng chạy bị đứng chờ người dùng bấm tay; đồng thời nhánh `launcherReused` trong `DuckAiBrowserWorker.navigate()` chưa chặn rõ `isNewConversation === true`.
2. **Nguyên nhân gốc rễ:** `DuckAiBrowserWorker` mới xử lý thẻ `"Summarize and Continue"` khi đầy ngữ cảnh chứ chưa phát hiện thẻ hỏi vị trí để tự từ chối (`Don't Use`), còn `navigate()` kiểm tra `launcherReused && (currentConversationId || isNewConversation === false)` trước nhánh `isNewConversation`.
3. **Cách sửa:** Bổ sung `locationUseButton` / `locationDeclineButton` và `dismissLocationPromptIfVisible` (gọi trong `prepareProvider` và mỗi vòng `beforeObserveResponse`, click qua `clickWithVerifiedCdpFallback` kèm fallback DOM chỉ khi đứng cùng parent với `Use Location`), thêm guard `options.isNewConversation !== true` trong `navigate()`, và nhấn mạnh *"duy nhất 1 cặp `<webResponse>...</webResponse>`"* ở `ASSISTANT_CONVERSATION_HINT`.

## Thay đổi chính
- [src/adapters/duck-ai/selectors.ts](../../src/adapters/duck-ai/selectors.ts): Thêm `locationUseButton` (`button[aria-label="Use Location"]`) và `locationDeclineButton` (`button[aria-label="Don't Use"]`).
- [src/adapters/duck-ai/duck-ai-browser-worker.ts](../../src/adapters/duck-ai/duck-ai-browser-worker.ts): Thêm `dismissLocationPromptIfVisible(page, signal)` (gọi trong `prepareProvider` và `beforeObserveResponse`) và guard `options.isNewConversation !== true` trong `navigate()`.
- [src/assistant/assistant-prompt-templates.ts](../../src/assistant/assistant-prompt-templates.ts): Nhấn mạnh *"duy nhất 1 cặp `<webResponse>...</webResponse>`"* trong `ASSISTANT_CONVERSATION_HINT`.
- **Kiểm chứng:** 40/40 unit tests ([tests/duck-ai-browser-worker.test.ts](../../tests/duck-ai-browser-worker.test.ts), [tests/assistant-prompt-and-parser.test.ts](../../tests/assistant-prompt-and-parser.test.ts), [tests/duck-ai-customize-responses.test.ts](../../tests/duck-ai-customize-responses.test.ts)) PASS, `typecheck`, `check:architecture`, `build` PASS.
