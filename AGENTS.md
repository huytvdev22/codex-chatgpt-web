# Quy Tắc Hoạt Động Của Agent (Agent Guidelines)

1. **Tra cứu trước khi sửa:** Luôn kiểm tra thư mục `docs/troubleshooting/` để xem tiền sử lỗi tương tự trước khi điều tra hoặc viết code.
2. **Kiểm tra TODO trước khi lên plan:** Luôn rà soát thư mục `docs/plans/` để nắm các file TODO đang mở và định hướng thiết kế liên quan trước khi đề xuất kế hoạch hoặc chỉnh sửa.
3. **Ghi chép sau khi fix:** Mỗi khi sửa xong một lỗi, BẮT BUỘC tạo file `docs/troubleshooting/XXX-<tên-lỗi>.md` và cập nhật vào `docs/troubleshooting/README.md`.
4. **Định dạng tối ưu cho AI:** Viết cực ngắn gọn, súc tích để AI đọc nhanh (tập trung mục `⚡ TL;DR` 3 dòng: Triệu chứng, Nguyên nhân gốc rễ, Cách sửa).
5. **Quy trình xác nhận:** Đặt trạng thái ban đầu là `⏳ Chờ User Test & Confirm`; chỉ đổi sang `✅ Đã Confirm` khi user phản hồi xác nhận.
6. **Ngôn ngữ & Môi trường:** Luôn phản hồi, lên plan và commit bằng Tiếng Việt; chỉ dùng Node.js/Bun (máy user không có Python).
7. **Tư duy phản biện & Chủ động làm rõ:** Không làm theo lệnh một cách máy móc. Nếu yêu cầu còn mơ hồ, mâu thuẫn với kiến trúc/quy tắc hiện tại, hoặc có hướng thiết kế/kỹ thuật tối ưu hơn rõ rệt, hãy chủ động hỏi lại hoặc phản biện thẳng thắn kèm lý do cụ thể và phương án đề xuất trước khi sửa code.
8. **Kiến trúc OOP thực dụng (Pragmatic Java-style OOP):**
   - **Tổ chức file:** Mỗi class nghiệp vụ/service/provider nằm trong 1 file riêng, đặt tên file khớp với tên class (`kebab-case`). Các file `types.ts`, constants, entrypoint (`main`/`preload`), cấu hình hoặc pure helper nhỏ không cần ép bọc thành class.
   - **Dùng `abstract class` đúng chỗ:** Ưu tiên dùng `abstract class` + Template Method/Strategy (tương tự `BaseModelProvider`) khi có nhiều implementation chia sẻ khung xử lý chung, đóng gói rõ `private`/`protected`/`public`.
   - **Tránh OOP cực đoan:** Không tạo `abstract class`, interface 1-1 hay pattern cầu kỳ khi chỉ có 1 implementation duy nhất hoặc khi một function/type đơn giản giải quyết gọn hơn.
9. **Kiểm thử E2E bằng Codex CLI:** Khi cần tự kiểm thử luồng chạy thực tế (Launcher + Turn Trace + Codex CLI), đọc và thực hiện theo [.agents/skills/e2e-codex-cli-test/SKILL.md](.agents/skills/e2e-codex-cli-test/SKILL.md).
10. **Kiểm thử UI Electron Launcher bằng `agent-desktop`:** Khi cần tự kiểm thử tương tác giao diện Electron Launcher (Setup, chuyển provider/profile, `WebContentsView`), đọc và thực hiện theo [.agents/skills/launcher-ui-e2e-test/SKILL.md](.agents/skills/launcher-ui-e2e-test/SKILL.md).
11. **Chiến lược Prompt cho Web Chatbot (`AssistantPromptCompiler` / `WebPromptCompiler`):**
    - Các provider web (ChatGPT Web, Gemini Web, AI Studio, M365) **không phải API thuần** — chúng luôn có system prompt gốc của nền tảng bọc ngoài và ý thức rất rõ mình là chatbot trên web (thậm chí có sẵn MCP/Connectors nội bộ như `Automations`, `Plugin_Management`).
    - Vì vậy khi sửa `assistant-prompt-templates.ts` hoặc `prompt/templates.ts`, **KHÔNG viết theo giọng system prompt API áp đặt vai trò** (kiểu *"Bạn là Trợ lý chạy trên máy..."* dễ gây xung đột danh tính, phòng thủ hoặc tự bịa giới hạn số bước tool).
    - Luôn viết như **người dùng đang nhắn trực tiếp với chatbot web** (ngôi **mình – bạn**): chấp nhận vai trò chatbot web của nó, nhờ nó xuất `<webResponse><tool_call>` để ứng dụng cục bộ trên máy của mình chạy hộ rồi gửi `<tool_result>` lại cho nó làm tiếp các bước kế tiếp (và nói rõ không giới hạn số bước để tránh model tự dừng giữa chừng).
12. **Tiến hóa Skills qua Friction Log (`.agents/skills/IMPROVEMENTS.md`):**
    - Chỉ ghi 1 dòng trạng thái `pending` vào `.agents/skills/IMPROVEMENTS.md` khi gặp **ma sát thực tế có khả năng lặp lại** lúc dùng skill (thiếu nhánh hướng dẫn phổ biến, script thiếu dữ liệu phải tự viết lệnh tay, selector lỗi thời, hoặc quy trình nhiều bước mới lặp lại chưa có skill).
    - **Không ghi** khi skill chạy mượt và **không ghi** bug đặc thù đơn lẻ (đã có `docs/troubleshooting/`).
    - Khi cùng 1 skill có `>= 2` dòng `pending` hoặc tổng bảng `>= 5` dòng `pending`, chủ động nhắc user ở cuối phản hồi để gom lại nâng cấp `SKILL.md`/script (chỉ sửa skill sau khi user đồng ý, trừ khi user yêu cầu sửa ngay).
13. **Tối ưu hiệu năng dựa trên số đo (Measure-First Performance):**
    - Trước khi tối ưu tốc độ hoặc cơ chế cache/pool/prewarm, đọc và thực hiện theo [.agents/skills/performance-benchmark/SKILL.md](.agents/skills/performance-benchmark/SKILL.md) để ghi **Baseline** bằng `PerformanceStore` của Launcher và đo lại **After** trên bản Launcher đã build lại với mã nguồn mới.
    - Không kết luận tối ưu thành công chỉ từ unit test hay 1 mốc thời gian ngắn; phải kiểm chứng cả `acquisitionKind`, breakdown timing (`acquireMs`, `cdpConnectionMs`, `modelSelectionMs`, `timeToSubmitMs`) và log `launcher.jsonl`.
14. **An toàn Browser Click (`readState`), Dual-UI & Đồng bộ Launcher:**
    - **Tránh `locator.evaluate()` trên phần tử dễ detach:** Khi dùng `clickWithVerifiedCdpFallback` cho menu/dropdown có thể tự đóng ngay sau click, `verifiedCdp.readState` phải dùng `page.evaluate(...)` (hoặc kiểm tra `menu.isVisible()` trước) để vừa xác minh post-condition đích vừa tránh Playwright treo `1000ms` chờ locator đã bị gỡ khỏi DOM.
    - **Kiểm tra đa UI, đa ngôn ngữ & đồng bộ Launcher:** Web provider thường A/B rollout giao diện mới song song giao diện cũ giữa các profile/ngôn ngữ (EN/VI). Khi sửa selector DOM hoặc cơ chế nhập prompt cho bất kỳ adapter nào trong `src/adapters/<provider>/`, BẮT BUỘC kiểm tra và đồng bộ luôn các file readiness/auth/smoke bên `launcher/electron/browser/` (`fresh-surface-readiness.cjs`, `providers/<provider>/*`) và build lại `browser-helper` trước khi test.
15. **Đồng bộ OpenAPI / Swagger khi thêm hoặc sửa HTTP API:**
    - Mỗi khi thêm mới hoặc thay đổi HTTP route, header, hoặc request/response schema trong `src/server.ts`, `src/controllers/`, `src/services/`, `src/assistant/`: BẮT BUỘC cập nhật Zod schema tương ứng trong `src/docs/api-schemas.ts` và khai báo endpoint trong `src/docs/openapi-document.ts`.
    - Ưu tiên tái sử dụng trực tiếp Zod schema từ `src/docs/api-schemas.ts` để validate request lúc runtime ở controller (1 nguồn chân lý duy nhất cho cả validation lẫn Swagger).
    - Sau khi sửa, bắt buộc chạy `bun test tests/openapi-spec.test.ts` để xác nhận spec đạt chuẩn OpenAPI 3.0.3 (`SwaggerParser.validate()`) và khớp 100% route thật trong `src/server.ts`.


# release note
khi đẩy bản release nhớ kèm release note nhé, ko quá dài cung ko quá sơ sài.