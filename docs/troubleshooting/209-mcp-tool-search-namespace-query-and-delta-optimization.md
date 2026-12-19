# 209: Tối ưu quy trình khám phá MCP (`tool_search`, `tools.describe` server nhỏ & `[MCP TOOL DELTA]`)

> **Trạng thái:** ✅ Đã Confirm  
> **Providers:** `all-providers`, `web`, `prompt`, `tools`, `normalization`  
> **Keywords:** `tool_search`, `tools.describe`, `MCP TOOL DELTA`, `deferredNamespaces`, `callSummary`, `mcp__*`, `node_repl`

## ⚡ TL;DR
1. **Triệu chứng:** Khi demo gọi các MCP server qua cầu nối (`ConvId: 6e9e0e7e7bc1765c`), model tốn thêm 2 vòng gọi web dư thừa (~23s) do (a) truyền nguyên tên namespace `mcp__*` vào `tool_search` khiến 4/4 lệnh miss, (b) gộp `tools.describe` cùng `tool_search` làm cầu nối bỏ qua các lệnh thực thi đi kèm, (c) `formatToolSearchOutput` vẫn nhắc gọi `tools.describe` dù `[MCP TOOL DELTA]` đã bơm đủ `inputSchema`, và (d) mô tả `mcp__node_repl.js` bị cắt ở 240 ký tự ngay giữa hướng dẫn `await import('node:process')`.
2. **Nguyên nhân gốc rễ:** Prompt Turn 1 chưa nhắc tách riêng lượt `tools.describe` và query `tool_search` bằng từ khóa chức năng; `WebToolBridge` chuyển nguyên query `mcp__*` sang Codex; `tools.describe({server})` chỉ tự trả `inputSchema` khi server có đúng 1 lệnh; `buildCompactCoreSpec` cắt description ở 240 ký tự và vẫn dump `inputSchema` rỗng (`properties: {}`); `tool_search_output` chưa gắn `callSummary`.
3. **Cách sửa:** (1) Nhắc rõ ở Turn 1 cách gọi riêng `tools.describe` và query `tool_search` bằng từ khóa tiếng Anh + tự mở rộng `mcp__*` bằng `WebToolBridge.normalizeToolSearchQuery()` dựa trên `deferredNamespaces`; (2) Mở rộng `tools.describe({server})` trả thẳng `inputSchema` cho server nhỏ (`<= 3` lệnh) và chuẩn hóa header `Kết quả tra cứu`; (3) Gắn `callSummary` cho `tool_search_output`, bỏ gợi ý thừa `tools.describe` khi đã có `[MCP TOOL DELTA]` và thêm gợi ý retry khi rỗng; (4) Nâng ngưỡng mô tả `[MCP TOOL DELTA]` lên 360 ký tự, lược hậu tố `This tool is part of plugin ...` và bỏ `inputSchema` rỗng.

## Thay đổi chính
- [src/adapters/web/tools/web-tool-registry.ts](../../src/adapters/web/tools/web-tool-registry.ts), [src/adapters/web/prompt/mcp-tool-catalog-renderer.ts](../../src/adapters/web/prompt/mcp-tool-catalog-renderer.ts): Cập nhật mô tả `tool_search`, header tách riêng lượt `tools.describe`, hỗ trợ `maxCharsOverride` (`360`) trong `[MCP TOOL DELTA]`, bỏ hậu tố plugin lặp và lược `inputSchema` rỗng.
- [src/adapters/web/tools/tool-bridge.ts](../../src/adapters/web/tools/tool-bridge.ts), [src/adapters/web/protocol/emit-response.ts](../../src/adapters/web/protocol/emit-response.ts), [src/adapters/web/engine.ts](../../src/adapters/web/engine.ts): Thêm `WebToolBridge.normalizeToolSearchQuery()` và truyền `deferredNamespaces` để tự chuyển query tên namespace `mcp__*` thành từ khóa mô tả chức năng.
- [src/adapters/web/tools/internal-bridge-tool-handler.ts](../../src/adapters/web/tools/internal-bridge-tool-handler.ts): Trả thẳng `found` kèm `inputSchema` cho `tools.describe({server})` có `1–3` lệnh, đồng bộ format `Kết quả tra cứu`.
- [src/adapters/web/normalization/codex-normalizer.ts](../../src/adapters/web/normalization/codex-normalizer.ts): Gắn `callSummary` cho `tool_search_output`, cập nhật thông báo trỏ sang `[MCP TOOL DELTA]` và gợi ý retry bằng từ khóa chức năng khi trả rỗng.
- [tests/web-on-demand-discovery-and-turn2-lean.test.ts](../../tests/web-on-demand-discovery-and-turn2-lean.test.ts): Bổ sung test bao phủ đủ 4 hạng mục tối ưu trên.
