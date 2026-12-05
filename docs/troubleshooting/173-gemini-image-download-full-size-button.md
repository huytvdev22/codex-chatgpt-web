# 173: Tải ảnh độ phân giải đầy đủ (`upsampled_img`) qua nút Download trên Gemini Web

> **Trạng thái:** ✅ Đã Confirm  
> **Providers:** `gemini`, `web`, `images`, `cdp`  
> **Keywords:** `GeminiImageWorker`, `downloadFullSizeImageViaButton`, `generatedImageDownloadButton`, `download-generated-image-button`, `Browser.setDownloadBehavior`, `upsampled_img`, `2752x1536`

## ⚡ TL;DR
1. **Triệu chứng:** API tạo/sửa ảnh (`/v1/images/generations`, `/v1/images/edits`) trả về ảnh preview `1376x768` (~1.4 MB) kém sắc nét hơn so với ảnh tải bằng nút *"Tải hình ảnh có kích thước đầy đủ xuống"* (`Download full-sized image`, `2752x1536`, ~6.5–7.5 MB) trên giao diện Gemini Web.
2. **Nguyên nhân gốc rễ:** `GeminiImageWorker` trước đây chỉ vẽ thẻ `<img>` preview đang hiển thị trong DOM lên `<canvas>` (`naturalWidth x naturalHeight`). Khi bấm nút Download, Gemini thực chất gọi `batchexecute` → tải ảnh upsampled PNG từ `lh3.googleusercontent.com/rd-gg/...` (`content-disposition: attachment;filename="upsampled_img_..."`) rồi mới tạo `blob:` kích hoạt download; ngoài ra `page.waitForEvent("download").path()` của Playwright bị treo timeout trên Electron `WebContentsView` kết nối qua CDP.
3. **Cách sửa:** Bổ sung selector đa ngôn ngữ `generatedImageDownloadButton` trong [selectors.ts](../../src/adapters/gemini/selectors.ts); nâng cấp [gemini-image-worker.ts](../../src/adapters/gemini/gemini-image-worker.ts) ưu tiên click nút Download trên `model-response` mới nhất, tạm chặn browser download qua CDP `Browser.setDownloadBehavior` (`deny` theo `browserContextId`, khôi phục `default` trong `finally`) + hủy `download` event và đọc trực tiếp `Buffer` gốc từ `page.waitForResponse`, giữ `<canvas>` + `page.request.get` làm fallback an toàn.

## Thay đổi chính
- **Selectors:** [src/adapters/gemini/selectors.ts](../../src/adapters/gemini/selectors.ts) — thêm `generatedImageDownloadButton` scoped theo `download-generated-image-button`, `mat-icon[fonticon="download"]`, `mat-icon[data-mat-icon-name="download"]` và `aria-label` Anh/Việt.
- **Image Worker:** [src/adapters/gemini/gemini-image-worker.ts](../../src/adapters/gemini/gemini-image-worker.ts) — thêm `extractLatestImage`, `downloadFullSizeImageViaButton`, `isFullSizeGeneratedImageResponse`, `setCdpDownloadBehavior`.
- **Kiểm thử:** [tests/gemini-image-worker.test.ts](../../tests/gemini-image-worker.test.ts) — bổ sung test case ưu tiên tải ảnh full-size từ nút Download (multi-turn, CDP `deny`→`default`) và test fallback `<canvas>` khi timeout.
