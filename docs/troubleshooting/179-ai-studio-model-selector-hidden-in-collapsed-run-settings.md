# 179 — Lỗi không tìm thấy `ms-model-selector` trên AI Studio ở Turn 2+ khi Run Settings panel bị đóng

- **Trạng thái:** ⏳ Chờ User Test & Confirm
- **Providers / Phạm vi:** `ai-studio`, `web`, `playwright`, `launcher`
- **Keywords:** `ms-model-selector`, `ms-right-side-panel`, `runsettings-toggle-button`, `Toggle run settings panel`, `AiStudioCapabilityPicker`, `AiStudioModelDiscovery`

## ⚡ TL;DR
1. **Triệu chứng:** Turn 1 (`/prompts/new_chat?model=...`) chạy thành công nhưng sang Turn 2+ (`/prompts/{id}`) báo lỗi `Không tìm thấy bộ chọn model (ms-model-selector) trên Google AI Studio để chuyển sang 'Gemini 4 Hydrogen'`.
2. **Nguyên nhân gốc rễ:** Khi cửa sổ Launcher ở kích thước hẹp (vd `790×568`) hoặc `ms-right-side-panel` bị thu gọn, Angular không mount `ms-model-selector` vào DOM; nút mở thật là `button.runsettings-toggle-button` (`aria-label="Toggle run settings panel"`), trong khi `AiStudioCapabilityPicker` thiếu selector này và chỉ gọi mở panel ở bước tắt Tools chứ không mở trước bước kiểm tra/chọn model.
3. **Cách sửa:**
   - Cập nhật `AI_STUDIO_RUN_SETTINGS_TOGGLE_SELECTORS` (thêm `button.runsettings-toggle-button`, `Toggle run settings panel`) và `AI_STUDIO_RUN_SETTINGS_CLOSE_SELECTORS` trong [capability-picker.ts](../../src/adapters/ai-studio/capability-picker.ts), tự mở panel qua `ensureRunSettingsPanelOpen` trước bước kiểm tra/chọn model và đóng lại trong `finally` qua `closeRunSettingsPanelIfOpened`.
   - Áp dụng tương tự trong [model-discovery.ts](../../src/adapters/ai-studio/model-discovery.ts) khi quét danh sách model lúc panel đang đóng.
   - Bổ sung unit test tại [ai-studio-adapter.test.ts](../../tests/ai-studio-adapter.test.ts).
