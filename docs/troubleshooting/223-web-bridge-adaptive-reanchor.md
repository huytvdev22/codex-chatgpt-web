# 223. Adaptive Re-Anchor: Chống model web "quên" cầu nối cục bộ sau chuỗi lượt chat dài

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `web`, `prompt`, `protocol`

## ⚡ TL;DR
- **Triệu chứng:** Sau một khoảng trò chuyện chữ dài trên web (vd: Gemini Web), model bị trôi về system prompt gốc của nền tảng: báo không có quyền truy cập ổ cứng cục bộ, đòi bật Google Drive / Gemini Apps Activity, hoặc bảo user tự dán file vào khung chat.
- **Nguyên nhân gốc rễ:** Sau tối ưu #205, `PURE_CONVERSATION_ANCHOR` chỉ nhắc cú pháp chung chung (không nêu rõ cầu nối cục bộ trên máy); `WebPromptSessionStore` chưa theo dõi khoảng cách từ lần dùng tool / lần nhắc gần nhất nên không bao giờ nhắc lại tên tool/MCP nếu `envDigest` & `toolDigest` không đổi.
- **Cách sửa:** Không dùng regex đoán ý định hay tag tự báo mới; triển khai **Adaptive Re-Anchor** dựa trên 4 tín hiệu khách quan: (1) `turnsSinceBridgeRefresh >= 8` (chỉ đếm lượt chat chữ, reset về `0` khi dùng tool hoặc vừa refresh), (2) `contextGrowth >= 20_000` tokens, (3) `lastTurnDroppedEnvelope === true` (cờ `hasEnvelope` từ `parseStrictWebResponse`), (4) `lastTurnHadFormatError === true`.

## Thay đổi chính
- `src/adapters/web/protocol/strict-response-parser.ts`: Gắn cờ `hasEnvelope?: boolean` cho kết quả `final_answer`.
- `src/adapters/web/execution/web-prompt-session-store.ts`: Thêm `BRIDGE_REFRESH_TURN_INTERVAL = 8`, `BRIDGE_REFRESH_CONTEXT_GROWTH_TOKENS = 20_000`, `includeBridgeRefresh`, `BridgeCommitState` và `recordFormatError`.
- `src/adapters/web/prompt/templates.ts`: Nâng cấp `PURE_CONVERSATION_ANCHOR` (~445 chars, rõ cầu nối cục bộ) và thêm `buildBridgeRefreshCard` (~918 chars, kèm `cwd`, tên tool + MCP namespaces 1 dòng, 1 ví dụ JSON mini).
- `src/adapters/web/prompt/mcp-tool-catalog-renderer.ts`: Thêm `renderRefreshSummary` (tái sử dụng `filterVisibleTools`, `extractToolGroupKey`, `parseDeferredNamespaceEntry`).
- `src/adapters/web/prompt/conversation-scenario-builder.ts`, `compiler.ts`, `compile-prompt.ts`, `index.ts`: Nối `includeBridgeRefresh` / `bridgeRefreshText` riêng cho `PURE_CONVERSATION` (giữ nguyên `TOOL_RESULT_CONTINUATION` siêu gọn).
- `src/adapters/web/engine.ts`: Truyền `includeBridgeRefresh`, theo dõi `hadFormatRetryInTurn`, ghi `bridgeState` trong `commitTurnPrompt` và gọi `recordFormatError` khi fail format/protocol.

## Kiểm thử
- `tests/web-bridge-reanchor.test.ts`: 5/5 PASS (ngưỡng 8 lượt, reset khi dùng tool, không bắn ở `TOOL_RESULT_CONTINUATION`, ngưỡng tăng 20k tokens, `hasEnvelope` + `droppedEnvelope` + `recordFormatError`, nội dung Refresh Card).
- Regression suites (`web-on-demand-discovery-and-turn2-lean`, `m365-conversation-scenarios`, `m365-multi-tool-and-prompt`, `m365-strict-response-protocol`, `web-turn-engine`, `web-prompt-core`, `prior-history-packager`): 140/140 PASS sau khi cập nhật assertion wire prefix `mcp__daily-podcast-studio`.
