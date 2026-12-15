# 198: Claude Pro treo 15s tại `submitPrompt` (`composerLength=unreadable`) do persistent `StreamTimeline` mở sẵn trước khi gửi

> **Trạng thái:** ✅ Đã Confirm  
> **Providers:** `claude`, `web`, `windows`  
> **Keywords:** `submitPrompt`, `StreamTimeline`, `composerLength=unreadable`, `inFlight`, `ClaudeBrowserWorker`, `ClaudeDomObserver`, `Claude Pro`

## ⚡ TL;DR
1. **Triệu chứng:** Trên tài khoản Claude Pro (`p2`), prompt đã được dán đầy đủ vào composer (`7433` ký tự) và nút Send đã bật, nhưng `submitPrompt` đứng yên 15 giây rồi lỗi `clickAttempted=false, clickOutcome=not-attempted, trialFailures=0, composerLength=unreadable` (`rp_bc2cb633`).
2. **Nguyên nhân gốc rễ:** Tài khoản Pro dùng giao thức `ConversationService/StreamTimeline` mở sẵn kết nối/request nền từ lúc mở trang; `submitPrompt` chỉ reset `seenGenerationRequest = false` mà không xóa `tracker.inFlight` và lại dùng chung `hasInFlightGeneration(page) || tracker?.seenGenerationRequest` để `continue` bỏ qua bước đọc composer và bấm Send.
3. **Cách sửa:** Xóa cả `tracker.inFlight.clear()` lẫn `tracker.seenGenerationRequest = false` ở đầu `submitPrompt` và ngay trước khi phát sự kiện bấm Send; tách `domBusy` (`stopButton || assistantStreaming`) làm điều kiện chờ trước khi click; đồng thời bổ sung nhánh `completedWithCopyDespitePersistentStream` (`stableCycles >= 4`) trong `ClaudeDomObserver.applyStatus` để không bị kẹt chờ đóng stream nền.

## Thay đổi chính
- [src/adapters/claude/claude-browser-worker.ts](../../src/adapters/claude/claude-browser-worker.ts): Xóa `tracker.inFlight` + `seenGenerationRequest` ở đầu `submitPrompt` và ngay trước khi click Send; chỉ `continue` chờ trước khi click khi `domBusy` (`stopButton` hoặc `[data-is-streaming="true"]`), bổ sung `domBusy` và `inFlight` vào thông báo lỗi timeout.
- [src/adapters/claude/claude-dom-observer.ts](../../src/adapters/claude/claude-dom-observer.ts): Thêm `completedWithCopyDespitePersistentStream` cho phép hoàn tất sau 4 chu kỳ ổn định khi có nút Copy, `!status.isGenerating` và không bị thiếu `</webResponse>` dù `networkInFlight` vẫn `true`.
- **Kiểm chứng:** 9/9 tests trong [claude-adapter-contract.test.ts](../../tests/claude-adapter-contract.test.ts) PASS và `check:architecture` PASS (0 cycles).
