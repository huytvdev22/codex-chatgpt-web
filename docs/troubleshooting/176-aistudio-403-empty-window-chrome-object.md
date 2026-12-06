# [176] AI Studio `403 Permission denied` dù đã có `Sec-CH-UA` do `window.chrome` rỗng trên Electron

- **Trạng thái:** `✅ Đã Confirm`
- **Providers / Modules:** `ai-studio`, `launcher`, `electron`, `chrome-client-hints`

## ⚡ TL;DR
- **Triệu chứng:** Trên Google AI Studio (`aistudio.google.com`) trong Electron Launcher (v6.19.3), dù đã đồng bộ `Sec-CH-UA` và `navigator.userAgentData` có `"Google Chrome"` (#175), `MakerSuiteService/GenerateContent` vẫn trả `HTTP 403 [7,"The caller does not have permission"]` và UI báo `Permission denied. Please check your account permissions and project settings.`, trong khi cùng profile đó trên Google Chrome thật chạy bình thường (`200`).
- **Nguyên nhân gốc rễ:** Electron khởi tạo đối tượng `window.chrome` rỗng (`Object.keys(window.chrome) === []`), thiếu `window.chrome.loadTimes`, `window.chrome.csi` và `window.chrome.app`. Khi `Sec-CH-UA` / `navigator.userAgentData` khai báo là `"Google Chrome"` nhưng `window.chrome` lại rỗng, BotGuard/WAA phát hiện bất nhất fingerprint và chặn `403`.
- **Cách sửa:** Mở rộng `chrome-client-hints-preload.cjs` với `buildChromeRuntimeShimScript()` để bổ sung đầy đủ `window.chrome.loadTimes()`, `window.chrome.csi()` (đọc `performance` timing thực tế) và `window.chrome.app` một cách idempotent qua `webFrame.executeJavaScript`.

## Thay đổi
- [launcher/electron/browser/providers/chrome-client-hints-preload.cjs](../../launcher/electron/browser/providers/chrome-client-hints-preload.cjs): Thêm `loadWebFrame()` an toàn trong sandbox, thêm `buildChromeRuntimeShimScript()` giả lập `window.chrome.loadTimes`, `window.chrome.csi`, `window.chrome.app`, và export helper cho unit test.
- [launcher/tests/browser-host.test.cjs](../../launcher/tests/browser-host.test.cjs): Bổ sung test `chrome-client-hints-preload buildChromeRuntimeShimScript populates loadTimes, csi, and app idempotently`.

## Kiểm chứng
- `node --test launcher/tests/browser-host.test.cjs`: `82 pass, 0 fail`.
- E2E qua CDP trên Electron Launcher chạy từ mã nguồn: `Account 3` (`p3`, cả `gemini-4-hydrogen` và `gemini-3.8-flash`), `Account 2` (`p2`), `Default` (`default`) đều đạt `MakerSuiteService/GenerateContent` `HTTP 200` (trước khi sửa `p3` bị `403`).
