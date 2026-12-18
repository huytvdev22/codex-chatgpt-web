import fs from "node:fs";
import path from "node:path";
import { stdin as defaultStdin, stdout as defaultStdout } from "node:process";
import readline from "node:readline";
import { VERSION } from "../../version";
import { resolveAssistantPaths } from "../config/paths";
import { SettingsStore, type AssistantSettings } from "../config/settings-store";
import { PathPolicy } from "../security/path-policy";
import { convertMarkdownToTelegramV2 } from "../telegram/markdown-v2";
import { escapeTelegramHtml, TelegramApiClient } from "../telegram/telegram-api-client";

const MAX_TELEGRAM_MESSAGE_CHARS = 3900;
const MAX_TELEGRAM_CAPTION_CHARS = 1024;
const MAX_TELEGRAM_FILE_BYTES = 49 * 1024 * 1024;

export interface CodexTelegramMcpServerOptions {
  dataDir?: string;
  homeDir?: string;
  telegramClient?: TelegramApiClient;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolContentResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

const CODEX_TELEGRAM_TOOLS = [
  {
    name: "telegram_send_message",
    description:
      "Send a text/Markdown message or summary report to the paired Telegram chat. Reads bot settings directly without requiring the Telegram Assistant daemon.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Message text to send (supports Markdown formatting).",
        },
        chatId: {
          type: "string",
          description:
            "Optional target Telegram chat ID. Must be in Allowed Chat IDs; defaults to the first configured chat ID.",
        },
        disableWebPagePreview: {
          type: "boolean",
          description: "Disable link previews (default: true).",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "telegram_send_photo",
    description:
      "Send a local image (PNG/JPG/WEBP/GIF) to the paired Telegram chat. Enforces the Hard Denylist against sensitive paths.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute or ~/ path to the local image file.",
        },
        caption: {
          type: "string",
          description: "Optional short caption for the photo (max 1024 chars).",
        },
        chatId: {
          type: "string",
          description:
            "Optional target Telegram chat ID. Must be in Allowed Chat IDs; defaults to the first configured chat ID.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "telegram_send_file",
    description:
      "Send a local file (<= 49MB) to the paired Telegram chat. Enforces the Hard Denylist against sensitive paths.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute or ~/ path to the local file to send.",
        },
        caption: {
          type: "string",
          description: "Optional short caption for the file (max 1024 chars).",
        },
        chatId: {
          type: "string",
          description:
            "Optional target Telegram chat ID. Must be in Allowed Chat IDs; defaults to the first configured chat ID.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

export function parseAllowedChatIds(rawAllowedChatId: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of String(rawAllowedChatId || "").split(/[,\s]+/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

export function splitTelegramMessage(text: string, maxChars = MAX_TELEGRAM_MESSAGE_CHARS): string[] {
  const normalized = String(text || "").trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > maxChars) {
    const slice = remaining.slice(0, maxChars);
    let splitAt = slice.lastIndexOf("\n\n");
    if (splitAt < maxChars * 0.4) {
      splitAt = slice.lastIndexOf("\n");
    }
    if (splitAt < maxChars * 0.4) {
      splitAt = slice.lastIndexOf(" ");
    }
    if (splitAt <= 0) {
      splitAt = maxChars;
    }
    const piece = remaining.slice(0, splitAt).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.trim()) {
    chunks.push(remaining.trim());
  }
  return chunks;
}

function inferMimeType(fileName: string, kind: "photo" | "document"): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".txt" || ext === ".log" || ext === ".md") return "text/plain";
  if (ext === ".json") return "application/json";
  if (ext === ".csv") return "text/csv";
  if (ext === ".zip") return "application/zip";
  return kind === "photo" ? "image/png" : "application/octet-stream";
}

function mcpError(message: string): McpToolContentResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function mcpSuccess(payload: Record<string, unknown>): McpToolContentResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

/**
 * MCP server độc lập (`codex_telegram`) cho phép Codex Desktop / CLI gửi tin nhắn,
 * ảnh và tệp lên Telegram trực tiếp từ cấu hình bot của người dùng.
 */
export class CodexTelegramMcpServer {
  private readonly dataDir?: string;
  private readonly homeDir?: string;
  private readonly telegramClient: TelegramApiClient;
  private readonly stdin: NodeJS.ReadableStream;
  private readonly stdout: NodeJS.WritableStream;

  constructor(options: CodexTelegramMcpServerOptions = {}) {
    this.dataDir = options.dataDir;
    this.homeDir = options.homeDir;
    this.telegramClient = options.telegramClient ?? new TelegramApiClient();
    this.stdin = options.stdin ?? defaultStdin;
    this.stdout = options.stdout ?? defaultStdout;
  }

  private writeRpc(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  private loadConfigContext():
    | {
        ok: true;
        paths: ReturnType<typeof resolveAssistantPaths>;
        settings: AssistantSettings;
        botToken: string;
        allowedChatIds: string[];
      }
    | { ok: false; error: McpToolContentResult } {
    const paths = resolveAssistantPaths({
      homeDir: this.homeDir,
      dataDir: this.dataDir,
    });
    if (!fs.existsSync(paths.settingsPath)) {
      return {
        ok: false,
        error: mcpError(
          "Telegram bot chưa được cấu hình. Hãy mở Codex Hub → Telegram Assistant để pair bot trước.",
        ),
      };
    }

    const settings = new SettingsStore(paths).getInternal();
    const botToken = String(settings.telegram.botToken || "").trim();
    const allowedChatIds = parseAllowedChatIds(settings.telegram.allowedChatId);
    if (!botToken || allowedChatIds.length === 0) {
      return {
        ok: false,
        error: mcpError(
          "Telegram bot chưa được cấu hình. Hãy mở Codex Hub → Telegram Assistant để pair bot trước.",
        ),
      };
    }

    return {
      ok: true,
      paths,
      settings,
      botToken,
      allowedChatIds,
    };
  }

  private resolveTargetChatId(
    rawChatId: unknown,
    allowedChatIds: string[],
  ): { ok: true; chatId: string } | { ok: false; error: McpToolContentResult } {
    const requested = typeof rawChatId === "string" ? rawChatId.trim() : "";
    if (!requested) {
      return { ok: true, chatId: allowedChatIds[0] };
    }
    if (!allowedChatIds.includes(requested)) {
      return {
        ok: false,
        error: mcpError(
          `chatId "${requested}" không nằm trong danh sách Allowed Chat IDs (${allowedChatIds.join(", ")}).`,
        ),
      };
    }
    return { ok: true, chatId: requested };
  }

  private async handleSendMessage(args: Record<string, unknown>): Promise<McpToolContentResult> {
    const rawText = typeof args.text === "string" ? args.text : "";
    const chunks = splitTelegramMessage(rawText);
    if (chunks.length === 0) {
      return mcpError("Nội dung tin nhắn (text) không được để trống.");
    }

    const ctx = this.loadConfigContext();
    if (!ctx.ok) return ctx.error;

    const target = this.resolveTargetChatId(args.chatId, ctx.allowedChatIds);
    if (!target.ok) return target.error;

    const disableWebPagePreview =
      typeof args.disableWebPagePreview === "boolean" ? args.disableWebPagePreview : true;
    const messageIds: number[] = [];

    for (const chunk of chunks) {
      const formatted = convertMarkdownToTelegramV2(chunk);
      const res = formatted
        ? await this.telegramClient.sendMessage({
            botToken: ctx.botToken,
            chatId: target.chatId,
            textHtml: formatted,
            parseMode: "MarkdownV2",
            fallbackPlainText: chunk,
            disableWebPagePreview,
          })
        : await this.telegramClient.sendMessage({
            botToken: ctx.botToken,
            chatId: target.chatId,
            textHtml: escapeTelegramHtml(chunk),
            parseMode: "HTML",
            fallbackPlainText: chunk,
            disableWebPagePreview,
          });

      if (!res.ok) {
        return mcpError(res.error || "Không thể gửi tin nhắn lên Telegram.");
      }
      if (res.result?.message_id !== undefined) {
        messageIds.push(res.result.message_id);
      }
    }

    return mcpSuccess({
      ok: true,
      chatId: target.chatId,
      messageIds,
      chunks: chunks.length,
    });
  }

  private async handleSendMedia(
    kind: "photo" | "document",
    args: Record<string, unknown>,
  ): Promise<McpToolContentResult> {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) {
      return mcpError("Thiếu đường dẫn tệp (path).");
    }

    const ctx = this.loadConfigContext();
    if (!ctx.ok) return ctx.error;

    const target = this.resolveTargetChatId(args.chatId, ctx.allowedChatIds);
    if (!target.ok) return target.error;

    const pathPolicy = new PathPolicy(ctx.paths, () => ctx.settings.security.allowedRoots);
    const check = pathPolicy.checkCodexTelegramSend(rawPath, {
      maxBytes: MAX_TELEGRAM_FILE_BYTES,
    });
    if (!check.allowed) {
      return mcpError(check.reason || "Đường dẫn tệp bị từ chối bởi chính sách bảo mật.");
    }

    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(check.resolvedPath);
    } catch (error) {
      return mcpError(
        `Không thể đọc tệp "${check.resolvedPath}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const fileName = path.basename(check.resolvedPath);
    const mimeType = inferMimeType(fileName, kind);
    const rawCaption = typeof args.caption === "string" ? args.caption.trim() : "";
    const safeCaption = rawCaption
      ? escapeTelegramHtml(rawCaption.slice(0, MAX_TELEGRAM_CAPTION_CHARS))
      : undefined;

    const res =
      kind === "photo"
        ? await this.telegramClient.sendPhotoBuffer({
            botToken: ctx.botToken,
            chatId: target.chatId,
            fileName,
            buffer,
            mimeType,
            ...(safeCaption ? { caption: safeCaption } : {}),
          })
        : await this.telegramClient.sendDocumentBuffer({
            botToken: ctx.botToken,
            chatId: target.chatId,
            fileName,
            buffer,
            mimeType,
            ...(safeCaption ? { caption: safeCaption } : {}),
          });

    if (!res.ok) {
      return mcpError(res.error || "Không thể gửi tệp lên Telegram.");
    }

    return mcpSuccess({
      ok: true,
      chatId: target.chatId,
      messageId: res.result?.message_id ?? null,
      fileName,
      bytes: buffer.byteLength,
    });
  }

  async handleRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const id = req.id;
    const method = typeof req.method === "string" ? req.method : "";
    const params =
      req.params && typeof req.params === "object"
        ? req.params
        : ({} as Record<string, unknown>);

    if (
      id === undefined ||
      id === null ||
      method === "notifications/initialized" ||
      method === "notifications/cancelled"
    ) {
      return null;
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: String(params.protocolVersion || "2024-11-05"),
          capabilities: { tools: {} },
          serverInfo: { name: "codex-telegram", version: VERSION },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: CODEX_TELEGRAM_TOOLS },
      };
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      if (toolName === "telegram_send_message") {
        return { jsonrpc: "2.0", id, result: await this.handleSendMessage(args) };
      }
      if (toolName === "telegram_send_photo") {
        return { jsonrpc: "2.0", id, result: await this.handleSendMedia("photo", args) };
      }
      if (toolName === "telegram_send_file") {
        return { jsonrpc: "2.0", id, result: await this.handleSendMedia("document", args) };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method || "unknown"}` },
    };
  }

  async run(): Promise<void> {
    const rl = readline.createInterface({ input: this.stdin, crlfDelay: Infinity });
    const pending = new Set<Promise<void>>();

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let frame: JsonRpcRequest;
      try {
        frame = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        return;
      }
      const task = this.handleRequest(frame)
        .then((response) => {
          if (response) this.writeRpc(response);
        })
        .catch((error) => {
          if (frame.id !== undefined && frame.id !== null) {
            this.writeRpc({
              jsonrpc: "2.0",
              id: frame.id,
              error: {
                code: -32603,
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }
        })
        .finally(() => {
          pending.delete(task);
        });
      pending.add(task);
    });

    await new Promise<void>((resolve) => {
      rl.once("close", () => resolve());
      this.stdin.once("error", () => resolve());
    });
    await Promise.allSettled(pending);
  }
}

export async function runCodexTelegramMcpServer(
  options: CodexTelegramMcpServerOptions = {},
): Promise<void> {
  const server = new CodexTelegramMcpServer(options);
  await server.run();
}
