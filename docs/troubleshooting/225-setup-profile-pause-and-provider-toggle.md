# 225: Tạm tắt/bật lại (Pause/Resume) profile và Provider ngay trong Setup (không cần xóa)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `launcher`, `electron`, `failover`, `models`, `limits`  
> **Keywords:** `disabled`, `Pause`, `Resume`, `setProviderProfileDisabled`, `toggleProviderModels`, `ExternalAuthRefreshScheduler`, `ProfileFailoverCoordinator`

## ⚡ TL;DR
1. **Triệu chứng:** Không có cách tạm ngưng 1 profile (khi bị limit dài/checkpoint) hoặc tạm tắt 1 provider ngay trong màn **Setup** mà không phải xóa đi đăng nhập lại.
2. **Nguyên nhân gốc rễ:** Model dữ liệu `providerProfiles` chưa có cờ `disabled?: boolean`; các luồng failover/load-balance, `ExternalAuthRefreshScheduler`, model discovery và limits duyệt tất cả profile `authenticated`.
3. **Cách sửa:** Bổ sung cờ tùy chọn `disabled?: boolean` (mặc định `false`, ngủ đông hoàn toàn: giữ nguyên cookies/`chrome-login-profiles` nhưng bỏ qua khỏi failover, load-balance, `silentRefresh`, model discovery và limits); nút `Disable/Enable provider` trong **Setup** tái sử dụng trực tiếp `modelsStore.toggleProviderModels` (1 nguồn chân lý duy nhất với tab **Models**).

## Thay đổi chính
- [state-store.cjs](../../launcher/electron/infra/state-store.cjs), [base-browser-provider.cjs](../../launcher/electron/browser/providers/base-browser-provider.cjs), [browser-host.cjs](../../launcher/electron/browser/browser-host.cjs): Lưu cờ `disabled?: true`, thêm `setProfileDisabled`/`isProfileDisabled`/`setProviderProfileDisabled` (chặn khi đang chạy turn hoặc Chrome login active, invalidate `freshSurfacePool`, tự chuyển sang profile enabled khác nếu đang pause profile active).
- [external-auth-refresh-scheduler.cjs](../../launcher/electron/browser/external-auth-refresh-scheduler.cjs), [main.cjs](../../launcher/electron/main.cjs), [profile-bundle-service.cjs](../../launcher/electron/browser/profile-bundle-service.cjs): Bỏ qua profile `disabled` khi `silentRefresh` và quét model lúc startup; giữ cờ `disabled` khi export/import `.codexprofiles`.
- [launcher-browser-host.ts](../../src/launcher-browser-host.ts), [profile-failover-coordinator.ts](../../src/limits/profile-failover-coordinator.ts), [model-management-service.ts](../../src/services/model-management-service.ts), [limit-management-service.ts](../../src/services/limit-management-service.ts): Parse `disabled` từ descriptor và loại khỏi failover, load-balance, model discovery và limits.
- [ipc-router.cjs](../../launcher/electron/app/ipc-router.cjs), [preload.cjs](../../launcher/electron/preload.cjs), [types.ts](../../launcher/src/types.ts), [App.tsx](../../launcher/src/App.tsx), [styles.css](../../launcher/src/styles.css): Thêm IPC `launcher:set-provider-profile-disabled`, nút icon Pause/Resume trên từng thẻ profile, filter pill `Paused`, badge `Disabled in Codex` / `All profiles paused`, và nút `Disable provider` / `Enable provider` đồng bộ với tab **Models**.
- Tests: Bổ sung test `disabled` flag trong [state.test.cjs](../../launcher/tests/state.test.cjs).

## Kiểm chứng
- `bun run --cwd launcher build` → **pass** (`tsc --noEmit` + `vite build` 975ms).
- `node --test launcher/tests/state.test.cjs launcher/tests/browser-host.test.cjs launcher/tests/browser-providers.test.cjs launcher/tests/external-auth-refresh-scheduler.test.cjs launcher/tests/profile-bundle-service.test.cjs launcher/tests/renderer-wiring.test.cjs` → **pass** (156/156 + 44/44 lần rerun sau bổ sung test).
- `bun test tests/launcher-browser-host.test.ts` → **21/21 pass**.
