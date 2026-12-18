# 218: Gemini Web (React Base UI) không chuyển Thinking level (`high` / `medium` / `low`) ở cả `/v2/responses` và Codex `/v1/responses`

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `gemini`, `web`, `v2-responses`, `codex`  
> **Keywords:** `GeminiCapabilityPicker`, `ensureThinkingLevel`, `clickMenuItemWithFallback`, `Base UI`, `hover submenu`, `moveMouseToLocator`, `parentMenuSelector`, `skipMouseMove`, `normalizeReasoning`

## ⚡ TL;DR
1. **Triệu chứng:** Gọi `/v2/responses` (`reasoning: "high"`) hoặc Codex `/v1/responses` (`reasoning: { effort: "high" }`) trên các profile Gemini dùng giao diện React Base UI mới (`p6`) với `gemini/4-hydrogen` / `gemini/4-neon` vẫn trả HTTP `200`, nhưng trên tab Gemini Web giữ nguyên `Thinking level` cũ (`Low` / `Medium`) mà không chuyển sang `High` và cũng không ghi log cảnh báo.
2. **Nguyên nhân gốc rễ:** `ensureThinkingLevel()` gọi `thinkingTrigger.hover()` (Playwright) làm mở hover submenu mà không cập nhật `geminiHumanDriver.lastCursorByPage`, nên ngay sau đó `clickMenuItemWithFallback()` kéo chuột Bezier từ tọa độ cũ ngoài menu (`modePickerTrigger`) làm Base UI đóng ngay hover submenu; khi `item.click()` timeout, `readState()` thấy submenu đã đóng (`!menu.isVisible()`) nên trả nhầm `"satisfied"` dù menu chính vẫn đang mở.
3. **Cách sửa:** Đồng bộ chuột tới `thinkingTrigger` (`moveMouseToLocator`) trước khi mở hover submenu, truyền `skipMouseMove: true` + `parentMenuSelector: GEMINI_SELECTORS.modeMenu` cho `clickMenuItemWithFallback()` (chỉ coi đóng menu là `"satisfied"` khi cả submenu và menu cha đều đóng, kèm tối đa 2 lần thử trong `ensureThinkingLevel`), và chuẩn hóa `.toLowerCase()` cho `reasoning` ở `RawResponsesService`.

## Thay đổi chính
- [src/adapters/gemini/capability-picker.ts](../../src/adapters/gemini/capability-picker.ts):
  - Mở rộng `clickMenuItemWithFallback()` thêm `parentMenuSelector` và `skipMouseMove` (`isMenuClosedSatisfied()` kiểm tra cả `menu` lẫn `parentMenu` đã đóng, chặn false positive `"already-satisfied"` khi submenu tự đóng mà menu chính còn mở).
  - Trong `ensureThinkingLevel()`, gọi `geminiHumanDriver.moveMouseToLocator(page, thinkingTrigger, { signal })` trước hover, bọc quy trình mở submenu + chọn mức trong vòng lặp tối đa 2 lần thử, và click item bằng `{ menuSelector: submenuSelector, parentMenuSelector: GEMINI_SELECTORS.modeMenu, skipMouseMove: true }`.
- [src/services/raw-responses-service.ts](../../src/services/raw-responses-service.ts): Chuẩn hóa `normalizeReasoning()` về chữ thường (`.trim().toLowerCase()`).
- [tests/gemini-browser-worker.test.ts](../../tests/gemini-browser-worker.test.ts): Bổ sung 2 unit test cho hover submenu React Base UI (không đóng khi di chuyển chuột tới item, và không báo nhầm `thinkingSelected: true` khi submenu đóng sớm trong lúc menu chính vẫn mở).

## Kiểm chứng
- `CODEX_CHATGPT_WEB_HOME=$(mktemp -d) bun test tests/gemini-browser-worker.test.ts tests/gemini-capability-document-cache.test.ts tests/gemini-model-provider.test.ts tests/v2-responses.test.ts`: **51/51 pass** (265 expect() calls).
- Kiểm chứng thực tế qua CDP bằng `GeminiCapabilityPicker` mới trên tab thật:
  - Profile `p6` (React Base UI, EN): `Helium Medium` → `Helium High` → `Helium Medium` → `Helium High` (`modelSelected: true, thinkingSelected: true`, `aria-label` xác nhận đổi đúng).
  - Profile `p5` (Angular UI, VI): `Helium Trung bình` → `Helium Cao` (`modelSelected: true, thinkingSelected: true`, không hồi quy).
