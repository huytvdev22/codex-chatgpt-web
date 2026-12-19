import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { CodexAppServerClient } from "../codex/codex-app-server-client";
import type { TurnQueueManager } from "../codex/turn-queue-manager";
import type { CodexHomeSynchronizer } from "../config/codex-home-sync";
import type { AssistantPaths } from "../config/paths";
import { writePrivateFileAtomic, type SettingsStore } from "../config/settings-store";
import type { ApprovalStore } from "../db/approval-store";
import type { AuditStore } from "../db/audit-store";
import type { ThreadStore } from "../db/thread-store";
import type { GatewayHealthWatcher } from "../gateway/gateway-health-watcher";
import type { MemoryLoader } from "../memory/memory-loader";
import type { PathPolicy } from "../security/path-policy";
import type { TelegramApiClient } from "../telegram/telegram-api-client";
import type { TelegramBotService } from "../telegram/telegram-bot-service";

export interface AssistantControlServerDeps {
  paths: AssistantPaths;
  controlDescriptorPath?: string;
  settingsStore: SettingsStore;
  threadStore: ThreadStore;
  approvalStore: ApprovalStore;
  auditStore: AuditStore;
  memoryLoader: MemoryLoader;
  pathPolicy: PathPolicy;
  getHomeSync: () => CodexHomeSynchronizer;
  getCodexClient: () => CodexAppServerClient;
  getTurnQueue: () => TurnQueueManager;
  getTelegramApi: () => TelegramApiClient;
  getTelegramBot: () => TelegramBotService;
  getGatewayWatcher: () => GatewayHealthWatcher;
  onRequestShutdown?: () => Promise<void> | void;
}

function timingSafeBearerMatch(headerValue: unknown, expectedSecret: string): boolean {
  const actual = Buffer.from(String(headerValue || ""));
  const expected = Buffer.from(`Bearer ${expectedSecret}`);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export class AssistantControlServer {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly internalMcpSecret = crypto.randomBytes(24).toString("hex");
  private readonly controlToken = crypto.randomBytes(32).toString("hex");

  constructor(private readonly deps: AssistantControlServerDeps) {}

  getInternalSecret(): string {
    return this.internalMcpSecret;
  }

  getControlToken(): string {
    return this.controlToken;
  }

  getBoundPort(): number {
    return this.boundPort;
  }

  getInternalMcpUrl(): string {
    return `http://127.0.0.1:${this.boundPort}/internal/mcp`;
  }

  getControlUrl(): string {
    return `http://127.0.0.1:${this.boundPort}`;
  }

  async start(): Promise<void> {
    if (this.server) return;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    if (this.deps.controlDescriptorPath) {
      writePrivateFileAtomic(
        this.deps.controlDescriptorPath,
        `${JSON.stringify(
          {
            version: 1,
            pid: process.pid,
            port: this.boundPort,
            token: this.controlToken,
            startedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
      );
    }
  }

  async stop(): Promise<void> {
    if (this.deps.controlDescriptorPath) {
      try {
        if (fs.existsSync(this.deps.controlDescriptorPath)) {
          fs.unlinkSync(this.deps.controlDescriptorPath);
        }
      } catch {
        // Ignore descriptor cleanup failure.
      }
    }

    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    return JSON.parse(text) as Record<string, unknown>;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const method = (req.method || "GET").toUpperCase();

      if (method === "POST" && url.pathname === "/internal/mcp/send-attachment") {
        await this.handleInternalSendAttachment(req, res);
        return;
      }

      if (method === "POST" && url.pathname === "/internal/mcp/propose-server") {
        await this.handleInternalProposeMcpServer(req, res);
        return;
      }

      if (url.pathname.startsWith("/control/")) {
        if (!timingSafeBearerMatch(req.headers.authorization, this.controlToken)) {
          this.sendJson(res, 401, { ok: false, error: "Unauthorized control request." });
          return;
        }
        await this.handleControl(method, url, req, res);
        return;
      }

      this.sendJson(res, 404, { ok: false, error: "Endpoint không tồn tại." });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        this.sendJson(res, 500, { ok: false, error: msg });
      }
    }
  }

  private async handleInternalSendAttachment(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!timingSafeBearerMatch(req.headers.authorization, this.internalMcpSecret)) {
      this.sendJson(res, 401, { ok: false, error: "Unauthorized internal MCP call." });
      return;
    }

    const body = await this.readJsonBody(req);
    const kind = body.kind === "photo" ? "photo" : "document";
    const threadToken = String(body.threadToken || "").trim();
    const rawPath = String(body.path || "").trim();
    const caption = String(body.caption || "").trim();

    if (!threadToken) {
      this.sendJson(res, 400, { ok: false, error: "Thiếu threadToken định tuyến Telegram." });
      return;
    }

    const thread = this.deps.getTurnQueue().hasActiveTurnForToken(threadToken);
    if (!thread) {
      this.sendJson(res, 403, {
        ok: false,
        error: "threadToken không hợp lệ hoặc luồng hiện không có lượt đang chạy.",
      });
      return;
    }

    const check = this.deps.pathPolicy.checkTelegramSend(rawPath);
    if (!check.allowed) {
      this.deps.auditStore.log({
        kind: "security.blocked_send",
        threadKey: thread.threadKey,
        actor: "mcp",
        summary: `Chặn gửi tệp: ${rawPath} (${check.reason})`,
        detail: { rawPath, resolvedPath: check.resolvedPath, reason: check.reason },
      });
      this.sendJson(res, 403, { ok: false, error: check.reason || "Tệp bị chặn bởi PathPolicy." });
      return;
    }

    const botToken = this.deps.settingsStore.getInternal().telegram.botToken;
    if (!botToken) {
      this.sendJson(res, 400, { ok: false, error: "Chưa cấu hình Bot Token Telegram." });
      return;
    }

    const buffer = fs.readFileSync(check.resolvedPath);
    const fileName = check.resolvedPath.split(/[\\/]/).pop() || "attachment";
    const api = this.deps.getTelegramApi();

    const tgRes =
      kind === "photo"
        ? await api.sendPhotoBuffer({
            botToken,
            chatId: thread.chatId,
            topicId: thread.topicId,
            fileName,
            buffer,
            caption,
          })
        : await api.sendDocumentBuffer({
            botToken,
            chatId: thread.chatId,
            topicId: thread.topicId,
            fileName,
            buffer,
            caption,
          });

    if (!tgRes.ok) {
      this.sendJson(res, 502, { ok: false, error: tgRes.error || "Telegram API gửi tệp thất bại." });
      return;
    }

    this.deps.getTelegramBot().markThreadActivity?.(thread.chatId, thread.topicId);

    this.deps.auditStore.log({
      kind: "telegram.file_sent",
      threadKey: thread.threadKey,
      actor: "mcp",
      summary: `Đã gửi ${kind} "${fileName}" lên Telegram`,
      detail: { resolvedPath: check.resolvedPath, tier: check.tier, bytes: buffer.length },
    });

    this.sendJson(res, 200, {
      ok: true,
      message: `Đã gửi "${fileName}" lên Telegram thành công.`,
    });
  }

  private async handleInternalProposeMcpServer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!timingSafeBearerMatch(req.headers.authorization, this.internalMcpSecret)) {
      this.sendJson(res, 401, { ok: false, error: "Unauthorized internal MCP call." });
      return;
    }

    const body = await this.readJsonBody(req);
    const threadToken = String(body.threadToken || "").trim();
    if (!threadToken) {
      this.sendJson(res, 400, { ok: false, error: "Thiếu threadToken định tuyến Telegram." });
      return;
    }

    const thread = this.deps.getTurnQueue().hasActiveTurnForToken(threadToken);
    if (!thread) {
      this.sendJson(res, 403, {
        ok: false,
        error: "threadToken không hợp lệ hoặc luồng hiện không có lượt đang chạy.",
      });
      return;
    }

    const id = String(body.id || "").trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(id) || id.toLowerCase() === "assistant_telegram") {
      this.sendJson(res, 400, {
        ok: false,
        error: "Mã MCP server không hợp lệ (chỉ dùng 2-48 ký tự [A-Za-z0-9_-] và khác assistant_telegram).",
      });
      return;
    }

    const name = String(body.name || "").trim().slice(0, 80);
    const command = String(body.command || "").trim();
    if (!name || !command || /[\r\n\0]/.test(command)) {
      this.sendJson(res, 400, {
        ok: false,
        error: "Tên hiển thị và command của MCP server phải hợp lệ.",
      });
      return;
    }

    if (body.args !== undefined && !Array.isArray(body.args)) {
      this.sendJson(res, 400, { ok: false, error: "args phải là mảng chuỗi." });
      return;
    }
    const rawArgs = Array.isArray(body.args) ? body.args : [];
    if (rawArgs.length > 20) {
      this.sendJson(res, 400, { ok: false, error: "Số lượng args vượt quá giới hạn 20." });
      return;
    }
    const args: string[] = [];
    for (const item of rawArgs) {
      const argStr = String(item ?? "");
      if (argStr.includes("\0")) {
        this.sendJson(res, 400, { ok: false, error: "args chứa ký tự không hợp lệ." });
        return;
      }
      args.push(argStr);
    }

    let env: Record<string, string> | undefined;
    if (body.env !== undefined) {
      if (!body.env || typeof body.env !== "object" || Array.isArray(body.env)) {
        this.sendJson(res, 400, { ok: false, error: "env phải là object key-value chuỗi." });
        return;
      }
      const entries = Object.entries(body.env as Record<string, unknown>);
      if (entries.length > 20) {
        this.sendJson(res, 400, { ok: false, error: "Số biến môi trường vượt quá giới hạn 20." });
        return;
      }
      env = {};
      for (const [k, v] of entries) {
        const cleanKey = k.trim();
        const valStr = String(v ?? "");
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey) || valStr.includes("\0")) {
          this.sendJson(res, 400, {
            ok: false,
            error: `Biến môi trường "${cleanKey}" không hợp lệ.`,
          });
          return;
        }
        env[cleanKey] = valStr;
      }
    }

    const proposalRes = await this.deps.getTelegramBot().submitMcpServerProposal({
      chatId: thread.chatId,
      topicId: thread.topicId,
      threadKey: thread.threadKey,
      server: { id, name, command, args, ...(env ? { env } : {}) },
    });

    if (!proposalRes.ok) {
      this.sendJson(res, 400, { ok: false, error: proposalRes.error });
      return;
    }

    this.deps.auditStore.log({
      kind: "mcp.proposal_sent",
      threadKey: thread.threadKey,
      actor: "mcp",
      summary: `Gửi đề xuất thêm MCP "${id}" (${command}) lên Telegram`,
      detail: {
        id,
        name,
        command,
        args,
        envKeys: env ? Object.keys(env) : [],
      },
    });

    this.sendJson(res, 200, { ok: true, message: proposalRes.message });
  }

  private async handleControl(
    method: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (method === "GET" && url.pathname === "/control/status") {
      const settings = this.deps.settingsStore.getInternal();
      const homeSync = this.deps.getHomeSync();
      const models = await homeSync.fetchGatewayModels(
        settings.gateway.baseUrl,
        settings.gateway.allowM365Copilot,
      );
      this.sendJson(res, 200, {
        ok: true,
        daemon: {
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          workspaceDir: this.deps.paths.workspaceDir,
          assistantSkillsDir: this.deps.paths.assistantSkillsDir,
          codexHomeDir: this.deps.paths.codexHomeDir,
          controlUrl: this.getControlUrl(),
        },
        telegram: this.deps.getTelegramBot().getStatus(),
        codex: this.deps.getCodexClient().getStatus(),
        codexBinary: this.deps.getCodexClient().inspectBinary(),
        activeTurns: this.deps.getTurnQueue().getActiveTurnsSnapshot(),
        pendingApprovals: this.deps.approvalStore.listPending().length,
        gateway: this.deps.getGatewayWatcher().getSnapshot(),
        models,
        effectiveModel: homeSync.resolveEffectiveModel(settings),
        hardDenylist: this.deps.pathPolicy.getHardDenylistSummary(),
      });
      return;
    }

    if (method === "GET" && url.pathname === "/control/skills") {
      const settings = this.deps.settingsStore.getInternal();
      const homeSync = this.deps.getHomeSync();
      this.sendJson(res, 200, {
        ok: true,
        workspaceSkillsDir: this.deps.paths.assistantSkillsDir,
        hostCodexSkillsDir: this.deps.paths.hostCodexSkillsDir,
        skills: homeSync.listManagedSkills(settings),
        hostSkills: homeSync.listHostCodexSkills(),
      });
      return;
    }

    if (method === "GET" && url.pathname === "/control/settings") {
      this.sendJson(res, 200, { ok: true, settings: this.deps.settingsStore.getPublic() });
      return;
    }

    if (method === "PUT" && url.pathname === "/control/settings") {
      const patch = await this.readJsonBody(req);
      const updated = this.deps.settingsStore.update(
        patch as Parameters<SettingsStore["update"]>[0],
      );
      this.deps.getHomeSync().sync(updated);
      await this.deps.getCodexClient().reloadMcpServers().catch(() => {});
      this.deps.getTelegramBot().reconfigure();
      this.deps.auditStore.log({
        kind: "settings.updated",
        actor: "launcher",
        summary: "Cập nhật cấu hình từ Codex Hub Launcher",
      });
      this.sendJson(res, 200, { ok: true, settings: this.deps.settingsStore.getPublic() });
      return;
    }

    if (method === "POST" && url.pathname === "/control/reload") {
      const updated = this.deps.settingsStore.reloadFromDisk();
      this.deps.getHomeSync().sync(updated);
      await this.deps.getCodexClient().reloadMcpServers().catch(() => {});
      this.deps.getTelegramBot().reconfigure();
      this.deps.auditStore.log({
        kind: "settings.reloaded",
        actor: "launcher",
        summary: "Nạp lại cấu hình từ Codex Hub Launcher",
      });
      this.sendJson(res, 200, { ok: true, settings: this.deps.settingsStore.getPublic() });
      return;
    }

    if (method === "POST" && url.pathname === "/control/telegram/pair") {
      const body = await this.readJsonBody(req);
      const token =
        String(body.botToken || "").trim() || this.deps.settingsStore.getInternal().telegram.botToken;
      if (!token) {
        this.sendJson(res, 400, { ok: false, error: "Vui lòng nhập Telegram Bot Token trước." });
        return;
      }
      const pair = await this.deps.getTelegramBot().waitForPairing(token, 60);
      const updated = this.deps.settingsStore.update({
        telegram: {
          botToken: token,
          botUsername: pair.botUsername,
          allowedChatId: pair.chatId,
          allowedUserId: pair.userId,
        },
      });
      this.deps.getHomeSync().sync(updated);
      this.deps.getTelegramBot().reconfigure();
      this.sendJson(res, 200, {
        ok: true,
        pair,
        settings: this.deps.settingsStore.getPublic(),
      });
      return;
    }

    if (method === "POST" && url.pathname === "/control/gateway/refresh") {
      const snapshot = await this.deps.getGatewayWatcher().pollOnce();
      this.sendJson(res, 200, { ok: true, gateway: snapshot });
      return;
    }

    if (method === "GET" && url.pathname === "/control/memory") {
      this.sendJson(res, 200, { ok: true, memory: this.deps.memoryLoader.readMemories() });
      return;
    }

    if (method === "PUT" && url.pathname.startsWith("/control/memory/")) {
      const target = url.pathname.slice("/control/memory/".length);
      if (target !== "profile" && target !== "preferences" && target !== "notes") {
        this.sendJson(res, 400, { ok: false, error: "Tên tệp bộ nhớ không hợp lệ." });
        return;
      }
      const body = await this.readJsonBody(req);
      this.deps.memoryLoader.writeMemoryFile(target, String(body.content || ""));
      this.deps.auditStore.log({
        kind: "memory.updated",
        actor: "launcher",
        summary: `Cập nhật bộ nhớ ${target}.md`,
      });
      this.sendJson(res, 200, { ok: true, memory: this.deps.memoryLoader.readMemories() });
      return;
    }

    if (method === "GET" && url.pathname === "/control/threads") {
      this.sendJson(res, 200, { ok: true, threads: this.deps.threadStore.listAll() });
      return;
    }

    if (method === "GET" && url.pathname === "/control/audit") {
      const limit = Number(url.searchParams.get("limit") || 120);
      this.sendJson(res, 200, { ok: true, logs: this.deps.auditStore.listRecent(limit) });
      return;
    }

    if (method === "POST" && url.pathname === "/control/shutdown") {
      this.sendJson(res, 200, { ok: true });
      setTimeout(() => {
        void this.deps.onRequestShutdown?.();
      }, 25);
      return;
    }

    this.sendJson(res, 404, { ok: false, error: "Control API endpoint không tồn tại." });
  }
}
