# [175] Lỗi Import Session Chrome (`No signed-in session`) & AI Studio `403 Permission denied` trên Windows

- **Trạng thái:** `⏳ Chờ User Test & Confirm`
- **Providers / Modules:** `ai-studio`, `launcher`, `electron`, `windows`, `external-chrome-login`

## ⚡ TL;DR
- **Triệu chứng:** Trên Windows, bấm **Import session** khi Chrome vừa đăng nhập vẫn mở báo `No signed-in Google AI Studio session was found in Chrome`; ngoài ra Google AI Studio trong Electron `WebContentsView` thường trả `403 Permission denied` ở các lượt đầu dù Chrome thường chạy bình thường.
- **Nguyên nhân gốc rễ:** (1) `stopLoginProcess()` gọi `child.kill()` (`TerminateProcess` trên `win32`) làm Chrome không kịp flush SQLite `Cookies` và để lại tiến trình con giữ lock; (2) `sanitizeChromeUserAgent()` mới sửa `User-Agent`, chưa đồng bộ `Sec-CH-UA` và `navigator.userAgentData.brands` khiến Electron gửi brand `"Chromium"` trần (thiếu `"Google Chrome"`) lên BotGuard/WAA.
- **Cách sửa:** (1) Trên `win32`, `stopLoginProcess()` gửi đóng êm `taskkill /PID <pid>` (`WM_CLOSE`) để Chrome flush cookie trước khi fallback sang `taskkill /PID <pid> /T /F`; (2) Tạo `chrome-client-hints.cjs` + `chrome-client-hints-preload.cjs` gắn vào `AiStudioBrowserProvider.onPrimarySessionCreated()` để đồng bộ cả HTTP `Sec-CH-UA` (`webRequest.onBeforeSendHeaders`) lẫn JS `navigator.userAgentData` (`session.registerPreloadScript` + `webFrame.executeJavaScript`).

## Thay đổi
- [launcher/electron/browser/external-chrome-login-service.cjs](../../launcher/electron/browser/external-chrome-login-service.cjs): Cập nhật `stopLoginProcess()` hỗ trợ đóng êm qua `taskkill /PID` trên Windows trước khi fallback force-kill tree `/T /F`.
- [launcher/electron/browser/providers/chrome-client-hints.cjs](../../launcher/electron/browser/providers/chrome-client-hints.cjs) & [chrome-client-hints-preload.cjs](../../launcher/electron/browser/providers/chrome-client-hints-preload.cjs): Bổ sung brand `"Google Chrome"` đồng bộ giữa `sec-ch-ua`/`sec-ch-ua-full-version-list` và `navigator.userAgentData` (`brands`, `getHighEntropyValues`, `toJSON`).
- [launcher/electron/browser/providers/ai-studio/ai-studio-browser-provider.cjs](../../launcher/electron/browser/providers/ai-studio/ai-studio-browser-provider.cjs): Gọi `applyChromeClientHintsToSession()` trong `onPrimarySessionCreated()`.
- [launcher/tests/browser-host.test.cjs](../../launcher/tests/browser-host.test.cjs): Bổ sung unit test cho `stopLoginProcess` trên `win32` và đồng bộ Client Hints ở `AiStudioBrowserProvider`.
