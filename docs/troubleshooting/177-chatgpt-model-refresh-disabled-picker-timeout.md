# 177 — Lỗi Refresh Model ChatGPT trên Windows do Picker `disabled` / Timeout (`element is not stable`)

- **Trạng thái:** ✅ Đã Confirm
- **Providers / Phạm vi:** `chatgpt`, `web`, `models`, `playwright`, `cdp`, `windows`
- **Keywords:** `ChatGptModelDiscovery`, `ChatGptCapabilityPicker`, `waitForSelectorReady`, `openPicker`, `clickWithVerifiedCdpFallback`, `sanitizeDiscoveryErrorMessage`

## ⚡ TL;DR
1. **Triệu chứng:** Bấm **Refresh** cho **ChatGPT Web** trên Windows báo lỗi `click: Timeout 3000ms exceeded ... <button disabled ... aria-label="Select ChatGPT model"> ... element is not stable` kèm các ký tự ANSI lỗi font (`\u001b[2m`, `\u001b[22m`) trên UI `Models`.
2. **Nguyên nhân gốc rễ:** `ChatGptModelDiscovery.discoverModels` gọi thẳng `trigger.click({ timeout: 3_000 })` ngay sau khi `modelPickerTrigger` visible mà không chờ thoát trạng thái `disabled`/hydrating (hoặc chuyển sang `Think` toggle trên tài khoản Free) và không dùng `clickWithVerifiedCdpFallback`; đồng thời `recordDiscoveryError` lưu nguyên mã màu ANSI từ log Playwright.
3. **Cách sửa:**
   - Mở `public` cho `waitForSelectorReady`, `openPicker`, `closePickerMenuIfOpen` (và export `ChatGptSelectorReadiness`) trong [capability-picker.ts](../../src/adapters/chatgpt/capability-picker.ts) để tái sử dụng thay vì trùng lặp logic CDP/readiness.
   - Cập nhật [model-discovery.ts](../../src/adapters/chatgpt/model-discovery.ts) dùng `waitForSelectorReady` (`12s`), xử lý riêng `think-only` (Free) và picker kẹt `disabled`, mở menu bằng `openPicker` (Playwright + Verified CDP fallback), truyền `abortSignal` từ [index.ts](../../src/adapters/chatgpt/index.ts).
   - Thêm `sanitizeDiscoveryErrorMessage` trong [model-config-store.ts](../../src/models/model-config-store.ts) và áp dụng tại `recordDiscoveryError` cùng [model-management-service.ts](../../src/services/model-management-service.ts) để lọc sạch mã ANSI.
