import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexBinaryResolver } from "../src/telegram-assistant/config/codex-binary-resolver";
import { CodexHomeSynchronizer } from "../src/telegram-assistant/config/codex-home-sync";
import { resolveAssistantPaths } from "../src/telegram-assistant/config/paths";
import { SettingsStore } from "../src/telegram-assistant/config/settings-store";
import { ApprovalStore } from "../src/telegram-assistant/db/approval-store";
import { AuditStore } from "../src/telegram-assistant/db/audit-store";
import { AssistantDatabase } from "../src/telegram-assistant/db/database";
import { TelegramStateStore } from "../src/telegram-assistant/db/telegram-state-store";
import { ThreadStore } from "../src/telegram-assistant/db/thread-store";
import { MemoryLoader } from "../src/telegram-assistant/memory/memory-loader";
import { PathPolicy } from "../src/telegram-assistant/security/path-policy";
import { convertMarkdownToTelegramV2 } from "../src/telegram-assistant/telegram/markdown-v2";

const tempDirs: string[] = [];

function createTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tg-assistant-m1-"));
  tempDirs.push(root);
  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, ".ssh", "id_rsa"), "PRIVATE-KEY", "utf8");
  fs.mkdirSync(path.join(homeDir, "Documents"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex", "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "test-key" }),
    "utf8",
  );
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({
      models: [
        { slug: "m365-copilot", display_name: "M365 Copilot", description: "Work" },
        { slug: "gemini/gemini-2.5-flash", display_name: "Gemini Flash", description: "Fast" },
      ],
    }),
    "utf8",
  );

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
    gatewayHomeDir: path.join(homeDir, ".codex-m365-copilot"),
  });

  return { root, homeDir, paths };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("telegram-assistant foundation", () => {
  test("PathPolicy phân tầng workspace/allowed_root và chặn symlink/secret", () => {
    const { homeDir, paths } = createTempEnv();
    const memory = new MemoryLoader(paths);
    memory.ensureWorkspaceScaffold();

    const docFile = path.join(homeDir, "Documents", "bao-cao.txt");
    fs.writeFileSync(docFile, "ok", "utf8");

    const wsFile = path.join(paths.outputsDir, "summary.md");
    fs.writeFileSync(wsFile, "# hi", "utf8");

    const envFile = path.join(paths.workspaceDir, ".env.local");
    fs.writeFileSync(envFile, "SECRET=1", "utf8");

    const symlinkToSsh = path.join(paths.workspaceDir, "evil-link");
    fs.symlinkSync(path.join(homeDir, ".ssh", "id_rsa"), symlinkToSsh);

    const policy = new PathPolicy(paths, () => [path.join(homeDir, "Documents")]);

    const wsRes = policy.checkTelegramSend(wsFile);
    expect(wsRes.allowed).toBe(true);
    expect(wsRes.tier).toBe("workspace");

    const docRes = policy.checkTelegramSend(docFile);
    expect(docRes.allowed).toBe(true);
    expect(docRes.tier).toBe("allowed_root");

    const envRes = policy.checkTelegramSend(envFile);
    expect(envRes.allowed).toBe(false);
    expect(envRes.tier).toBe("denied");

    const symRes = policy.checkTelegramSend(symlinkToSsh);
    expect(symRes.allowed).toBe(false);
    expect(symRes.tier).toBe("denied");

    const outsideRes = policy.checkPath(path.join(homeDir, "RandomOtherDir", "a.txt"));
    expect(outsideRes.allowed).toBe(false);
  });

  test("bun:sqlite stores: ThreadStore, ApprovalStore claim nguyên tử, TelegramStateStore & AuditStore", () => {
    const { paths } = createTempEnv();
    const database = new AssistantDatabase(paths.databasePath);
    try {
      const threads = new ThreadStore(database.db);
      const approvals = new ApprovalStore(database.db);
      const tgState = new TelegramStateStore(database.db);
      const audits = new AuditStore(database.db);

      expect(threads.getByKey("missing-key")).toBeNull();

      const t1 = threads.getOrCreate("1001", 42, "Chủ đề Podcast");
      const t2 = threads.getOrCreate("1001", 42);
      expect(t1.threadKey).toBe("1001:topic:42");
      expect(t1.threadToken).toBe(t2.threadToken);
      expect(threads.getByToken(t1.threadToken)?.threadKey).toBe(t1.threadKey);

      const apr = approvals.create({
        rpcRequestId: 7,
        method: "item/commandExecution/requestApproval",
        threadKey: t1.threadKey,
        chatId: "1001",
        topicId: 42,
        summaryHtml: "Run test",
      });

      const c1 = approvals.claimForProcessing(apr.approvalToken);
      const c2 = approvals.claimForProcessing(apr.approvalToken);
      expect(c1.claimed).toBe(true);
      expect(c2.claimed).toBe(false);

      approvals.markResolved(apr.approvalToken, "Đã duyệt");
      expect(approvals.getByToken(apr.approvalToken)?.status).toBe("resolved");

      tgState.setLastUpdateOffset(999);
      expect(tgState.getLastUpdateOffset()).toBe(999);

      audits.log({ kind: "test", threadKey: t1.threadKey, summary: "Kiểm tra log" });
      expect(audits.listRecent(10).length).toBe(1);
    } finally {
      database.close();
    }
  });

  test("CodexHomeSynchronizer tách CODEX_HOME, lọc m365-copilot và dùng mcp assistant-telegram", () => {
    const { paths } = createTempEnv();
    const settingsStore = new SettingsStore(paths);
    const syncer = new CodexHomeSynchronizer(
      paths,
      { command: "/opt/codex-hub/bun", args: ["/opt/codex-hub/cli.js", "mcp", "assistant-telegram"] },
      () => "http://127.0.0.1:44123/internal/mcp",
      () => "secret-xyz",
    );

    const hiddenCatalog = syncer.readGatewayCatalog(false);
    expect(hiddenCatalog.some((m) => m.slug === "m365-copilot")).toBe(false);
    expect(hiddenCatalog[0]?.slug).toBe("gemini/gemini-2.5-flash");

    const { effectiveModel, configTomlPath } = syncer.sync(settingsStore.getInternal());
    expect(effectiveModel).toBe("gemini/gemini-2.5-flash");
    const toml = fs.readFileSync(configTomlPath, "utf8");
    expect(toml).toMatch(/openai_base_url = "http:\/\/127\.0\.0\.1:17841\/clients\/assistant\/v1"/);
    expect(toml).toMatch(/\[mcp_servers\.assistant_telegram\]/);
    expect(toml).toMatch(/command = "\/opt\/codex-hub\/bun"/);
    expect(toml).toMatch(/"assistant-telegram"/);
    expect(fs.existsSync(path.join(paths.codexHomeDir, "auth.json"))).toBe(true);
    expect(fs.existsSync(path.join(paths.codexHomeDir, "rules", "assistant.rules"))).toBe(true);
  });

  test("CodexHomeSynchronizer quản lý kho skills riêng và dọn symlink cũ", () => {
    const { homeDir, paths } = createTempEnv();
    const writeSkill = (baseDir: string, name: string, desc: string) => {
      const dir = path.join(baseDir, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\nBody`, "utf8");
      return dir;
    };

    writeSkill(paths.hostCodexSkillsDir, "gemini-image", "Host Gemini Image");
    writeSkill(paths.hostCodexSkillsDir, "dev-only", "Chỉ dùng cho VS Code");
    const wsSkillDir = writeSkill(paths.assistantSkillsDir, "bao-cao-ngay", "Tổng hợp báo cáo ngày");
    const extraRoot = path.join(homeDir, "ExtraSkills");
    writeSkill(extraRoot, "ghi-chu-hop", "Tóm tắt biên bản họp");

    const settingsStore = new SettingsStore(paths);
    settingsStore.update({ skills: { extraDirs: [extraRoot] } });

    const syncer = new CodexHomeSynchronizer(
      paths,
      { command: "bun", args: ["run", "cli.ts", "mcp", "assistant-telegram"] },
      () => "http://127.0.0.1:44123/internal/mcp",
      () => "secret-xyz",
    );

    const localSkillsDir = path.join(paths.codexHomeDir, "skills");
    fs.mkdirSync(localSkillsDir, { recursive: true });
    fs.symlinkSync(wsSkillDir, path.join(localSkillsDir, "stale-old-skill"), "dir");

    syncer.sync(settingsStore.getInternal());

    const managed = syncer.listManagedSkills(settingsStore.getInternal());
    expect(managed.map((s) => `${s.name}:${s.source}:${s.enabled}`)).toEqual([
      "bao-cao-ngay:workspace:true",
      "gemini-image:host:true",
      "ghi-chu-hop:extra:true",
    ]);
    expect(fs.existsSync(path.join(localSkillsDir, "bao-cao-ngay"))).toBe(true);
    expect(fs.existsSync(path.join(localSkillsDir, "gemini-image"))).toBe(true);
    expect(fs.existsSync(path.join(localSkillsDir, "ghi-chu-hop"))).toBe(true);
    expect(fs.existsSync(path.join(localSkillsDir, "dev-only"))).toBe(false);
    expect(fs.existsSync(path.join(localSkillsDir, "stale-old-skill"))).toBe(false);

    settingsStore.update({ skills: { disabledSkills: ["ghi-chu-hop"] } });
    syncer.sync(settingsStore.getInternal());
    expect(fs.existsSync(path.join(localSkillsDir, "ghi-chu-hop"))).toBe(false);

    const memory = new MemoryLoader(paths);
    const devInstructions = memory.buildDeveloperInstructions({
      threadToken: "tok-123",
      allowedRoots: [path.join(homeDir, "Documents")],
      hardDenylistSummary: ["~/.ssh", "~/.aws"],
    });
    expect(devInstructions).toMatch(/tool_search/);
    expect(devInstructions).toMatch(/assistant_telegram/);
    expect(devInstructions).toMatch(/~\/\.ssh, ~\/\.aws/);
    expect(devInstructions).not.toMatch(/# Ghi chú dài hạn/);
  });

  test("CodexBinaryResolver tìm được codex qua PATH, cấu hình riêng hoặc thư mục NVM", () => {
    const { root, homeDir } = createTempEnv();
    const nvmBin = path.join(homeDir, ".nvm", "versions", "node", "v22.14.0", "bin");
    fs.mkdirSync(nvmBin, { recursive: true });
    const fakeName = process.platform === "win32" ? "codex.cmd" : "codex";
    const fakeBin = path.join(nvmBin, fakeName);
    fs.writeFileSync(
      fakeBin,
      process.platform === "win32" ? "@echo off\r\necho codex-cli 0.171.0\r\n" : "#!/bin/sh\necho 'codex-cli 0.171.0'\n",
      { mode: 0o755 },
    );

    const resolver = new CodexBinaryResolver({
      homeDir,
      env: { PATH: "" },
      extraSearchDirs: [nvmBin],
    });

    if (process.platform === "darwin" || process.platform === "linux") {
      const discovered = resolver.inspect();
      expect(discovered.found).toBe(true);
      expect(discovered.path).toBe(fakeBin);
      expect(discovered.source).toBe("discovered");
      expect(discovered.version).toBe("codex-cli 0.171.0");
    }

    const customRes = resolver.resolve(fakeBin);
    expect(customRes.path).toBe(fakeBin);
    expect(customRes.source).toBe("configured");

    const missingRes = resolver.resolve(path.join(root, "does-not-exist-codex"));
    expect(missingRes.path).toBeNull();
    expect(missingRes.source).toBe("missing");
  });

  test("markdown-v2 helper escape ký tự đặc biệt và giữ nguyên code block / link", () => {
    const input = [
      "# Tiêu đề chính!",
      "",
      "Xin chào **bạn**, xem `code_1` và [link tài liệu](https://example.com/a_(b)).",
      "",
      "```ts",
      "const x = a_b + 1;",
      "```",
    ].join("\n");

    const out = convertMarkdownToTelegramV2(input);
    expect(out).not.toBeNull();
    expect(out!).toContain("*Tiêu đề chính\\!*");
    expect(out!).toContain("*bạn*");
    expect(out!).toContain("`code_1`");
    expect(out!).toContain("[link tài liệu](https://example.com/a_(b\\))");
    expect(out!).toContain("```ts\nconst x = a_b + 1;\n```");
    expect(convertMarkdownToTelegramV2("   ")).toBeNull();
  });

  test("SettingsStore và CodexHomeSynchronizer hỗ trợ HTTP MCP server (url, bearerTokenEnvVar, headers)", () => {
    const { paths } = createTempEnv();
    const settingsStore = new SettingsStore(paths);
    settingsStore.update({
      mcp: {
        servers: [
          ...settingsStore.getInternal().mcp.servers,
          {
            id: "canva",
            name: "Canva MCP",
            description: "Remote Canva Streamable HTTP MCP",
            enabled: true,
            preset: false,
            transport: "http",
            command: "",
            args: [],
            url: "https://mcp.canva.com/mcp",
            bearerTokenEnvVar: "CANVA_TOKEN",
            httpHeaders: { "X-Client-Name": "codex-assistant" },
            envHttpHeaders: { "X-Workspace-Id": "CANVA_WS_ID" },
          },
          {
            id: "invalid_proto",
            name: "Bad URL",
            description: "Should be dropped",
            enabled: true,
            preset: false,
            transport: "http",
            command: "",
            args: [],
            url: "ftp://example.com/mcp",
          },
        ],
      },
    });

    const saved = settingsStore.getInternal();
    const canva = saved.mcp.servers.find((s) => s.id === "canva");
    expect(canva).toBeDefined();
    expect(canva?.transport).toBe("http");
    expect(canva?.url).toBe("https://mcp.canva.com/mcp");
    expect(saved.mcp.servers.find((s) => s.id === "invalid_proto")).toBeUndefined();

    const syncer = new CodexHomeSynchronizer(
      paths,
      { command: "/opt/codex-hub/bun", args: ["/opt/codex-hub/cli.js", "mcp", "assistant-telegram"] },
      () => "http://127.0.0.1:44123/internal/mcp",
      () => "secret-xyz",
    );
    const { configTomlPath } = syncer.sync(saved);
    const toml = fs.readFileSync(configTomlPath, "utf8");
    expect(toml).toContain("[mcp_servers.canva]");
    expect(toml).toContain('url = "https://mcp.canva.com/mcp"');
    expect(toml).toContain('bearer_token_env_var = "CANVA_TOKEN"');
    expect(toml).toContain("[mcp_servers.canva.http_headers]");
    expect(toml).toContain('X-Client-Name = "codex-assistant"');
    expect(toml).toContain("[mcp_servers.canva.env_http_headers]");
    expect(toml).toContain('X-Workspace-Id = "CANVA_WS_ID"');
    expect(toml).not.toMatch(/\[mcp_servers\.canva\]\ncommand =/);
    expect(toml).not.toContain("invalid_proto");
  });
});
