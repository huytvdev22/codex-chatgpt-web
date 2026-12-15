---
name: performance-benchmark
description: >-
  Runbook đo Performance Before/After trên Electron Launcher (`PerformanceStore`)
  bằng Codex CLI cho tất cả adapter (`claude`, `chatgpt`, `gemini`, `ai-studio`,
  `duck-ai`, `m365-copilot`). Dùng trước và sau khi tối ưu độ trễ mở tab,
  `FreshSurfacePool`, CDP pool hoặc `capability-picker`.
---

# Đo Performance Before / After Trên Launcher

Dùng quy trình này để thu số liệu thực tế từ `PerformanceStore` của Launcher (giống hệt dữ liệu hiển thị trên tab **Performance** của UI) và kiểm chứng bằng `launcher.jsonl`.

> **Ràng buộc:** Không in `control.token` ra stdout/file báo cáo. Chỉ viết script phụ trợ bằng Node.js/Bun (không dùng Python).

## 1. Kiểm tra điều kiện & Sao lưu lịch sử

1. Đọc `~/.codex-m365-copilot/runtime/launcher-browser.json` (tìm `pid`, `control.endpoint`, `control.token`, `providerProfiles`).
2. Xác nhận Launcher rảnh và store sẵn sàng:
   - `GET http://127.0.0.1:17841/healthz` → `status === "ok"` và `active_browser_turns === 0`.
   - `GET <control.endpoint>/v1/performance/status` → `recordingId === null` và `storageError === false`.
3. **Sao lưu tối đa 6 phiên cũ:** `PerformanceStore` tự xoay vòng ở 6 phiên. Trước khi `POST /v1/performance/start`, gọi `GET /v1/performance/sessions`, tải từng phiên qua `GET /v1/performance/sessions/<id>` và lưu ra `output/performance/<nhãn>-<timestamp>/backup-existing/`.

## 2. Chọn kịch bản đo phù hợp

- **Nếu chỉ đo `B01`–`B06` chuẩn** cho `chatgpt | gemini | ai-studio | m365`: dùng `bun run scripts/performance-benchmark.ts --case <CASE> --provider <PROVIDER> ...`.
- **Nếu đo đa adapter gồm cả `claude` / `duck-ai`, hoặc kiểm tra lỗi TTL / RAM / Load Balance:** chạy script Node.js gọi `/v1/performance/start` → chạy `codex exec --json --skip-git-repo-check --sandbox read-only --ephemeral -m <modelId> -c model_provider="openai" -c openai_base_url="http://127.0.0.1:17841/v1" -c sandbox_mode="read-only" -c model_reasoning_effort=low "Chỉ trả lời đúng một từ: OK"` → `POST /v1/performance/stop` trong khối `try / finally`:
  - **Mốc 1 (`cold`)**: mở cuộc trò chuyện mới khi pool trống.
  - **Mốc 2 (`consecutive-12s`)**: nghỉ 12s (đủ để prewarm hoàn tất) rồi mở cuộc trò chuyện mới, kiểm tra `acquisitionKind === "fresh_pool"`.
  - **Mốc 3 (`after-ttl-68s`)**: trên ít nhất 1 adapter đại diện (vd `claude`), nghỉ `>65s` để bắt mọi lỗi hết hạn TTL ngắn hoặc background task đá mất standby tab.

## 3. Khởi chạy bản build mới trước khi đo After

- Không đo **After** trên Launcher đang chạy từ bản build cũ: thực hiện quy trình dừng PID cũ → `bun run scripts/build-browser-helper.ts && bun run --cwd launcher build` → `bun run --cwd launcher start` (production profile) theo [.agents/skills/e2e-codex-cli-test/SKILL.md](../e2e-codex-cli-test/SKILL.md).
- Xác nhận PID mới và kiểm tra lại trạng thái `authenticated` của các profile trước khi chạy bài đo After.

## 4. Phân tích & Đối chiếu kết quả

1. Lưu full JSON (`invocations`, `matchedRows`, `session`) vào `output/performance/<nhãn>-<timestamp>/report.json`.
2. Đối chiếu các chỉ số bắt buộc cho từng lượt:
   - `acquisitionKind` (`cold` vs `fresh_pool` vs `retained`), `reusedCdp`, `capabilityCache`
   - `acquireMs`, `pageLoadMs`, `cdpConnectionMs`, `navigationMs`, `providerPreparationMs`, `modelSelectionMs`, `timeToSubmitMs`, `totalMs`
   - `tabEvents` (`fresh_prewarm_ready`, `fresh_prewarm_skipped`, `fresh_prewarm_failed`, `fresh_expired`) và `samples` (`workingSetKb`, `rendererWorkingSetKb`, `retainedTabs`, `preloadedTabs`).
3. Khi thấy `fresh_pool` miss hoặc `fresh_prewarm_failed` / `fresh_prewarm_skipped`, tra cứu mốc thời gian tương ứng trong `~/Library/Application Support/Codex M365 Copilot/logs/launcher.jsonl` (macOS) để tìm nguyên nhân gốc rễ (kẹt slot pool, lệch `bootstrapTarget`, lệch profile Load Balance, hoặc background sweep).
4. Kiểm chứng kết thúc: xác nhận `GET /v1/performance/status` trả về `recordingId: null` và `storageError: false`.
