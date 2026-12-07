# 183: Thêm model mặc định `<provider>/auto` (bỏ qua chọn model & thinking) cho toàn bộ 5 adapter

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `m365-copilot`, `ai-studio`, `gemini`, `chatgpt`, `duck-ai`, `models`, `launcher`  
> **Keywords:** `auto`, `skipCapabilitySelection`, `ModelRouteDefinition`, `m365-copilot/auto`, `ai-studio/auto`, `gemini/auto`, `chatgpt/auto`, `duck-ai/auto`, `fresh-surface-readiness`

## ⚡ TL;DR
1. **Nhu cầu:** Mỗi adapter cần có model mặc định `auto` vào trang chat và gõ/gửi ngay không mở picker chọn model hay thinking/reasoning.
2. **Thiết kế:** Thêm cờ `skipCapabilitySelection?: boolean` trên `ModelRouteDefinition`, đặt `<provider>/auto` ở đầu `routes` của cả 5 provider (đều bật mặc định, giữ nguyên các model cũ), đồng thời bảo toàn `auto` luôn `available: true` sau Auto-Discovery (`ModelConfigStore`, `models-store.cjs`).
3. **Hành vi thực thi:** `m365-copilot/auto`, `gemini/auto` (gồm `GeminiImageWorker`), `chatgpt/auto`, `duck-ai/auto` bỏ qua hoàn toàn chọn model và thinking; `ai-studio/auto` mở `/prompts/new_chat` không gắn `?model=`, bỏ qua chọn model & Thinking Level nhưng vẫn tắt 5 công tắc Tools mặc định trên Run Settings.

## Thay đổi chính
- [src/models/types.ts](../../src/models/types.ts), [src/models/model-config-store.ts](../../src/models/model-config-store.ts), [launcher/electron/infra/models-store.cjs](../../launcher/electron/infra/models-store.cjs): Thêm `skipCapabilitySelection`, chèn `<provider>/auto` ở vị trí đầu mỗi provider, giữ `auto` luôn `available: true` khi merge discovery cache, và chọn route non-auto làm fallback cho discovered models.
- [src/adapters/m365-copilot/](../../src/adapters/m365-copilot/model-provider.ts), [src/adapters/gemini/](../../src/adapters/gemini/model-provider.ts), [src/adapters/chatgpt/](../../src/adapters/chatgpt/model-provider.ts), [src/adapters/duck-ai/](../../src/adapters/duck-ai/model-provider.ts): Đổi `<PROVIDER>_DEFAULT_MODEL_SLUG` sang `<provider>/auto` và bỏ qua `CapabilityPicker` khi `skipCapabilitySelection === true`.
- [src/adapters/ai-studio/](../../src/adapters/ai-studio/model-provider.ts), [launcher/electron/browser/providers/ai-studio/ai-studio-browser-provider.cjs](../../launcher/electron/browser/providers/ai-studio/ai-studio-browser-provider.cjs), [launcher/electron/browser/fresh-surface-readiness.cjs](../../launcher/electron/browser/fresh-surface-readiness.cjs): Đổi `AI_STUDIO_DEFAULT_MODEL_SLUG = "ai-studio/auto"`, bỏ `?model=` khỏi `AI_STUDIO_NEW_CHAT_URL` / `AI_STUDIO_CHAT_URL`, cập nhật `resolveFreshTextTarget`/`matchesFreshTextTarget` chấp nhận `/prompts/new_chat`, và giữ `ensureToolsDisabled` trong `AiStudioCapabilityPicker`.
- **Kiểm chứng:** `bun run typecheck` (chỉ còn lỗi pre-existing tại `tests/release-runner-recovery.test.ts:6`), `bun run launcher:typecheck`, `bun run check:architecture`, các test model/adapter/worker dưới `CODEX_CHATGPT_WEB_HOME` cô lập và `launcher/tests/*` (trừ lỗi pre-existing tại `tests/packaging-contract.test.cjs:23`).
