import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { CodexAppServerClient } from "./codex/codex-app-server-client";
import { TurnQueueManager } from "./codex/turn-queue-manager";
import {
  CodexHomeSynchronizer,
  resolveDefaultAssistantMcpCommand,
  type AssistantMcpCommand,
} from "./config/codex-home-sync";
import { resolveAssistantPaths, type AssistantPaths } from "./config/paths";
import { SettingsStore } from "./config/settings-store";
import { AssistantControlServer } from "./control/assistant-control-server";
import { ApprovalModeStore } from "./db/approval-mode-store";
import { ApprovalStore } from "./db/approval-store";
import { AuditStore } from "./db/audit-store";
import { AssistantDatabase } from "./db/database";
import { TelegramStateStore } from "./db/telegram-state-store";
import { ThreadStore } from "./db/thread-store";
import { TurnLogStore } from "./db/turn-log-store";
import { GatewayHealthWatcher } from "./gateway/gateway-health-watcher";
import { MemoryLoader } from "./memory/memory-loader";
import { PathPolicy } from "./security/path-policy";
import { handleRuntimeServerRequest } from "./security/runtime-approval-handler";
import { ApprovalPresenter } from "./telegram/approval-presenter";
import { InboxDownloader } from "./telegram/inbox-downloader";
import { sanitizeToken, TelegramApiClient } from "./telegram/telegram-api-client";
import { TelegramBotService } from "./telegram/telegram-bot-service";

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isAssistantServeCommand(pid: number): boolean {
  if (process.platform === "win32") {
    return true;
  }
  try {
    const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 1500,
    }).trim();
    return cmd.includes("assistant") && cmd.includes("serve");
  } catch {
    return false;
  }
}

async function cleanupPreviousDaemonInstance(pidFilePath: string): Promise<void> {
  if (!fs.existsSync(pidFilePath)) return;
  let oldPid = Number.NaN;
  try {
    oldPid = Number.parseInt(fs.readFileSync(pidFilePath, "utf8").trim(), 10);
  } catch {
    return;
  }
  if (!Number.isInteger(oldPid) || oldPid < 1 || oldPid === process.pid) return;
  if (!isProcessAlive(oldPid) || !isAssistantServeCommand(oldPid)) return;

  console.warn(
    `[telegram-assistant] Phát hiện tiến trình assistant serve cũ (PID ${oldPid}); tiến hành dừng để giữ single-instance...`,
  );
  try {
    process.kill(oldPid, "SIGTERM");
  } catch {}

  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && isProcessAlive(oldPid)) {
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  if (isProcessAlive(oldPid)) {
    try {
      process.kill(oldPid, "SIGKILL");
    } catch {}
  }
}

function formatStartupTime(now = new Date()): string {
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(now);
}

export interface AssistantDaemonOptions {
  paths?: AssistantPaths;
  controlDescriptorPath?: string;
  assistantMcpCommand?: AssistantMcpCommand;
  onRequestShutdown?: () => Promise<void> | void;
}

export class AssistantDaemon {
  public readonly paths: AssistantPaths;
  public readonly database: AssistantDatabase;
  public readonly settingsStore: SettingsStore;
  public readonly threadStore: ThreadStore;
  public readonly approvalStore: ApprovalStore;
  public readonly approvalModeStore: ApprovalModeStore;
  public readonly telegramStateStore: TelegramStateStore;
  public readonly auditStore: AuditStore;
  public readonly turnLogStore: TurnLogStore;
  public readonly memoryLoader: MemoryLoader;
  public readonly pathPolicy: PathPolicy;
  public readonly controlServer: AssistantControlServer;
  public readonly homeSync: CodexHomeSynchronizer;
  public readonly codexClient: CodexAppServerClient;
  public readonly turnQueue: TurnQueueManager;
  public readonly telegramApi: TelegramApiClient;
  public readonly approvalPresenter: ApprovalPresenter;
  public readonly inboxDownloader: InboxDownloader;
  public readonly telegramBot: TelegramBotService;
  public readonly gatewayWatcher: GatewayHealthWatcher;

  constructor(options: AssistantDaemonOptions = {}) {
    this.paths = options.paths ?? resolveAssistantPaths();
    this.database = new AssistantDatabase(this.paths.databasePath);
    this.settingsStore = new SettingsStore(this.paths);
    this.threadStore = new ThreadStore(this.database.db);
    this.approvalStore = new ApprovalStore(this.database.db);
    this.approvalModeStore = new ApprovalModeStore(this.database.db);
    this.telegramStateStore = new TelegramStateStore(this.database.db);
    this.auditStore = new AuditStore(this.database.db);
    this.turnLogStore = new TurnLogStore(this.database.db);
    this.memoryLoader = new MemoryLoader(this.paths);
    this.memoryLoader.ensureWorkspaceScaffold();

    this.pathPolicy = new PathPolicy(
      this.paths,
      () => this.settingsStore.getInternal().security.allowedRoots,
    );

    const mcpCommand = options.assistantMcpCommand ?? resolveDefaultAssistantMcpCommand();

    this.controlServer = new AssistantControlServer({
      paths: this.paths,
      controlDescriptorPath: options.controlDescriptorPath,
      settingsStore: this.settingsStore,
      threadStore: this.threadStore,
      approvalStore: this.approvalStore,
      auditStore: this.auditStore,
      memoryLoader: this.memoryLoader,
      pathPolicy: this.pathPolicy,
      getHomeSync: () => this.homeSync,
      getCodexClient: () => this.codexClient,
      getTurnQueue: () => this.turnQueue,
      getTelegramApi: () => this.telegramApi,
      getTelegramBot: () => this.telegramBot,
      getGatewayWatcher: () => this.gatewayWatcher,
      onRequestShutdown: options.onRequestShutdown ?? (async () => {
        await this.stop();
        process.exit(0);
      }),
    });

    this.homeSync = new CodexHomeSynchronizer(
      this.paths,
      mcpCommand,
      () => this.controlServer.getInternalMcpUrl(),
      () => this.controlServer.getInternalSecret(),
    );

    this.codexClient = new CodexAppServerClient({
      codexHomeDir: this.paths.codexHomeDir,
      binaryPathProvider: () => this.settingsStore.getInternal().codex.binaryPath,
    });

    this.turnQueue = new TurnQueueManager(
      this.codexClient,
      this.paths,
      this.settingsStore,
      this.homeSync,
      this.threadStore,
      this.memoryLoader,
      this.pathPolicy,
      this.auditStore,
      this.approvalModeStore,
    );

    this.telegramApi = new TelegramApiClient();
    this.approvalPresenter = new ApprovalPresenter(
      this.telegramApi,
      this.approvalStore,
      this.codexClient,
      this.auditStore,
    );
    this.inboxDownloader = new InboxDownloader(this.paths, this.telegramApi);
    this.telegramBot = new TelegramBotService(
      this.telegramApi,
      this.settingsStore,
      this.telegramStateStore,
      this.threadStore,
      this.turnQueue,
      this.approvalPresenter,
      this.inboxDownloader,
      this.homeSync,
      this.auditStore,
    );

    this.turnQueue.setServerRequestHandler(async (req, thread, context) => {
      await handleRuntimeServerRequest(
        {
          settingsStore: this.settingsStore,
          approvalModeStore: this.approvalModeStore,
          pathPolicy: this.pathPolicy,
          codexClient: this.codexClient,
          approvalPresenter: this.approvalPresenter,
          auditStore: this.auditStore,
        },
        req,
        thread,
        context,
      );
    });

    this.gatewayWatcher = new GatewayHealthWatcher(
      this.settingsStore,
      this.auditStore,
      async (title, body) => {
        await this.telegramBot.sendSystemAlert(title, body);
      },
    );

    this.telegramBot.setMemoryLoader(this.memoryLoader);
    this.telegramBot.setGatewayWatcher(this.gatewayWatcher);
    this.telegramBot.setTurnLogStore(this.turnLogStore);
    this.telegramBot.setApprovalModeStore(this.approvalModeStore);
  }

  async start(): Promise<void> {
    await cleanupPreviousDaemonInstance(this.paths.pidFilePath);
    this.approvalStore.expireAllPending("Daemon khởi động lại");
    await this.controlServer.start();
    this.homeSync.sync(this.settingsStore.getInternal());
    const telegramStarted = this.telegramBot.start();
    this.gatewayWatcher.start();

    fs.mkdirSync(this.paths.dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.paths.pidFilePath, `${process.pid}\n`, { mode: 0o600 });

    this.auditStore.log({
      kind: "daemon.started",
      actor: "system",
      summary: `Telegram Assistant khởi chạy (control port ${this.controlServer.getBoundPort()})`,
    });
    console.log(
      `[telegram-assistant] Running! Control API: ${this.controlServer.getControlUrl()}`,
    );

    if (telegramStarted) {
      await this.sendStartupNotification();
    }
  }

  private async sendStartupNotification(): Promise<void> {
    const status = this.telegramBot.getStatus();
    const telegramStatusLabel =
      status.state === "listening" ? "Đang lắng nghe" : status.state;
    const body = [
      `Thời gian: ${formatStartupTime()} (Asia/Ho_Chi_Minh)`,
      `PID: ${process.pid}`,
      `Telegram: ${telegramStatusLabel}`,
    ].join("\n");

    try {
      const sent = await this.telegramBot.sendSystemAlert("CodexAssistant đã khởi động", body);
      if (!sent) {
        console.warn("[telegram-assistant] Không thể gửi thông báo khởi động qua Telegram.");
      }
    } catch (error) {
      const botToken = this.settingsStore.getInternal().telegram.botToken;
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(
        `[telegram-assistant] Lỗi gửi thông báo khởi động Telegram: ${sanitizeToken(msg, botToken)}`,
      );
    }
  }

  async stop(): Promise<void> {
    this.gatewayWatcher.stop();
    this.telegramBot.stop();
    await this.codexClient.stop();
    await this.controlServer.stop();
    try {
      if (fs.existsSync(this.paths.pidFilePath)) {
        const currentPid = fs.readFileSync(this.paths.pidFilePath, "utf8").trim();
        if (currentPid === String(process.pid)) {
          fs.unlinkSync(this.paths.pidFilePath);
        }
      }
    } catch {
      // Ignore PID file cleanup error.
    }
    this.database.close();
  }
}
