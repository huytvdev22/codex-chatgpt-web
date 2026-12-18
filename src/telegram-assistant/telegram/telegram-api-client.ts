export type TelegramParseMode = "HTML" | "MarkdownV2";

export interface TelegramRichMessageInput {
  markdown?: string;
  html?: string;
  blocks?: unknown[];
  is_rtl?: boolean;
  skip_entity_detection?: boolean;
}

export interface TelegramApiResult<T = unknown> {
  ok: boolean;
  statusCode?: number;
  errorCode?: number;
  aborted?: boolean;
  error?: string;
  result?: T;
}

export type TelegramBotCommandScope =
  | { type: "default" }
  | { type: "all_private_chats" }
  | { type: "all_group_chats" }
  | { type: "all_chat_administrators" }
  | { type: "chat"; chat_id: string | number }
  | { type: "chat_administrators"; chat_id: string | number }
  | { type: "chat_member"; chat_id: string | number; user_id: number };

export function escapeTelegramHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function sanitizeToken(rawMessage: string, botToken: string): string {
  const clean = String(botToken || "").trim();
  if (!clean) return rawMessage;
  return String(rawMessage || "").split(clean).join("***");
}

export class TelegramApiClient {
  private readonly apiBaseUrl: string;
  private readonly fileBaseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: {
    apiBaseUrl?: string;
    fetchImpl?: typeof globalThis.fetch;
  } = {}) {
    const base = String(options.apiBaseUrl || "https://api.telegram.org").replace(/\/+$/, "");
    this.apiBaseUrl = base;
    this.fileBaseUrl = base;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async callApi<T = unknown>(
    botToken: string,
    method: string,
    payload: unknown = {},
    options: { timeoutMs?: number; signal?: AbortSignal; isFormData?: boolean } = {},
  ): Promise<TelegramApiResult<T>> {
    const cleanToken = String(botToken || "").trim();
    if (!cleanToken) {
      return { ok: false, error: "Thiếu Telegram Bot Token." };
    }
    if (/[\s/?#]/.test(cleanToken)) {
      return { ok: false, error: "Telegram Bot Token chứa ký tự không hợp lệ." };
    }

    const endpoint = `${this.apiBaseUrl}/bot${cleanToken}/${method}`;
    const timeoutSignal = AbortSignal.timeout(Math.max(2000, options.timeoutMs ?? 20000));
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const init: RequestInit = { method: "POST", signal };
      if (options.isFormData) {
        init.body = payload as FormData;
      } else {
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify(payload ?? {});
      }

      const res = await this.fetchImpl(endpoint, init);
      const rawText = await res.text();
      let parsed: { ok?: boolean; description?: string; error_code?: number; result?: T } | null =
        null;
      try {
        parsed = rawText
          ? (JSON.parse(rawText) as {
              ok?: boolean;
              description?: string;
              error_code?: number;
              result?: T;
            })
          : null;
      } catch {
        parsed = null;
      }

      if (!res.ok || !parsed || parsed.ok !== true) {
        const desc =
          parsed?.description ||
          (!parsed ? `Phản hồi Telegram API không hợp lệ (HTTP ${res.status})` : `HTTP ${res.status}`);
        return {
          ok: false,
          statusCode: res.status,
          errorCode: parsed?.error_code ?? res.status,
          error: sanitizeToken(`Telegram API lỗi: ${desc}`, cleanToken),
        };
      }

      return {
        ok: true,
        statusCode: res.status,
        result: parsed?.result,
      };
    } catch (error) {
      const isAbort =
        (error instanceof Error && error.name === "AbortError") ||
        options.signal?.aborted === true;
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        aborted: isAbort,
        error: sanitizeToken(`Không thể gọi Telegram API: ${msg}`, cleanToken),
      };
    }
  }

  async getMe(botToken: string): Promise<TelegramApiResult<{ id: number; username?: string; first_name?: string }>> {
    return this.callApi(botToken, "getMe", {});
  }

  async setMyCommands(
    botToken: string,
    commands: Array<{ command: string; description: string }>,
    scope?: TelegramBotCommandScope,
  ): Promise<TelegramApiResult<boolean>> {
    const payload: Record<string, unknown> = { commands };
    if (scope) {
      payload.scope = scope;
    }
    return this.callApi(botToken, "setMyCommands", payload);
  }

  async pinChatMessage(params: {
    botToken: string;
    chatId: string;
    messageId: number;
    disableNotification?: boolean;
  }): Promise<TelegramApiResult<boolean>> {
    return this.callApi<boolean>(params.botToken, "pinChatMessage", {
      chat_id: String(params.chatId),
      message_id: Number(params.messageId),
      disable_notification: params.disableNotification ?? true,
    });
  }

  async unpinChatMessage(params: {
    botToken: string;
    chatId: string;
    messageId?: number;
  }): Promise<TelegramApiResult<boolean>> {
    const body: Record<string, unknown> = {
      chat_id: String(params.chatId),
    };
    if (params.messageId !== undefined) {
      body.message_id = Number(params.messageId);
    }
    return this.callApi<boolean>(params.botToken, "unpinChatMessage", body);
  }

  async setChatMenuButton(
    botToken: string,
    menuButton:
      | { type: "commands" }
      | { type: "default" }
      | { type: "web_app"; text: string; web_app: { url: string } } = { type: "commands" },
    chatId?: string,
  ): Promise<TelegramApiResult<boolean>> {
    const payload: Record<string, unknown> = { menu_button: menuButton };
    if (chatId) {
      payload.chat_id = String(chatId);
    }
    return this.callApi(botToken, "setChatMenuButton", payload);
  }

  async getUpdates(params: {
    botToken: string;
    offset?: number;
    timeoutSec?: number;
    allowedUpdates?: string[];
    signal?: AbortSignal;
  }): Promise<TelegramApiResult<Array<Record<string, unknown>>>> {
    const timeoutSec = Math.max(0, Math.min(50, Number(params.timeoutSec ?? 25)));
    const body: Record<string, unknown> = {
      timeout: timeoutSec,
      allowed_updates: params.allowedUpdates ?? [
        "message",
        "callback_query",
        "stopped_message_generation",
      ],
    };
    if (Number.isInteger(params.offset) && (params.offset as number) > 0) {
      body.offset = params.offset;
    }
    return this.callApi(params.botToken, "getUpdates", body, {
      timeoutMs: (timeoutSec + 10) * 1000,
      signal: params.signal,
    });
  }

  async sendMessage(params: {
    botToken: string;
    chatId: string;
    topicId?: number | null;
    textHtml: string;
    parseMode?: TelegramParseMode;
    fallbackPlainText?: string;
    replyMarkup?: unknown;
    replyToMessageId?: number | null;
    disableWebPagePreview?: boolean;
  }): Promise<TelegramApiResult<{ message_id: number }>> {
    const body: Record<string, unknown> = {
      chat_id: String(params.chatId),
      text: String(params.textHtml || "").slice(0, 4096),
      parse_mode: params.parseMode ?? "HTML",
      disable_web_page_preview: params.disableWebPagePreview ?? true,
    };
    if (params.topicId !== null && params.topicId !== undefined) {
      body.message_thread_id = Number(params.topicId);
    }
    if (params.replyMarkup) {
      body.reply_markup = params.replyMarkup;
    }
    if (params.replyToMessageId !== null && params.replyToMessageId !== undefined) {
      body.reply_to_message_id = Number(params.replyToMessageId);
      body.allow_sending_without_reply = true;
    }

    const res = await this.callApi<{ message_id: number }>(params.botToken, "sendMessage", body);
    if (!res.ok && res.error?.includes("can't parse entities")) {
      const plainBody = { ...body };
      delete plainBody.parse_mode;
      if (params.fallbackPlainText !== undefined) {
        plainBody.text = String(params.fallbackPlainText).slice(0, 4096);
      }
      return this.callApi<{ message_id: number }>(params.botToken, "sendMessage", plainBody);
    }
    return res;
  }

  async editMessageText(params: {
    botToken: string;
    chatId: string;
    messageId: number;
    textHtml: string;
    parseMode?: TelegramParseMode;
    fallbackPlainText?: string;
    replyMarkup?: unknown;
  }): Promise<TelegramApiResult<unknown>> {
    const body: Record<string, unknown> = {
      chat_id: String(params.chatId),
      message_id: Number(params.messageId),
      text: String(params.textHtml || "").slice(0, 4096),
      parse_mode: params.parseMode ?? "HTML",
      disable_web_page_preview: true,
    };
    if (params.replyMarkup !== undefined) {
      body.reply_markup = params.replyMarkup;
    }
    const res = await this.callApi(params.botToken, "editMessageText", body);
    if (!res.ok && res.error?.includes("can't parse entities")) {
      const plainBody = { ...body };
      delete plainBody.parse_mode;
      if (params.fallbackPlainText !== undefined) {
        plainBody.text = String(params.fallbackPlainText).slice(0, 4096);
      }
      return this.callApi(params.botToken, "editMessageText", plainBody);
    }
    return res;
  }

  async editMessageReplyMarkup(params: {
    botToken: string;
    chatId: string;
    messageId: number;
    replyMarkup?: unknown;
  }): Promise<TelegramApiResult<unknown>> {
    return this.callApi(params.botToken, "editMessageReplyMarkup", {
      chat_id: String(params.chatId),
      message_id: Number(params.messageId),
      reply_markup: params.replyMarkup ?? { inline_keyboard: [] },
    });
  }

  async deleteMessage(params: {
    botToken: string;
    chatId: string;
    messageId: number;
  }): Promise<TelegramApiResult<boolean>> {
    return this.callApi<boolean>(params.botToken, "deleteMessage", {
      chat_id: String(params.chatId),
      message_id: Number(params.messageId),
    });
  }

  async answerCallbackQuery(params: {
    botToken: string;
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<TelegramApiResult<boolean>> {
    return this.callApi(
      params.botToken,
      "answerCallbackQuery",
      {
        callback_query_id: String(params.callbackQueryId),
        ...(params.text ? { text: String(params.text).slice(0, 200) } : {}),
        ...(params.showAlert ? { show_alert: true } : {}),
      },
      { timeoutMs: 8000 },
    );
  }

  async sendChatAction(params: {
    botToken: string;
    chatId: string;
    topicId?: number | null;
    action?: "typing" | "upload_document" | "upload_photo";
  }): Promise<TelegramApiResult<boolean>> {
    const body: Record<string, unknown> = {
      chat_id: String(params.chatId),
      action: params.action ?? "typing",
    };
    if (params.topicId !== null && params.topicId !== undefined) {
      body.message_thread_id = Number(params.topicId);
    }
    return this.callApi(params.botToken, "sendChatAction", body, { timeoutMs: 6000 });
  }

  /**
   * Gửi Rich Message theo Telegram Bot API 10.1+ (hỗ trợ native GFM table, heading, trần 32,768 ký tự).
   */
  async sendRichMessage(params: {
    botToken: string;
    chatId: string;
    topicId?: number | null;
    richMessage: TelegramRichMessageInput;
    replyMarkup?: unknown;
    replyToMessageId?: number | null;
    disableWebPagePreview?: boolean;
  }): Promise<TelegramApiResult<{ message_id: number }>> {
    const body: Record<string, unknown> = {
      chat_id: String(params.chatId),
      rich_message: params.richMessage,
      link_preview_options: { is_disabled: params.disableWebPagePreview ?? true },
    };
    if (params.topicId !== null && params.topicId !== undefined) {
      body.message_thread_id = Number(params.topicId);
    }
    if (params.replyMarkup) {
      body.reply_markup = params.replyMarkup;
    }
    if (params.replyToMessageId !== null && params.replyToMessageId !== undefined) {
      body.reply_parameters = {
        message_id: Number(params.replyToMessageId),
        allow_sending_without_reply: true,
      };
    }
    return this.callApi<{ message_id: number }>(params.botToken, "sendRichMessage", body);
  }

  /**
   * Stream bản nháp Rich Markdown trong Private Chat (Bot API 10.1+, tự hết hạn sau 30s).
   */
  async sendRichMessageDraft(params: {
    botToken: string;
    chatId: string;
    topicId?: number | null;
    draftId: number;
    richMessage: TelegramRichMessageInput;
    canStop?: boolean;
    keepOnStop?: boolean;
  }): Promise<TelegramApiResult<boolean>> {
    const numericChatId = Number(params.chatId);
    const body: Record<string, unknown> = {
      chat_id: Number.isSafeInteger(numericChatId) ? numericChatId : String(params.chatId),
      draft_id: Math.max(1, Math.trunc(params.draftId)),
      rich_message: params.richMessage,
    };
    if (params.topicId !== null && params.topicId !== undefined) {
      body.message_thread_id = Number(params.topicId);
    }
    if (params.canStop !== undefined) {
      body.can_stop = params.canStop;
    }
    if (params.keepOnStop !== undefined) {
      body.keep_on_stop = params.keepOnStop;
    }
    return this.callApi<boolean>(params.botToken, "sendRichMessageDraft", body, {
      timeoutMs: 10000,
    });
  }

  async sendDocumentBuffer(params: {
    botToken: string;
    chatId: string;
    topicId?: number | null;
    fileName: string;
    buffer: Buffer;
    mimeType?: string;
    caption?: string;
  }): Promise<TelegramApiResult<{ message_id: number }>> {
    const form = new FormData();
    form.append("chat_id", String(params.chatId));
    if (params.topicId !== null && params.topicId !== undefined) {
      form.append("message_thread_id", String(params.topicId));
    }
    form.append(
      "document",
      new Blob([new Uint8Array(params.buffer)], {
        type: params.mimeType || "application/octet-stream",
      }),
      params.fileName,
    );
    if (params.caption) {
      form.append("caption", String(params.caption).slice(0, 1024));
      form.append("parse_mode", "HTML");
    }
    return this.callApi(params.botToken, "sendDocument", form, {
      timeoutMs: 45000,
      isFormData: true,
    });
  }

  async sendPhotoBuffer(params: {
    botToken: string;
    chatId: string;
    topicId?: number | null;
    fileName: string;
    buffer: Buffer;
    mimeType?: string;
    caption?: string;
  }): Promise<TelegramApiResult<{ message_id: number }>> {
    const form = new FormData();
    form.append("chat_id", String(params.chatId));
    if (params.topicId !== null && params.topicId !== undefined) {
      form.append("message_thread_id", String(params.topicId));
    }
    form.append(
      "photo",
      new Blob([new Uint8Array(params.buffer)], { type: params.mimeType || "image/png" }),
      params.fileName,
    );
    if (params.caption) {
      form.append("caption", String(params.caption).slice(0, 1024));
      form.append("parse_mode", "HTML");
    }
    return this.callApi(params.botToken, "sendPhoto", form, {
      timeoutMs: 45000,
      isFormData: true,
    });
  }

  async getFile(botToken: string, fileId: string): Promise<TelegramApiResult<{ file_path?: string; file_size?: number }>> {
    return this.callApi(botToken, "getFile", { file_id: String(fileId) });
  }

  async downloadFile(botToken: string, telegramFilePath: string): Promise<Buffer> {
    const cleanToken = String(botToken || "").trim();
    if (/[\s/?#]/.test(cleanToken)) {
      throw new Error("Telegram Bot Token chứa ký tự không hợp lệ.");
    }
    const url = `${this.fileBaseUrl}/file/bot${cleanToken}/${telegramFilePath}`;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(45000) });
    if (!res.ok) {
      throw new Error(`Không tải được tệp Telegram (HTTP ${res.status}).`);
    }
    const arr = await res.arrayBuffer();
    return Buffer.from(arr);
  }
}
