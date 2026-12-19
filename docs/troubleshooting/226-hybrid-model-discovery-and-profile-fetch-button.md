# 226: Hybrid Model Discovery (chỉ Gemini auto-fetch theo profile) & nút Fetch models theo profile

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `gemini`, `ai-studio`, `chatgpt`, `claude`, `models`, `launcher`  
> **Keywords:** `hasAnyDiscoveryCache`, `PER_PROFILE_AUTO_DISCOVERY_PROVIDERS`, `scheduleMissingProfileModelDiscoveries`, `scheduleProfileModelDiscovery`, `refreshModels`, `Fetch models`

## ⚡ TL;DR
1. **Triệu chứng:** Khi mở app với nhiều profile chưa có cache (ví dụ 12 profile `ai-studio` sau khi cài mới/import bundle), Launcher mở tuần tự toàn bộ profile để quét model dù phần lớn provider dùng chung danh sách model.
2. **Nguyên nhân gốc rễ:** `scheduleMissingProfileModelDiscoveries()` và `onProfileAuthenticated()` trong `launcher/electron/main.cjs` tự gọi `refreshModels()` cho mọi profile chưa có `lastRefreshedAt`, không phân biệt provider cần quét theo từng tài khoản (`gemini`) với provider dùng chung catalog (`ai-studio`, `chatgpt`, `claude`).
3. **Cách sửa:** Triển khai **Hybrid (Phương án B)**: thêm `ModelsStore.hasAnyDiscoveryCache(providerId)`, chỉ giữ auto-fetch theo từng profile chưa có cache cho `gemini`; các provider còn lại chỉ tự fetch đúng 1 profile đại diện khi cả provider chưa có cache nào (kèm guard `inFlightProviderFirstDiscovery`), và thêm nút icon **Fetch models** (`reload` spinner) ngay trên từng thẻ profile trong màn **Setup**.

## Thay đổi chính
- [models-store.cjs](../../launcher/electron/infra/models-store.cjs): Thêm `hasAnyDiscoveryCache(providerId)`.
- [main.cjs](../../launcher/electron/main.cjs): Thêm `PER_PROFILE_AUTO_DISCOVERY_PROVIDERS = new Set(["gemini"])` và `inFlightProviderFirstDiscovery`; cập nhật cả `scheduleProfileModelDiscovery` và `scheduleMissingProfileModelDiscoveries`.
- [App.tsx](../../launcher/src/App.tsx), [styles.css](../../launcher/src/styles.css): Bổ sung prop `spinning` cho `IconButton`, nút icon `Fetch models` trên từng thẻ profile ở `SetupSurface` (gọi `api.refreshModels(runtimeProviderId, profile.id)`), và thông báo ngắn gọn khi hoàn tất.
- Tests: Bổ sung test `hasAnyDiscoveryCache` trong [models-store.test.cjs](../../launcher/tests/models-store.test.cjs).

## Kiểm chứng
- `bun run --cwd launcher build` → **pass** (`tsc --noEmit` + `vite build` 949ms).
- `node --test launcher/tests/models-store.test.cjs launcher/tests/renderer-wiring.test.cjs` → **37/38 pass** (test mới `hasAnyDiscoveryCache` pass; 1 test cũ `models-store.test.cjs:17` kỳ vọng `23` thay vì `6` là pre-existing từ khi chuyển Auto-Only ở doc 220).
