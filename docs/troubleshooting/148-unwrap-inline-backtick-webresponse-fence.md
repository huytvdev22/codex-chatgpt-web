# 148: Báo oan `MISSING_RESPONSE_ENVELOPE` khi `<webResponse>` bọc inline backtick dính liền trên 1 dòng (`rp_f4601c76`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `web`, `protocol`, `duck-ai`  
> **Keywords:** `MISSING_RESPONSE_ENVELOPE`, `unwrapTransportFence`, `rp_f4601c76`, `rp_569fb7c2`, `duck-ai`

## ⚡ TL;DR
1. **Triệu chứng:** Phản hồi ngắn hợp lệ dạng `` ````<webResponse>Xin chào...</webResponse>```` `` hoặc `` ```<webResponse>...</webResponse>``` `` trên Duck.ai (`rp_f4601c76-990e-4b3e-9875-bf88e6925472` / `rp_569fb7c2-d52a-43cd-9a20-0c72a5ad699b`) bị báo lỗi `MISSING_RESPONSE_ENVELOPE` suốt 3 lần retry.
2. **Nguyên nhân gốc rễ:** Regex bước 3 trong `unwrapTransportFence()` tại [strict-response-parser.ts](../../src/adapters/web/protocol/strict-response-parser.ts#L161) dùng `[ \t]+`, bắt buộc phải có `\r?\n` hoặc ít nhất 1 khoảng trắng sau backtick mở nên không khớp khi backtick dính liền `<webResponse>`.
3. **Cách sửa:** Đổi `[ \t]+` thành `[ \t]*` trong `leadingFenceMatch` ở `unwrapTransportFence()`, bổ sung test cho các dạng 1/3/4 inline backtick dính liền trong [m365-strict-response-protocol.test.ts](../../tests/m365-strict-response-protocol.test.ts) mà vẫn chặn lời dẫn ngoài envelope.
