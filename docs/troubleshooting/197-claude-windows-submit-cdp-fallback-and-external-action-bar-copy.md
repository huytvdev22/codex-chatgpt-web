# 197: Vá `submitPrompt` fallback trên Windows & mở rộng tìm `action-bar-copy` ngoài `assistant-message` cho Claude Adapter

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `claude`, `web`, `windows`, `cdp`  
> **Keywords:** `submitPrompt`, `trialFailures`, `clickWithVerifiedCdpFallback`, `action-bar-copy`, `ClaudeClipboardSalvage`, `ClaudeDomObserver`, `blockingDialog`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Windows, Claude bị treo 15s ở `submitPrompt` (`trialFailures=7, clickAttempted=false` hoặc `clickAttempted=true, clickOutcome=acknowledged` không bắt được tín hiệu generation) và clipboard salvage bị `copiedLen=0` rơi về DOM khi câu trả lời không bọc 1 codeblock duy nhất.
2. **Nguyên nhân gốc rễ:** (a) `ClaudeBrowserWorker.submitPrompt` lặp vô hạn `sendLocator.click({ trial: true })` mà không dismiss dialog chặn và không fallback sang CDP/Enter, đồng thời không xét trạng thái composer trống + tăng `userMessage`; (b) `ClaudeClipboardSalvage` và `ClaudeDomObserver` chỉ truy vấn `actionBarCopy` bên trong `[data-testid="assistant-message"]` trong khi thanh action bar thường nằm ở sibling hoặc container turn cha.
3. **Cách sửa:** Bổ sung `dismissBlockingDialogIfObstructingSend` (dựa trên hit-test `elementFromPoint`), fallback an toàn sang `clickWithVerifiedCdpFallback` (sau 2 lần `trial` fail) và `Enter` (1 lần duy nhất nếu còn prompt trong composer), xác nhận gửi khi composer trống + `userMessage` tăng, và mở rộng tìm `actionBarCopy` lên sibling/ancestor có đúng 1 `assistant-message`.

## Thay đổi chính
- [src/adapters/claude/selectors.ts](../../src/adapters/claude/selectors.ts): Bổ sung fallback `button[data-action="copy"][aria-label="Copy"]` vào `actionBarCopy`, thêm `blockingDialog` và `blockingDialogDismissButton`.
- [src/adapters/claude/claude-browser-worker.ts](../../src/adapters/claude/claude-browser-worker.ts): Tích hợp `dismissBlockingDialogIfObstructingSend`, `clickWithVerifiedCdpFallback` (kèm `readState` chống gửi đúp), `Enter` fallback giới hạn 1 lần, và xác nhận gửi qua composer trống + tăng `userMessage`.
- [src/adapters/claude/claude-clipboard-salvage.ts](../../src/adapters/claude/claude-clipboard-salvage.ts) & [src/adapters/claude/claude-dom-observer.ts](../../src/adapters/claude/claude-dom-observer.ts): Mở rộng tìm `actionBarCopy` qua sibling kế tiếp (không chứa `assistantMessage`) và tối đa 5 cấp ancestor chỉ khi chứa đúng 1 `assistant-message`; gắn và dọn sạch `data-codex-claude-action-copy` trong `finally`.
- **Kiểm chứng:** 7/7 tests trong [claude-adapter-contract.test.ts](../../tests/claude-adapter-contract.test.ts) PASS và `check:architecture` PASS (0 cycles).
