# 158: Duck.ai treo 15 giây tại `submitPrompt` khi ẩn Launcher hoặc mở tab Setup/khác (`rp_dece7a29`)

> **Trạng thái:** ✅ Đã Confirm  
> **Providers:** `duck-ai`, `web`, `launcher`, `playwright`, `cdp`  
> **Keywords:** `submitPrompt`, `BackgroundWorkerHost`, `clickWithVerifiedCdpFallback`, `performing click action`, `TimeoutError`, `rp_dece7a29`

## ⚡ TL;DR
1. **Triệu chứng:** Khi mở tab `Browser` thì Duck.ai gửi tin nhắn bình thường, nhưng khi ẩn Launcher hoặc chuyển sang tab `Setup`/tab khác (`BackgroundWorkerHost` ẩn), prompt đã điền vào textarea, nút Send đã sáng nhưng đứng yên 15 giây rồi báo `[duck-ai-worker] Không thể xác nhận prompt đã được gửi trong 15 giây` (`rp_dece7a29`).
2. **Nguyên nhân gốc rễ:** Trên `WebContentsView` thuộc cửa sổ ẩn `BackgroundWorkerHost` (`show: false, focusable: false`), Playwright `sendLocator.click()` bị kẹt/timeout ở `performing click action`; `DuckAiBrowserWorker.submitPrompt` lại đặt `clickAttempted = true` trước khi click và dùng `.catch(() => {})` nuốt lỗi nên vòng lặp chỉ chờ suông hết 15s mà không fallback.
3. **Cách sửa:** Export `clickWithVerifiedCdpFallback` ở [src/adapters/web/browser/index.ts](../../src/adapters/web/browser/index.ts) và dùng trong `DuckAiBrowserWorker.submitPrompt` ([duck-ai-browser-worker.ts](../../src/adapters/duck-ai/duck-ai-browser-worker.ts)) kèm `readState` kiểm tra postcondition (`stopVisible` hoặc `composer` trống) để fallback sang CDP `Input.dispatchMouseEvent` (và `Enter` nếu CDP lỗi) mà không gửi đúp.

## Thay đổi chính
- [src/adapters/web/browser/index.ts](../../src/adapters/web/browser/index.ts): Export `verified-cdp-click`.
- [src/adapters/duck-ai/duck-ai-browser-worker.ts](../../src/adapters/duck-ai/duck-ai-browser-worker.ts): Tích hợp `clickWithVerifiedCdpFallback` vào `submitPrompt`, thêm fallback `Enter` khi vẫn chưa gửi và bổ sung chi tiết chẩn đoán (`clickAttempted`, `clickOutcome`, `composerLength`, `detail`) vào thông báo lỗi timeout.
- **Kiểm thử:** [tests/duck-ai-browser-worker.test.ts](../../tests/duck-ai-browser-worker.test.ts).
