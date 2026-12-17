# 205 — Tra cứu On-Demand (`tools.describe` / `skills.describe`), làm gọn Turn 1 & chống lặp Turn 2+

**Trạng thái:** `✅ Đã Confirm`  
**Phạm vi:** `all-providers`, `web`, `prompt`, `protocol`, `tools`, `skills`

## ⚡ TL;DR
- **Triệu chứng:** Turn 1 phình do dump tên từng MCP tool con, mô tả tiếng Anh dài của `deferredNamespaces` (934c), đường dẫn plugin cache của Skills (536c) và dòng rác `update_up_next`. Turn 2+ lặp lại `Môi trường làm việc` + `Quyền chạy lệnh` (740c) ở 100% lượt, lặp `MEMORY.md` (384c) ở mọi `PURE_CONVERSATION`, lặp đôi anchor đầu–cuối ở `TOOL_RESULT_CONTINUATION` và `TaskAnchorBuilder` đếm nhầm bước của tác vụ cũ.
- **Nguyên nhân gốc rễ:** (1) `WebPromptSessionStore` hash cả dòng `- Thời gian: ...` nên `lastEnvironmentDigest` đổi mỗi giây; (2) `workspaceMemoryHintText` không qua session digest; (3) `TaskAnchorBuilder` chỉ tìm `lastUserIdx` trong `priorHistory` dù user turn mới đã tách sang `latestUserInstruction`; (4) chưa có internal dispatcher chung cho `tools.describe` (list/server/cap) + `skills.describe`, còn parser/validator quá cứng với `arguments` rỗng và dump toàn bộ `clientTools` khi `UNKNOWN_TOOL`.
- **Cách sửa:** Tạo `InternalBridgeToolHandler` xử lý song song `tools.describe` (lọc `list`/`server`/`query` + cap payload) & `skills.describe` (list/read cục bộ vượt sandbox); gom nhóm MCP theo server và bỏ path dài ở Turn 1; bỏ dòng `- Thời gian:` khi hash `environmentDigest`, đưa `workspaceMemoryHint` vào digest, rút gọn double-anchor và fix ranh giới `TaskAnchorBuilder` theo `final_answer`; nới `strict-response-parser.ts` + chặn lộ danh sách lớn ở `tool-validator.ts`.

## Các file chính đã thay đổi
- [internal-bridge-tool-handler.ts](../../src/adapters/web/tools/internal-bridge-tool-handler.ts) & [web-tool-registry.ts](../../src/adapters/web/tools/web-tool-registry.ts): `InternalBridgeToolHandler`, `listToolsSummary`, `skills.describe` và cap độ dài payload.
- [mcp-tool-catalog-renderer.ts](../../src/adapters/web/prompt/mcp-tool-catalog-renderer.ts), [skill-prompt-builder.ts](../../src/skills/skill-prompt-builder.ts), [instruction-sanitizer.ts](../../src/adapters/web/normalization/instruction-sanitizer.ts): gom nhóm server MCP, rút gọn `deferredNamespaces`, bỏ path dài ở Skills, hỗ trợ `$skill` & `/skill`, lọc dòng `update_up_next`.
- [web-prompt-session-store.ts](../../src/adapters/web/execution/web-prompt-session-store.ts), [engine.ts](../../src/adapters/web/engine.ts), [templates.ts](../../src/adapters/web/prompt/templates.ts), [compiler.ts](../../src/adapters/web/prompt/compiler.ts), [conversation-scenario-builder.ts](../../src/adapters/web/prompt/conversation-scenario-builder.ts), [task-anchor-builder.ts](../../src/adapters/web/prompt/task-anchor-builder.ts): fix digest môi trường/memory, rút gọn anchor Turn 2+, gợi ý `apply_patch` recovery theo đúng OS (`zsh` vs PowerShell), fix ranh giới task sau `final_answer`.
- [strict-response-parser.ts](../../src/adapters/web/protocol/strict-response-parser.ts) & [tool-validator.ts](../../src/adapters/web/tools/tool-validator.ts): mặc định `arguments: {}` khi bỏ trống, hỗ trợ `apply_patch` linh hoạt quote/space, đồng nhất `<step_note>`, giới hạn gợi ý `UNKNOWN_TOOL` (tối đa 8 tool đã lọc `hiddenTools`).
- [web-on-demand-discovery-and-turn2-lean.test.ts](../../tests/web-on-demand-discovery-and-turn2-lean.test.ts): bộ unit test kiểm chứng toàn diện.

## Kiểm chứng đo đạc (Replay cuộc hội thoại thật `c911fe92a56281f0`, 8 turns)
- `turn-001 FIRST_HANDSHAKE`: `12,438` → `11,628` chars (`-810`)
- `turn-003/004/007 PURE_CONVERSATION`: `~1,675` → `~312` chars (`-81%`)
- `turn-008 TOOL_RESULT_CONTINUATION`: `2,350` → `929` chars (`-60.5%`, không còn lặp môi trường + không kéo 7 bước của tác vụ cũ)
- `bun run check:architecture`: 0 cycles, 4/4 pass; 161/161 tests pass trên 15 file test liên quan.
