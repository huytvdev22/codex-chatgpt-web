# 159: Tắt Codex tự kích hoạt auto-compact trên mọi adapter (`CODEX_AUTO_COMPACT_DISABLED_LIMIT`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `models`, `catalog`, `duck-ai`  
> **Keywords:** `auto_compact_token_limit`, `CODEX_AUTO_COMPACT_DISABLED_LIMIT`, `BaseModelProvider`, `catalog.json`, `Summarize and Continue`

## ⚡ TL;DR
1. **Triệu chứng:** Khi hội thoại dài (ví dụ Duck.ai báo `Conversation limit: 90–100%` hoặc vượt `auto_compact_token_limit` của model), Codex CLI tự động kích hoạt Remote Compaction xen ngang luồng xử lý, kể cả khi lượt vừa rồi model trả về `tool_calls`.
2. **Nguyên nhân gốc rễ:** `BaseModelProvider.buildCatalogModel()` xuất `auto_compact_token_limit` bằng `route.autoCompactTokenLimit` (90% của `context_window`) vào `catalog.json` và `/v1/models` cho mọi adapter, khiến Codex CLI tự gọi compact ngay khi chạm ngưỡng.
3. **Cách sửa:** Đặt `auto_compact_token_limit: CODEX_AUTO_COMPACT_DISABLED_LIMIT` (`999_999_999`) trong `BaseModelProvider.buildCatalogModel()` và `isCatalogSynced()` tại [base-model-provider.ts](../../src/models/base-model-provider.ts) để áp dụng đồng bộ cho mọi adapter (tự cập nhật lại `catalog.json` cũ mà vẫn giữ nguyên `context_window` và lệnh `/compact` thủ công).

## Thay đổi chính
- [src/models/base-model-provider.ts](../../src/models/base-model-provider.ts): Thêm `CODEX_AUTO_COMPACT_DISABLED_LIMIT = 999_999_999` và dùng trong `buildCatalogModel()` + `isCatalogSynced()`.
- **Kiểm thử:** [tests/model-catalog.test.ts](../../tests/model-catalog.test.ts), [tests/model-config-store.test.ts](../../tests/model-config-store.test.ts).
