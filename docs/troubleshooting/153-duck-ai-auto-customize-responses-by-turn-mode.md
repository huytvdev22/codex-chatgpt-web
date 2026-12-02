# 153: Tự động đồng bộ `Customize Responses` trên Duck.ai theo từng `turnMode` (`codex` / `assistant` / `raw` / `structured_json`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `duck-ai`, `web`, `assistant`, `v2-responses`  
> **Keywords:** `duckaiCustomization`, `duckaiCustomizationActive`, `DuckAiCustomizeResponsesHelper`, `turnMode`, `StorageEvent`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Duck.ai (`GPT-6 Luna`), chỉ dựa vào prompt lượt user dễ bị system prompt gốc của Duck.ai đè (gây từ chối `exec_command` ở Turn 2); khi bật `Customize Responses` trong Duck.ai thì chạy mượt ngay từ Turn 1–2, nhưng nếu cố định 1 preset `<webResponse>` duy nhất sẽ làm hỏng `/v2/responses` (Raw Passthrough) và ảnh hưởng streaming Markdown tự nhiên của `codex-assistant`.
2. **Nguyên nhân gốc rễ:** Duck.ai lưu `Customize Responses` tại `localStorage["duckaiCustomization"]` (`version: "1"`, `data.additionalInstructions`) và lắng nghe trực tiếp sự kiện `window` `"storage"` để cập nhật React `CustomizationProvider` tức thì; nhưng `WebTurnEngine` trước đó chưa truyền `turnMode` xuống worker để điều chỉnh theo ngữ cảnh.
3. **Cách sửa:** Truyền `turnMode` (`codex` | `assistant` | `raw` | `structured_json`) từ `WebTurnEngine` xuống `DuckAiBrowserWorker` và bổ sung `DuckAiCustomizeResponsesHelper` đồng bộ `localStorage["duckaiCustomization"]` + bắn `StorageEvent` tức thì (< 2ms, idempotent, không mở modal; tự gỡ preset cho `raw` `/v2/responses` & `structured_json`, dùng preset Markdown tự nhiên cho `assistant`, và chỉ reload 1 lần nếu `duckaiCustomizationActive === "false"`).

## Thay đổi chính
- [src/adapters/web/definition.ts](../../src/adapters/web/definition.ts) & [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts): Thêm `WebBrowserTurnMode` và truyền `turnMode` tại 3 điểm gọi `runTurn`, `runRawTurn` (`/v2/responses`), `runManagedTurn` (`codex-assistant`).
- [src/adapters/duck-ai/customize-responses-helper.ts](../../src/adapters/duck-ai/customize-responses-helper.ts): Class `DuckAiCustomizeResponsesHelper` + pure planner `buildDuckAiCustomizationSyncPlan`, bảo toàn field cá nhân hóa khác & ghi chú riêng của user, hỗ trợ tắt qua `CODEX_WEB_GPT_DUCK_AI_AUTO_CUSTOMIZE=0`.
- [src/adapters/duck-ai/duck-ai-browser-worker.ts](../../src/adapters/duck-ai/duck-ai-browser-worker.ts) & [src/adapters/duck-ai/index.ts](../../src/adapters/duck-ai/index.ts): Gọi `customizeResponses.ensureForTurnMode(page, options.turnMode ?? "codex")` trong `prepareProvider`.
- **Kiểm thử:** [tests/duck-ai-customize-responses.test.ts](../../tests/duck-ai-customize-responses.test.ts).
