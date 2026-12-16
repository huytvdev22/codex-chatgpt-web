# 202 — Tái thiết kế màn Setup mở rộng toàn chiều ngang (Master–Detail + Grid Profile) & gỡ khóa toàn cục khi Browser đang chạy

- **Trạng thái:** ⏳ Chờ User Test & Confirm
- **Phạm vi:** `launcher`, `ui`, `electron`, `all-providers`

## ⚡ TL;DR
- **Triệu chứng:** Màn `Setup` bó hẹp `720px` và bung dọc toàn bộ 6 provider × 10+ profile khiến cuộn rất dài, chôn khối `Core Setup`, không có lọc/tìm kiếm/xác nhận xóa; ngoài ra chỉ cần 1 tab browser đang chạy turn là `globalActionDisabled` khóa sạch toàn bộ nút trên mọi provider, còn `createProviderProfile`/`renameProviderProfile` có lỗi ẩn `ReferenceError: cachedAuth is not defined`.
- **Nguyên nhân gốc rễ:** `SetupSurface` dùng `ContentSurface` hẹp mặc định và khóa chung theo `browser?.status === "running"` do `BrowserState` thiếu danh sách `runningTargets` theo `(providerId, profileId)`; phía backend `deleteProviderProfile`, `createProviderProfile`, `startExternalLogin`, `completeExternalLogin` khóa quá rộng theo provider/global thay vì đúng profile đang chạy.
- **Cách sửa:** Mở rộng `SetupSurface` sang `is-wide` (`1600px`) dạng Master–Detail 2 cột + Grid profile đa cột có ghim `Active`, search/filter, tag `id` khi trùng tên và `<dialog>` xác nhận xóa; bổ sung `runningTargets` + `provider` vào snapshot, sửa bug `cachedAuth`/`nextProfileId`, gỡ khóa theo đúng `(providerId, profileId)` và cho phép `Sign in with Chrome` + `Import session` nền song song khi turn khác đang chạy.

## Thay đổi chính
1. **Backend (`launcher/electron/browser/browser-host.cjs`, `turn-tab-manager.cjs`):**
   - Xuất `provider` trong `tabSnapshot` và `runningTargets` (`{ providerId, profileId, traceId }[]`) + `manualOperation` trong `BrowserHost.snapshot()`.
   - Xóa đoạn code copy-paste lỗi `cachedAuth`/`nextProfileId` trong `createProviderProfile` và `renameProviderProfile`.
   - Cho phép `createProviderProfile` và `renameProviderProfile` chạy bất kể có turn đang chạy; `deleteProviderProfile` chỉ chặn khi chính `(providerId, profileId)` đang chạy turn (hoặc là active profile của provider đang chạy).
   - Cho phép `openLogin` / `startExternalLogin` / `completeExternalLogin` chạy nền cho profile/provider khác khi có turn đang chạy: không đổi `this.provider`/`this.view` và không gọi `withManualOperation`, import cookie trực tiếp vào `session.fromPartition(partition)` của profile đích.
2. **Renderer (`launcher/src/App.tsx`, `launcher/src/styles.css`, `launcher/src/types.ts`):**
   - Mở rộng `SetupSurface` dùng `ContentSurface wide` (`is-wide`, `1600px`) với bố cục Master–Detail 2 cột (cột trái: danh sách 6 provider có thống kê nhanh + thẻ `Core Setup` luôn thấy; cột phải: header provider + `Account Profiles` dạng CSS Grid đa cột).
   - Ghim profile `Active` lên đầu, tự hiện search + filter (`All` / `Ready` / `Limit` / `Signed out`) khi có ≥ 4 profile, tự hiện `profile.id` khi phát hiện trùng tên, thay nút xóa trực tiếp bằng modal `<dialog>` có xác nhận.
   - Bỏ `globalActionDisabled`, khóa chính xác từng nút theo `runningProfileKeys` / `runningProviderIds` kèm tooltip giải thích, thêm banner trạng thái turn đang chạy và banner `Import session` / `Cancel` cho Chrome sign-in ngay trên màn `Setup`.

## Kiểm thử
- `cd launcher && node --test tests/browser-host.test.cjs tests/renderer-wiring.test.cjs tests/turn-tab-scheduler.test.cjs tests/view-lifecycle-manager.test.cjs tests/localization.test.cjs tests/limits-store-and-profile-tab.test.cjs` — **159/159 PASS** (đã thêm test khóa theo profile, fix `ReferenceError`, đăng nhập Chrome nền song song và wiring màn `Setup` mới).
- `cd launcher && bun run build` (`tsc --noEmit` + `vite build`) — **PASS**.
