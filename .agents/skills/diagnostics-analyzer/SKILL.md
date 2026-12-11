---
name: diagnostics-analyzer
description: >-
  Tra cứu và phân tích nhanh bản ghi Diagnostics (rp_..., response-parse.jsonl,
  turn-traces) bằng các script Node.js có sẵn. Dùng khi user gửi ID bản ghi
  rp_..., traceId, báo lỗi parse/protocol như MISSING_RESPONSE_ENVELOPE,
  protocol_error, hoặc cần kiểm tra rawResponse vs extractedResponse và prompt
  từng attempt của turn.
---

# Diagnostics Analyzer

Skill này cung cấp sẵn 2 script Node.js tại `.agents/skills/diagnostics-analyzer/scripts/` để tra cứu tức thì log chẩn đoán cục bộ của `codex-chatgpt-web` mà **không cần viết lại script một lần**.

## 1. Vị trí dữ liệu mặc định

- Thư mục gốc: `$CODEX_CHATGPT_WEB_HOME` hoặc mặc định `~/.codex-m365-copilot`
- Unified Turn Diagnostics Log: `<root>/diagnostics/response-parse.jsonl` (và bản xoay vòng `response-parse.jsonl.1`)
- Turn Traces (kèm prompt & từng attempt): `<root>/diagnostics/turn-traces/<threadId>/*.json`

## 2. Tra cứu Diagnostics Log (`inspect-diagnostics.mjs`)

Chạy từ thư mục gốc repo `codex-chatgpt-web`:

```bash
# Tra cứu 1 hoặc nhiều bản ghi theo ID đầy đủ hoặc prefix (vd rp_f4601c76)
node .agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs --id rp_f4601c76,rp_569fb7c2

# Xem toàn bộ chuỗi sự kiện cùng traceId theo thứ tự thời gian
node .agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs --trace B49a2pFKV17xut-T --full

# Xem toàn bộ sự kiện thuộc cùng 1 conversationId (exact hoặc prefix)
node .agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs --conversation eaa8c700e5e8b1af

# Xem N bản ghi gần nhất theo provider / profile / category / chỉ lỗi
node .agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs --recent 15 --provider duck-ai --errors-only
node .agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs --recent 20 --provider ai-studio --profile p5

# Kiểm tra trạng thái hạn mức, model cooldown & cycle usage hiện hành theo profile
node .agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs --limits --provider ai-studio

# Thống kê tổng hợp lỗi theo provider, category, errorCode
node .agents/skills/diagnostics-analyzer/scripts/inspect-diagnostics.mjs --summary
```

Tùy chọn thêm: `--dir <path>`, `--conversation <id>` (`--conv`), `--profile <id>`, `--limits` (`--quotas`), `--category <parse|browser|quota|loop_guard|bridge>`, `--full`, `--json`.

## 3. Soi Turn Trace & Prompt từng Attempt (`inspect-turn-trace.mjs`)

```bash
# Soi turn trace mới nhất (hoặc lọc theo provider)
node .agents/skills/diagnostics-analyzer/scripts/inspect-turn-trace.mjs --latest --provider duck-ai

# Tìm turn trace theo traceId từ response-parse.jsonl
node .agents/skills/diagnostics-analyzer/scripts/inspect-turn-trace.mjs --trace B49a2pFKV17xut-T

# Soi toàn bộ chuỗi turn trace theo conversationId (sắp xếp theo thời gian tăng dần)
node .agents/skills/diagnostics-analyzer/scripts/inspect-turn-trace.mjs --conversation eaa8c700e5e8b1af

# Soi trực tiếp theo đường dẫn file traceFilePath
node .agents/skills/diagnostics-analyzer/scripts/inspect-turn-trace.mjs /path/to/turn.json

# In toàn bộ prompt thực tế đã gửi ở attempt 1 (hoặc 2, 3...)
node .agents/skills/diagnostics-analyzer/scripts/inspect-turn-trace.mjs --trace B49a2pFKV17xut-T --show-prompt 1
```

## 4. Quy trình chẩn đoán nhanh

1. **Khi user đưa `rp_...`:** Chạy `inspect-diagnostics.mjs --id <rp_id>`.
   - So sánh `rawResponse` vs `extractedResponse` vs `normalizedResponse`:
     - Nếu `rawResponse` sạch nhưng vẫn `protocol_error` (`MISSING_RESPONSE_ENVELOPE`, `MULTIPLE_RESPONSE_ENVELOPES`, `INVALID_JSON_SCHEMA_OUTPUT`...) → lỗi nằm ở tầng parser (`src/adapters/web/protocol/strict-response-parser.ts` hoặc `json-schema-response.ts`).
     - Nếu `rawResponse` dính rác UI của web (nút bấm, `Conversation limit`, badge model, thinking block...) → lỗi nằm ở `<provider>-dom-observer.ts` hoặc `<provider>-clipboard-salvage.ts`.
   - Nếu `category: browser` (`BROWSER_IDLE_TIMEOUT` / `BROWSER_HARD_TIMEOUT`):
     - Đọc `durationMs`, `promptLen`, `endpoint`, `operation`, `reasoning`, `stream` từ `inspect-turn-trace.mjs`.
     - Kiểm tra `BaseWebBrowserWorker.waitForCompletion` (`shouldEnforceIdleTimeout` vs `resolveGeneratingStallTimeoutMs`).
     - Kiểm tra `<provider>-dom-observer.ts`: `activityKey` có theo dõi trạng thái thinking/reasoning không, và fast-path non-stream (`RAW_V2` / `stream=false`) có làm `observation.text` rỗng khiến nhánh timeout bị lệch không.
   - Nếu `category: quota` (`INSUFFICIENT_QUOTA` / `QUOTA_PROFILE_FAILOVER`) hoặc `BROWSER_AUTH_REQUIRED`:
     - Chạy `inspect-diagnostics.mjs --limits --provider <provider>` để xem ngay profile nào đang `ready`, profile nào đang dính `model_limit` (kèm mốc reset), và profile nào bị `signed_out` khiến failover bỏ qua.
     - Chạy `inspect-diagnostics.mjs --recent 30 --provider <provider> --category quota` để đối chiếu chuỗi failover theo thời gian.
2. **Xem bối cảnh cả lượt chạy:** Lấy `traceId` hoặc `traceFilePath` từ kết quả bước 1, chạy `inspect-diagnostics.mjs --trace <traceId> --full` và `inspect-turn-trace.mjs --trace <traceId>` để kiểm tra đủ các attempt, độ dài prompt (`metrics`) và `rawWebResponse` của từng attempt.
3. **Tra tiền sử lỗi tương tự:** Kiểm tra [docs/troubleshooting/README.md](../../../docs/troubleshooting/README.md) trước khi sửa code.

## 5. Quy tắc an toàn

- Chỉ dùng Node.js (`.mjs`), không dùng Python.
- Không copy cookie, token, khóa bí mật hoặc nội dung nhạy cảm của người dùng từ file trace vào tài liệu hay commit.
