# 166: `TurnTabManager` đóng nhầm tab `:assistant` khi AI Studio Turn 1 chưa kịp có `/prompts/{id}` (`rp_505e611b`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `assistant`, `ai-studio`, `launcher`, `electron`  
> **Keywords:** `TurnTabManager`, `isAssistantTab`, `connectorIdentity`, `endTurn`, `beginTurn`, `persistent conversation id`

## ⚡ TL;DR
1. **Triệu chứng:** Ở lượt Turn 1 của `codex-assistant` trên AI Studio (`rp_545f1d83`), Google AI Studio chưa kịp đổi URL sang `/prompts/{id}` nên `conversationId` là `undefined`; sang Turn 2 (`rp_505e611b`, gửi `<tool_result>`), Launcher mở một đoạn chat mới trắng trên AI Studio khiến model báo mất ngữ cảnh ban đầu.
2. **Nguyên nhân gốc rễ:** `TurnTabManager.endTurn()` kiểm tra `requiresConversationIdBinding = Boolean(tab.connectorIdentity) || conversationId !== undefined`, gộp cả tab `:assistant` (`connectorIdentity = "ai-studio:assistant"`) vào ràng buộc chặt của M365 connector nên ép `status = "failed"` và gọi `removeTurnTab()` hủy mất tab Turn 1; đồng thời `beginTurn()` cũng đòi `tab.connectorBound === true`.
3. **Cách sửa:** Miễn trừ `isAssistantTab(tab)` khỏi ràng buộc bắt buộc phải có `conversationId` khi kết thúc Turn 1 trong `TurnTabManager.endTurn()` và cho phép `beginTurn()` tái sử dụng tab `ready` của `:assistant` khớp `conversationKey` (khi URL chuyển sang `/prompts/{id}` muộn hơn, `syncAiStudioConversationBinding` vẫn tự bind xuống disk).

## Thay đổi chính
- [launcher/electron/browser/turn-tab-manager.cjs](../../launcher/electron/browser/turn-tab-manager.cjs): Tách `requiresStrictConnectorBinding = Boolean(tab.connectorIdentity) && !isBotAssistantTab` trong `endTurn()` và cho phép `isAssistantTab(tab)` vượt check `tab.connectorBound === true` trong `beginTurn()`, đồng thời giữ nguyên ràng buộc chặt cho non-assistant connector (M365).
- [launcher/tests/browser-host.test.cjs](../../launcher/tests/browser-host.test.cjs): Thêm test xác nhận tab `ai-studio:assistant` chưa có `conversationId` vẫn được giữ `ready` và tái sử dụng ở Turn 2, còn `m365-copilot` thiếu `conversationId` vẫn fail/đóng như cũ.
- **Kiểm chứng:** 79/79 tests `launcher/tests/browser-host.test.cjs` PASS, `bun run launcher:typecheck` và `bun run launcher:build` PASS.
