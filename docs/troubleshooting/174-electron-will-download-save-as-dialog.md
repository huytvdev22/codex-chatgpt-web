# 174: Electron mở hộp thoại `Save As` khi tải ảnh full-size từ nút Download Gemini

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `launcher`, `electron`, `gemini`, `images`, `cdp`  
> **Keywords:** `will-download`, `Save As`, `TurnTabManager`, `ensureSessionDownloadGuard`, `suppressDownloads`, `Browser.setDownloadBehavior`

## ⚡ TL;DR
1. **Triệu chứng:** Trên `v6.19.1`, khi API tạo/sửa ảnh bấm nút Download trên Gemini Web để tải bản `upsampled_img`, macOS bật hộp thoại `Save As: Gemini_Generated_Image_...` đè lên cửa sổ `WebContentsView`.
2. **Nguyên nhân gốc rễ:** Trên Electron `WebContentsView`, CDP `Browser.setDownloadBehavior("deny")` không chặn được `ElectronDownloadManagerDelegate`; đồng thời các session của `TurnTabManager` chưa gắn listener `will-download`, nên Electron tự mở hộp thoại Save dialog mặc định của hệ điều hành khi Gemini tạo `blob:` download.
3. **Cách sửa:** Bổ sung `suppressDownloads` truyền từ `GeminiAdapter.runImageTurn` → `WebTurnEngine.runEphemeralSurfaceTask` → `BrowserControlServer` (`/v1/turn/start`), và gắn `TurnTabManager.ensureSessionDownloadGuard` trên mọi `Electron.Session` của turn tab: khi `tab.status === "running"` và `tab.suppressDownloads === true || tab.provider === "gemini"` thì gọi `event.preventDefault()` để hủy download ở tầng Electron (vì worker đã lấy `Buffer` gốc từ network response), còn các turn tab khác lưu tạm vào `os.tmpdir()/codex-hub-turn-downloads` mà không ảnh hưởng thao tác tải thủ công của người dùng ở `primaryView` hay tab `ready`.

## Thay đổi chính
- **Electron Launcher:** [launcher/electron/browser/turn-tab-manager.cjs](../../launcher/electron/browser/turn-tab-manager.cjs), [launcher/electron/browser/control-server.cjs](../../launcher/electron/browser/control-server.cjs).
- **Turn Lifecycle & Gemini Adapter:** [src/launcher-browser-host.ts](../../src/launcher-browser-host.ts), [src/adapters/web/runtime-lifecycle.ts](../../src/adapters/web/runtime-lifecycle.ts), [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts), [src/adapters/gemini/index.ts](../../src/adapters/gemini/index.ts).
- **Kiểm thử:** [launcher/tests/control-server.test.cjs](../../launcher/tests/control-server.test.cjs), [launcher/tests/turn-tab-scheduler.test.cjs](../../launcher/tests/turn-tab-scheduler.test.cjs).
