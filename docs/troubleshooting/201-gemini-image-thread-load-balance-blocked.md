# 201: Gemini Image không load-balance ảnh đầu tiên khi request có `threadId` (`conversationKey`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `gemini`, `images`, `limits`, `web`  
> **Keywords:** `GeminiAdapter.runImageTurn`, `allowLoadBalance`, `conversationKey`, `threadId`, `ImagesService`, `ProfileFailoverCoordinator`

## ⚡ TL;DR
1. **Triệu chứng:** Đã bật `loadBalanceProfiles` và `loadBalanceProviders` có `"gemini"`, nhưng khi tạo chuỗi ảnh theo `threadId`, ảnh đầu tiên vẫn luôn chạy vào `activeProfileId` trên Launcher thay vì chia tải sang profile ít lượt hơn.
2. **Nguyên nhân gốc rễ:** `ImagesService` luôn tự tạo `conversationKey = "image:<threadId>"` ngay từ ảnh đầu tiên; trong khi `GeminiAdapter.runImageTurn` lại kiểm tra `!request.conversationKey` để gán `allowLoadBalance`, khiến ảnh đầu bị tắt load-balance và không bao giờ vào nhánh `canLoadBalance` của `ProfileFailoverCoordinator`.
3. **Cách sửa:** Bỏ điều kiện `!request.conversationKey` trong `GeminiAdapter.runImageTurn` (`allowImageLoadBalance = !profileId && !requiresExistingConversation`), để ảnh đầu của thread mới được load-balance rồi tự bind sticky `threadId` cho các ảnh sau đi tiếp cùng conversation Gemini.

## Thay đổi chính
- [src/adapters/gemini/index.ts](../../src/adapters/gemini/index.ts): Đổi `isIndependentImage` thành `allowImageLoadBalance = !profileId && !requiresExistingConversation`, giữ `failover.threadId` theo `request.conversationKey` để `ProfileFailoverCoordinator.resolveInitialProfile` load-balance ở ảnh đầu và bám sticky ở các ảnh kế tiếp cùng thread.
- [tests/gemini-adapter.test.ts](../../tests/gemini-adapter.test.ts) & [tests/profile-failover.test.ts](../../tests/profile-failover.test.ts): Bổ sung test kiểm chứng ảnh đầu có `conversationKey` theo `threadId` vẫn bật `allowLoadBalance: true`, còn ảnh sau có `existingConversationId` hoặc `explicitProfileId` thì khóa profile.
- **Kiểm chứng:** `bun test tests/gemini-adapter.test.ts tests/images-service.test.ts tests/profile-failover.test.ts` (41/41 PASS), `bun run check:circular` PASS, `bun run typecheck` 0 lỗi ở `src/` và các file test đã sửa (chỉ còn 1 lỗi pre-existing tại `tests/release-runner-recovery.test.ts:6`).
