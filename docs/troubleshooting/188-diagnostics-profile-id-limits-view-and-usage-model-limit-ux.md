# 188: Lưu `profileId` vào Diagnostics/Turn Traces, Thêm `--limits` vào `/diagnostics-analyzer` & Làm Rõ `Model limit` trên Tab Usage

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `ai-studio`, `gemini`, `diagnostics`, `limits`, `launcher`, `usage`  
> **Keywords:** `profileId`, `inspect-diagnostics`, `--limits`, `Model limit`, `estimateTokens`, `turnsUsed`, `daily-podcast-operator`

## ⚡ TL;DR
1. **Triệu chứng:** Khi 5/6 profile Google AI Studio chạm daily limit `gemini-2.5-pro-preview-tts`, Tab Usage gắn nhãn đỏ `Exhausted` dễ gây hiểu nhầm khóa cả tài khoản, mục `Used since reset` không đếm lượt TTS/Image (`turnsUsed: 0`), và log `response-parse.jsonl` / `turn-traces` thiếu `profileId` nên `/diagnostics-analyzer` không tra nhanh được trạng thái từng profile.
2. **Nguyên nhân gốc rễ:** `WebTurnEngine` và `TurnTraceRecorder` chưa ghi `profileId` vào bản ghi log/trace; `runSpeechTurn`/`runImageTurn` không truyền `estimateTokens: () => 0` nên `ProfileQuotaCycleStore` bỏ qua bước đếm lượt; `UsageSurface`/`App` hiển thị chung `Exhausted` / `Limit reached` cho passive cooldown `cooldown:<model>`; `inspect-diagnostics.mjs` thiếu chế độ đọc `provider-limits.json` + `profile-cooldowns.json`.
3. **Cách sửa:** Truyền `profileId` vào toàn bộ pipeline diagnostics/turn-traces + UI Diagnostics; thêm `--limits` & `--profile` cho `inspect-diagnostics.mjs` và hiển thị `Profile` ở `inspect-turn-trace.mjs`; bổ sung `estimateTokens: () => 0` cho `runSpeechTurn` & `runImageTurn`; phân biệt badge `Model limit` (tông warning kèm gợi ý các model khác vẫn dùng được) trên Tab Usage/Launcher; cập nhật runbook `/daily-podcast-operator` kiểm tra `--limits --provider ai-studio`.

## Thay đổi chính
- **Diagnostics & Turn Trace `profileId`:**
  - [src/adapters/web/diagnostics/types.ts](../../src/adapters/web/diagnostics/types.ts), [src/adapters/web/diagnostics/response-parse-log-store.ts](../../src/adapters/web/diagnostics/response-parse-log-store.ts), [src/adapters/web/diagnostics/response-parse-diagnostics.ts](../../src/adapters/web/diagnostics/response-parse-diagnostics.ts), [src/adapters/web/execution/turn-trace-recorder.ts](../../src/adapters/web/execution/turn-trace-recorder.ts), [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts), [src/assistant/assistant-responses-service.ts](../../src/assistant/assistant-responses-service.ts).
  - Launcher UI: [launcher/src/types.ts](../../launcher/src/types.ts), [launcher/electron/infra/response-parse-store.cjs](../../launcher/electron/infra/response-parse-store.cjs), [launcher/src/components/ResponseParseSurface.tsx](../../launcher/src/components/ResponseParseSurface.tsx).
- **Skill `/diagnostics-analyzer` & `/daily-podcast-operator`:**
  - [.agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs](../../.agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs): Thêm `--limits` (`--quotas`) và `--profile <id>`.
  - [.agents/skills/diagnostics-analyzer/scripts/inspect-turn-trace.mjs](../../.agents/skills/diagnostics-analyzer/scripts/inspect-turn-trace.mjs) & [.agents/skills/diagnostics-analyzer/SKILL.md](../../.agents/skills/diagnostics-analyzer/SKILL.md).
  - `~/.gemini/config/skills/daily-podcast-operator/SKILL.md`: Thêm mục 1b kiểm tra hạn mức & cooldown profile Google AI Studio trước khi chạy hàng loạt hoặc retry lỗi quota/auth.
- **Usage UX & Cycle Turn Counting:**
  - [src/adapters/ai-studio/index.ts](../../src/adapters/ai-studio/index.ts) (`runSpeechTurn`) & [src/adapters/gemini/index.ts](../../src/adapters/gemini/index.ts) (`runImageTurn`): Thêm `estimateTokens: () => 0`.
  - [launcher/src/components/UsageSurface.tsx](../../launcher/src/components/UsageSurface.tsx), [launcher/src/App.tsx](../../launcher/src/App.tsx), [launcher/src/i18n.ts](../../launcher/src/i18n.ts), [launcher/src/styles.css](../../launcher/src/styles.css): Nhãn `Model limit` cho passive `cooldown:*` và hiển thị gọn `X turns` khi `tokensUsed === 0`.
