# 219: Claude Web (`claude/sonnet-5.5`) không chuyển Effort sang `High` ở cả `/v2/responses` và Codex (`/v1/responses`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `claude`, `web`, `v2-responses`, `codex`  
> **Keywords:** `ClaudeCapabilityPicker`, `selectEffort`, `findSubmenuTrigger`, `openSubmenu`, `clickEffortRadio`, `EffortMedium`, `Base UI`, `clickWithVerifiedCdpFallback`

## ⚡ TL;DR
1. **Triệu chứng:** Gọi `/v2/responses` (`reasoning: "high"`) hoặc Codex `/v1/responses` (`reasoning: { effort: "high" }`) với `claude/sonnet-5.5` vẫn trả HTTP `200`, nhưng trên Claude Web trigger vẫn giữ `Model: Sonnet 5.5 Medium` (không chuyển sang `High`).
2. **Nguyên nhân gốc rễ:** `selectEffort()` lọc hàng Effort bằng `.filter({ hasText: /\beffort\b/i })`, nhưng Playwright match regex trên `textContent` bị dính liền giữa các `<span>` (`"EffortMedium"`, không có `\b` sau `Effort`) nên luôn trả `0` phần tử và thoát `false`; ngoài ra `selectEffort()` thiếu cơ chế hover/CDP fallback cho Base UI submenu trên tab nền và `isEffortApplied()` gọi `item.getAttribute()` không timeout trên item đã detach khi menu đóng (gây treo 30s).
3. **Cách sửa:** Bổ sung `findSubmenuTrigger()` đọc `innerText` (khớp `/^\s*effort(?:\b|(?=[A-Z]))/i`), mở submenu qua `openSubmenu()` (hover + `clickWithVerifiedCdpFallback`), click radio Effort qua `clickEffortRadio()` dùng `page.evaluate(...)` xác minh trực tiếp DOM (kèm `{ timeout: 1_500 }` cho mọi lệnh đọc locator) và chỉ ghi `appliedByPage` cache khi `effortAdjusted === true`.

## Thay đổi chính
- [src/adapters/claude/capability-picker.ts](../../src/adapters/claude/capability-picker.ts):
  - Thêm `EFFORT_TRIGGER_REGEX` / `MORE_MODELS_TRIGGER_REGEX` và `findSubmenuTrigger()` đọc `innerText` thay cho `.filter({ hasText: /\beffort\b/i })`.
  - Thêm `resolveSubmenu()`, `openSubmenu()` (hover + `clickWithVerifiedCdpFallback`), `clickEffortRadio()` (`page.evaluate` kiểm tra `trigger` và `[role="menu"][data-nested]` tránh treo 30s khi `item` detach, chặn false positive khi chỉ submenu đóng mà menu chính còn mở), retry tối đa 2 lần trong `selectEffort()`, và bổ sung `{ timeout: 1_500 }` cho các lệnh đọc locator.
  - Chỉ lưu `appliedByPage` cache khi `modelSelected && effortAdjusted` (xóa cache nếu `effortAdjusted === false`).
- [tests/claude-adapter-contract.test.ts](../../tests/claude-adapter-contract.test.ts): Bổ sung 2 unit test cho trường hợp `textContent = "EffortMedium"` dính chữ mở bằng hover, và trường hợp submenu không mở / trigger vẫn giữ `Medium` không được báo nhầm `effortAdjusted: true` hay lưu cache.

## Kiểm chứng
- `CODEX_CHATGPT_WEB_HOME=$(mktemp -d) bun test tests/claude-adapter-contract.test.ts`: **16/16 pass** (106 expect() calls).
- Kiểm chứng thực tế qua CDP trên tab thật (`https://claude.ai/chat/e21c4d9f-abe4-3a2b-8476-cd2c64812416`):
  - `Sonnet 5.5 Medium` → `Sonnet 5.5 High` (`602ms`, `{ modelSelected: true, effortAdjusted: true }`)
  - `Sonnet 5.5 High` → `Sonnet 5.5 Medium` (`542ms`, `{ modelSelected: true, effortAdjusted: true }`)
  - `Sonnet 5.5 Medium` → `Sonnet 5.5 High` (`597ms`, `{ modelSelected: true, effortAdjusted: true }`)
