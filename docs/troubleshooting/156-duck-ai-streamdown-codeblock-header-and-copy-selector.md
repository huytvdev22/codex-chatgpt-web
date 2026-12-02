# 156: Báo oan `MISSING_RESPONSE_ENVELOPE` trên Duck.ai do dính header Streamdown `markdown` & lệch selector Copy Code (`rp_63a4e20b`)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `duck-ai`, `web`, `protocol`  
> **Keywords:** `MISSING_RESPONSE_ENVELOPE`, `data-streamdown`, `code-block-header`, `code-block-copy-button`, `DuckAiDomObserver`, `DuckAiClipboardSalvage`, `rp_63a4e20b`

## ⚡ TL;DR
1. **Triệu chứng:** Trên giao diện Duck.ai model trả lời đúng trong 1 code block `<webResponse>...</webResponse>`, nhưng bản ghi `rp_63a4e20b` (Attempt 1) báo `MISSING_RESPONSE_ENVELOPE` vì `rawResponse` bị dính chữ `markdown\n\n` phía trước fence ```` ``` ````.
2. **Nguyên nhân gốc rễ:** Duck.ai render code block bằng Streamdown (`[data-streamdown="code-block"]`) với nút Copy dùng `data-streamdown="code-block-copy-button"`/`title="Copy Code"` (không có `aria-label` nên `copyCodeButton` không khớp), thẻ `[data-streamdown="code-block-header"]` chứa `"markdown"` nằm ngoài `<pre>` làm lọt nhánh `singleCodeBlockText`, và các dòng `span.block` bên trong `<code>` không có `\n` giữa các dòng.
3. **Cách sửa:** Cập nhật `DUCK_AI_SELECTORS.copyCodeButton`, gỡ `[data-streamdown="code-block-header"]` và nối `span.block` bằng `\n` trong `DuckAiDomObserver`, mở rộng `normalizeCopiedDuckAiSnippet` dọn nhãn ngôn ngữ trước fence, và sửa `DuckAiClipboardSalvage` chỉ dùng `codeCopyBtn` khi `singleCodeBlockOnly` thực sự rỗng text ngoài `<pre>` kèm fallback sang `footerCopyBtn`.

## Thay đổi chính
- [src/adapters/duck-ai/selectors.ts](../../src/adapters/duck-ai/selectors.ts): Bổ sung `button[data-streamdown="code-block-copy-button"]` và `button[title*="Copy Code" i]` vào `copyCodeButton`.
- [src/adapters/duck-ai/duck-ai-dom-observer.ts](../../src/adapters/duck-ai/duck-ai-dom-observer.ts): Xóa `[data-streamdown="code-block-header"]`, nối các dòng `code > span.block` bằng `\n` (kèm giữ class `language-*`), và mở rộng `normalizeCopiedDuckAiSnippet` dọn nhãn ngôn ngữ trước code fence (không chạm lời dẫn tự nhiên).
- [src/adapters/duck-ai/duck-ai-clipboard-salvage.ts](../../src/adapters/duck-ai/duck-ai-clipboard-salvage.ts): Kiểm tra chặt `singleCodeBlockOnly` (loại header/actions/reasoning rồi kiểm tra text ngoài `<pre>`) và hỗ trợ fallback sang `footerCopyBtn` nếu `codeCopyBtn` không lấy được nội dung.
- **Kiểm thử:** [tests/duck-ai-adapter.test.ts](../../tests/duck-ai-adapter.test.ts), [tests/duck-ai-browser-worker.test.ts](../../tests/duck-ai-browser-worker.test.ts).
