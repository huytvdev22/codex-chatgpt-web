# 178 — Treo Launcher khi điền prompt / `<tool_result>` dài nhiều dòng trên Google AI Studio

- **Trạng thái:** ⏳ Chờ User Test & Confirm
- **Providers / Phạm vi:** `ai-studio`, `web`, `playwright`, `launcher`, `browser`
- **Keywords:** `AiStudioBrowserWorker`, `HumanInteractionDriver`, `keyboard.insertText`, `cdk-textarea-autosize`, `shouldUseFastAiStudioDomInsert`, `setComposerValueViaDom`

## ⚡ TL;DR
1. **Triệu chứng:** Prompt ngắn chạy bình thường, nhưng các lượt `<tool_result>` dài (như đọc file vài trăm dòng) làm trang Google AI Studio đơ main thread và treo Electron Launcher trên Windows.
2. **Nguyên nhân gốc rễ:** `AiStudioBrowserWorker.insertPrompt` đẩy mọi prompt qua `HumanInteractionDriver.inputText()` -> `page.keyboard.insertText(middle)` (CDP `Input.insertText` không timeout) rồi gõ tiếp `tail`, kích hoạt Blink `Editor::InsertText` + `cdkTextareaAutosize` + Angular change-detection lặp lại trên `<textarea>` lớn (rồi tiếp tục rơi xuống `composer.fill()` nếu hụt).
3. **Cách sửa:**
   - Thêm ngưỡng bảo vệ `maxKeyboardInsertChars` (`2_000`) và `maxKeyboardInsertLines` (`40`) trong [human-interaction-driver.ts](../../src/adapters/web/browser/human-interaction-driver.ts) (trả `false` sớm, giữ nguyên cắt `head`/`tail` an toàn theo code point).
   - Cập nhật [ai-studio-browser-worker.ts](../../src/adapters/ai-studio/ai-studio-browser-worker.ts) dùng `shouldUseFastAiStudioDomInsert`: với prompt dài/nhiều dòng chỉ gõ 1 ký tự mồi BotGuard nhẹ rồi bơm nguyên tử 1 lần qua `setComposerValueViaDom` (native `value` setter + 1 `InputEvent("input", { inputType: "insertFromPaste" })` + `change`), bỏ qua `keyboard.insertText` và `composer.fill()`.
   - Bổ sung unit test tại [human-interaction-driver.test.ts](../../tests/human-interaction-driver.test.ts) và [ai-studio-adapter.test.ts](../../tests/ai-studio-adapter.test.ts).
