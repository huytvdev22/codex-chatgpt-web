# 193: Phiên đăng nhập Google AI Studio & Gemini nhanh hết hạn trên Windows (DBSC + lỗ hổng Silent Refresh)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `ai-studio`, `gemini`, `launcher`, `web`, `assistant`  
> **Keywords:** `DBSC`, `__Secure-1PSIDTS`, `silentRefresh`, `ExternalAuthRefreshScheduler`, `detectGeminiSignedOutDom`, `/v1/session/refresh`, `chrome_signed_out`, `applyChromeClientHintsToSession`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Windows, tài khoản `ai-studio` và `gemini` nhanh mất phiên sau vài giờ/qua đêm dù Chrome gốc vẫn đăng nhập; Gemini rơi về Guest mode (`Sign in`) gây lỗi oan `MODEL_PICKER_ERROR` hoặc `silentRefresh` báo oan `chrome_signed_out`.
2. **Nguyên nhân gốc rễ:** Chrome Windows bật DBSC (`Device Bound Sessions`) buộc xoay vòng cookie ngắn hạn `__Secure-1PSIDTS`/`__Secure-3PSIDTS` trong Chrome gốc; đồng thời bản `9410b34` chỉ kiểm tra redirect URL ở `TurnTabManager`, cắt sớm các URL trung gian `accounts.google.com` khi `refreshOnline`, chưa gắn `ClientHints` cho Gemini, chưa nối `silentRefresh` từ Daemon/Worker và chưa có lịch proactive refresh.
3. **Cách sửa:** Gia cố `chrome-session-extractor` (UA không `HeadlessChrome`, giữ chờ URL trung gian, timeout 15s, kiểm tra DOM), gắn `applyChromeClientHintsToSession` cho Gemini, phát hiện Gemini Guest DOM ở mọi tầng, bổ sung `POST /v1/session/refresh` cho reactive retry trong `WebTurnEngine`, và tạo `ExternalAuthRefreshScheduler` làm mới ngầm chủ động định kỳ/khi wake từ sleep.

## Thay đổi chính
- [src/chrome-session-extractor.ts](../../src/chrome-session-extractor.ts), [launcher/electron/browser/external-chrome-login-service.cjs](../../launcher/electron/browser/external-chrome-login-service.cjs): Thêm `sanitizeHeadlessChromeUserAgent`, `isGoogleAuthTransitionUrl`, `probeExtractedPageSignedInDom`; tăng `refreshWaitMs` lên `15_000` (settle tối đa `8_000`, chờ `2_500ms` ở origin đích cho DBSC rotate cookie).
- [launcher/electron/browser/providers/gemini/gemini-browser-provider.cjs](../../launcher/electron/browser/providers/gemini/gemini-browser-provider.cjs): Gắn `applyChromeClientHintsToSession` trong `onPrimarySessionCreated`.
- [src/adapters/gemini/conversation-url.ts](../../src/adapters/gemini/conversation-url.ts), [gemini-browser-worker.ts](../../src/adapters/gemini/gemini-browser-worker.ts), [gemini-image-worker.ts](../../src/adapters/gemini/gemini-image-worker.ts), [usage-limit-checker.ts](../../src/adapters/gemini/usage-limit-checker.ts), [launcher/electron/browser/turn-tab-manager.cjs](../../launcher/electron/browser/turn-tab-manager.cjs): Phát hiện Gemini Guest DOM (`detectGeminiSignedOutDom` / `probeAuthentication`) trước khi chọn model hoặc check limits và kích hoạt `silentRefresh` trên `TurnTabManager`.
- [launcher/electron/browser/browser-host.cjs](../../launcher/electron/browser/browser-host.cjs), [control-server.cjs](../../launcher/electron/browser/control-server.cjs), [src/launcher-browser-host.ts](../../src/launcher-browser-host.ts), [src/adapters/web/runtime-lifecycle.ts](../../src/adapters/web/runtime-lifecycle.ts), [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts): Hỗ trợ `preserveExistingStorage` khi import cookie, thêm `POST /v1/session/refresh` và `WebTurnEngine.trySilentRefreshOnAuthError` (retry cùng profile trước khi đánh dấu `signedOut` / failover ở cả 4 luồng `runTurn`, `runRawTurn`, `runManagedTurn`, `runEphemeralSurfaceTask`).
- [launcher/electron/browser/external-auth-refresh-scheduler.cjs](../../launcher/electron/browser/external-auth-refresh-scheduler.cjs), [launcher/electron/main.cjs](../../launcher/electron/main.cjs): Tạo scheduler chạy ngầm tuần tự cho `ai-studio` & `gemini` (startup, mỗi 45 phút, và `powerMonitor` `"resume"`), bỏ qua profile đang chạy turn hoặc đã đăng xuất.

## Kiểm chứng
- `bun run check:circular` (0 cycles)
- `bun run launcher:typecheck` (pass)
- `bun test tests/chrome-session-extractor.test.ts tests/gemini-browser-worker.test.ts tests/gemini-usage-limit-checker.test.ts tests/web-turn-engine.test.ts tests/launcher-browser-host.test.ts tests/profile-failover.test.ts tests/gemini-adapter.test.ts tests/ai-studio-adapter.test.ts tests/gemini-image-worker.test.ts` (168 pass, 0 fail)
- `node --test launcher/tests/browser-host.test.cjs launcher/tests/browser-providers.test.cjs launcher/tests/control-server.test.cjs launcher/tests/external-auth-refresh-scheduler.test.cjs launcher/tests/state.test.cjs launcher/tests/limits-store-and-profile-tab.test.cjs` (122 pass, 0 fail)
