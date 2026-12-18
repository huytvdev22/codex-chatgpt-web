# 212: Đồng bộ chế độ `Full access` trên Telegram Assistant mở toàn quyền như Codex Desktop

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `assistant`, `telegram`, `security`  
> **Keywords:** `Full access`, `/approval`, `TurnQueueManager`, `resolveTurnApprovalPolicy`, `resolveTurnSandboxMode`, `buildAssistantSandboxPolicy`, `danger-full-access`, `never`

## ⚡ TL;DR
1. **Triệu chứng:** Đã chuyển `/approval` trên Telegram sang **Full access (`full`)**, nhưng bot vẫn khóa mạng trong `exec_command` (`curl` lỗi DNS hoặc phải gọi `require_escalated`) và tiếp tục bật thẻ hỏi duyệt trên Telegram.
2. **Nguyên nhân gốc rễ:** `TurnQueueManager` luôn khóa cứng `sandbox: "workspace-write"` + `networkAccess: false` và gán `approvalPolicy = granular` (`sandbox_approval: true`) ngay cả khi `mode === "full"`, khiến `codex app-server` luôn chặn mạng ngoài sandbox và gửi `item/commandExecution/requestApproval` về `RuntimeApprovalHandler` (vốn đánh dấu `sandboxEscalation: true` -> `require_approval`).
3. **Cách sửa:** Khi `effectiveApprovalMode === "full"`, ánh xạ `resolveTurnApprovalPolicy("full")` sang `"never"`, `resolveTurnSandboxMode("full")` sang `"danger-full-access"`, và `buildAssistantSandboxPolicy(..., "full")` sang `{ type: "dangerFullAccess" }`, đồng thời đưa cả `sandbox` vào khóa đối chiếu `appliedApprovalPolicyByThreadKey` để chuyển đổi nóng giữa `ask`/`auto` ↔ `full` trên thread đang mở và đồng bộ mô tả `/approval` trong `TelegramBotService`.

## Thay đổi chính
- [src/telegram-assistant/codex/turn-queue-manager.ts](../../src/telegram-assistant/codex/turn-queue-manager.ts): Sửa `resolveTurnApprovalPolicy`, thêm `resolveTurnSandboxMode`, mở rộng `buildAssistantSandboxPolicy`, truyền `sandbox` & `sandboxPolicy` động theo mode và theo dõi `{ approvalPolicy, sandbox }` khi `resumeThread`.
- [src/telegram-assistant/telegram/telegram-bot-service.ts](../../src/telegram-assistant/telegram/telegram-bot-service.ts): Cập nhật mô tả `/approval`, hộp xác nhận và thông báo lưu chế độ `Full access` phản ánh đúng quyền toàn phần (`danger-full-access`, mở mạng, không hỏi duyệt lệnh/tệp) giống Codex Desktop.
- [tests/telegram-assistant-approval.test.ts](../../tests/telegram-assistant-approval.test.ts): Bổ sung test đối chiếu mapping `full` / `auto` / `ask` sang `AskForApproval`, `SandboxMode` và `SandboxPolicy`.
- **Kiểm chứng:** `bun test tests/telegram-assistant-*.test.ts` và `bun run check:architecture` PASS.
