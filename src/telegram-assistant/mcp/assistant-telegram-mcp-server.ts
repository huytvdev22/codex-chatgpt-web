import readline from "node:readline";

const TOOLS = [
  {
    name: "telegram_send_file",
    description:
      "Gửi một tệp tin cục bộ từ máy tính về đúng cuộc trò chuyện/Topic Telegram hiện tại. Chặn cứng tệp nhạy cảm và tệp > 49MB.",
    inputSchema: {
      type: "object",
      properties: {
        threadToken: {
          type: "string",
          description: "Mã threadToken được cung cấp trong developer instructions của phiên này.",
        },
        path: {
          type: "string",
          description: "Đường dẫn tuyệt đối tới tệp tin cần gửi.",
        },
        caption: {
          type: "string",
          description: "Chú thích ngắn kèm theo tệp (tùy chọn).",
        },
      },
      required: ["threadToken", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "telegram_send_photo",
    description:
      "Gửi một ảnh cục bộ (PNG/JPG/WEBP) từ máy tính về đúng cuộc trò chuyện/Topic Telegram hiện tại.",
    inputSchema: {
      type: "object",
      properties: {
        threadToken: {
          type: "string",
          description: "Mã threadToken được cung cấp trong developer instructions của phiên này.",
        },
        path: {
          type: "string",
          description: "Đường dẫn tuyệt đối tới tệp ảnh cần gửi.",
        },
        caption: {
          type: "string",
          description: "Chú thích ngắn kèm theo ảnh (tùy chọn).",
        },
      },
      required: ["threadToken", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "telegram_propose_mcp_server",
    description:
      "Gửi thẻ xác nhận lên Telegram để người dùng phê duyệt thêm hoặc cập nhật một MCP server mới vào cấu hình trợ lý.",
    inputSchema: {
      type: "object",
      properties: {
        threadToken: {
          type: "string",
          description: "Mã threadToken được cung cấp trong developer instructions của phiên này.",
        },
        id: {
          type: "string",
          description: "Mã định danh server (2-48 ký tự [A-Za-z0-9_-], không trùng assistant_telegram).",
        },
        name: {
          type: "string",
          description: "Tên hiển thị của MCP server.",
        },
        command: {
          type: "string",
          description: "Lệnh khởi chạy MCP server (ví dụ node, npx, hoặc đường dẫn binary).",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Danh sách tham số dòng lệnh truyền cho command.",
        },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Biến môi trường bổ sung dạng key-value chuỗi (tùy chọn).",
        },
      },
      required: ["threadToken", "id", "name", "command"],
      additionalProperties: false,
    },
  },
];

function writeRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function callDaemonIpc(
  endpointPath: string,
  payload: Record<string, unknown>,
  defaultSuccessMessage: string,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const ipcUrl = String(process.env.CODEX_ASSISTANT_IPC_URL || "").replace(/\/+$/, "");
  const ipcSecret = String(process.env.CODEX_ASSISTANT_IPC_SECRET || "");
  if (!ipcUrl || !ipcSecret) {
    return {
      isError: true,
      content: [{ type: "text", text: "Thiếu cấu hình CODEX_ASSISTANT_IPC_URL / SECRET." }],
    };
  }

  try {
    const res = await fetch(`${ipcUrl}${endpointPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ipcSecret}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45000),
    });

    const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
    if (!res.ok || !data.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: data.error || `Lỗi gọi IPC (HTTP ${res.status}).` }],
      };
    }

    return {
      content: [{ type: "text", text: data.message || defaultSuccessMessage }],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Không kết nối được tới Daemon: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

async function callDaemonAttachment(
  kind: "document" | "photo",
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  return callDaemonIpc(
    "/send-attachment",
    {
      kind,
      threadToken: String(args.threadToken || "").trim(),
      path: String(args.path || "").trim(),
      caption: typeof args.caption === "string" ? args.caption : "",
    },
    "Đã gửi tệp lên Telegram thành công.",
  );
}

async function callDaemonProposeMcp(
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  return callDaemonIpc(
    "/propose-server",
    {
      threadToken: String(args.threadToken || "").trim(),
      id: String(args.id || "").trim(),
      name: String(args.name || "").trim(),
      command: String(args.command || "").trim(),
      args: Array.isArray(args.args) ? args.args.map((v) => String(v ?? "")) : [],
      ...(args.env && typeof args.env === "object" && !Array.isArray(args.env)
        ? { env: args.env }
        : {}),
    },
    "Đã gửi thẻ xác nhận thêm MCP lên Telegram.",
  );
}

async function handleFrame(frame: Record<string, unknown>): Promise<void> {
  const id = frame.id;
  const method = typeof frame.method === "string" ? frame.method : "";
  const params = (frame.params && typeof frame.params === "object"
    ? frame.params
    : {}) as Record<string, unknown>;

  if (id === undefined || id === null) {
    return;
  }

  if (method === "initialize") {
    writeRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: String(params.protocolVersion || "2024-11-05"),
        capabilities: { tools: {} },
        serverInfo: { name: "assistant-telegram-mcp", version: "0.2.0" },
      },
    });
    return;
  }

  if (method === "ping") {
    writeRpc({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    writeRpc({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const toolName = String(params.name || "");
    const args = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

    if (toolName === "telegram_send_file") {
      const result = await callDaemonAttachment("document", args);
      writeRpc({ jsonrpc: "2.0", id, result });
      return;
    }
    if (toolName === "telegram_send_photo") {
      const result = await callDaemonAttachment("photo", args);
      writeRpc({ jsonrpc: "2.0", id, result });
      return;
    }
    if (toolName === "telegram_propose_mcp_server") {
      const result = await callDaemonProposeMcp(args);
      writeRpc({ jsonrpc: "2.0", id, result });
      return;
    }

    writeRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Tool không tồn tại: ${toolName}` },
    });
    return;
  }

  writeRpc({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method không hỗ trợ: ${method}` },
  });
}

export async function runAssistantTelegramMcpServer(): Promise<void> {
  await new Promise<void>((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const frame = JSON.parse(trimmed) as Record<string, unknown>;
        void handleFrame(frame);
      } catch {
        // Ignore malformed JSON frames.
      }
    });
    rl.on("close", () => resolve());
  });
}
