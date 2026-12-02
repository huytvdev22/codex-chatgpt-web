# 160: Báo lỗi `MISSING_RESPONSE_ENVELOPE` và lặp turn khi câu dẫn dính liền ```` ```text ```` / ```` ````markdown ```` trên cùng dòng (`rp_99d552c2`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `assistant`, `duck-ai`, `all-providers`  
> **Keywords:** `AssistantResponseParser`, `AssistantStreamGate`, `TRAILING_WEBRESPONSE_FENCE_REGEX`, `MISSING_RESPONSE_ENVELOPE`, `rp_99d552c2`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Duck.ai Assistant (`rp_99d552c2`), model viết câu dẫn dính liền mở fence trên cùng một dòng (`Mình có thể mở khóa... .```text\n<webResponse><tool_call>...</tool_call></webResponse>\n``` `); lượt 1 văng lỗi `MISSING_RESPONSE_ENVELOPE` sau khi đã stream câu dẫn, làm caller retry lại nguyên câu hỏi ở lượt 2 (`rp_962895f1`) và model trả lời suông thay vì gọi tool.
2. **Nguyên nhân gốc rễ:** `TRAILING_WEBRESPONSE_FENCE_REGEX` trong `AssistantResponseParser` bắt buộc `(?:^|\n)` ngay trước dấu mở fence, còn `AssistantStreamGate` chỉ bắt fence ở đầu dòng (`^[ \t]*`) và thiếu holdback cho tag ```` ```text ````/```` ```xml ````/```` ```md ````/```` ```txt ```` nên không cắt được phần mở fence dính sau câu dẫn.
3. **Cách sửa:** Nới `TRAILING_WEBRESPONSE_FENCE_REGEX` dùng `(?:^|(?<!\`))` kèm guard `hasUnclosedCodeFence(preamble)` trong [assistant-response-parser.ts](../../src/assistant/assistant-response-parser.ts), và bổ sung `isTransportFenceOpening()` + inline fence/holdback cho các tag transport trong [assistant-stream-gate.ts](../../src/assistant/assistant-stream-gate.ts).

## Thay đổi chính
- [src/assistant/assistant-response-parser.ts](../../src/assistant/assistant-response-parser.ts): Hỗ trợ tách `commentaryText` + `<webResponse>` khi fence dính liền câu dẫn trên cùng dòng (nhưng vẫn chặn tách nhầm khi `preamble` có code fence chưa đóng).
- [src/assistant/assistant-stream-gate.ts](../../src/assistant/assistant-stream-gate.ts): Gom kiểm tra mở fence transport qua `isTransportFenceOpening()`, chặn inline fence dính sau câu dẫn và giữ holdback cho ```` ```text ````/```` ```xml ````/```` ```md ````/```` ```txt ````.
- **Kiểm thử:** [tests/assistant-prompt-and-parser.test.ts](../../tests/assistant-prompt-and-parser.test.ts), [tests/assistant-stream-gate.test.ts](../../tests/assistant-stream-gate.test.ts).
