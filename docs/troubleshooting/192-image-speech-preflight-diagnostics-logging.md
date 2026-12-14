# 192 — Ghi log lỗi HTTP 400 pre-flight/validation của Image & Speech API vào Diagnostics

**Trạng thái:** ⏳ Chờ User Test & Confirm  
**Phạm vi:** `gemini`, `ai-studio`, `images`, `speech`, `diagnostics`

## ⚡ TL;DR
- **Triệu chứng:** Các lỗi HTTP 400 xảy ra trước khi vào `WebTurnEngine.runEphemeralSurfaceTask` (JSON/form-data hỏng, thiếu `prompt`/`contents`, sai `responseModalities`, chọn sai provider/adapter) ở `/v1/images/*` và `/v1beta/models/*` (TTS) không xuất hiện trên màn **Diagnostics** của Launcher.
- **Nguyên nhân gốc rễ:** `ImagesController`, `ImagesService`, `GeminiSpeechController`, `GeminiSpeechService` trả thẳng `formatErrorResponse(400, ...)` mà chưa gọi `ResponseParseDiagnostics.recordRuntimeEvent()`.
- **Cách sửa:** Inject `ResponseParseDiagnostics` (mặc định `responseParseDiagnostics`) và thêm `recordPreflightError()` vào `ImagesService` (`providerId: "gemini"`) và `GeminiSpeechService` (`providerId: "ai-studio"`), ghi sự kiện `category: "bridge"`, `severity: "error"` kèm `profileId` và mã lỗi cụ thể cho mọi nhánh trả 400.

## Chi tiết thay đổi
- `src/services/images-service.ts`: Thêm `recordPreflightError()` và ghi các mã `IMAGE_TARGET_INVALID`, `IMAGE_ADAPTER_UNSUPPORTED`.
- `src/controllers/images-controller.ts`: Ghi `IMAGE_REQUEST_INVALID_JSON`, `IMAGE_REQUEST_INVALID_FORM_DATA`, `IMAGE_REQUEST_VALIDATION_FAILED`.
- `src/services/gemini-speech-service.ts`: Thêm `recordPreflightError()` và ghi `SPEECH_REQUEST_VALIDATION_FAILED`, `SPEECH_ADAPTER_UNSUPPORTED`.
- `src/controllers/gemini-speech-controller.ts`: Ghi `SPEECH_REQUEST_INVALID_JSON`.
- `tests/images-service.test.ts` & `tests/gemini-speech.test.ts`: Bổ sung unit test xác nhận log được ghi vào `ResponseParseLogStore`.
