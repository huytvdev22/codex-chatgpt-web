# 203 — Lỗi `Browser is busy with <Provider> Chrome sign-in` (self-deadlock) khi bấm `Import session`

- **Trạng thái:** ✅ Đã Confirm
- **Phạm vi:** `all-providers`, `gemini`, `ai-studio`, `chatgpt`, `claude`, `launcher`, `electron`

## ⚡ TL;DR
- **Triệu chứng:** Khi bấm `Import session` (`launcher:browser-external-login-complete`) sau lúc đăng nhập Chrome ngoài (đặc biệt khi đăng nhập profile không phải active hoặc turn đang chạy kết thúc giữa chừng), Launcher báo lỗi `Error: Browser is busy with Gemini Chrome sign-in`.
- **Nguyên nhân gốc rễ:** `BrowserHost.completeExternalLogin` vào `withManualOperation("<Provider> Chrome sign-in", ...)` gán `this.manualOperation` trước, rồi bên trong callback lại gọi `this.switchProviderProfile(...)` → `_assertProfileMutationAllowed()` thấy `this.manualOperation` đang bật nên tự chặn chính mình.
- **Cách sửa:** Đưa `switchProvider` và `switchProviderProfile` ra **trước** `withManualOperation(...)`, đồng thời lưu cờ `externalLoginBackgroundMode` trong `startExternalLogin` để các phiên đăng nhập Chrome khởi tạo ở chế độ nền luôn hoàn tất bằng luồng import thẳng vào partition đích kể cả khi turn chạy song song đã kết thúc trước lúc bấm `Import session`.

## Thay đổi chính
- `launcher/electron/browser/browser-host.cjs`:
  - Gắn `this.externalLoginBackgroundMode = true` khi `startExternalLogin` chạy nhánh nền (và reset về `false` ở nhánh foreground, `completeExternalLogin`, `cancelExternalLogin`).
  - Trong `completeExternalLogin`, kiểm tra `startedInBackground || hasAnyRunningTurnOnHost(this)` để giữ nguyên luồng import nền không đổi `activeProfileId`.
  - Ở nhánh foreground, chuyển `switchProvider` và `switchProviderProfile` ra trước lời gọi `withManualOperation(...)`.
- `launcher/tests/browser-host.test.cjs`:
  - Thêm unit test hồi quy bao phủ cả 2 tình huống: foreground `completeExternalLogin` với `sessionData.profileId !== activeProfileId` dùng `withManualOperation` + `_assertProfileMutationAllowed` thật, và background `startExternalLogin` mà turn kết thúc trước khi gọi `completeExternalLogin`.
