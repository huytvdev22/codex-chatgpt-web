# 165: Nhận diện hết hạn mức ngày trên Duck.ai (`Daily limit reached` / `Daily usage limit reached`) và dừng retry ngay (`429 insufficient_quota`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `duck-ai`, `web`, `server`, `diagnostics`  
> **Keywords:** `UsageLimitBanner`, `Daily limit reached`, `Daily usage limit reached`, `detectDuckAiDailyLimitError`, `assertNotAtDailyLimit`, `insufficient_quota`

## ⚡ TL;DR
1. **Triệu chứng:** Khi Duck.ai hết hạn mức ngày (`[data-testid="UsageLimitBanner"]` *"Daily limit reached • Resets in 12h"* và thẻ inline *"Oops... Daily usage limit reached. You can continue this chat after ..."*), adapter chưa dừng ngay với mã quota mà có thể treo chờ submit trên textarea bị disable hoặc bị phân loại nhầm sang `502` thay vì `429 insufficient_quota` (`retryable: false`).
2. **Nguyên nhân gốc rễ:** `src/lib/errors.ts` và `runtime-error-classifier.ts` chưa khớp `"daily limit reached"` / `"daily usage limit"`, `DuckAiDomObserver` mới quét `[role="alert"], [role="status"]` nên dễ sót thẻ inline không có `role="alert"`, và `DuckAiBrowserWorker` chưa kiểm tra daily limit sớm trong `prepareProvider()` / nhánh `Send` bị disable.
3. **Cách sửa:** Bổ sung `detectDuckAiDailyLimitError` + `detectVisibleDailyLimitError` (quét `UsageLimitBanner` và thẻ inline ngoài code block/`<webResponse>`), gọi `assertNotAtDailyLimit` ngay trong `prepareProvider()` + nhánh `!canClickSend` của `submitPrompt()` (và trong `captureStatus` khi bật giữa lượt), đồng thời map `"daily limit reached"` / `"daily usage limit"` sang `429 insufficient_quota` (`retryable: false`) + `INSUFFICIENT_QUOTA`.

## Thay đổi chính
- [src/lib/errors.ts](../../src/lib/errors.ts) & [src/adapters/web/diagnostics/runtime-error-classifier.ts](../../src/adapters/web/diagnostics/runtime-error-classifier.ts): Map `"daily limit reached"` / `"daily usage limit"` sang `{ type: "insufficient_quota", code: "insufficient_quota" }` (HTTP `429`, `retryable: false`) và `category: "quota"` (`INSUFFICIENT_QUOTA`).
- [src/adapters/duck-ai/selectors.ts](../../src/adapters/duck-ai/selectors.ts), [src/adapters/duck-ai/duck-ai-dom-observer.ts](../../src/adapters/duck-ai/duck-ai-dom-observer.ts), [src/adapters/duck-ai/index.ts](../../src/adapters/duck-ai/index.ts): Thêm `usageLimitBanner`, hàm pure `detectDuckAiDailyLimitError`, `detectVisibleDailyLimitError`, và mở rộng `captureStatus()`.
- [src/adapters/duck-ai/duck-ai-browser-worker.ts](../../src/adapters/duck-ai/duck-ai-browser-worker.ts): Thêm `assertNotAtDailyLimit(page)` gọi ở `prepareProvider()` và nhánh `!canClickSend` của `submitPrompt()`.
- **Kiểm chứng:** 69/69 unit tests ([tests/duck-ai-browser-worker.test.ts](../../tests/duck-ai-browser-worker.test.ts), [tests/duck-ai-adapter.test.ts](../../tests/duck-ai-adapter.test.ts), [tests/web-turn-engine.test.ts](../../tests/web-turn-engine.test.ts), [tests/assistant-prompt-and-parser.test.ts](../../tests/assistant-prompt-and-parser.test.ts)) PASS, `typecheck`, `check:architecture`, `build` PASS.
