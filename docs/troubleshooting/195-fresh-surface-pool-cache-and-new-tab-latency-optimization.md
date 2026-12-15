# 195 — Tối ưu tốc độ mở cuộc trò chuyện mới qua FreshSurfacePool, CDP Pool & Capability Picker

**Trạng thái:** ⏳ Chờ User Test & Confirm
**Ngày:** 2026-12-15
**Phạm vi:** `launcher/electron/browser/fresh-surface-pool.cjs`, `launcher/electron/browser/fresh-prewarm-policy.cjs`, `launcher/electron/browser/fresh-surface-readiness.cjs`, `launcher/electron/browser/turn-tab-manager.cjs`, `launcher/electron/browser/browser-host.cjs`, `launcher/electron/browser/providers/base-browser-provider.cjs`, `launcher/electron/browser/providers/duck-ai/duck-ai-browser-provider.cjs`, `src/launcher-cdp-pool.ts`, `src/adapters/chatgpt/capability-picker.ts`, `src/adapters/gemini/capability-picker.ts`, `src/adapters/ai-studio/ai-studio-human-timing.ts`, `src/adapters/ai-studio/ai-studio-browser-worker.ts`

## ⚡ TL;DR
- **Triệu chứng:** Mở cuộc trò chuyện mới ở mọi adapter đều load lại từ đầu (`acquireMs` 2.2s–4.0s, `timeToSubmitMs` 6.7s–8.4s trên ChatGPT/Gemini/AI Studio); `FreshSurfacePool` gần như miss/skip hoàn toàn sau 60s hoặc khi giữ nhiều tab retained.
- **Nguyên nhân gốc rễ:** TTL pool chỉ 60s và chỉ prewarm sau Turn 1; trần RAM `1536 MiB` của `FreshPrewarmPolicy` thấp hơn mức dùng thực tế của retained tabs nên bỏ đói pool (`fresh_prewarm_skipped`); `Duck.ai` chưa đánh dấu `requiresAuthentication() = false`; `LauncherCdpPool` ngắt kết nối sau 15s; và các capability picker/BotGuard chờ timeout cố định dài.
- **Cách sửa:** Nâng TTL pool lên 10 phút kèm ngủ đông `setBackgroundThrottling(true)`, tự động thu hồi retained tab cũ khi `memory_pressure`, kích hoạt `scheduleActiveProviderPrewarm` khi đổi provider/profile/silent-refresh và sau mỗi lượt hoàn tất, mở `requiresAuthentication() = false` cho Duck.ai, bật `v8CacheOptions: "bypassHeatCheck"`, fast-verify khi claim (`skipAuthProbe`), tăng CDP pool idle lên 5 phút, và rút ngắn timeout click/BotGuard fallback.

## Ghi chú baseline trước tối ưu (`ecbbfd5d-e631-47c5-920d-b45b31f58c78`)
- `claude`: `cold` (`acquire=314ms`, `toSubmit=2.40s`), `consecutive-12s` hit `fresh_pool` (`acquire=3ms`, `toSubmit=981ms`), `after-ttl-68s` dính `fresh_expired` (`acquire=204ms`, `toSubmit=2.20s`).
- `chatgpt` / `gemini` / `ai-studio`: 5 lần `fresh_prewarm_skipped` do renderer RAM lên `2735.2 MiB` với 9 retained tabs; `acquire=1.48s–4.01s`, `modelSelectionMs` ở ChatGPT/Gemini `2.76s–3.82s`.
- `duck-ai`: không tạo prewarm do chưa bypass `authenticatedByProvider`.

## Đối chiếu đo After (`9ee91c76-51fb-445e-b667-cb5c86d988a5`)
- **Cải thiện đạt được:**
  - `fresh_prewarm_skipped`: **5 → 0 lần**; `fresh_expired`: **1 → 0 lần**.
  - `cdpConnectionMs` khi mở tab mới sau đó giảm mạnh (`chatgpt`: `688ms → 31ms`; `ai-studio`: `1.09s → 70ms`).
  - `duck-ai` giảm `acquireMs` (`cold`: `1.13s → 526ms`, `12s`: `515ms → 294ms`), `toSubmitMs` (`2.75s/2.36s → 2.13s/1.92s`).
  - `ai-studio` bắt đầu prewarm thành công (`fresh_prewarm_ready` `3.07s`); đỉnh RAM giảm `3134.3 MiB → 2753.5 MiB` (renderer `2735.2 → 2325.4 MiB`).
- **3 nguyên nhân mới lộ ra ở bài đo After làm các adapter chạy nối tiếp chưa hit `fresh_pool`:**
  1. `trySilentRefreshExternalProfileForHost` dùng `|| activeProfileId === cleanProfileId` thay vì chỉ khi `host.provider === providerObj.id`, khiến background proactive refresh cho `ai-studio/p11` đá bay tab `claude/default` đang standby (làm `claude/after-ttl-68s` rơi về `cold`).
  2. `FreshSurfacePool` giới hạn `DEFAULT_FRESH_POOL_LIMIT = 2` và không evict entry cũ khi đầy: 2 slot bị `claude/default` + `ai-studio/p11` chiếm hết nên `chatgpt`/`gemini`/`ai-studio/p12` không reserve được; ngoài ra `ai-studio/p11` được prewarm với URL gốc `/prompts/new_chat` nên miss khi turn yêu cầu `?model=gemini-4-hydrogen`.
  3. `duck-ai` prewarm fail vì `occupied_dom` (`10.36s`) do partition `persist:` tự khôi phục giao diện/nút `Copy to clipboard` trên trang chủ.

## Đối chiếu đo After v2 (`bb347374-28db-4253-a69d-1a1b47084c48`) sau khi vá 3 nút thắt trên
- `claude/consecutive-12s`: **HIT `fresh_pool`** (`acquire=11ms`, `cdp=18ms`, `modelSel=206ms`, `toSubmit=1.16s`).
- `claude/after-ttl-68s`: **HIT `fresh_pool`** (`acquire=8ms`, `cdp=43ms`, `modelSel=180ms`, `toSubmit=1.24s` vs Baseline `cold` `2.20s`).
- `chatgpt/consecutive-12s`: **HIT `fresh_pool`** qua Load Balance (`prewarmProfileId`): `acquire` **`3.03s → 7ms`**, `cdp` **`688ms → 44ms`**, `modelSel` **`2.76s → 92ms`**, `toSubmit` **`7.94s → 1.67s`** (nhanh hơn **4.75×**); đồng thời `fresh_prewarm_ready` cho cả `default` (`1.60s`) và `p2` (`1.63s`).
- `gemini`, `ai-studio`, `duck-ai` trong phiên đo này bị lỗi upstream (`4 Hydrogen` picker timeout, `Selected model is at capacity`, `duck-ai` timeout 204s ở lượt 1) nên không hoàn tất lượt 1 để trigger post-turn prewarm; `duck-ai` không còn báo `fresh_prewarm_failed (occupied_dom)`.
- Tài nguyên cuối phiên: `retainedTabs` max `9 → 5` (cuối phiên `3`), `workingSet` cuối phiên `1857.2 MiB` (renderer `1465.6 MiB`) khi giữ `preloadedTabs = 2`.
