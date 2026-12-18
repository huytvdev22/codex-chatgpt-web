# 213: Vá bug tiến trình Assistant mồ côi chạy trùng & tích hợp đầy đủ Turn Trace + Runtime Diagnostics

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `assistant`, `launcher`, `electron`, `diagnostics`  
> **Keywords:** `AssistantSupervisor`, `terminateOwnedProcessTree`, `AssistantDaemon`, `Single-Instance`, `TurnTraceRecorder`, `AssistantResponsesService`, `responseParseDiagnostics`

## ⚡ TL;DR
1. **Triệu chứng:** Khi yêu cầu chụp màn hình gửi qua Telegram, bot xử lý và gửi tới 2 ảnh từ 2 luồng khác nhau; đồng thời các lượt Telegram trong tab Diagnostics thiếu file Turn Trace (`TraceFile: -`, không xem được prompt/attempts) và thiếu log lỗi runtime.
2. **Nguyên nhân gốc rễ:** (1) `assistant-supervisor.cjs` gọi `terminateOwnedProcessTree(child, { force: true })` (sai kiểu tham số vì hàm nhận string signal `"SIGTERM"`/`"SIGKILL"`), bị `.catch()` nuốt lỗi khiến daemon `detached: true` sống mồ côi (`PPID=1`) qua nhiều lần restart Launcher và cùng poll Telegram song song với daemon mới; đồng thời `main.cjs` có 1 khối auto-start thừa trong nhánh DEV; (2) `AssistantResponsesService` chỉ gọi `AssistantResponseParser` ghi parse log chứ chưa nối `TurnTraceRecorder`, `recordRuntimeError` và `recordRuntimeEvent` như `WebTurnEngine`.
3. **Cách sửa:** Bổ sung `terminateChildTree` (truyền đúng `"SIGTERM"` → `"SIGKILL"`), `cleanupStaleDaemons()` trong `AssistantSupervisor` và khóa Single-Instance qua `daemon.pid` trong `AssistantDaemon`; xóa nhánh auto-start thừa ở `main.cjs`; đồng thời tích hợp `TurnTraceRecorder` + `recordRuntimeEvent`/`recordRuntimeError` + `traceFilePath` vào toàn bộ vòng đời `runAssistantManagedTurn` của `AssistantResponsesService`.

## Thay đổi chính
- [launcher/electron/runtime/assistant-supervisor.cjs](../../launcher/electron/runtime/assistant-supervisor.cjs), [launcher/electron/main.cjs](../../launcher/electron/main.cjs): Sửa 2 chỗ gọi sai `{ force: true }` bằng `terminateChildTree(child)` (`"SIGTERM"` → `"SIGKILL"`), dọn stale daemon ở đầu `start()` (kể cả tiến trình mồ côi bị ghi đè mất khỏi `daemon.pid` bằng cách quét `findOrphanAssistantPids()` theo `--control-descriptor <descriptorPath>`) và gỡ đoạn auto-start thừa trong `main.cjs`.
- [src/telegram-assistant/assistant-daemon.ts](../../src/telegram-assistant/assistant-daemon.ts): Thêm `cleanupPreviousDaemonInstance(pidFilePath)` kiểm tra đúng lệnh `assistant serve` trước khi khởi động, và chỉ xóa `daemon.pid` lúc dừng khi PID khớp `process.pid`.
- [src/assistant/assistant-responses-service.ts](../../src/assistant/assistant-responses-service.ts): Tích hợp `TurnTraceRecorder` (`beginTurn`, `recordAttemptPrompt`, `recordAttemptOutcome`, `finalize`) và `ResponseParseDiagnostics` (`traceFilePath`, `recordRuntimeEvent` khi failover, `recordRuntimeError` khi lỗi).
- **Kiểm chứng:** `node --test launcher/tests/assistant-supervisor.test.cjs launcher/tests/assistant-wiring.test.cjs launcher/tests/renderer-wiring.test.cjs`, `bun test tests/assistant-routes-isolation.test.ts tests/response-parse-diagnostics.test.ts tests/telegram-assistant-control-and-daemon.test.ts` và `bun run check:architecture` PASS.
