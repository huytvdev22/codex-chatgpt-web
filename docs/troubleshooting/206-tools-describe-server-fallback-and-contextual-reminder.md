# 206 — Fallback `tools.describe` (`server -> names`), tách nhóm mở rộng Turn 1 & `TOOL_REMINDER_PROMPT` động theo tool

- **Trạng thái:** ✅ Đã Confirm
- **Phạm vi:** `all-providers`, `web`, `prompt`, `tools`

## ⚡ TL;DR
- **Triệu chứng:** Ở Turn 1 (ví dụ `ConvId: 3a44037b33ae0444`), AI gọi `tools.describe({"server":"web.run"})` bị trả về `total: 0` nên tốn thêm 1 vòng web (~7.6s); ở Turn 2, `TOOL_REMINDER_PROMPT` vẫn nhắc *"mã thoát `0` hoặc output trống = thành công"* và *"sửa file mỗi lượt 1 file"* ngay trên kết quả `web.run`.
- **Nguyên nhân gốc rễ:** (1) `McpToolCatalogRenderer` gộp chung nhóm server (`mcp_resources (3 lệnh)`) với tool đơn lẻ (`web.run`) vào 1 dòng `- Nhóm khác` và chỉ minh họa `{"server":"..."}`; (2) `InternalBridgeToolHandler.handleToolDescribe` chỉ lọc `server` theo tên group, không fallback sang tên tool; (3) `ConversationScenarioBuilder` dùng cứng 1 chuỗi `TOOL_REMINDER_PROMPT` hướng shell/coding cho mọi loại tool.
- **Cách sửa:** (1) Trong `internal-bridge-tool-handler.ts`, khi `server` trả 0 kết quả thì tự fallback sang `describeTools` theo exact name/prefix (và khi `server` khớp đúng 1 tool thì trả luôn `inputSchema` trong 1 vòng); (2) Trong `mcp-tool-catalog-renderer.ts`, tách riêng `- Nhóm mở rộng` (`{"server":"..."}`) và `- Lệnh mở rộng đơn lẻ` (`{"names":["..."]}`) kèm mẫu gọi tương ứng; (3) Thêm `buildToolReminderPrompt` trong `templates.ts` để tự chọn lời nhắc theo tool vừa chạy (shell vs coding vs web/MCP).

## File đã thay đổi
- `src/adapters/web/tools/internal-bridge-tool-handler.ts`: fallback `server -> names` / prefix và trả thẳng `inputSchema` khi server chỉ có 1 tool.
- `src/adapters/web/prompt/mcp-tool-catalog-renderer.ts`: tách `groupItems` (`{"server":"..."}`) và `singleItems` (`{"names":["..."]}`) kèm mẫu gọi cho cả hai dạng.
- `src/adapters/web/prompt/templates.ts`, `src/adapters/web/prompt/conversation-scenario-builder.ts`, `src/adapters/web/prompt/compiler.ts`: thêm `buildToolReminderPrompt` theo `recentToolNames` và `hasApplyPatchTool`.
- `tests/web-on-demand-discovery-and-turn2-lean.test.ts`, `tests/mcp-tool-catalog-renderer.test.ts`: bổ sung test cho fallback `server -> names`, tách nhóm Turn 1 và `buildToolReminderPrompt`.
