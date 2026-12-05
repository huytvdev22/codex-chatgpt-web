# [176] Tắt âm thanh toàn bộ app 100% và bổ sung nút bật/tắt trong Settings

- **Trạng thái:** `⏳ Chờ User Test & Confirm`
- **Providers / Modules:** `launcher`, `electron`, `ui`, `ai-studio`, `speech`

## ⚡ TL;DR
- **Triệu chứng:** Khi tạo voice trên Google AI Studio (`/generate-speech`), thẻ `<audio>` tự động phát (autoplay) vài giây ra loa trước khi `AiStudioSpeechWorker.pauseGeneratedAudioPlayback()` kịp bấm Pause sau bước `extractAudioPayload()`; đồng thời app chưa có cài đặt tắt tiếng toàn cục.
- **Nguyên nhân gốc rễ:** Chưa có cơ chế mute ở tầng Chromium `WebContents` (`webContents.setAudioMuted`), nên mọi tab trình duyệt (kể cả tab chính và tab chạy nền) vẫn xuất âm thanh ra thiết bị OS trong khoảng trễ chờ extract audio.
- **Cách sửa:** Tạo `AudioMuteController` gắn vào `app.on("web-contents-created")` và `webContents.getAllWebContents()` để đồng bộ `setAudioMuted` 100% trên mọi cửa sổ, tab chính, popup và tab chạy nền theo preference `muteAllAudio` (mặc định `true`), kèm công tắc bật/tắt trực tiếp trong **Settings**.

## Thay đổi
- [launcher/electron/app/audio-mute-controller.cjs](../../launcher/electron/app/audio-mute-controller.cjs): Bổ sung class `AudioMuteController` tự động áp dụng `setAudioMuted` cho mọi `WebContents` hiện có và mới tạo, đồng thời cập nhật tức thì khi người dùng đổi setting.
- [launcher/electron/infra/state-store.cjs](../../launcher/electron/infra/state-store.cjs): Thêm preference `muteAllAudio` (mặc định `true`) vào `DEFAULT_STATE` và kiểm tra kiểu boolean trong `readState`.
- [launcher/electron/main.cjs](../../launcher/electron/main.cjs) & [launcher/electron/app/ipc-router.cjs](../../launcher/electron/app/ipc-router.cjs): Khởi tạo `audioMuteController.attach()` trước khi tạo cửa sổ/view và nối `launcher:set-preference` (`muteAllAudio`) qua `syncAudioMute`.
- [launcher/src/types.ts](../../launcher/src/types.ts), [launcher/src/i18n.ts](../../launcher/src/i18n.ts) & [launcher/src/App.tsx](../../launcher/src/App.tsx): Thêm nút bật/tắt **Mute all app audio** trong `SettingsSurface`.
- [launcher/tests/audio-mute-controller.test.cjs](../../launcher/tests/audio-mute-controller.test.cjs), [launcher/tests/state.test.cjs](../../launcher/tests/state.test.cjs) & [launcher/tests/renderer-wiring.test.cjs](../../launcher/tests/renderer-wiring.test.cjs): Bổ sung unit test cho `AudioMuteController`, `stateStore` và wiring UI/IPC.
