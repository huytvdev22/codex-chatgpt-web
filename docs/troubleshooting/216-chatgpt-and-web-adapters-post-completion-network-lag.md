# 216: Tối ưu độ trễ hậu hoàn tất (Post-Completion Network Lag) cho ChatGPT và các Web Adapter trên `/v2/responses`

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `chatgpt`, `claude`, `gemini`, `ai-studio`, `duck-ai`, `v2-responses`  
> **Keywords:** `networkInFlight`, `completedWithTurnStateDespiteStream`, `completedWithCopyDespiteStream`, `computeAdaptivePollDelayMs`, `readInPageClipboardValue`, `domGenerating`

## ⚡ TL;DR
- **Triệu chứng:** Trên ChatGPT (`/v2/responses`), câu trả lời đã hiển thị xong trên Web UI, tắt nút Stop và bật nút Copy nhưng API vẫn bị giữ lại thêm `~2.2–3.3s` mới trả về; Claude, Gemini, AI Studio cũng tốn thêm nhịp chờ polling `450ms` và `waitForTimeout(100)` sau khi DOM xong.
- **Nguyên nhân gốc rễ:** `ChatGptDomObserver` ép `effectiveGenerating = status.isGenerating || networkInFlight` chặn mọi nhánh `isCompleted` phải chờ `POST /backend-api/f/conversation` đóng hẳn (`responseEnd` giữ mở thêm `1.6–2.6s` sau khi UI xong); đồng thời `resolveNextPollDelayMs` giãn `450ms` theo `effectiveGenerating` và các clipboard salvage đều ngủ mù `100ms` trước khi đọc in-page hook.
- **Cách sửa:** Tách `domGenerating` trên `BrowserObservation` + thêm `computeAdaptivePollDelayMs()` (giữ `450ms` khi DOM đang sinh, rút `150ms` khi DOM đã xong) và `readInPageClipboardValue()` (đọc ngay + poll `40ms`); bổ sung `completedWithTurnStateDespiteStream` (`stableCycles >= 2`) & `completedWithCopyDespiteStream` (`stableCycles >= 4`) cho ChatGPT và đồng bộ cho Claude, Gemini, AI Studio, Duck.ai.

## Chi tiết thay đổi
1. **Shared Browser Primitives (`src/adapters/web/browser/`):**
   - `base-browser-worker.ts`: thêm `domGenerating?: boolean` vào `BrowserObservation` và helper `computeAdaptivePollDelayMs()` trong `BaseWebBrowserWorker`.
   - `in-page-clipboard-hook.ts`: thêm `readInPageClipboardValue()` đọc ngay `window[resultKey]` (truyền object `{ clipboardKey }`) trước khi poll ngắn `40ms`.
2. **ChatGPT Adapter (`src/adapters/chatgpt/`):**
   - `chatgpt-dom-observer.ts`: xuất `domGenerating: status.isGenerating`, bổ sung `completedWithTurnStateDespiteStream` (`!status.isGenerating && turnState === "complete" && hasCopyControl && !hasUnclosedWebEnvelope && stableCycles >= 2`) và `completedWithCopyDespiteStream` (`stableCycles >= 4`).
   - `chatgpt-browser-worker.ts` & `chatgpt-clipboard-salvage.ts`: chuyển sang `computeAdaptivePollDelayMs()` và `readInPageClipboardValue()`.
3. **Đồng bộ các Adapter khác:**
   - **Claude** (`claude-dom-observer.ts`, `claude-browser-worker.ts`, `claude-clipboard-salvage.ts`), **Gemini** (`gemini-dom-observer.ts`, `gemini-browser-worker.ts`, `gemini-clipboard-salvage.ts`), **AI Studio** (`ai-studio-dom-observer.ts`, `ai-studio-browser-worker.ts`), **Duck.ai** (`duck-ai-dom-observer.ts`, `duck-ai-browser-worker.ts`, `duck-ai-clipboard-salvage.ts`).
   - Giữ nguyên 100% cơ chế chống bot (`GEMINI_REUSED_*_COOLDOWN_MS`, `BotGuard`/`humanPause`, `staleNetworkSettled`).

## Kết quả kiểm chứng (`POST /v2/responses`, prompt ngắn `"OK"`)
- **ChatGPT (`chatgpt/auto`):**
  - **Before:** T1 `8398ms` (`trace 6800ms`, `attempts=10`, kết thúc sau `responseEnd` `596ms`), T2 `6878ms` (`trace 6836ms`, `attempts=10`, kết thúc sau `responseEnd` `739ms` trong khi `responseEnd` trễ `2.55s` sau `prepare`).
  - **After (3 lượt liên tiếp không sleep):** T1 `7539ms` (`attempts=8`, trả về **trước `responseEnd` `1828ms`**), T2 `5817ms` (`attempts=12`, trả về **trước `responseEnd` `2106ms`**), T3 `3952ms` (`attempts=7`, trả về **trước `responseEnd` `2261ms`**) — không lỗi `composerBusy` hay `only one message at a time`.
- **Unit tests:** `154/154` pass across 8 adapter test files (`bun run scripts/build-browser-helper.ts` OK).
