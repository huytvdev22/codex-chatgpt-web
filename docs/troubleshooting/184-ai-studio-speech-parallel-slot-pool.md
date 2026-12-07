# 184: API tạo voice AI Studio chạy tuần tự khi gọi song song nhiều luồng (`SpeechSurfaceSlotPool`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `ai-studio`, `speech`, `launcher`, `web`  
> **Keywords:** `runSpeechTurn`, `SPEECH_TTS`, `SpeechSurfaceSlotPool`, `buildSpeechConversationKeySource`, `TurnTabManager`, `browser.turn_wait_same_key`, `x-codex-conversation-key`, `Daily Podcast Studio`

## ⚡ TL;DR
1. **Triệu chứng:** Khi client (vd. Daily Podcast Studio `ForEach` 4 luồng) gọi đồng thời nhiều request `POST /v1beta/models/:model:streamGenerateContent`, Launcher chỉ mở 1 tab AI Studio `/generate-speech` và xử lý tuần tự từng chunk một.
2. **Nguyên nhân gốc rễ:** `AiStudioAdapter.runSpeechTurn` gán cứng cùng 1 `conversationKeySource` theo `(profileId, modelId)` (`speech:<profileId>:<modelId>`), nên `TurnTabManager.beginTurn` xếp hàng mọi request sau vào nhánh `runningSameKey` (`browser.turn_wait_same_key`) chờ tab đầu hoàn tất để tái sử dụng.
3. **Cách sửa:** Tạo [speech-surface-slot-pool.ts](../../src/adapters/ai-studio/speech-surface-slot-pool.ts) (`SpeechSurfaceSlotPool` + `buildSpeechConversationKeySource`) và tích hợp vào `AiStudioAdapter.runSpeechTurn` để tự cấp slot động (`slot 0` giữ nguyên key cũ, `slot >= 1` gắn `:slot-N`, giải phóng ở `finally` để tái sử dụng tab) đồng thời hỗ trợ header `x-codex-conversation-key`.

## Thay đổi chính
- [src/adapters/ai-studio/speech-surface-slot-pool.ts](../../src/adapters/ai-studio/speech-surface-slot-pool.ts): Pool cấp phát chỉ số slot nhỏ nhất đang rảnh theo `(profileId, modelId)` với hàm `release()` idempotent và hàm dựng key `buildSpeechConversationKeySource`.
- [src/adapters/ai-studio/index.ts](../../src/adapters/ai-studio/index.ts): Tích hợp `SpeechSurfaceSlotPool` và đọc `x-codex-conversation-key` trong `AiStudioAdapter.runSpeechTurn`, đảm bảo `slotLease?.release()` luôn chạy trong `finally` để tránh rò rỉ slot khi lỗi/abort.
- [tests/gemini-speech.test.ts](../../tests/gemini-speech.test.ts): Bổ sung test cho `SpeechSurfaceSlotPool`, `buildSpeechConversationKeySource`, và chạy 4 request `runSpeechTurn` song song + tái sử dụng slot + giải phóng slot khi fail + header `x-codex-conversation-key`.
- **Kiểm chứng:** `bun test tests/gemini-speech.test.ts tests/ai-studio-adapter.test.ts tests/profile-failover.test.ts`, `bun run check:architecture`, và `bun run typecheck`.
