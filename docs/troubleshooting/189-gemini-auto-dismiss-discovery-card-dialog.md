# 189: Tự động bấm `Not now` đóng popup `discovery-card-dialog` trên Gemini Web

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `gemini`, `web`, `images`  
> **Keywords:** `discovery-card-dialog`, `dismissGeminiDiscoveryDialogIfVisible`, `Not now`, `gem-button[type="onSurface"]`, `GeminiBrowserWorker`, `GeminiImageWorker`

## ⚡ TL;DR
1. **Triệu chứng:** Gemini Web bật popup quảng bá tính năng `<discovery-card-dialog>` (ví dụ *"Get quick info from your email, calendar and photos"* với 2 nút `Not now` / `Try it`) che giao diện chat, làm vướng thao tác chọn model, focus composer hoặc bấm nút Copy ở turn tiếp theo.
2. **Nguyên nhân gốc rễ:** Adapter Gemini chưa có bước phát hiện và đóng `<discovery-card-dialog>` trước khi thao tác UI hoặc trong lúc quan sát phản hồi.
3. **Cách sửa:** Thêm selector `discoveryCardDialog` / `discoveryCardDismissButton` vào `GEMINI_SELECTORS`, bổ sung hàm `dismissGeminiDiscoveryDialogIfVisible(page, signal, driver)` (ưu tiên click nút `gem-button[type="onSurface"]` / nhãn từ chối, tránh tuyệt đối nút `type="accent"` như `Try it`, kèm fallback DOM click & `Escape`), và gọi trong `GeminiBrowserWorker` (`prepareProvider`, `beforeObserveResponse`), `focusGeminiComposer` (khi bị overlay che), và `GeminiImageWorker`.

## Thay đổi chính
- [src/adapters/gemini/selectors.ts](../../src/adapters/gemini/selectors.ts): Thêm `discoveryCardDialog` (`discovery-card-dialog`) và `discoveryCardDismissButton` (`gem-button[type="onSurface"] button`, `.gem-button-type-on-surface button`, `Close`/`Dismiss`).
- [src/adapters/gemini/composer-input.ts](../../src/adapters/gemini/composer-input.ts): Thêm `dismissGeminiDiscoveryDialogIfVisible()` và gọi thêm khi `focusGeminiComposer()` bị chặn click.
- [src/adapters/gemini/gemini-browser-worker.ts](../../src/adapters/gemini/gemini-browser-worker.ts): Gọi `dismissGeminiDiscoveryDialogIfVisible()` trong `prepareProvider()` và `beforeObserveResponse()`.
- [src/adapters/gemini/gemini-image-worker.ts](../../src/adapters/gemini/gemini-image-worker.ts): Gọi `dismissGeminiDiscoveryDialogIfVisible()` sau `waitForVisibleComposer()`.
- **Kiểm chứng:** 40/40 unit tests ([tests/gemini-browser-worker.test.ts](../../tests/gemini-browser-worker.test.ts), [tests/gemini-image-worker.test.ts](../../tests/gemini-image-worker.test.ts), [tests/gemini-adapter.test.ts](../../tests/gemini-adapter.test.ts)) PASS, `check:architecture` PASS (0 cycles, 4/4).
