/**
 * Các mẫu chỉ dẫn hệ thống (System Prompts) và lời nhắc thực thi công cụ (Tool Instructions)
 * dùng chung cho các Web Adapter (ChatGPT, Gemini, AI Studio, M365 Copilot).
 *
 * Tách biệt theo nguyên lý Single Responsibility Principle (SOLID):
 * Quản lý độc lập nội dung Prompt Engineering khỏi logic biên dịch ngữ cảnh.
 */

import type { CodexJsonSchemaOutputFormat } from "../../../types";

/**
 * Giao thức giao tiếp thống nhất với IDE.
 * Cho phép truyền tên trợ lý (Copilot, ChatGPT...) với thẻ envelope cố định: webResponse.
 * Đây là bootstrap prompt được gửi ở lượt đầu tiên của mỗi conversation.
 */
export function buildUnifiedToolProtocol(
  _assistantName: string = "Copilot",
  options?: { isWindowsShell?: boolean },
): string {
  const windowsUtf8Hint = options?.isWindowsShell
    ? " Trên Windows PowerShell, khi đọc/xuất tiếng Việt UTF-8 nhớ thêm `-Encoding UTF8` vào `Get-Content` và `[Console]::OutputEncoding=[Text.Encoding]::UTF8`."
    : "";

  return `Lưu ý:
Mình dùng một script cầu nối cục bộ để thực thi các khối lệnh bạn gửi. Khi cần đọc, kiểm tra mã nguồn, chạy lệnh hoặc sửa file, hãy gửi ngay khối \`<tool_call>\` hoặc \`<custom_tool_call name="apply_patch">\` đúng định dạng bên dưới để script chạy và gửi lại kết quả cho bạn (không giới hạn số lượt). Đừng yêu cầu mình tải file lên hoặc tự chạy lệnh, và đừng nói rằng bạn không truy cập được máy: hãy dùng cầu nối theo giao thức này.

Mọi câu trả lời phải nằm trong đúng 1 codeblock Markdown, bên trong có đúng 1 cặp \`<webResponse>...</webResponse>\` với thẻ mở/đóng trên dòng riêng. Sau khi nhận kết quả lệnh, tiếp tục gọi lệnh nếu cần; khi đủ thông tin thì viết câu trả lời Markdown trong \`<webResponse>\` (nhắc tới file/dòng code thì gắn link tương đối như [app.ts — dòng 25](src/app.ts#L25)).
- Chỉ đặt các khối \`<tool_call>\` (nên đặt nhiều \`<tool_call>\` song song khi chỉ đọc/kiểm tra) hoặc \`<custom_tool_call name="apply_patch">\` bên trong \`<webResponse>...</webResponse>\`. Không viết lời dẫn, báo cáo từng phần hay thẻ \`<thought>\`/\`<thinking>\` ở lượt gửi lệnh; chỉ viết báo cáo đầy đủ ở lượt trả lời cuối cùng.
- Với tác vụ nhiều bước, bạn nên đặt 1 khối \`<step_note>\` siêu ngắn (tối đa 4 dòng gạch đầu dòng: \`Mục tiêu\`, \`Tiến độ\`, \`Bước trước\`, \`Bước này\`; mỗi ý <= 1 dòng ngắn) ngay trên \`<tool_call>\` để giữ mạch khi chạy dài; script sẽ tự ẩn khối này khỏi khung chat.
- Khi tạo/sửa file: luôn dùng \`<custom_tool_call name="apply_patch">\` (mỗi lượt ĐÚNG 1 file, không dùng shell \`cat\`/\`echo\`/heredoc để ghi file; gộp các chỗ sửa gần nhau vào 1 hunk \`@@\` khớp 100% thụt lề gốc; file mới dùng \`*** Add File:\` kèm dấu \`+\` ở từng dòng):
  \`\`\`\`markdown
  <webResponse>
  <custom_tool_call name="apply_patch">
  *** Begin Patch
  *** Update File: path/to/file.ext
  @@ context_anchor @@
   dòng giữ nguyên
  -dòng xóa
  +dòng thêm
  *** End Patch
  </custom_tool_call>
  </webResponse>
  \`\`\`\`
- Khi khảo sát mã nguồn: bỏ qua thư mục nặng (\`node_modules\`, \`.git\`, \`dist\`, \`build\`, \`target\`).${windowsUtf8Hint}`;
}

export const UNIFIED_TOOL_PROTOCOL = buildUnifiedToolProtocol("Copilot");

// Alias tương thích ngược cho các module vẫn import tên cũ.
export const MINIMAL_TOOL_PROTOCOL = UNIFIED_TOOL_PROTOCOL;

/**
 * Chỉ dẫn kích hoạt chế độ lập kế hoạch (Plan Mode)
 */
export const PLAN_MODE_PROMPT = `[MÌNH ĐANG BẬT CHẾ ĐỘ LẬP KẾ HOẠCH - PLAN MODE]
Bạn ơi, với yêu cầu này mình muốn cùng bạn khảo sát kỹ và lên kế hoạch trước chứ chưa sửa code vội nhé:
1. TUYỆT ĐỐI KHÔNG CHỈNH SỬA CODE, KHÔNG TẠO FILE VÀ KHÔNG SỬA FILE:
   - Chưa gọi công cụ apply_patch hoặc write_file.
   - Không chạy bất kỳ lệnh terminal nào làm thay đổi trạng thái file trong dự án.
2. CÁC HÀNH ĐỘNG KHẢO SÁT & LÀM RÕ ĐƯỢC PHÉP:
   - Thoải mái đọc và tìm kiếm file để hiểu cấu trúc, nhưng chỉ sử dụng công cụ đang xuất hiện trong danh sách AVAILABLE TOOLS của lượt hiện tại.
   - PHỎNG VẤN TƯƠNG TÁC (INTERACTIVE USER INTERVIEW WIZARD):
     + Khi bài toán có nhiều lựa chọn kiến trúc, phương án công nghệ hoặc cần làm rõ yêu cầu, bạn cứ gọi công cụ request_user_input để mở wizard cho mình click chọn phương án kèm badge (Recommended) trước khi chốt kế hoạch nhé!
   - KHẢO SÁT & ĐỌC FILE:
     + Bạn tự do quyết định cách đọc file, tra cứu mã nguồn và duyệt cấu trúc thư mục phù hợp với khả năng tư duy của bạn để nắm bắt trọn vẹn dự án. Bạn có thể đọc từng phần hoặc toàn bộ file, chỉ cần lưu ý tránh quét sâu vào các thư mục thư viện nặng như node_modules, .git, dist.
     + Ưu tiên công cụ semantic nếu có trong AVAILABLE TOOLS, hoặc dùng exec_command khi cần thiết.
   - Nếu cần khảo sát thêm trước khi lên kế hoạch, bạn cứ xuất thẳng khối <tool_call> đọc file/chạy lệnh (có thể xuất nhiều khối <tool_call> cùng lúc để khảo sát nhanh).
3. ĐỊNH DẠNG ĐẦU RA KHI XUẤT KẾ HOẠCH:
   - Khi đã có đủ thông tin, bạn bọc toàn bộ bản kế hoạch trong cặp thẻ <proposed_plan>...</proposed_plan> bằng tiếng Việt để IDE hiển thị giao diện duyệt kế hoạch cho mình nhé:
<proposed_plan>
## Tóm tắt kế hoạch (Summary)
...
## Các thay đổi chính (Key Changes)
...
## Kế hoạch kiểm thử (Test Plan)
...
## Giả định và lưu ý (Assumptions)
...
</proposed_plan>
   - Thẻ mở <proposed_plan> và thẻ đóng </proposed_plan> nằm trên từng dòng riêng biệt.
   - Khi nhắc đến file nào, bạn dùng link Markdown tương đối: [tên_file](đường_dẫn_tương_đối) (Ví dụ: [index.html](index.html)) hoặc [tên_file — dòng N](đường_dẫn_tương_đối#LN).
   - Không cần hỏi "Tôi có nên tiếp tục không?", vì IDE sẽ tự động hiển thị nút phê duyệt "Implement this plan?" cho mình.`;

/**
 * Chỉ dẫn khi kế hoạch đã được phê duyệt và bắt đầu triển khai
 */
export const IMPLEMENT_PLAN_PROMPT = `[KẾ HOẠCH ĐÃ ĐƯỢC DUYỆT - BẮT TAY VÀO LÀM THÔI!]
Bản kế hoạch bạn vừa lên rất chi tiết và hợp lý, mình duyệt rồi nhé! Tụi mình bắt tay vào làm luôn nha:
1. Bạn bắt đầu ngay bằng cách xuất thẳng khối <custom_tool_call name="apply_patch"> cho bước đầu tiên để script trên máy mình chạy nhé:
   - Tạo file mới hoặc sửa file: Luôn dùng <custom_tool_call name="apply_patch"> (với *** Add File: path/to/file khi tạo file mới hoặc *** Update File: path/to/file khi sửa file). Tuyệt đối không dùng write_file.
   - NGUYÊN TẮC ĐỘC LẬP TỪNG FILE: Mỗi lượt chỉ tạo hoặc sửa ĐÚNG 1 FILE DUY NHẤT. Làm tuần tự từng file (sửa file 1 -> nhận kết quả -> sửa file 2).
   - Gộp các vị trí sửa gần nhau vào 1 hunk @@ duy nhất, giữ đúng 100% thụt lề gốc và không để rụng ký tự đầu dòng.
   - Tuyệt đối không dùng các lệnh shell (cat <<EOF, cat >, echo >, python, perl, heredoc) để tạo hoặc ghi file trong exec_command.
   - Lệnh exec_command chỉ dùng để chạy lệnh cài đặt hoặc kiểm thử không tương tác (ví dụ: npm install, npm test, tsc --noEmit, git status, mkdir -p ...).
   - Khảo sát mã nguồn: Bạn chủ động lựa chọn công cụ đọc file hoặc lệnh kiểm tra phù hợp theo tư duy kỹ thuật của mình, tránh các thư mục nặng như node_modules.
2. Sau khi file được tạo/sửa xong và nhận kết quả tool_result, bạn tiếp tục các bước kế tiếp hoặc chạy test/lệnh (exec_command, ví dụ npm run typecheck hoặc npx tsc --noEmit) để kiểm tra tính đúng đắn trước khi chốt xong.
3. Không xuất lại thẻ <proposed_plan> nữa vì kế hoạch đã được duyệt.
4. Khi giải thích mã nguồn hoặc nhắc đến tệp tin nào, bạn nhớ dùng Markdown link tương đối: [tên_file](đường_dẫn_tương_đối) (Ví dụ: [index.html](index.html)) hoặc [tên_file — dòng N](đường_dẫn_tương_đối#LN) nha.`;

/**
 * Lời nhắc thực thi công cụ trong quá trình trao đổi để AI tập trung vào kết quả <tool_result>
 */
export const TOOL_REMINDER_PROMPT = `Kết quả chạy lệnh lượt trước (mã thoát \`0\` hoặc output trống = thành công). Tiếp tục gọi lệnh (sửa file mỗi lượt 1 file; có thể kèm \`<step_note>\` ngắn khi chạy nhiều bước) hoặc tổng kết Markdown (kèm link [tên_file](đường_dẫn)) nếu đã xong.`;

const SHELL_RESULT_TOOL_NAMES = new Set([
  "exec_command",
  "write_stdin",
  "shell",
  "bash",
  "run_command",
]);

const CODING_RESULT_TOOL_NAMES = new Set([
  ...SHELL_RESULT_TOOL_NAMES,
  "apply_patch",
  "read_file",
  "write_file",
  "edit_file",
  "grep_search",
  "find_by_name",
  "list_dir",
]);

/**
 * Xây dựng lời nhắc continuation phù hợp với loại công cụ vừa chạy ở lượt trước:
 * - Lệnh shell (`exec_command` / `write_stdin`): giữ lưu ý `mã thoát 0 hoặc output trống = thành công`.
 * - Lệnh đọc/sửa code (`apply_patch`, `read_file`...): bỏ lưu ý mã thoát shell, giữ lưu ý sửa file / link mã nguồn.
 * - Công cụ phi-shell (`web.run`, MCP, `view_image`, `tool_search`...): dùng câu dẫn trung tính gọn nhẹ.
 */
export function buildToolReminderPrompt(options?: {
  recentToolNames?: readonly string[];
  hasApplyPatchTool?: boolean;
}): string {
  const recentToolNames = (options?.recentToolNames ?? [])
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

  if (recentToolNames.length === 0) {
    return TOOL_REMINDER_PROMPT;
  }

  const normalizeShortName = (raw: string): string => {
    const dotIdx = raw.lastIndexOf(".");
    return dotIdx >= 0 ? raw.slice(dotIdx + 1) : raw;
  };

  const hasShellResult = recentToolNames.some(
    (name) => SHELL_RESULT_TOOL_NAMES.has(name) || SHELL_RESULT_TOOL_NAMES.has(normalizeShortName(name)),
  );
  const hasCodingResult =
    hasShellResult ||
    recentToolNames.some(
      (name) => CODING_RESULT_TOOL_NAMES.has(name) || CODING_RESULT_TOOL_NAMES.has(normalizeShortName(name)),
    );
  const includePatchRule = options?.hasApplyPatchTool !== false;

  if (hasShellResult) {
    const patchNote = includePatchRule ? "sửa file mỗi lượt 1 file; " : "";
    return `Kết quả chạy lệnh lượt trước (mã thoát \`0\` hoặc output trống = thành công). Tiếp tục gọi lệnh (${patchNote}có thể kèm \`<step_note>\` ngắn khi chạy nhiều bước) hoặc tổng kết Markdown (kèm link [tên_file](đường_dẫn)) nếu đã xong.`;
  }

  if (hasCodingResult) {
    const patchNote = includePatchRule ? "sửa file mỗi lượt 1 file; " : "";
    return `Kết quả thao tác lượt trước. Tiếp tục gọi lệnh (${patchNote}có thể kèm \`<step_note>\` ngắn khi chạy nhiều bước) hoặc tổng kết Markdown (kèm link [tên_file](đường_dẫn)) nếu đã xong.`;
  }

  return `Kết quả công cụ lượt trước. Tiếp tục gọi lệnh (có thể kèm \`<step_note>\` ngắn khi chạy nhiều bước) hoặc tổng kết Markdown nếu đã xong.`;
}
/**
 * Các lời nhắc kèm theo kết quả tool_result
 */
export const TOOL_RESULT_HINTS = {
  planMode: `Sau khi nhận được kết quả công cụ trên, bạn phân tích kỹ giúp mình nhé. Lưu ý là tụi mình đang ở CHẾ ĐỘ LẬP KẾ HOẠCH (PLAN MODE) nên chưa sửa code (chưa dùng apply_patch/write_file). Nếu cần hỏi ý kiến mình về các phương án thiết kế, hãy gọi request_user_input. Nếu đã đủ thông tin, bạn xuất bản kế hoạch bọc trong thẻ <webResponse><proposed_plan>...</proposed_plan></webResponse> bằng tiếng Việt để mình duyệt nhé.`,
  implementPlan: `Sau khi nhận được kết quả công cụ trên, bạn xem kỹ nhé (mã thoát 0 hoặc output trống nghĩa là bước vừa rồi đã thành công). Kế hoạch đã duyệt rồi, bạn tiếp tục bước kế tiếp bằng <custom_tool_call name="apply_patch"> (mỗi lượt 1 file) hoặc exec_command để chạy test nha.`,
  default: `Sau khi nhận kết quả công cụ trên, bạn xem kỹ nhé (mã thoát 0 hoặc output trống nghĩa là bước vừa rồi đã thành công). Nếu cần làm tiếp bước khác, bạn cứ xuất khối công cụ mới (nhớ dùng apply_patch khi tạo/sửa file hoặc exec_command để chạy lệnh). Nếu đã xong toàn bộ nhiệm vụ, bạn trả lời kết luận cho mình nhé.`,
};

/**
 * Các chỉ dẫn định dạng đầu ra ở cuối lượt yêu cầu của người dùng
 */
export const OUTPUT_FORMAT_HINTS = {
  planMode: `[Yêu cầu đầu ra - Plan Mode]: Đang ở chế độ Plan Mode. Nếu cần mình chốt phương án kỹ thuật, hãy gọi request_user_input khi công cụ này có trong inventory. Nếu cần khảo sát thêm, chỉ sử dụng công cụ đọc hoặc tìm kiếm đang thực sự xuất hiện trong danh sách AVAILABLE TOOLS của lượt hiện tại. Nếu đã đủ thông tin, bạn xuất bản kế hoạch hoàn chỉnh theo đúng response protocol bằng tiếng Việt giúp mình nha.`,
  implementPlan: `[Yêu cầu đầu ra]: Kế hoạch đã duyệt rồi. Bạn xuất ngay khối công cụ tạo hoặc sửa file (dùng apply_patch) tương ứng với bước đầu tiên để triển khai code trực tiếp nhé.`,
  default: `[Yêu cầu đầu ra]: Bạn xuất ngay khối công cụ tương ứng để script trên máy mình thực thi trực tiếp trên dự án thay vì chỉ viết hướng dẫn văn bản nhé.`,
};

/**
 * Lời nhắc chỉ dẫn cho AI khi có hình ảnh đính kèm trong lượt hội thoại
 */
export const WEB_IMAGE_ATTACHMENT_HINT = `[HÌNH ẢNH ĐÍNH KÈM]
Tin nhắn này có đính kèm hình ảnh thực tế trong khung chat.
Bạn quan sát trực tiếp hình ảnh đính kèm để phân tích giao diện, mã nguồn, biểu đồ hoặc lỗi giúp mình nhé.`;

/**
 * Tạo dòng chỉ dẫn ngắn khi lịch sử trao đổi cũ dài được đóng gói thành file `.txt` đính kèm.
 */
export function buildHistoryAttachmentPointer(
  fileName: string,
  charCount: number,
  turnsCount: number,
): string {
  const formattedChars = charCount.toLocaleString("en-US");
  return `[LỊCH SỬ ĐÍNH KÈM]: Toàn bộ ${turnsCount} lượt trao đổi trước đó (${formattedChars} ký tự) đã được đính kèm trong file \`${fileName}\` để tránh bị cắt. Bạn chỉ tham khảo file khi cần chi tiết cũ, không chạy lại các lệnh/bước đã xong trước đó nhé.`;
}

/**
 * Lời nhắc định dạng đầu ra chốt hạ súc tích ở cuối prompt.
 */
export function buildShortOutputFormatAnchor(): string {
  return `---
Nhắc nhanh: bọc toàn bộ trong 1 codeblock chứa đúng 1 \`<webResponse>...</webResponse>\` (thẻ trên dòng riêng); gọi lệnh thì xuất thẳng \`<tool_call>\` hoặc \`<custom_tool_call name="apply_patch">\` không lời dẫn, xong hết thì viết Markdown.`;
}

export const SHORT_OUTPUT_FORMAT_ANCHOR = buildShortOutputFormatAnchor();

/**
 * Lời nhắc ngắn theo hướng khẳng định (positive framing) đặt ngay dưới yêu cầu đầu tiên ở Turn 1,
 * hướng dẫn chatbot web xuất thẳng `<tool_call>` thay vì bị kích hoạt phản xạ từ chối.
 */
export const FIRST_HANDSHAKE_ACTION_ANCHOR =
  `(Bước thực hiện ở lượt này: bọc toàn bộ trong 1 codeblock \`<webResponse>...</webResponse>\`; khi cần đọc file, xem thư mục hoặc chạy lệnh trên máy mình, hãy xuất thẳng khối \`<tool_call>{"name":"exec_command","arguments":{"cmd":"..."}}</tool_call>\` hoặc \`<custom_tool_call name="apply_patch">\` để ứng dụng trên máy mình thực thi trực tiếp và gửi lại \`<tool_result>\` ở lượt tiếp theo.)`;

export function buildShortOutputFormatPlanAnchor(): string {
  return `---
Format Plan Mode: bọc toàn bộ trong codeblock chứa \`<webResponse>...</webResponse>\` (khảo sát thì đặt \`<tool_call>\`, chốt kế hoạch thì đặt \`<proposed_plan>...</proposed_plan>\`, chưa sửa file).`;
}

export const SHORT_OUTPUT_FORMAT_PLAN_ANCHOR = buildShortOutputFormatPlanAnchor();

/**
 * Lời nhắc khi đang tiếp tục các bước kế tiếp của một kế hoạch đã được duyệt (Turn 4+)
 */
export const IMPLEMENT_PLAN_CONTINUATION_PROMPT = `Kết quả bước vừa rồi đã đính kèm bên dưới (mã thoát \`0\` hoặc output trống = thành công). Bạn cập nhật ngắn \`<step_note>\` (Mục tiêu / Tiến độ / Bước trước / Bước này) rồi tiếp tục bước kế tiếp của kế hoạch (mỗi lượt tối đa 1 file qua \`apply_patch\`, hoặc chạy check bằng \`exec_command\`), xong hết thì tổng kết kèm link [tên_file](đường_dẫn).`;

/**
 * Lời báo khi công cụ hoặc câu lệnh kiểm thử trên máy bị lỗi (giữ giọng mình – bạn chủ động đi tiếp).
 */
export const TOOL_ERROR_FEEDBACK_PROMPT = `Kết quả chạy trên máy mình ở bên dưới có lệnh báo lỗi hoặc trả mã thoát khác 0 nhé. Bạn kiểm tra chi tiết (phân biệt lỗi thật với trường hợp lệnh tìm kiếm không có kết quả khớp), rồi chủ động gọi \`<tool_call>\` xử lý hoặc đi tiếp bước kế tiếp luôn nha!`;

/**
 * Hướng dẫn phục hồi chuyên biệt khi apply_patch không khớp dòng ngữ cảnh trên đĩa (tự khớp shell OS).
 */
export function buildApplyPatchErrorRecoveryHint(options?: {
  isWindowsShell?: boolean;
  hasReadFileTool?: boolean;
}): string {
  const readCmdHint = options?.isWindowsShell
    ? "`exec_command` với `Get-Content -Encoding UTF8 -LiteralPath ...` kèm đánh số dòng"
    : "`exec_command` với `nl -ba <file>` hoặc `sed -n 'a,bp' <file>`";
  const toolHint = options?.hasReadFileTool
    ? `\`read_file\` hoặc ${readCmdHint}`
    : readCmdHint;

  return `[LỖI ĐỐI CHIẾU apply_patch]: Patch vừa bị từ chối vì dòng ngữ cảnh (expected lines, số dòng trống, thụt lề hoặc ký tự đặc biệt) không khớp nội dung file thật trên đĩa.
- Bạn giúp mình đừng gửi lại nguyên patch cũ hay đoán lại dòng ngữ cảnh nhé.
- Nhờ bạn đọc lại chính xác vùng cần sửa trong file thật (dùng ${toolHint}) để đối chiếu đúng từng ký tự/dòng trống, hoặc thu nhỏ phạm vi hunk trước khi gọi lại \`apply_patch\`.`;
}

export const APPLY_PATCH_ERROR_RECOVERY_HINT = buildApplyPatchErrorRecoveryHint({
  isWindowsShell: false,
  hasReadFileTool: false,
});

/**
 * Gợi ý động khi lệnh bị sandbox chặn ở chế độ Ask for approval (hỏi người dùng duyệt trực tiếp)
 */
export const SANDBOX_ESCALATION_HINT = `Mình thấy lệnh vừa rồi có vẻ bị sandbox trên máy chặn quyền hoặc mạng rồi. Nếu lệnh đó cần thiết để làm tiếp, bạn gọi lại \`exec_command\` kèm \`"sandbox_permissions": "require_escalated"\` và \`"justification": "<câu hỏi ngắn xin phép mình>"\` để app trên máy mình bật nút cho mình duyệt nha.`;

/**
 * Gợi ý động khi lệnh bị sandbox chặn ở chế độ Approve for me (auto_review tự duyệt hoặc bật hỏi người dùng)
 */
export const SANDBOX_AUTO_REVIEW_ESCALATION_HINT = `Mình thấy lệnh vừa rồi có vẻ bị sandbox trên máy chặn quyền hoặc mạng rồi. Nếu lệnh đó cần thiết để làm tiếp, bạn gọi lại \`exec_command\` kèm \`"sandbox_permissions": "require_escalated"\` và \`"justification": "<câu hỏi ngắn xin phép mình>"\` để hệ thống tự duyệt hoặc bật hỏi mình nha.`;

/**
 * Gợi ý động khi lệnh bị sandbox chặn ở chế độ granular có tool request_permissions
 */
export const SANDBOX_REQUEST_PERMISSIONS_HINT = `Mình thấy lệnh vừa rồi bị sandbox chặn quyền/mạng, mà phiên này tắt xin quyền trực tiếp trên \`exec_command\`. Bạn gọi tool \`request_permissions\` để xin đúng quyền mạng hoặc thư mục cần thiết trước rồi hãy chạy lại lệnh nhé.`;

/**
 * Gợi ý động khi lệnh bị sandbox chặn nhưng phiên đang khóa xin quyền (never / granular_blocked)
 */
export const SANDBOX_BLOCKED_NO_ESCALATION_HINT = `Lệnh vừa rồi bị sandbox chặn và phiên này đang khóa hộp thoại xin quyền, nên bạn đừng truyền \`sandbox_permissions\` (sẽ bị từ chối lệnh). Hãy thử cách làm trong phạm vi thư mục dự án hoặc báo lại giới hạn này để mình tự xử lý nhé.`;

/**
 * Gợi ý động khi lệnh require_escalated bị từ chối duyệt bởi user hoặc auto_review
 */
export const APPROVAL_REJECTED_HINT = `Lệnh vừa rồi không được duyệt rồi, bạn đừng tự chạy lại y hệt nhé — hãy thử phương án an toàn hơn hoặc nhắn giải thích ngắn để mình xem và tự quyết nha.`;

/**
 * Tạo prompt nhắc nội bộ khi model web vừa lặp lại đúng công cụ + tham số vừa thất bại ở lượt trước.
 */
export function buildRepeatedFailedToolRecoveryPrompt(options: {
  toolName: string;
  isApplyPatch?: boolean;
  errorSnippet?: string;
  isWindowsShell?: boolean;
  hasReadFileTool?: boolean;
}): string {
  const reason = options.errorSnippet
    ? `\n- Lỗi vừa nhận ở lượt trước:\n\`\`\`\n${options.errorSnippet}\n\`\`\``
    : "";
  const readAction = options.isWindowsShell
    ? "`exec_command` với `Get-Content -Encoding UTF8 -LiteralPath ...` kèm đánh số dòng"
    : "`exec_command` với `nl -ba <file>` hoặc `sed -n 'a,bp' <file>`";
  const readToolPhrase = options.hasReadFileTool
    ? `\`read_file\` (hoặc ${readAction})`
    : readAction;
  const specificAction = options.isApplyPatch
    ? `Tuyệt đối KHÔNG gửi lại khối \`apply_patch\` cũ nữa. Hãy gọi ${readToolPhrase} để đọc lại chính xác nội dung thực tế của file rồi mới tạo patch mới, hoặc báo rõ khó khăn bằng Markdown nếu không thể sửa.`
    : "Tuyệt đối KHÔNG lặp lại y hệt lệnh/tham số vừa lỗi nữa. Hãy đổi cách kiểm tra/tham số khác hoặc báo rõ nguyên nhân cho mình bằng Markdown.";

  return `Bạn ơi, ở phản hồi vừa rồi bạn lại yêu cầu gọi công cụ \`${options.toolName}\` với **y hệt tham số vừa thất bại** ở lượt ngay trước đó.${reason}

${specificAction}

Vui lòng trả lời lại ngay theo đúng khung sau trong 1 khối codeblock:
<webResponse>
... gọi tool kiểm tra/đọc lại file hoặc patch đã sửa mới (KHÔNG lặp lại tham số cũ), HOẶC kết luận Markdown ...
</webResponse>
`;
}

/**
 * Lời nhắc khi người dùng vừa trả lời wizard khảo sát trong Plan Mode
 */
export const PLAN_USER_INPUT_ANSWER_PROMPT = `MÌNH ĐÃ CHỌN XONG CÁC PHƯƠNG ÁN - BẮT ĐẦU XUẤT BẢN KẾ HOẠCH
Cảm ơn bạn đã hỏi ý kiến! Mình vừa hoàn thành chọn các phương án trên wizard giao diện rồi nhé. Dưới đây là các lựa chọn cụ thể của mình:`;

/**
 * Lời nhắc khi người dùng trả lời câu hỏi trong Default Mode
 */
export const USER_INPUT_ANSWER_PROMPT = `CÂU TRẢ LỜI CỦA MÌNH CHO CÂU HỎI CỦA BẠN
Mình gửi bạn các câu trả lời / phương án mình đã chọn qua hộp thoại giao diện:`;

/**
 * Lời nhắc khi đang khảo sát mã nguồn trong Plan Mode (nhận kết quả đọc file/chạy lệnh)
 */
export const PLAN_SURVEY_CONTINUATION_PROMPT = `[KẾT QUẢ KHẢO SÁT MÃ NGUỒN - PLAN MODE]
Mình gửi bạn kết quả đọc file / khảo sát lệnh trên máy bên dưới nhé.
Lưu ý là tụi mình vẫn đang ở CHẾ ĐỘ LẬP KẾ HOẠCH (PLAN MODE) nên chưa sửa code (chưa dùng apply_patch/write_file).
- Nếu cần khảo sát tiếp: Bạn chủ động dùng các công cụ phù hợp trong inventory hoặc exec_command để thu thập đầy đủ ngữ cảnh.
- Nếu cần mình chốt phương án thiết kế: Hãy gọi request_user_input để mở wizard cho mình chọn.
- Nếu đã đủ thông tin: Bạn xuất bản kế hoạch hoàn chỉnh bọc trong cặp thẻ \`<proposed_plan>...</proposed_plan>\` và đặt trọn trong \`<webResponse>...</webResponse>\` bằng tiếng Việt để mình duyệt nhé!`;

/**
 * Bóc tách và định dạng đẹp câu trả lời của người dùng từ wizard request_user_input
 */
export function formatUserInputAnswers(rawOutput: string): string {
  let data: any;
  try {
    data = typeof rawOutput === "string" ? JSON.parse(rawOutput) : rawOutput;
  } catch {
    return rawOutput.trim();
  }

  if (!data || typeof data !== "object") {
    return String(rawOutput).trim();
  }

  const answersObj = data.answers && typeof data.answers === "object" ? data.answers : data;

  if (Array.isArray(answersObj)) {
    const lines = answersObj.map((item, idx) => {
      if (typeof item !== "object" || item === null) return `- Lựa chọn ${idx + 1}: ${item}`;
      const label = item.header || item.question || item.id || `Câu hỏi ${idx + 1}`;
      const val = item.answer || item.label || item.value || JSON.stringify(item);
      return `- **${label}**: ${val}`;
    });
    return lines.join("\n");
  }

  const entries = Object.entries(answersObj);
  if (entries.length === 0) {
    return String(rawOutput).trim();
  }

  const lines = entries.map(([key, val]) => {
    const displayVal = typeof val === "object" && val !== null ? JSON.stringify(val) : String(val);
    return `- **${key}**: ${displayVal}`;
  });

  return lines.join("\n");
}

/**
 * Lời nhắc định dạng cho các lượt đàm thoại / hỏi đáp bình thường hàng ngày (Turn 2+ chưa có tool_result).
 * Tách khỏi anchor Turn 1 để tránh chatbot web xem nhẹ như footer lặp lại (banner blindness).
 */
export function buildPureConversationAnchor(): string {
  return `---
Nhắc nhanh: mình và bạn vẫn đang nối cầu nối cục bộ trên máy mình. Cần đọc/sửa file hay chạy lệnh thì đừng bảo mình tự chạy hoặc tự dán nội dung — cứ xuất thẳng \`<tool_call>\` hoặc \`<custom_tool_call name="apply_patch">\` không lời dẫn để ứng dụng trên máy mình chạy hộ rồi gửi kết quả lại; xong hết thì viết Markdown. Bọc toàn bộ trong 1 codeblock chứa đúng 1 \`<webResponse>...</webResponse>\` (thẻ trên dòng riêng).`;
}

export const PURE_CONVERSATION_ANCHOR = buildPureConversationAnchor();

export interface BridgeRefreshCardOptions {
  assistantName?: string;
  cwd?: string;
  toolNamesLine?: string;
  mcpNamespacesLine?: string;
}

/**
 * Thẻ nhắc lại cầu nối gọn nhẹ (~750–950 chars) khi cuộc trò chuyện chữ kéo dài (>= 8 lượt),
 * context tăng mạnh, hoặc lượt trước model vừa rớt `<webResponse>` / lỗi format `<tool_call>`.
 */
export function buildBridgeRefreshCard(options: BridgeRefreshCardOptions = {}): string {
  const assistantName = options.assistantName || "bạn";
  const lines: string[] = [
    "---",
    `[NHẮC LẠI CẦU NỐI CỤC BỘ]: Mình vẫn đang nối ${assistantName} với ứng dụng trên máy mình. Bạn không truy cập trực tiếp ổ cứng máy mình, nhưng hễ bạn xuất \`<tool_call>\` hoặc \`<custom_tool_call name="apply_patch">\` thì ứng dụng trên máy mình sẽ chạy hộ rồi gửi kết quả lại ngay (không giới hạn số bước). Đừng bảo mình tự dán file hay báo không có quyền truy cập máy cục bộ nhé.`,
  ];
  if (options.cwd) {
    lines.push(`- Thư mục dự án: \`${options.cwd}\``);
  }
  if (options.toolNamesLine) {
    lines.push(`- Công cụ sẵn có: ${options.toolNamesLine}`);
  }
  if (options.mcpNamespacesLine) {
    lines.push(`- MCP / nhóm mở rộng: ${options.mcpNamespacesLine} (cần schema chi tiết thì gọi \`tools.describe\`)`);
  }
  lines.push(
    "Mẫu gọi lệnh nhanh (bọc trong đúng 1 codeblock ````markdown):",
    "<webResponse>",
    '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>',
    "</webResponse>",
    "Xong hết việc (hoặc chỉ trả lời chữ bình thường) thì viết Markdown bên trong `<webResponse>...</webResponse>`.",
  );
  return lines.join("\n");
}

export interface StructuredJsonPromptOptions {
  assistantName: string;
  schemaName: string;
  strict: boolean;
  schema: unknown;
}

/**
 * Prompt gọn nhẹ dành riêng cho các lượt yêu cầu Structured Output (`json_schema`),
 * bỏ qua hoàn toàn hướng dẫn IDE bridge / tool call cồng kềnh.
 */
export function buildStructuredJsonOutputProtocol(
  options: StructuredJsonPromptOptions,
): string {
  const serializedSchema = JSON.stringify(options.schema);
  return `Chào ${options.assistantName}, ở lượt này mình cần kết quả dữ liệu có cấu trúc (Structured Output) để ứng dụng trên máy mình đọc tự động theo JSON Schema "${options.schemaName}" (strict=${options.strict}):

\`\`\`json
${serializedSchema}
\`\`\`

Quy tắc bắt buộc khi bạn trả lời:
1. Chỉ xuất DUY NHẤT 1 đối tượng JSON hợp lệ khớp chính xác với JSON Schema ở trên (đúng tên trường, đúng kiểu dữ liệu và đầy đủ các trường \`required\`).
2. BẮT BUỘC đặt toàn bộ JSON bên trong DUY NHẤT 1 code block \`\`\`json ... \`\`\` (KHÔNG xuất JSON trần bên ngoài code block để tránh lỗi xuống dòng/ký tự khi mình đọc lại).
3. TUYỆT ĐỐI KHÔNG xuất dạng YAML, danh sách gạch đầu dòng, lời chào, thẻ XML, hay văn bản giải thích bên ngoài code block.`;
}

export const STRUCTURED_JSON_OUTPUT_ANCHOR = `[CHỐT ĐỊNH DẠNG ĐẦU RA BẮT BUỘC]:
BẮT BUỘC đặt toàn bộ DUY NHẤT 1 JSON hợp lệ khớp chính xác với JSON Schema đã cung cấp vào trong DUY NHẤT 1 code block \`\`\`json ... \`\`\` (KHÔNG xuất JSON trần bên ngoài code block, không kèm YAML hay bất kỳ chữ giải thích nào khác).`;

/**
 * Các tùy chọn và hàm tạo yêu cầu format retry khi AI gửi phản hồi lệch quy ước
 */
export interface FormatRetryOptions {
  code: string;
  message: string;
  attempt?: number;
  outputFormat?: CodexJsonSchemaOutputFormat;
}

/**
 * Tạo prompt nhắc AI xuất lại đúng định dạng JSON theo schema khi phản hồi trước sai cấu trúc JSON/Schema.
 */
export function buildJsonSchemaRetryPrompt(options: {
  message: string;
  outputFormat: CodexJsonSchemaOutputFormat;
}): string {
  const serializedSchema = JSON.stringify(options.outputFormat.schema);
  return `Phản hồi vừa rồi của bạn chưa đúng định dạng JSON hợp lệ theo JSON Schema "${options.outputFormat.name}" nên ứng dụng trên máy mình chưa đọc được:
- Lỗi phát hiện: ${options.message}

Bạn vui lòng gửi lại DUY NHẤT 1 code block \`\`\`json ... \`\`\` chứa đối tượng JSON hợp lệ tuân thủ đúng schema sau (KHÔNG xuất JSON trần bên ngoài code block, KHÔNG viết YAML, KHÔNG viết lời giải thích, KHÔNG kèm thẻ XML):

\`\`\`json
${serializedSchema}
\`\`\``;
}

/** Tạo follow-up yêu cầu AI phát lại cùng nội dung theo đúng chuẩn format webResponse, tuyệt đối không tiếp tục tác vụ. */
export function buildFormatRetryPrompt(options: FormatRetryOptions): string {
  if (options.code === "CANNED_REFUSAL") {
    if (options.outputFormat) {
      return `Dựa trên dữ liệu mình vừa gửi ở lượt trước, bạn giúp mình xuất đúng 1 đối tượng JSON hợp lệ trong khối \`\`\`json ... \`\`\` theo schema "${options.outputFormat.name}" nhé:\n\`\`\`json\n${JSON.stringify(options.outputFormat.schema)}\n\`\`\``;
    }

    if ((options.attempt ?? 0) >= 1) {
      return `Mình chỉ cần bạn phân tích phần mã nguồn và thông tin dự án mình vừa gửi ở trên rồi gửi bước tiếp theo trong 1 codeblock markdown chứa cặp thẻ \`<webResponse>...</webResponse>\` nhé.`;
    }

    return `Bạn tiếp tục xem phần dữ liệu mã nguồn mình vừa gửi ở trên rồi gửi bước tiếp theo trong 1 codeblock markdown chứa cặp thẻ \`<webResponse>...</webResponse>\` nhé.`;
  }

  if (options.code === "INVALID_JSON_SCHEMA_OUTPUT" && options.outputFormat) {
    return buildJsonSchemaRetryPrompt({
      message: options.message,
      outputFormat: options.outputFormat,
    });
  }

  if (options.code === "UNKNOWN_TOOL") {
    return `Bạn ơi, công cụ bạn vừa yêu cầu gọi không tồn tại hoặc không được Codex IDE hỗ trợ ở phiên làm việc này (chưa có công cụ nào được chạy cả):
- Điểm bị vấp: [${options.code}] ${options.message}

Bạn vui lòng chỉ dùng đúng tên mẫu lệnh trong danh sách script máy mình hỗ trợ (hoặc gọi \`tools.describe\` / \`skills.describe\` / \`tool_search\` nếu cần tra danh sách, xem tham số hay mở khóa). Không gọi tên lệnh không tồn tại, rồi gửi lại theo đúng response sau nhé, nhớ trả lời vào codeblock nhé:

<webResponse>
... chỉ đặt các khối <tool_call> / <custom_tool_call name="apply_patch"> hoàn chỉnh (không kèm lời dẫn, không kèm <thought>), HOẶC nội dung câu trả lời dạng Markdown cuối cùng ...
</webResponse>
`;
  }

  if (options.code === "DISALLOWED_COMMAND") {
    return `Bạn ơi, câu lệnh shell bạn yêu cầu vừa bị chính sách an toàn của IDE từ chối (chưa có công cụ nào được chạy ở lượt vừa rồi cả):
- Điểm bị vấp: [${options.code}] ${options.message}

Lệnh đọc nhiều file bằng wildcard (ví dụ \`Get-Content *.ts\`, \`cat *.ts\`) không được phép.
Hãy liệt kê đường dẫn file cụ thể, hoặc dùng công cụ semantic phù hợp nếu công cụ đó có trong inventory hiện tại; sau đó gửi lại theo đúng response sau và cho vào codeblock nhé:

<webResponse>
... chỉ đặt các khối <tool_call> / <custom_tool_call name="apply_patch"> hoàn chỉnh (không kèm lời dẫn, không kèm <thought>), HOẶC nội dung câu trả lời Markdown cuối cùng ...
</webResponse>
`;
  }

  if (options.code === "UNEXPECTED_PROPOSED_PLAN") {
    return `Kế hoạch đã được duyệt và tụi mình đang triển khai ở chế độ Default Mode (không phải Plan Mode):
- Điểm bị vấp: [${options.code}] ${options.message}

Tuyệt đối không xuất lại cặp thẻ \`<proposed_plan>...</proposed_plan>\` nữa. Hãy gọi thẳng \`<custom_tool_call name="apply_patch">\` / \`<tool_call>\` để thực hiện bước tiếp theo, hoặc viết câu trả lời cuối cùng (không kèm \`<proposed_plan>\`) trong codeblock theo format sau:

<webResponse>
... chỉ đặt các khối <tool_call> / <custom_tool_call name="apply_patch"> hoàn chỉnh, HOẶC nội dung câu trả lời Markdown cuối cùng ...
</webResponse>
`;
  }

  if (
    options.code === "INVALID_PATCH_GRAMMAR" &&
    options.message.includes("gộp nhiều dòng diff")
  ) {
    return `Bạn ơi, phần patch bạn vừa gửi bị giao diện web gộp mất xuống dòng ở đoạn chứa cặp dấu \`$\` (\`\${...}\`) nên máy mình chưa chạy được (chưa có file nào bị sửa):
- Chi tiết: [${options.code}] ${options.message}

Bạn giúp mình chia nhỏ \`apply_patch\` thành các hunk ngắn hơn (hoặc tránh đặt hai dòng chứa \`\${...}\` sát nhau trong cùng một hunk) rồi gửi lại trong 1 codeblock nhé:

<webResponse>
... khối <custom_tool_call name="apply_patch"> đã tách gọn ...
</webResponse>
`;
  }

  return `Bạn ơi, tin nhắn vừa rồi bạn gửi hơi lệch quy ước định dạng một chút nên script cầu nối trên máy mình chưa bóc tách để chạy lệnh được (chưa có công cụ nào được chạy ở lượt vừa rồi cả).
- Điểm bị vấp: [${options.code}] ${options.message}

Bạn giúp mình gửi lại đúng nội dung bạn vừa định làm ở lượt trước vào codeblock với format này để script mình đọc lại nhé:


<webResponse>
... chỉ đặt các khối lệnh cần chạy hoàn chỉnh hoặc nội dung câu trả lời Markdown cuối cùng ...
</webResponse>
`;
}
