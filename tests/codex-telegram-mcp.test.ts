import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolve } from "node:path";
import {
  MANAGED_TELEGRAM_MCP_END,
  MANAGED_TELEGRAM_MCP_START,
  codexTelegramMcpCommand,
  installCodexTelegramMcp,
  isCodexTelegramMcpInstalled,
  restoreCodexTelegramMcp,
} from "../src/codex-telegram-mcp";
import { resolveAssistantPaths } from "../src/telegram-assistant/config/paths";
import { SettingsStore } from "../src/telegram-assistant/config/settings-store";
import { CodexTelegramMcpServer } from "../src/telegram-assistant/mcp/codex-telegram-mcp-server";
import { PathPolicy } from "../src/telegram-assistant/security/path-policy";
import { TelegramApiClient } from "../src/telegram-assistant/telegram/telegram-api-client";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tg-mcp-test-"));
  const homeDir = path.join(root, "home");
  const dataDir = path.join(homeDir, ".codex-assistant");
  const workspaceDir = path.join(homeDir, "CodexAssistant");
  const repoDir = path.join(root, "sample-repo");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return { root, homeDir, dataDir, workspaceDir, repoDir };
}

function writeBotConfig(
  paths: ReturnType<typeof resolveAssistantPaths>,
  overrides: { botToken?: string; allowedChatId?: string } = {},
) {
  const store = new SettingsStore(paths);
  store.update({
    telegram: {
      botToken: overrides.botToken ?? "123456:TEST_BOT_TOKEN_SECRET",
      botUsername: "test_assistant_bot",
      allowedChatId: overrides.allowedChatId ?? "111222,-100999",
      allowedUserId: "111222",
    },
  });
}

describe("codex_telegram TOML config helper", () => {
  test("installs managed block with env dataDir and restores original cleanly", () => {
    const original = 'model = "gpt-5.4"\n\n[features]\ngoals = true\n';
    const cmd = codexTelegramMcpCommand({
      runtimeCommand: ["/usr/local/bin/bun", "/app/cli.js"],
    });
    expect(cmd).toEqual({
      command: "/usr/local/bin/bun",
      args: ["/app/cli.js", "mcp", "telegram"],
    });

    const installed = installCodexTelegramMcp(original, {
      ...cmd,
      dataDir: "/tmp/custom-assistant-data",
    });
    expect(installed.changed).toBe(true);
    expect(installed.text).toContain(MANAGED_TELEGRAM_MCP_START);
    expect(installed.text).toContain("[mcp_servers.codex_telegram]");
    expect(installed.text).toContain("[mcp_servers.codex_telegram.env]");
    expect(installed.text).toContain('CODEX_ASSISTANT_DATA_DIR = "/tmp/custom-assistant-data"');
    expect(installed.text).toContain(MANAGED_TELEGRAM_MCP_END);
    expect(isCodexTelegramMcpInstalled(installed.text)).toBe(true);

    // Idempotent second install with same options.
    const second = installCodexTelegramMcp(installed.text, {
      ...cmd,
      dataDir: "/tmp/custom-assistant-data",
    });
    expect(second.changed).toBe(false);
    expect(second.text).toBe(installed.text);

    // Restoring removes only the managed block and preserves surrounding TOML.
    const restored = restoreCodexTelegramMcp(installed.text);
    expect(restored.changed).toBe(true);
    expect(restored.text).toBe(original);
    expect(isCodexTelegramMcpInstalled(restored.text)).toBe(false);
  });

  test("preserves CRLF line endings and refuses to overwrite manual codex_telegram table", () => {
    const crlfOriginal = 'model = "gpt-5.4"\r\n\r\n[features]\r\ngoals = true\r\n';
    const installed = installCodexTelegramMcp(crlfOriginal, {
      command: "bun",
      args: ["run", "src/cli.ts", "mcp", "telegram"],
    });
    expect(installed.text.includes("\r\n")).toBe(true);
    expect(restoreCodexTelegramMcp(installed.text).text).toBe(crlfOriginal);

    const manual = 'model = "gpt-5.4"\n\n[mcp_servers.codex_telegram]\ncommand = "custom"\n';
    const skipped = installCodexTelegramMcp(manual, {
      command: "bun",
      args: ["run", "src/cli.ts", "mcp", "telegram"],
    });
    expect(skipped.changed).toBe(false);
    expect(skipped.text).toBe(manual);
  });
});

describe("PathPolicy.checkCodexTelegramSend", () => {
  test("allows arbitrary repo files while strictly blocking Hard Denylist, directories, missing, and oversize files", () => {
    const env = makeTempEnv();
    try {
      const paths = resolveAssistantPaths({
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        workspaceDir: env.workspaceDir,
      });
      const policy = new PathPolicy(paths, () => []);

      const reportFile = path.join(env.repoDir, "build-report.txt");
      fs.writeFileSync(reportFile, "build ok\n", "utf8");
      const okRes = policy.checkCodexTelegramSend(reportFile);
      expect(okRes.allowed).toBe(true);
      expect(okRes.resolvedPath).toBe(fs.realpathSync(reportFile));

      // Sensitive files and directories are strictly denied.
      const dotEnv = path.join(env.repoDir, ".env.local");
      fs.writeFileSync(dotEnv, "API_KEY=secret\n", "utf8");
      expect(policy.checkCodexTelegramSend(dotEnv).allowed).toBe(false);

      const keyFile = path.join(env.repoDir, "private.key");
      fs.writeFileSync(keyFile, "PRIVATE KEY", "utf8");
      expect(policy.checkCodexTelegramSend(keyFile).allowed).toBe(false);

      const sshDir = path.join(env.homeDir, ".ssh");
      fs.mkdirSync(sshDir, { recursive: true });
      const rsaFile = path.join(sshDir, "id_rsa");
      fs.writeFileSync(rsaFile, "RSA", "utf8");
      expect(policy.checkCodexTelegramSend(rsaFile).allowed).toBe(false);

      fs.mkdirSync(env.dataDir, { recursive: true });
      fs.writeFileSync(paths.settingsPath, "{}", "utf8");
      expect(policy.checkCodexTelegramSend(paths.settingsPath).allowed).toBe(false);

      // Directory & missing file & oversize file.
      expect(policy.checkCodexTelegramSend(env.repoDir).allowed).toBe(false);
      expect(policy.checkCodexTelegramSend(path.join(env.repoDir, "missing.png")).allowed).toBe(false);
      expect(policy.checkCodexTelegramSend(reportFile, { maxBytes: 4 }).allowed).toBe(false);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });
});

describe("CodexTelegramMcpServer", () => {
  test("lists exactly 3 focused tools without threadToken or telegram_propose_mcp_server", async () => {
    const server = new CodexTelegramMcpServer();
    const init = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe("codex-telegram");

    const list = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const tools = (list?.result as { tools: Array<{ name: string; inputSchema: { required?: string[] } }> })
      .tools;
    expect(tools.map((t) => t.name)).toEqual([
      "telegram_send_message",
      "telegram_send_photo",
      "telegram_send_file",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.required ?? []).not.toContain("threadToken");
    }
  });

  test("returns clear error when bot is not configured yet", async () => {
    const env = makeTempEnv();
    try {
      const server = new CodexTelegramMcpServer({
        homeDir: env.homeDir,
        dataDir: env.dataDir,
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "telegram_send_message",
          arguments: { text: "hello" },
        },
      });
      const result = res?.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("chưa được cấu hình");
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test("sends MarkdownV2 messages, falls back to plain text, splits >4000 chars, and enforces chatId whitelist", async () => {
    const env = makeTempEnv();
    try {
      const paths = resolveAssistantPaths({
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        workspaceDir: env.workspaceDir,
      });
      writeBotConfig(paths, { allowedChatId: "111222,-100999" });

      const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
      let nextMsgId = 100;
      const client = new TelegramApiClient({
        fetchImpl: (async (url, init) => {
          const method = String(url).split("/").pop() ?? "";
          const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          calls.push({ method, body });
          if (body.parse_mode === "MarkdownV2" && String(body.text || "").includes("triggerParseFail")) {
            return new Response(
              JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }),
              { status: 400 },
            );
          }
          nextMsgId += 1;
          return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId } }), {
            status: 200,
          });
        }) as typeof globalThis.fetch,
      });

      const server = new CodexTelegramMcpServer({
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        telegramClient: client,
      });

      // Default chatId selects first allowedChatId and converts Markdown to MarkdownV2.
      const r1 = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "telegram_send_message",
          arguments: { text: "**Build xong** tại `src/cli.ts`" },
        },
      });
      expect((r1?.result as { isError?: boolean }).isError).toBeUndefined();
      expect(calls[0].body.chat_id).toBe("111222");
      expect(calls[0].body.parse_mode).toBe("MarkdownV2");

      // Explicit second whitelisted chatId + MarkdownV2 fallback to plain text.
      const r2 = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "telegram_send_message",
          arguments: { text: "triggerParseFail with special!", chatId: "-100999" },
        },
      });
      expect((r2?.result as { isError?: boolean }).isError).toBeUndefined();
      expect(calls[1].body.chat_id).toBe("-100999");
      expect(calls[1].body.parse_mode).toBe("MarkdownV2");
      expect(calls[2].body.chat_id).toBe("-100999");
      expect(calls[2].body.parse_mode).toBeUndefined();

      // Long message (> 4000 chars) splits into multiple chunks.
      const longText = Array.from({ length: 120 }, (_, i) => `Line ${i}: ${"x".repeat(40)}`).join("\n");
      const r3 = await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "telegram_send_message",
          arguments: { text: longText },
        },
      });
      const r3Payload = JSON.parse(
        (r3?.result as { content: Array<{ text: string }> }).content[0].text,
      ) as { chunks: number; messageIds: number[] };
      expect(r3Payload.chunks).toBeGreaterThan(1);
      expect(r3Payload.messageIds.length).toBe(r3Payload.chunks);

      // Disallowed chatId is rejected without hitting Telegram API.
      const prevCount = calls.length;
      const r4 = await server.handleRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "telegram_send_message",
          arguments: { text: "hi", chatId: "999999999" },
        },
      });
      expect((r4?.result as { isError?: boolean }).isError).toBe(true);
      expect(calls.length).toBe(prevCount);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test("sends photos and files with HTML-escaped captions and blocks sensitive paths", async () => {
    const env = makeTempEnv();
    try {
      const paths = resolveAssistantPaths({
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        workspaceDir: env.workspaceDir,
      });
      writeBotConfig(paths, { allowedChatId: "111222" });

      const uploaded: Array<{ method: string; field: string; fileName: string; caption: string }> = [];
      const client = new TelegramApiClient({
        fetchImpl: (async (url, init) => {
          const method = String(url).split("/").pop() ?? "";
          const form = init?.body as FormData;
          const field = method === "sendPhoto" ? "photo" : "document";
          const file = form.get(field) as File | null;
          uploaded.push({
            method,
            field,
            fileName: file?.name ?? "",
            caption: String(form.get("caption") ?? ""),
          });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), {
            status: 200,
          });
        }) as typeof globalThis.fetch,
      });

      const server = new CodexTelegramMcpServer({
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        telegramClient: client,
      });

      const pngPath = path.join(env.repoDir, "shot.png");
      fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const photoRes = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "telegram_send_photo",
          arguments: {
            path: pngPath,
            caption: "UI <preview> & check",
          },
        },
      });
      expect((photoRes?.result as { isError?: boolean }).isError).toBeUndefined();
      expect(uploaded[0]).toEqual({
        method: "sendPhoto",
        field: "photo",
        fileName: "shot.png",
        caption: "UI &lt;preview&gt; &amp; check",
      });

      const reportPath = path.join(env.repoDir, "summary.txt");
      fs.writeFileSync(reportPath, "summary body", "utf8");
      const fileRes = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "telegram_send_file",
          arguments: { path: reportPath },
        },
      });
      expect((fileRes?.result as { isError?: boolean }).isError).toBeUndefined();
      expect(uploaded[1].method).toBe("sendDocument");
      expect(uploaded[1].fileName).toBe("summary.txt");

      // Sensitive .env is rejected before calling Telegram API.
      const envFile = path.join(env.repoDir, ".env");
      fs.writeFileSync(envFile, "SECRET=123", "utf8");
      const blockedRes = await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "telegram_send_file",
          arguments: { path: envFile },
        },
      });
      expect((blockedRes?.result as { isError?: boolean }).isError).toBe(true);
      expect(uploaded.length).toBe(2);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test("CLI `mcp telegram` serves valid stdio JSON-RPC", async () => {
    const env = makeTempEnv();
    try {
      const proc = Bun.spawn([process.execPath, "run", CLI_ENTRY, "mcp", "telegram"], {
        env: {
          ...process.env,
          CODEX_ASSISTANT_DATA_DIR: env.dataDir,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });

      const requests = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "telegram_send_message", arguments: { text: "ping" } },
        },
      ];
      proc.stdin.write(`${requests.map((r) => JSON.stringify(r)).join("\n")}\n`);
      proc.stdin.end();

      const stdoutText = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);

      const responses = stdoutText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(responses.length).toBe(3);
      expect((responses[0].result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        "codex-telegram",
      );
      expect(
        ((responses[1].result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name),
      ).toEqual(["telegram_send_message", "telegram_send_photo", "telegram_send_file"]);
      expect((responses[2].result as { isError?: boolean }).isError).toBe(true);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });
});
