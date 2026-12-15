# 190: Báo `MISSING_RESPONSE_ENVELOPE` trên Gemini Web do đuôi nhiễu fence đóng (`Grok`/`Gro`) và nuốt thẻ đóng khi lồng codeblock (`rp_bbd2e050`, `rp_fa3164ae`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `gemini`, `web`, `assistant`, `protocol`  
> **Keywords:** `MISSING_RESPONSE_ENVELOPE`, `unwrapTransportFence`, `parseStrictWebResponse`, `AssistantResponseParser`, `trailingFenceMatch`, `salvageSwallowedClosingEnvelopeForFinalAnswer`

## ⚡ TL;DR
1. **Triệu chứng:** Trên Gemini Web, 10/10 bản ghi `MISSING_RESPONSE_ENVELOPE` gần nhất rơi vào 2 dạng: (A) sau thẻ đóng envelope dính đuôi artifact kèm backtick như `Grok`/`Gro` (`rp_bbd2e050`, `rp_f40f3db9`, `rp_9725ec1b`), và (B) câu trả lời Markdown cuối cùng có codeblock con bị trình render Gemini đóng sớm fence 3-backtick rồi nuốt mất thẻ đóng envelope (`rp_fa3164ae`, `rp_9ec31c27`).
2. **Nguyên nhân gốc rễ:** (A) `unwrapTransportFence()` chỉ cắt backtick sạch ở cuối nên reject các token ngắn dính liền dòng đóng fence; (B) khi model mở fence 3-backtick cho final answer chứa codeblock con, HTML renderer nuốt thẻ đóng ở cuối để lại fence đóng mồ côi.
3. **Cách sửa:** Mở rộng `trailingFenceMatch` trong `strict-response-parser.ts` (và `TRAILING_CLOSE_NOISE_PATTERN` trong `assistant-response-parser.ts`) để dọn token artifact ngắn dính liền fence đóng; bổ sung `salvageSwallowedClosingEnvelopeForFinalAnswer()` cứu hộ an toàn cho pure final answer có codeblock lồng (vẫn giữ fail-closed 100% khi có bất kỳ action/control marker nào).

## Thay đổi chính
- [src/adapters/web/protocol/strict-response-parser.ts](../../src/adapters/web/protocol/strict-response-parser.ts):
  - Cho phép `unwrapTransportFence()` dọn trailing fence đóng dính token ngắn (`[A-Za-z0-9_.-]{1,24}`) kèm backtick dư sau thẻ đóng envelope.
  - Thêm `salvageSwallowedClosingEnvelopeForFinalAnswer()` chỉ cứu hộ khi `detectedMarkers` chỉ có `ROOT_OPEN`, mở/đóng fence hợp lệ, có codeblock lồng bên trong, và hoàn toàn không chứa control marker hay executable tool action.
- [src/assistant/assistant-response-parser.ts](../../src/assistant/assistant-response-parser.ts): Đồng bộ `TRAILING_CLOSE_NOISE_PATTERN` cho trường hợp token nhiễu dính sát không có khoảng trắng và có dòng fence dư phía sau.
- [tests/m365-strict-response-protocol.test.ts](../../tests/m365-strict-response-protocol.test.ts): Bổ sung unit test cho cả 2 nhóm thực tế (`rp_bbd2e050`, `rp_f40f3db9`, `rp_fa3164ae`) kèm các case fail-closed.
- **Kiểm chứng:** 78/78 tests PASS (`m365-strict-response-protocol.test.ts`, `assistant-prompt-and-parser.test.ts`, `m365-rawresponse-verification.test.ts`), `bun run check:architecture` PASS.
