# 204 — Truyền ngữ cảnh Permission & Approval hai lớp (giọng "mình – bạn") cho Web Chatbot

- **Trạng thái:** ✅ Đã Confirm
- **Phạm vi:** `all-providers`, `web`, `normalization`, `prompt`
- **Bản ghi liên quan:** `rp_3b4706ce-9514-4482-acfc-fa1a57d77e74`

## ⚡ TL;DR
- **Triệu chứng:** Tin nhắn gửi lên Web Chatbot (Gemini/ChatGPT/AI Studio/Claude/M365/Duck.ai) bị cắt sạch `<permissions instructions>` và ẩn `sandbox_permissions`/`justification` trên `exec_command`, khiến model không biết chế độ quyền (`Ask for approval`, `Approve for me`, `Full access`, `granular`) và không biết cách kích hoạt luồng xin duyệt khi gặp lỗi sandbox/mạng.
- **Nguyên nhân gốc rễ:** `sanitizeCodexBoilerplate` và `CodexPayloadNormalizer` loại bỏ toàn bộ `<permissions instructions>` + `<permission_profile>`, còn `McpToolCatalogRenderer` cứng danh sách `PREFERRED_PARAM_ORDER.exec_command` không có `sandbox_permissions`/`justification`.
- **Cách sửa:** Triển khai kiến trúc **2 trục × 2 lớp** theo giọng nói chuyện "mình – bạn": (1) trích xuất bản `<permissions instructions>` + thư mục bảo vệ chỉ đọc mới nhất vào `permissionContext` & `environmentContext` (tự hash-diff khi đổi mode giữa phiên); (2) ẩn/hiện tham số escalation của `exec_command` (và đưa `request_permissions` lên core tier) theo `approvalMechanism`, cộng thêm Just-in-Time Hint khi `<tool_result>` bị sandbox chặn hoặc bị từ chối duyệt.

## Chi tiết thay đổi
1. **`src/adapters/web/normalization/canonical-types.ts`**: Thêm `NormalizedSandboxMode`, `NormalizedApprovalMechanism` (`never`, `escalate_user`, `escalate_auto_review`, `granular_request_permissions`, `granular_blocked`), `NormalizedPermissionContext`.
2. **`src/adapters/web/normalization/codex-normalizer.ts`**:
   - Trích xuất block `<permissions instructions>` mới nhất và các thư mục con `access="read"` bên trong `cwd` (như `.git`, `.agents`, `.codex`, `.aws`).
   - Diễn đạt 1 dòng `- Quyền chạy lệnh:` tự nhiên vào cuối `environmentContext` cho đủ cả 3 nút UI Codex (`Ask for approval`, `Approve for me`, `Full access`) cùng chế độ `granular` (`request_permissions`) và `never` (tuyệt đối cấm truyền `sandbox_permissions`). Nhờ `WebPromptSessionStore` hash `environmentContext`, đổi dropdown giữa phiên tự động đồng bộ đúng 1 lần.
3. **`src/adapters/web/tools/web-tool-registry.ts` & `src/adapters/web/prompt/mcp-tool-catalog-renderer.ts`**:
   - Chỉ mở `sandbox_permissions`, `justification` trên chữ ký `exec_command` khi `approvalMechanism` là `escalate_user` hoặc `escalate_auto_review`; ẩn tuyệt đối khi `never` / `granular_*`.
   - Đưa `request_permissions` lên `CORE_TIER_TOOL_NAMES` kèm mô tả tiếng Việt gọn.
4. **`src/adapters/web/prompt/templates.ts`, `compiler.ts`, `conversation-scenario-builder.ts`**:
   - Bổ sung lớp động Just-in-Time Hint (`SANDBOX_ESCALATION_HINT`, `SANDBOX_AUTO_REVIEW_ESCALATION_HINT`, `SANDBOX_REQUEST_PERMISSIONS_HINT`, `SANDBOX_BLOCKED_NO_ESCALATION_HINT`, `APPROVAL_REJECTED_HINT`), tách riêng câu nhắc cho `Approve for me` (`auto_review`), chỉ bật `granular_request_permissions` khi tool `request_permissions` thực sự có trong `activeCodingTools`, ưu tiên bắt lỗi reject để chống vòng lặp retry và loại bỏ false-positive khi `exit code 0`.
5. **Kiểm chứng:** Thêm `tests/web-permissions-prompt.test.ts` (6 test case pass), chạy `bun run check:architecture` (0 cycles) và xác minh thực tế qua Codex Desktop + Codex CLI.
