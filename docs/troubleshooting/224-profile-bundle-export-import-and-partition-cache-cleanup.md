# 224: Export/Import profile bundle mã hóa, dọn cache `Partitions/` và xóa sạch partition khi xóa profile

> **Trạng thái:** ✅ Đã Confirm  
> **Providers:** `all-providers`, `launcher`, `electron`, `storage`, `profiles`  
> **Keywords:** `Partitions`, `Cache`, `Code Cache`, `disk-cache-size`, `PartitionStorageService`, `ProfileBundleService`, `.codexprofiles`, `AES-256-GCM`, `deleteProviderProfile`

## ⚡ TL;DR
1. **Triệu chứng:** `userData/Partitions/` phình tới ~15.49 GB (35 thư mục) và không có công cụ export/import nhẹ danh sách profile + phiên đăng nhập sang máy khác; xóa profile xong vẫn còn sót thư mục partition và cache.
2. **Nguyên nhân gốc rễ:** 98% dung lượng `Partitions/` là `Cache` (7.77 GB) + `Code Cache` (7.42 GB) do Electron không giới hạn `--disk-cache-size` và chưa có `clearCache()`/`clearCodeCaches()`; `deleteProviderProfile()` chỉ gọi `clearStorageData()` mà không dọn cache hay thư mục `Partitions/<name>`.
3. **Cách sửa:** Tạo `PartitionStorageService` (báo cáo/dọn cache giữ nguyên cookies, xóa orphan partition, dọn sạch khi xóa profile) + giới hạn `--disk-cache-size=64MB` / `--media-cache-size=16MB`; tạo `ProfileBundleService` export/import `.codexprofiles` (metadata + cookies, bắt buộc mã hóa `AES-256-GCM` + `scrypt` khi kèm session); thêm UI `ProfilesDataSection` trong Settings.

## Thay đổi chính
- [partition-storage-service.cjs](../../launcher/electron/browser/partition-storage-service.cjs): Báo cáo dung lượng active cache/orphan/`chrome-login-profiles`, `clearCaches()` giữ nguyên cookies/localStorage, `removeOrphanPartitions()`, `purgeDeletedPartition()`.
- [profile-bundle-service.cjs](../../launcher/electron/browser/profile-bundle-service.cjs): Export/Import logical profile bundle (`.codexprofiles`), chế độ `merge`/`replace`, bắt buộc passphrase >= 6 ký tự khi kèm session cookies (`scrypt` + `aes-256-gcm`).
- [browser-host.cjs](../../launcher/electron/browser/browser-host.cjs): Cập nhật `deleteProviderProfile()` gọi `purgeDeletedPartition()`; thêm `listAllActivePartitions()`, `getStorageReport()`, `clearPartitionCaches()`, `removeOrphanPartitions()`, `exportProfileSessionData()`, `applyImportedProfile()`.
- [main.cjs](../../launcher/electron/main.cjs), [ipc-router.cjs](../../launcher/electron/app/ipc-router.cjs), [preload.cjs](../../launcher/electron/preload.cjs): Thêm `configureDiskCachePolicy()`, nối `PartitionStorageService`, `ProfileBundleService` và 6 IPC handler (`launcher:storage-*`, `launcher:profiles-*`).
- [ProfilesDataSection.tsx](../../launcher/src/components/ProfilesDataSection.tsx), [types.ts](../../launcher/src/types.ts), [App.tsx](../../launcher/src/App.tsx), [styles.css](../../launcher/src/styles.css): Thêm 2 card trong Settings (**Profile Backup & Transfer** và **Browser Storage & Cache**).
- Tests: [partition-storage-service.test.cjs](../../launcher/tests/partition-storage-service.test.cjs), [profile-bundle-service.test.cjs](../../launcher/tests/profile-bundle-service.test.cjs), cập nhật sandbox mock ở [renderer-wiring.test.cjs](../../launcher/tests/renderer-wiring.test.cjs).

## Kiểm chứng
- `node --test launcher/tests/partition-storage-service.test.cjs launcher/tests/profile-bundle-service.test.cjs launcher/tests/browser-host.test.cjs launcher/tests/browser-providers.test.cjs launcher/tests/renderer-wiring.test.cjs launcher/tests/state.test.cjs launcher/tests/localization.test.cjs` → **162 pass, 0 fail**.
- `bun run launcher:typecheck && bun run --cwd launcher build` → **pass** (`tsc --noEmit` + `vite build`).
