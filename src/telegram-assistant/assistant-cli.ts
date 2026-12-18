import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import readline from "node:readline/promises";
import { AssistantDaemon } from "./assistant-daemon";
import { CodexBinaryResolver } from "./config/codex-binary-resolver";
import { CodexHomeSynchronizer, resolveDefaultAssistantMcpCommand } from "./config/codex-home-sync";
import { resolveAssistantPaths } from "./config/paths";
import { SettingsStore } from "./config/settings-store";
import { AuditStore } from "./db/audit-store";
import { AssistantDatabase } from "./db/database";
import { TelegramStateStore } from "./db/telegram-state-store";
import { ThreadStore } from "./db/thread-store";
import { TelegramApiClient } from "./telegram/telegram-api-client";

// On IPv4-only networks with >250ms latency to api.telegram.org, Happy Eyeballs defaults can fail fast.
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // Ignore if unsupported by runtime.
}
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
  try {
    net.setDefaultAutoSelectFamilyAttemptTimeout(5000);
  } catch {
    // Ignore if unsupported by runtime.
  }
}

function takeOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  args.splice(index, 2);
  return value;
}

function takeFlag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function assertNoArgs(args: string[]): void {
  if (args.length > 0) {
    throw new Error(`Unknown assistant arguments: ${args.join(" ")}`);
  }
}

async function readStdinAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function runPairFlow(options: {
  botToken: string;
  timeoutSec: number;
  announceToConsole?: boolean;
}): Promise<{
  botUsername: string;
  chatId: string;
  userId: string;
  label: string;
  effectiveModel: string;
}> {
  const paths = resolveAssistantPaths();
  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  const tgState = new TelegramStateStore(db.db);
  const api = new TelegramApiClient();

  try {
    const me = await api.getMe(options.botToken);
    if (!me.ok || !me.result) {
      throw new Error(me.error || "Không xác thực được Telegram Bot Token.");
    }

    if (options.announceToConsole) {
      console.log(
        `✅ Đã nhận diện Bot @${me.result.username}. Hãy nhắn "/start" vào bot trên Telegram trong ${options.timeoutSec} giây...`,
      );
    }

    let offset = tgState.getLastUpdateOffset();
    const deadline = Date.now() + Math.max(10, options.timeoutSec) * 1000;
    let paired: { chatId: string; userId: string; label: string } | null = null;

    while (Date.now() < deadline && !paired) {
      const res = await api.getUpdates({
        botToken: options.botToken,
        offset,
        timeoutSec: 5,
        allowedUpdates: ["message"],
      });
      if (!res.ok) {
        throw new Error(res.error || "Lỗi polling Telegram.");
      }
      for (const update of res.result ?? []) {
        const updateId = Number(update.update_id);
        if (Number.isInteger(updateId) && updateId >= offset) {
          offset = updateId + 1;
          tgState.setLastUpdateOffset(offset);
        }
        const msg = update.message as Record<string, unknown> | undefined;
        const from = msg?.from as
          | { id?: number; is_bot?: boolean; username?: string; first_name?: string }
          | undefined;
        const chat = msg?.chat as { id?: number } | undefined;
        if (from?.id && !from.is_bot && chat?.id) {
          paired = {
            chatId: String(chat.id),
            userId: String(from.id),
            label: from.username ? `@${from.username}` : from.first_name || String(from.id),
          };
          break;
        }
      }
    }

    if (!paired) {
      throw new Error(`Hết ${options.timeoutSec} giây vẫn chưa nhận được tin nhắn ghép nối.`);
    }

    settingsStore.update({
      telegram: {
        botToken: options.botToken,
        botUsername: me.result.username || "",
        allowedChatId: paired.chatId,
        allowedUserId: paired.userId,
      },
    });

    const syncer = new CodexHomeSynchronizer(
      paths,
      resolveDefaultAssistantMcpCommand(),
      () => "http://127.0.0.1:0/internal/mcp",
      () => "setup-placeholder",
    );
    const { effectiveModel } = syncer.sync(settingsStore.getInternal());

    await api.sendMessage({
      botToken: options.botToken,
      chatId: paired.chatId,
      textHtml: `✅ Đã ghép nối thành công với <b>${paired.label}</b>! Bạn có thể bật Telegram Assistant trong Codex Hub để bắt đầu sử dụng.`,
    });

    return {
      botUsername: me.result.username || "",
      chatId: paired.chatId,
      userId: paired.userId,
      label: paired.label,
      effectiveModel,
    };
  } finally {
    db.close();
  }
}

async function runSetupInteractive(): Promise<void> {
  const paths = resolveAssistantPaths();
  const settingsStore = new SettingsStore(paths);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("=== Thiết lập Telegram Assistant (Codex Hub) ===");
    const current = settingsStore.getInternal();
    const tokenInput = (
      await rl.question(
        `Nhập Telegram Bot Token${current.telegram.botToken ? " (Enter để giữ token cũ)" : ""}: `,
      )
    ).trim();
    const botToken = tokenInput || current.telegram.botToken;
    if (!botToken) {
      throw new Error("Cần nhập Bot Token từ @BotFather để tiếp tục.");
    }

    const result = await runPairFlow({
      botToken,
      timeoutSec: 60,
      announceToConsole: true,
    });
    console.log(
      `✅ Đã lưu cấu hình cho ${result.label} (chatId=${result.chatId}, userId=${result.userId}).`,
    );
    console.log(`✅ Model mặc định: ${result.effectiveModel}`);
  } finally {
    rl.close();
  }
}

async function runDoctor(jsonOutput: boolean): Promise<void> {
  const paths = resolveAssistantPaths();
  const settingsStore = new SettingsStore(paths);
  const settings = settingsStore.getInternal();
  const binaryResolver = new CodexBinaryResolver();
  const codexCheck = binaryResolver.inspect(settings.codex.binaryPath);
  const hasGatewayCatalog = fs.existsSync(paths.gatewayCatalogPath);

  let gatewayOnline = false;
  try {
    const res = await fetch(`${settings.gateway.baseUrl}/healthz`, {
      signal: AbortSignal.timeout(2500),
    });
    gatewayOnline = res.ok;
  } catch {
    gatewayOnline = false;
  }

  let telegramOk = false;
  let telegramBot = settings.telegram.botUsername || null;
  if (settings.telegram.botToken) {
    const api = new TelegramApiClient();
    const me = await api.getMe(settings.telegram.botToken);
    telegramOk = me.ok;
    if (me.ok && me.result?.username) {
      telegramBot = me.result.username;
    }
  }

  const report = {
    ok: codexCheck.found,
    runtime: `Bun ${Bun.version}`,
    platform: process.platform,
    dataDir: paths.dataDir,
    workspaceDir: paths.workspaceDir,
    codexCli: codexCheck,
    gatewayUrl: settings.gateway.baseUrl,
    gatewayOnline,
    gatewayCatalogPresent: hasGatewayCatalog,
    telegramConfigured: Boolean(settings.telegram.botToken && settings.telegram.allowedChatId),
    telegramConnected: telegramOk,
    telegramBot,
  };

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }

  console.log("=== Telegram Assistant Doctor ===");
  console.log(`- Runtime: ${report.runtime} (${report.platform})`);
  console.log(
    `- Codex CLI: ${codexCheck.found ? `OK (${codexCheck.path}${codexCheck.version ? ` · ${codexCheck.version}` : ""})` : `MISSING (${codexCheck.error || "not found"})`}`,
  );
  console.log(`- Gateway (${report.gatewayUrl}): ${gatewayOnline ? "ONLINE" : "OFFLINE"}`);
  console.log(`- Telegram Bot: ${telegramOk ? `OK (@${telegramBot || "?"})` : "Chưa kết nối / Lỗi token"}`);
  console.log(`- Data Dir: ${paths.dataDir}`);
  console.log(`- Workspace Dir: ${paths.workspaceDir}`);
}

function runStatus(): void {
  const paths = resolveAssistantPaths();
  let pid: number | null = null;
  let alive = false;
  if (fs.existsSync(paths.pidFilePath)) {
    const raw = Number(fs.readFileSync(paths.pidFilePath, "utf8").trim());
    if (Number.isInteger(raw) && raw > 0) {
      pid = raw;
      try {
        process.kill(raw, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
  }
  console.log(
    JSON.stringify(
      {
        running: alive,
        pid,
        dataDir: paths.dataDir,
        workspaceDir: paths.workspaceDir,
      },
      null,
      2,
    ),
  );
}

function runInspect(includeThreads: boolean, auditLimit: number): void {
  const paths = resolveAssistantPaths();
  if (!fs.existsSync(paths.databasePath)) {
    process.stdout.write(`${JSON.stringify({ ok: true, threads: [], logs: [] })}\n`);
    return;
  }
  const db = new AssistantDatabase(paths.databasePath);
  try {
    const threadStore = new ThreadStore(db.db);
    const auditStore = new AuditStore(db.db);
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        threads: includeThreads ? threadStore.listAll() : [],
        logs: auditStore.listRecent(auditLimit),
      })}\n`,
    );
  } finally {
    db.close();
  }
}

export async function runAssistantCli(args: string[]): Promise<void> {
  const action = args.shift() ?? "help";

  if (action === "serve") {
    const controlDescriptorPath = takeOption(args, "--control-descriptor");
    assertNoArgs(args);
    let daemon: AssistantDaemon | null = null;
    const shutdown = async () => {
      if (daemon) {
        await daemon.stop();
      }
      process.exit(0);
    };
    daemon = new AssistantDaemon({
      controlDescriptorPath,
      onRequestShutdown: shutdown,
    });
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    await daemon.start();
    await new Promise<void>(() => {});
    return;
  }

  if (action === "pair-once") {
    const rawTimeout = takeOption(args, "--timeout-sec");
    assertNoArgs(args);
    const timeoutSec = rawTimeout ? Math.max(10, Number.parseInt(rawTimeout, 10) || 60) : 60;
    const stdinText = (await readStdinAll()).trim();
    const parsed = stdinText ? (JSON.parse(stdinText) as { botToken?: string }) : {};
    const paths = resolveAssistantPaths();
    const settingsStore = new SettingsStore(paths);
    const botToken = String(parsed.botToken || "").trim() || settingsStore.getInternal().telegram.botToken;
    if (!botToken) {
      throw new Error("Thiếu Bot Token Telegram để ghép nối.");
    }
    const result = await runPairFlow({ botToken, timeoutSec, announceToConsole: false });
    process.stdout.write(`${JSON.stringify({ ok: true, pair: result })}\n`);
    return;
  }

  if (action === "inspect") {
    const includeThreads = takeFlag(args, "--threads");
    const rawAuditLimit = takeOption(args, "--audit-limit");
    assertNoArgs(args);
    const auditLimit = rawAuditLimit ? Math.max(1, Number.parseInt(rawAuditLimit, 10) || 120) : 120;
    runInspect(includeThreads, auditLimit);
    return;
  }

  if (action === "setup") {
    assertNoArgs(args);
    await runSetupInteractive();
    return;
  }

  if (action === "doctor") {
    const jsonOutput = takeFlag(args, "--json");
    assertNoArgs(args);
    await runDoctor(jsonOutput);
    return;
  }

  if (action === "status") {
    assertNoArgs(args);
    runStatus();
    return;
  }

  console.log(
    "Usage: codex-chatgpt-web assistant <serve [--control-descriptor PATH]|pair-once|inspect|setup|doctor [--json]|status>",
  );
}
