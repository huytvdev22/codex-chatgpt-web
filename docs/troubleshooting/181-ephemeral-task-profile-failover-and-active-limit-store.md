# 181: Khép kín Auto-Switch Profile (Common) cho Ephemeral Tasks (Image/TTS) & Active `LimitStore`

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `gemini`, `ai-studio`, `limits`, `web`, `images`, `speech`  
> **Keywords:** `runEphemeralSurfaceTask`, `ProfileFailoverCoordinator`, `LimitStore`, `resolveInitialProfile`, `runImageTurn`, `runSpeechTurn`, `QUOTA_PROFILE_FAILOVER`

## ⚡ TL;DR
1. **Triệu chứng:** `WebTurnEngine.runEphemeralSurfaceTask` (đường chạy của `GeminiAdapter.runImageTurn` và `AiStudioAdapter.runSpeechTurn`) đứng ngoài `ProfileFailoverCoordinator` nên gặp limit không tự chuyển profile/ghi cooldown; đồng thời `resolveInitialProfile()` và `pickNextAvailableProfile()` chưa đọc trạng thái `exhausted` từ Active `LimitStore` (Tab Usage) nên lượt mới vẫn lao vào account đã hết quota rồi mới fail.
2. **Nguyên nhân gốc rễ:** `runEphemeralSurfaceTask` chỉ acquire/release tab đúng 1 lần; `ProfileFailoverCoordinator` mới kiểm tra `ProfileCooldownStore` (bị động) mà chưa kiểm tra Active `LimitStore` (loại trừ `cooldown:*` passive record và `scopeNote` không áp dụng web chat).
3. **Cách sửa:** Bổ sung `isProfileActivelyExhausted()` vào `ProfileFailoverCoordinator` (đọc Active `LimitStore` theo `resetAt`/`resetText`/TTL 6h, bỏ qua passive cooldown & WHAM `scopeNote`), thêm tùy chọn `failover` + vòng lặp chuyển profile cho `runEphemeralSurfaceTask`, và gắn vào `GeminiAdapter.runImageTurn` + `AiStudioAdapter.runSpeechTurn` (giữ nguyên không failover cho `discoverModels`/`checkUsageLimit`).

## Thay đổi chính
- [src/limits/profile-failover-coordinator.ts](../../src/limits/profile-failover-coordinator.ts): Thêm `findActiveLimitRecord()`, `isProfileActivelyExhausted()`, `isProfileUnavailable()`, thay thế tại `resolveInitialProfile()` và `pickNextAvailableProfile()`.
- [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts): Mở rộng `runEphemeralSurfaceTask` nhận `options.failover`, hàm `initialUrl`/`conversationKeySource` theo `{ profileId, failoverAttempt }`, gọi `resolveInitialProfile`, `recordTurnSuccess`, `handleQuotaFailure` (release `retainOverride: false` trước khi đổi profile).
- [src/adapters/gemini/index.ts](../../src/adapters/gemini/index.ts) & [src/adapters/ai-studio/index.ts](../../src/adapters/ai-studio/index.ts): Bật `options.failover` cho `runImageTurn` (khóa `pinned` khi sửa tiếp `existingConversationId` không đính kèm ảnh; bỏ conv cũ khi failover tạo ảnh mới) và `runSpeechTurn`.
- **Kiểm chứng:** 122/122 tests trên 9 suites liên quan PASS; `check:circular` PASS; `tsc --noEmit` 0 lỗi ở toàn bộ `src/` và `tests/profile-failover.test.ts` (chỉ còn 1 lỗi pre-existing tại `tests/release-runner-recovery.test.ts`).
