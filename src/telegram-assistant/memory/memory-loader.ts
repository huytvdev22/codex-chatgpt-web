import fs from "node:fs";
import path from "node:path";
import type { AssistantPaths } from "../config/paths.js";

const DEFAULT_PROFILE_MD = `# Hồ sơ người dùng (Profile)

- **Cách xưng hô:** Bạn / Tôi
- **Ngôn ngữ ưu tiên:** Tiếng Việt (giữ nguyên tên symbol, API, tên tệp bằng tiếng Anh)
- **Múi giờ:** Asia/Ho_Chi_Minh (UTC+7)
`;

const DEFAULT_PREFERENCES_MD = `# Quy tắc làm việc của Trợ lý

1. Chỉ tự do ghi/tạo tệp nháp trong \`~/CodexAssistant/\`. Khi cần chỉnh sửa hoặc di chuyển tệp trong \`~/Documents\`, \`~/Downloads\`, \`~/Desktop\`, thực hiện cẩn trọng và ưu tiên đưa tệp cần bỏ vào \`~/CodexAssistant/.trash/\` hoặc thùng rác hệ thống thay vì xóa vĩnh viễn (\`rm -rf\` / \`Remove-Item\`).
2. Trả lời ngắn gọn, đi thẳng vào kết quả phù hợp đọc trên màn hình điện thoại (Telegram).
3. Khi người dùng yêu cầu "nhớ giúp tôi ...", hãy cập nhật có cấu trúc vào \`~/CodexAssistant/memory/notes.md\`.
4. Khi cần gửi tệp hoặc ảnh kết quả về Telegram cho người dùng, gọi tool \`telegram_send_file\` hoặc \`telegram_send_photo\` thuộc MCP \`assistant_telegram\` và truyền đúng \`threadToken\` của cuộc trò chuyện hiện tại.
`;

const DEFAULT_NOTES_MD = `# Ghi chú dài hạn

<!-- Trợ lý cập nhật các thông tin người dùng dặn ghi nhớ tại đây -->
`;

const MAX_MEMORY_SECTION_CHARS = 3500;

function hasMeaningfulMarkdownContent(text: string): boolean {
  const cleaned = String(text || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !line.startsWith("#"));
  return cleaned.length > 0;
}

export interface MemoryFiles {
  profile: string;
  preferences: string;
  notes: string;
}

export class MemoryLoader {
  constructor(private readonly paths: AssistantPaths) {}

  ensureWorkspaceScaffold(): void {
    const dirs = [
      this.paths.workspaceDir,
      this.paths.assistantSkillsDir,
      this.paths.inboxDir,
      this.paths.memoryDir,
      this.paths.outputsDir,
      this.paths.trashDir,
    ];
    for (const dir of dirs) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const defaults: Array<[string, string]> = [
      [path.join(this.paths.memoryDir, "profile.md"), DEFAULT_PROFILE_MD],
      [path.join(this.paths.memoryDir, "preferences.md"), DEFAULT_PREFERENCES_MD],
      [path.join(this.paths.memoryDir, "notes.md"), DEFAULT_NOTES_MD],
    ];

    for (const [filePath, content] of defaults) {
      if (!fs.existsSync(filePath)) {
        fs.writeFileSync(filePath, content, "utf8");
      }
    }
  }

  readMemories(): MemoryFiles {
    this.ensureWorkspaceScaffold();
    const readSafe = (name: string): string => {
      const p = path.join(this.paths.memoryDir, name);
      try {
        return fs.readFileSync(p, "utf8").trim().slice(0, MAX_MEMORY_SECTION_CHARS);
      } catch {
        return "";
      }
    };
    return {
      profile: readSafe("profile.md"),
      preferences: readSafe("preferences.md"),
      notes: readSafe("notes.md"),
    };
  }

  writeMemoryFile(name: "profile" | "preferences" | "notes", content: string): void {
    this.ensureWorkspaceScaffold();
    const target = path.join(this.paths.memoryDir, `${name}.md`);
    fs.writeFileSync(target, `${String(content ?? "").trimEnd()}\n`, "utf8");
  }

  appendNote(rawNote: string, now = new Date()): string {
    this.ensureWorkspaceScaffold();
    const cleanNote = String(rawNote || "")
      .replace(/\r?\n+/g, " ")
      .trim();
    if (!cleanNote) {
      throw new Error("Nội dung ghi nhớ trống.");
    }
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    const entry = `- [${y}-${m}-${d}] ${cleanNote}`;

    const target = path.join(this.paths.memoryDir, "notes.md");
    const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8").trimEnd() : "";
    const nextContent = existing ? `${existing}\n${entry}\n` : `${entry}\n`;
    fs.writeFileSync(target, nextContent, "utf8");
    return entry;
  }

  buildDeveloperInstructions(options: {
    threadToken: string;
    allowedRoots: string[];
    hardDenylistSummary: string[];
  }): string {
    const mem = this.readMemories();
    const rootsList =
      options.allowedRoots.length > 0
        ? options.allowedRoots.map((r) => `- ${r}`).join("\n")
        : "- (Không có thư mục phụ nào được cấp quyền)";

    const denylistLine =
      options.hardDenylistSummary.length > 0
        ? `Vùng cấm cứng (TUYỆT ĐỐI không truy cập hoặc gửi ra ngoài): ${options.hardDenylistSummary.join(", ")}`
        : "";

    const platformLabel =
      process.platform === "darwin"
        ? "macOS"
        : process.platform === "win32"
          ? "Windows"
          : "Linux";

    const sections: string[] = [
      `Bối cảnh máy tính của mình (${platformLabel}, đang giao tiếp qua Telegram — mọi thao tác máy tính do app cục bộ thực thi giúp khi bạn gọi tool):`,
      `Workspace chính (tự do đọc/ghi): ${this.paths.workspaceDir}`,
      `Inbox tệp từ Telegram: ${this.paths.inboxDir}`,
      `Kho ghi nhớ dài hạn: ${this.paths.memoryDir}`,
      `Thùng rác mềm (Soft Delete): ${this.paths.trashDir}`,
      "",
      `Mã định tuyến Telegram của cuộc trò chuyện này (threadToken): ${options.threadToken}`,
      'Khi cần gửi tệp/ảnh về Telegram, nếu chưa thấy `telegram_send_file`/`telegram_send_photo` trong catalog, hãy gọi `tool_search` với query đơn lẻ "assistant_telegram" (không gộp nhiều MCP và không kiểm tra công cụ nội bộ của web) rồi truyền chính xác threadToken này. Nếu được yêu cầu chụp ảnh màn hình hoặc thao tác cửa sổ ứng dụng, hãy ưu tiên gọi `tool_search` tìm MCP `agent-desktop` (như `desktop_screenshot`) thay vì chạy CLI `agent-desktop` trong `exec_command` mặc định (vì sandbox chặn WindowServer/TCC), rồi mới gửi tệp ảnh qua `telegram_send_photo`.',
      'Khi người dùng yêu cầu thêm hoặc cấu hình MCP server mới qua Telegram, tuyệt đối không tự sửa tệp cấu hình trong `~/.codex-assistant/`; hãy gọi `tool_search` ("assistant_telegram") để dùng `telegram_propose_mcp_server` gửi thẻ xác nhận cho người dùng.',
      "",
      "Các thư mục được phép thao tác thêm (Allowed Roots):",
      rootsList,
      ...(denylistLine ? ["", denylistLine] : []),
      "",
      "--- BỘ NHỚ CÁ NHÂN ---",
      mem.profile,
      "",
      mem.preferences,
    ];

    if (hasMeaningfulMarkdownContent(mem.notes)) {
      sections.push("", mem.notes);
    }

    return sections.filter((line) => line !== undefined).join("\n");
  }
}
