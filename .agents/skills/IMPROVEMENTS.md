# Nhật Ký Điểm Hụt & Cải Tiến Skills (Skills Friction Log)

> **Nguyên tắc:**
> 1. **Chỉ ghi ma sát thật:** Dùng skill mượt → không ghi. Bug đơn lẻ dùng 1 lần → ghi vào `docs/troubleshooting/`.
> 2. **Ngưỡng nhắc nâng cấp:** Khi cùng 1 skill có `>= 2` mục `pending` hoặc tổng bảng có `>= 5` mục `pending`, agent tự nhắc user ở cuối phản hồi để gom lại nâng cấp skill.
> 3. **Giữ gọn:** Mỗi mục chỉ 1 dòng ngắn, không chép nội dung nhạy cảm hay log dài.

| Ngày | Skill / Đề xuất mới | Điểm hụt / Ma sát thực tế | Hướng cải thiện | Trạng thái |
| :--- | :--- | :--- | :--- | :--- |
| 2026-12-07 | `diagnostics-analyzer` | Mục 4 chưa có nhánh `category: browser` (`BROWSER_IDLE_TIMEOUT`); `inspect-turn-trace.mjs` chưa in `endpoint`, `operation`, `reasoning`, `stream` | Thêm checklist `BROWSER_IDLE_TIMEOUT` vào `SKILL.md` và in `Request:` metadata trong `inspect-turn-trace.mjs` | `✅ applied` |
| 2026-12-09 | `diagnostics-analyzer` | Thiếu lệnh xem `provider-limits.json`/`profile-cooldowns.json` và chưa lọc/hiển thị `profileId` theo từng profile | Thêm `--limits` (`--quotas`), `--profile <id>` cho `inspect-diagnostics.mjs`, hiện `profileId` trong `inspect-turn-trace.mjs` & nhánh `quota` trong `SKILL.md` | `✅ applied` |
| 2026-12-11 | `diagnostics-analyzer` | Chưa hỗ trợ lọc trực tiếp theo `conversationId`, phải grep tay khi user chỉ cung cấp mã hội thoại | Thêm cờ `--conversation <id>` (`--conv`) cho cả `inspect-diagnostics.mjs` và `inspect-turn-trace.mjs` & cập nhật `SKILL.md` | `✅ applied` |
| 2026-12-16 | `e2e-codex-cli-test` | Thiếu guard `active_http_turns === 0`, kiểm tra `pid`/`uptime` tránh kẹt `requestSingleInstanceLock()` với `--hidden`, và mẫu test HTTP `X-Gateway-Profile-Id` | Bổ sung quy trình kiểm tra `/healthz` (`pid`/`uptime`/`active_http_turns`) và mục test `/v2/responses` + `/v1/images/*` theo từng profile vào `SKILL.md` | `✅ applied` |
| 2026-12-16 | `cdp-dom-inspector` | Thiếu checklist cho React Base UI / Lexical / đa profile EN-VI (`data-closed`, icon ligature, `multiple=false`, offscreen hover hang) | Bổ sung mục 5 checklist soi Base UI / Lexical / Multi-Profile & Media vào `SKILL.md` | `✅ applied` |
| 2026-12-17 | `diagnostics-analyzer` | Ví dụ `SKILL.md` ghi `--show-prompt 1` cho attempt đầu tiên nhưng `inspect-turn-trace.mjs` đánh số `attempt` từ `0` nên báo `Attempt 1 not found` | Sửa ví dụ `SKILL.md` thành `--show-prompt 0` (hoặc hỗ trợ fallback 1-based trong script) | `pending` |
