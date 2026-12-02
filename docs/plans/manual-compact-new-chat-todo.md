# TODO: Nâng cấp Compact chủ động (`/compact`) chuyển bối cảnh sang đoạn chat Web mới

> **Mục tiêu kiến trúc:** Trên Web Chat UI (`m365-copilot`, `chatgpt`, `gemini`, `ai-studio`, `duck-ai`), ngữ cảnh thật nằm trên server của trang web theo thread/chatID. Do đó:
> - **Auto-compact mặc định OFF** (`CODEX_AUTO_COMPACT_DISABLED_LIMIT = 999_999_999`), tránh cắt ngang mạch tool call.
> - **Manual `/compact` (compact chủ động)** dùng để làm mới phiên web khi cuộc trò chuyện trên web đã dài/chậm/nhiễu hoặc sắp chạm giới hạn trang web: **tóm tắt bối cảnh hiện tại → ngắt binding đoạn chat cũ → mở một đoạn chat mới tinh kèm checkpoint để làm tiếp**.

---

## 1. Phạm vi các bước cần thiết kế & triển khai (chưa thực hiện)

- [ ] **1. Chuẩn hóa nhận diện Manual `/compact` trên toàn bộ Adapter:**
  - Phân biệt rõ **Manual `/compact`** (`x-codex-compact-v1: 1` hoặc `compaction.trigger === "manual"` từ `x-codex-turn-metadata`) với **Auto mid-turn compaction** (nếu client ngoài có gửi).
  - Trong lượt Manual `/compact`, ép prompt tóm tắt **cấm `<tool_call>` / `<custom_tool_call>`** và yêu cầu liệt kê đầy đủ: mục tiêu hiện tại, tiến độ & quyết định đã chốt, danh sách file/lệnh đã đọc/sửa, lỗi/ràng buộc kỹ thuật, và **mô tả chi tiết nội dung ảnh đính kèm trước đó (nếu có)** để không bị mất ngữ cảnh khi sang chat mới.
  - Có fallback sang local checkpoint nếu model vẫn trả tool call hoặc chuỗi rỗng.

- [ ] **2. Xoay / ngắt binding đoạn chat cũ sau khi `/compact` thành công:**
  - Hiện tại `DuckAiAdapter` và `WebTurnEngine` vẫn giữ nguyên `conversationKey` + `leaseConversationId` (`retain: true`), nên lượt kế tiếp sau `/compact` vẫn gửi tiếp vào đoạn chat cũ trên web.
  - Cần bổ sung cơ chế **invalidate/rotate thread-chat binding** (ví dụ lưu `compactionEpoch` theo `conversationKey`/`threadId`, hoặc xóa `leaseConversationId` + đóng/release tab cũ với `retain: false` cho lượt `/compact` sau khi đã tóm tắt xong trên tab cũ).
  - Đảm bảo **lượt ngay sau `/compact`** có `isNewConversation = true` và không đính kèm `existingConversationId` cũ, để Launcher mở một đoạn chat web hoàn toàn mới.

- [ ] **3. Truyền trọn vẹn bối cảnh đã compact sang đoạn chat mới (`isNewConversation = true`):**
  - Xác nhận `CodexPayloadNormalizer` + `WebPromptCompiler` ở kịch bản `FIRST_HANDSHAKE` (`isNewConversation = true`) hiển thị rõ mục `[Tóm tắt ngữ cảnh trước đó]` (từ item `compaction("ocx1:...")` hoặc message tóm tắt v1) cùng `latestUserInstruction` của người dùng ở lượt tiếp theo.
  - Với `DuckAiAdapter`, kiểm tra `extractTrailingCompactionSummary` khi vừa mở đoạn chat mới sau `/compact` để không bỏ sót checkpoint ở lượt tiếp nối đầu tiên trên tab mới.

- [ ] **4. Viết test & kiểm chứng E2E:**
  - Unit tests xác minh sau manual `/compact`, lượt kế tiếp mở `isNewConversation = true` (không tái sử dụng `conversationId` cũ) và nhận đầy đủ checkpoint tóm tắt + `FIRST_HANDSHAKE`.
  - Test E2E bằng Codex CLI / `/v1/responses/compact` kiểm tra URL tab mới (vd `?chatID=` mới trên Duck.ai hoặc `/c/` mới trên ChatGPT) và model tiếp tục làm việc đúng ngữ cảnh cũ.
