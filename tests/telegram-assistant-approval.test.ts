import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTO_SANDBOX_APPROVAL_POLICY,
  buildAssistantSandboxPolicy,
  resolveTurnApprovalPolicy,
  resolveTurnSandboxMode,
  TIERED_APPROVAL_POLICY,
} from "../src/telegram-assistant/codex/turn-queue-manager";
import { resolveAssistantPaths } from "../src/telegram-assistant/config/paths";
import { SettingsStore } from "../src/telegram-assistant/config/settings-store";
import {
  ApprovalModeStore,
  buildApprovalUserScopeKey,
} from "../src/telegram-assistant/db/approval-mode-store";
import { AuditStore } from "../src/telegram-assistant/db/audit-store";
import { AssistantDatabase } from "../src/telegram-assistant/db/database";
import { ThreadStore } from "../src/telegram-assistant/db/thread-store";
import { evaluateApprovalPolicy } from "../src/telegram-assistant/security/approval-policy";
import { PathPolicy, type PathCheckResult } from "../src/telegram-assistant/security/path-policy";
import {
  buildServerRequestPolicyInput,
  handleRuntimeServerRequest,
  resolveRuntimeApprovalScope,
} from "../src/telegram-assistant/security/runtime-approval-handler";

const WORKSPACE_ALLOW: PathCheckResult = {
  allowed: true,
  tier: "workspace",
  resolvedPath: "/Users/test/CodexAssistant/src/index.ts",
};

const ALLOWED_ROOT_ALLOW: PathCheckResult = {
  allowed: true,
  tier: "allowed_root",
  resolvedPath: "/Users/test/Projects/demo/README.md",
};

const HARD_DENY: PathCheckResult = {
  allowed: false,
  tier: "denied",
  resolvedPath: "/Users/test/.ssh/id_rsa",
  reason: "Đường dẫn nằm trong vùng cấm cứng.",
};

const tempDirs: string[] = [];

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tg-assistant-approval-"));
  tempDirs.push(dir);
  const homeDir = path.join(dir, "home");
  const dataDir = path.join(homeDir, ".codex-assistant");
  const workspaceDir = path.join(homeDir, "CodexAssistant");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });

  const paths = resolveAssistantPaths({ homeDir, dataDir, workspaceDir });
  const assistantDb = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  settingsStore.update({
    telegram: {
      botToken: "test-bot-token",
      botUsername: "test_bot",
      allowedChatId: "chat-100",
      allowedUserId: "user-1",
    },
  });

  const approvalModeStore = new ApprovalModeStore(assistantDb.db);
  const threadStore = new ThreadStore(assistantDb.db);
  const auditStore = new AuditStore(assistantDb.db);
  const pathPolicy = new PathPolicy(
    paths,
    () => settingsStore.getInternal().security.allowedRoots,
  );
  const thread = threadStore.getOrCreate("chat-100", null, "DM");

  const rpcResponses: Array<{ id: string | number; result: unknown }> = [];
  const rpcErrors: Array<{ id: string | number; message: string }> = [];
  const manualCalls: Array<{
    botToken: string;
    fallbackChatId: string;
    req: { id: string | number; method: string; params: Record<string, unknown> };
    thread: unknown;
  }> = [];

  const codexClient = {
    respondToServerRequest(id: string | number, result: unknown) {
      rpcResponses.push({ id, result });
    },
    respondErrorToServerRequest(id: string | number, message: string) {
      rpcErrors.push({ id, message });
    },
  };

  const approvalPresenter = {
    async handleServerRequest(
      botToken: string,
      fallbackChatId: string,
      req: { id: string | number; method: string; params: Record<string, unknown> },
      reqThread: unknown,
    ) {
      manualCalls.push({ botToken, fallbackChatId, req, thread: reqThread });
    },
  };

  return {
    paths,
    assistantDb,
    settingsStore,
    approvalModeStore,
    threadStore,
    auditStore,
    pathPolicy,
    thread,
    codexClient,
    approvalPresenter,
    rpcResponses,
    rpcErrors,
    manualCalls,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("telegram-assistant approval policy & runtime handler", () => {
  test("chế độ ask / auto / full phân tầng đúng và fail-closed khi thiếu chứng cứ", () => {
    expect(
      evaluateApprovalPolicy({
        mode: "ask",
        actionType: "read_file",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: [WORKSPACE_ALLOW.resolvedPath],
      }).decision,
    ).toBe("require_approval");

    expect(
      evaluateApprovalPolicy({
        mode: "auto",
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: [WORKSPACE_ALLOW.resolvedPath],
      }).decision,
    ).toBe("allow");

    expect(
      evaluateApprovalPolicy({
        mode: "auto",
        actionType: "file_change",
        pathChecks: [ALLOWED_ROOT_ALLOW],
        targetPaths: [ALLOWED_ROOT_ALLOW.resolvedPath],
      }).decision,
    ).toBe("require_approval");

    expect(
      evaluateApprovalPolicy({
        mode: "full",
        actionType: "file_change",
        pathChecks: [ALLOWED_ROOT_ALLOW],
        targetPaths: [ALLOWED_ROOT_ALLOW.resolvedPath],
      }).decision,
    ).toBe("allow");

    const denied = evaluateApprovalPolicy({
      mode: "full",
      actionType: "file_change",
      pathChecks: [HARD_DENY],
    });
    expect(denied.decision).toBe("deny");
    expect(denied.category).toBe("hard_deny_path");

    expect(
      evaluateApprovalPolicy({
        mode: "full",
        actionType: "command",
        command: "git status",
      }).decision,
    ).toBe("require_approval");
  });

  test("ApprovalModeStore phân biệt default vs scoped user và reset", () => {
    const env = createTestEnv();
    try {
      const userScope = buildApprovalUserScopeKey("user-1");
      expect(env.approvalModeStore.getMode()).toBe("ask");
      expect(env.approvalModeStore.getMode(userScope)).toBe("ask");

      env.approvalModeStore.setMode("full");
      expect(env.approvalModeStore.getMode()).toBe("full");
      expect(env.approvalModeStore.getMode(userScope)).toBe("ask");

      env.approvalModeStore.setMode("auto", userScope);
      expect(env.approvalModeStore.getMode(userScope)).toBe("auto");
      expect(env.approvalModeStore.listScopedModes().length).toBe(1);

      expect(env.approvalModeStore.resetMode(userScope)).toBe(true);
      expect(env.approvalModeStore.getScopedMode(userScope)).toBeNull();
    } finally {
      env.assistantDb.close();
    }
  });

  test("runtime-approval-handler: resolve scope, auto-deny Hard Denylist, giữ duyệt thủ công applyPatchApproval và tự duyệt assistant_telegram", async () => {
    const env = createTestEnv();
    try {
      const userKey = buildApprovalUserScopeKey("user-1");
      env.approvalModeStore.setMode("full", userKey);

      const missingTurn = resolveRuntimeApprovalScope({
        settings: env.settingsStore.getInternal(),
        approvalModeStore: env.approvalModeStore,
        thread: env.thread,
        context: { exactTurnMatched: false, userId: "user-1" },
      });
      expect(missingTurn.authorizedScope).toBe(false);
      expect(missingTurn.mode).toBe("ask");

      const sshDir = path.join(env.paths.homeDir, ".ssh");
      await handleRuntimeServerRequest(
        env as unknown as Parameters<typeof handleRuntimeServerRequest>[0],
        {
          id: "req-cmd-deny",
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            command: `cat ${path.join(sshDir, "id_rsa")}`,
            cwd: env.paths.workspaceDir,
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );
      expect(env.rpcResponses).toEqual([{ id: "req-cmd-deny", result: { decision: "decline" } }]);

      const validTarget = path.join(env.paths.workspaceDir, "src", "example.ts");
      const patchInput = buildServerRequestPolicyInput(
        {
          id: "req-patch-1",
          method: "applyPatchApproval",
          params: {
            conversationId: "ct-1",
            callId: "call-1",
            fileChanges: { [validTarget]: { type: "add", content: "export const ok = true;\n" } },
            grantRoot: env.paths.workspaceDir,
          },
        },
        "full",
        env.pathPolicy,
      );
      expect(patchInput.sandboxEscalation).toBe(true);

      const tgPhotoReq = {
        id: "tg-photo",
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "ct-1",
          turnId: "turn-1",
          serverName: "assistant_telegram",
          mode: "form",
          _meta: {
            codex_approval_kind: "mcp_tool_call",
            tool_name: "telegram_send_photo",
            tool_params: { filePath: path.join(fs.realpathSync(env.paths.workspaceDir), "shot.png") },
          },
        },
      };
      const tgRes = await handleRuntimeServerRequest(
        env as unknown as Parameters<typeof handleRuntimeServerRequest>[0],
        tgPhotoReq,
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );
      expect(tgRes.decision).toBe("allow");
    } finally {
      env.assistantDb.close();
    }
  });

  test("TurnQueueManager ánh xạ approvalMode sang approvalPolicy & sandboxPolicy: full mở toàn quyền giống Codex Desktop", () => {
    const workspaceDir = "/tmp/codex-assistant-ws";

    expect(resolveTurnApprovalPolicy("full")).toBe("never");
    expect(resolveTurnSandboxMode("full")).toBe("danger-full-access");
    expect(buildAssistantSandboxPolicy(workspaceDir, "full")).toEqual({
      type: "dangerFullAccess",
    });

    expect(resolveTurnApprovalPolicy("auto")).toEqual(AUTO_SANDBOX_APPROVAL_POLICY);
    expect(resolveTurnSandboxMode("auto")).toBe("workspace-write");
    expect(buildAssistantSandboxPolicy(workspaceDir, "auto")).toEqual({
      type: "workspaceWrite",
      writableRoots: [workspaceDir],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });

    expect(resolveTurnApprovalPolicy("ask")).toEqual(TIERED_APPROVAL_POLICY);
    expect(resolveTurnSandboxMode("ask")).toBe("workspace-write");
    expect(buildAssistantSandboxPolicy(workspaceDir, "ask")).toEqual({
      type: "workspaceWrite",
      writableRoots: [workspaceDir],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });
  });
});
