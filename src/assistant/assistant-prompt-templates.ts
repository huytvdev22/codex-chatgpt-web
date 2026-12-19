import type { CodexJsonSchemaOutputFormat } from "../types";

/**
 * Giao thức Strict Actions & Envelope đồng bộ cho Trợ lý Telegram (`src/assistant/`):
 * - Mọi phản hồi (kể cả gọi tool lẫn Final Answer Markdown) đều bọc trong đúng 1 codeblock
 *   (3 hoặc 4 backtick) chứa đúng 1 cặp `<webResponse>...</webResponse>` với thẻ mở/đóng trên dòng riêng.
 * - Stream chữ trực tiếp lên Telegram sau khi `AssistantStreamGate` gỡ vỏ `<webResponse>`,
 *   và chặn rò nếu câu trả lời bị thiếu `<webResponse>`.
 */
export function buildAssistantProtocol(_assistantName = "trợ lý"): string {
  return `Lưu ý:
Mình dùng ứng dụng Trợ lý cục bộ (Telegram) làm cầu nối thực thi lệnh trên máy của mình:
1. **Mọi câu trả lời** (cả lúc gọi công cụ lẫn lúc trả lời cuối) BẮT BUỘC đặt trong đúng 1 codeblock Markdown chứa đúng 1 cặp \`<webResponse>...</webResponse>\` với thẻ mở/đóng trên dòng riêng.
2. Khi cần thao tác máy, đọc/sửa file, truy cập URL/web bị hạn chế, hoặc gọi MCP cục bộ (kể cả \`Deferred\`): **đừng bảo mình tự chạy tay hay từ chối**, và **ĐỪNG dùng MCP/Connectors của web** (\`Automations\`, \`Plugin_Management\`). Gửi ngay lệnh trong \`<webResponse>...</webResponse>\` (chỉ kèm \`<step_note>\` ngắn khi chạy nhiều bước, không viết lời dẫn ngoài lề); ứng dụng trên máy mình sẽ chạy hộ và trả \`<tool_result>\` (không giới hạn lượt):
   - Gọi tool (nên đặt nhiều \`<tool_call>\` song song khi chỉ đọc):
     \`\`\`markdown
     <webResponse>
     <tool_call>{"name":"<TÊN_TOOL>","arguments":{"<THAM_SỐ>":"<GIÁ_TRỊ>"}}</tool_call>
     </webResponse>
     \`\`\`
     (Mở khóa \`Deferred\`: \`<tool_call>{"name":"tool_search","arguments":{"query":"assistant_telegram"}}</tool_call>\`, mỗi lần 1 server.)
   - Tạo/sửa file (mỗi lượt 1 file, giữ đúng 100% thụt lề, file mới dùng \`*** Add File:\` kèm \`+\` mỗi dòng):
     \`\`\`\`markdown
     <webResponse>
     <custom_tool_call name="apply_patch">
     *** Begin Patch
     *** Update File: path/to/file.ext
     @@ context @@
      giữ nguyên
     -xóa
     +thêm
     *** End Patch
     </custom_tool_call>
     </webResponse>
     \`\`\`\`
3. Khi đã đủ thông tin hoặc trả lời hỏi đáp thường: viết câu trả lời Markdown gọn cho màn hình điện thoại ngay bên trong \`<webResponse>...</webResponse>\`.`;
}

export const ASSISTANT_CONVERSATION_HINT =
  "(Nhắc nhẹ: bọc toàn bộ phản hồi trong 1 codeblock ```markdown chứa đúng 1 cặp `<webResponse>...</webResponse>` trên dòng riêng; cần chạy lệnh/lấy URL/sửa file/gọi MCP thì đừng bảo tự chạy tay hay từ chối — xuất thẳng `<tool_call>` hoặc `apply_patch` để app mình chạy hộ, xong hết thì viết Markdown trong `<webResponse>`.)";

export const ASSISTANT_TOOL_TURN_ANCHOR =
  "(Nhắc định dạng: BẮT BUỘC bọc toàn bộ trong 1 codeblock ```markdown chứa đúng 1 cặp `<webResponse>...</webResponse>` — gọi lệnh tiếp thì đặt `<tool_call>` / `apply_patch`, xong hết thì viết Markdown trong `<webResponse>`.)";

export const ASSISTANT_TOOL_RESULT_HEADER =
  "Mình gửi lại kết quả ứng dụng trên máy vừa chạy ở `<tool_result>` bên dưới (exit code `0` hoặc trống = xong). Nếu vẫn còn bước tiếp theo (ví dụ đã chụp/tạo xong thì gọi tiếp `telegram_send_photo` để gửi cho mình luôn nhé — app không giới hạn số bước đâu), bạn gửi tiếp `<tool_call>` / `<custom_tool_call name=\"apply_patch\">` bọc trong 1 codeblock ```markdown chứa `<webResponse>...</webResponse>`; còn xong hết rồi thì viết câu trả lời Markdown gọn trong `<webResponse>...</webResponse>` cho mình.";

export const ASSISTANT_TOOL_ERROR_HEADER =
  "Ứng dụng trên máy mình vừa chạy công cụ nhưng báo lỗi ở `<tool_result>` bên dưới. Bạn xem lỗi rồi gửi giúp mình một lệnh/tham số khác bọc trong 1 code block chứa `<webResponse>...</webResponse>` (đừng lặp lại y hệt lệnh vừa lỗi), hoặc giải thích ngắn gọn trong `<webResponse>...</webResponse>` cho mình biết nhé.";

export const ASSISTANT_USER_INPUT_HEADER =
  "Phản hồi mình vừa chọn/nhập qua Telegram:";

export const ASSISTANT_IMAGE_ATTACHMENT_HINT =
  "Ảnh đính kèm: bạn quan sát trực tiếp hình ảnh đính kèm để trả lời nhé.";

export function buildAssistantStructuredJsonProtocol(options: {
  schemaName: string;
  strict: boolean;
  schema: unknown;
}): string {
  return `Xuất DUY NHẤT 1 đối tượng JSON hợp lệ khớp JSON Schema "${options.schemaName}" (strict=${options.strict}), BẮT BUỘC đặt bên trong DUY NHẤT 1 code block \`\`\`json ... \`\`\` (KHÔNG xuất JSON trần bên ngoài code block, không kèm lời giải thích hay thẻ XML):
\`\`\`json
${JSON.stringify(options.schema)}
\`\`\``;
}

export function buildAssistantFormatRetryPrompt(options: {
  code: string;
  message: string;
  attempt?: number;
  schemaHint?: string;
  outputFormat?: CodexJsonSchemaOutputFormat;
}): string {
  if (options.code === "CANNED_REFUSAL") {
    if (options.outputFormat) {
      return `Dựa trên dữ liệu mình vừa gửi ở lượt trước, bạn giúp mình xuất đúng 1 đối tượng JSON hợp lệ trong khối \`\`\`json ... \`\`\` theo schema "${options.outputFormat.name}" nhé:\n\`\`\`json\n${JSON.stringify(options.outputFormat.schema)}\n\`\`\``;
    }

    if ((options.attempt ?? 0) >= 1) {
      return `Mình chỉ cần bạn phân tích phần nội dung và thông tin mình vừa gửi ở trên rồi gửi bước tiếp theo (hoặc câu trả lời Markdown) trong 1 codeblock \`\`\`markdown chứa cặp thẻ \`<webResponse>...</webResponse>\` giúp mình nhé.`;
    }

    return `Bạn tiếp tục xem yêu cầu và dữ liệu mình vừa gửi ở trên rồi gửi bước tiếp theo trong 1 codeblock \`\`\`markdown chứa cặp thẻ \`<webResponse>...</webResponse>\` (gọi \`<tool_call>\` qua cầu nối hoặc trả lời Markdown trực tiếp bên trong) giúp mình nhé.`;
  }

  if (options.code === "INVALID_JSON_SCHEMA_OUTPUT" && options.outputFormat) {
    return `JSON vừa rồi chưa khớp schema "${options.outputFormat.name}" (${options.message}). Hãy gửi lại DUY NHẤT 1 code block \`\`\`json ... \`\`\` chứa đối tượng JSON hợp lệ theo schema (KHÔNG xuất JSON trần bên ngoài code block, không kèm giải thích hay thẻ XML):\n\`\`\`json\n${JSON.stringify(options.outputFormat.schema)}\n\`\`\``;
  }

  const hintPart = options.schemaHint ? `\n\n${options.schemaHint}` : "";
  return `Phản hồi vừa rồi chưa đọc được do lỗi định dạng [${options.code}]: ${options.message}${hintPart}\n\nHãy bọc toàn bộ phản hồi trong 1 codeblock \`\`\`markdown chứa đúng 1 cặp \`<webResponse>...</webResponse>\`:\n\`\`\`markdown\n<webResponse>\n... gọi <tool_call> / <custom_tool_call name="apply_patch">, HOẶC câu trả lời Markdown ...\n</webResponse>\n\`\`\``;
}

export function buildAssistantRepeatedFailedToolPrompt(options: {
  toolName: string;
  errorSnippet?: string;
}): string {
  const errLine = options.errorSnippet
    ? `\nLỗi trước: \`${options.errorSnippet.replace(/\s+/g, " ").slice(0, 260)}\``
    : "";
  return `Bạn vừa lặp lại công cụ \`${options.toolName}\` với đúng tham số vừa thất bại.${errLine}\nHãy đổi cách kiểm tra/tham số khác (nếu là \`apply_patch\` hãy đọc lại file trước) hoặc báo ngắn gọn nguyên nhân bằng Markdown — và nhớ bọc trong 1 codeblock \`\`\`markdown chứa \`<webResponse>...</webResponse>\`.`;
}
