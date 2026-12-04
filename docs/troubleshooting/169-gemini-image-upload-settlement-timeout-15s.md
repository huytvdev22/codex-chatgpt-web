# 169: Gemini Web Lỗi Timeout 15s Khi Upload Ảnh Nặng (`rp_97e5ac67`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `gemini`, `web`, `images`, `attachments`  
> **Keywords:** `GeminiAttachments`, `waitForUploadSettlement`, `attachmentPreview`, `attachmentLoading`, `IMAGE_EDIT`, `60_000`

## ⚡ TL;DR
1. **Triệu chứng:** Khi gọi `/v1/images/edits` (hoặc đính kèm ảnh nặng trên Gemini Web), lượt chạy fail sau ~22.8s với lỗi `[gemini-attachments] Không thấy preview ảnh đính kèm hoàn tất sau 15 giây.` (`rp_97e5ac67`).
2. **Nguyên nhân gốc rễ:** Kiểm chứng thực tế qua CDP với file ảnh `6.3 MB` cho thấy các selector DOM của Gemini đều khớp và nút Send vẫn mở, nhưng thời gian upload hoàn tất mất `20.30s` — vượt quá ngưỡng cứng `15_000ms` trong `waitForUploadSettlement` và thông báo lỗi không phân biệt `hasPreview`/`stillLoading`/`sendDisabled`.
3. **Cách sửa:** Nâng timeout mặc định `waitForUploadSettlement` trong [attachments.ts](../../src/adapters/gemini/attachments.ts) từ `15_000ms` lên `60_000ms` (hỗ trợ `GeminiAttachmentOptions.settlementTimeoutMs`), bổ sung fail-fast khi có `GEMINI_SELECTORS.errorBanner`, và ghi rõ dung lượng MB cùng trạng thái cuối (`hasPreview`, `stillLoading`, `sendDisabled`) khi timeout.

## Chi tiết thay đổi
- [src/adapters/gemini/attachments.ts](../../src/adapters/gemini/attachments.ts): Thêm `GeminiAttachmentOptions`, tăng `DEFAULT_UPLOAD_SETTLEMENT_TIMEOUT_MS = 60_000`, thêm kiểm tra `errorBanner` fail-fast và chi tiết trạng thái khi timeout.
- [tests/gemini-attachments.test.ts](../../tests/gemini-attachments.test.ts): Bổ sung unit test cho polling nhiều nhịp, fail-fast banner lỗi và thông báo lỗi timeout chi tiết.
