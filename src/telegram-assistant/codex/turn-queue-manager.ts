import { inferProviderFromSlug, type CodexHomeSynchronizer } from "../config/codex-home-sync.js";
import type { AssistantPaths } from "../config/paths.js";
import type { SettingsStore } from "../config/settings-store.js";
import {
  buildApprovalUserScopeKey,
  DEFAULT_APPROVAL_MODE,
  type ApprovalMode,
  type ApprovalModeStore,
} from "../db/approval-mode-store.js";
import type { AuditStore } from "../db/audit-store.js";
import type { ThreadRecord, ThreadStore } from "../db/thread-store.js";
import type { MemoryLoader } from "../memory/memory-loader.js";
import type { PathPolicy } from "../security/path-policy.js";
import type {
  CodexAppServerClient,
  IncomingServerNotification,
  IncomingServerRequest,
} from "./codex-app-server-client.js";
import type { v2 } from "./protocol/index.js";
import {
  buildCommandActivityDescriptor,
  buildFileChangeActivityDescriptor,
  sanitizeActivityText,
  trimErrorOutputTail,
  truncateActivityText,
  type TurnActivityItem,
} from "./turn-activity.js";

export interface TurnProgressEvent {
  type: "started" | "status" | "delta" | "completed" | "failed" | "interrupted";
  text?: string;
  statusLine?: string;
  isExecutingTool?: boolean;
  error?: string;
  turnId?: string;
  codexThreadId?: string;
  model?: string;
  reasoningEffort?: string;
  startedAtMs?: number;
  approvalWaitMs?: number;
  activities?: TurnActivityItem[];
}

export interface TurnExecutionResult {
  status: "completed" | "interrupted" | "failed";
  finalText: string;
  error?: string;
  codexThreadId: string;
  turnId: string;
  model: string;
  reasoningEffort: string;
  workedMs: number;
  approvalWaitMs: number;
  activities: TurnActivityItem[];
}

export interface TurnSkillInput {
  name: string;
  path: string;
}

export interface EnqueueTurnInput {
  chatId: string;
  topicId: number | null;
  topicTitle?: string;
  userId?: string;
  promptText: string;
  localImages?: string[];
  skills?: TurnSkillInput[];
  onProgress?: (event: TurnProgressEvent) => void | Promise<void>;
}

export interface ServerRequestContext {
  exactTurnMatched: boolean;
  userId: string | null;
}

interface ActiveTurnState {
  threadKey: string;
  codexThreadId: string;
  turnId: string;
  userId: string | null;
  model: string;
  reasoningEffort: string;
  provider: string;
  startedAtMs: number;
  approvalWaitMs: number;
  pendingRequestIds: Set<string>;
  activities: TurnActivityItem[];
  activityIndexById: Map<string, number>;
  textBuffer: string;
  statusLine: string;
  onProgress?: (event: TurnProgressEvent) => void | Promise<void>;
  resolve: (result: TurnExecutionResult) => void;
}

interface QueuedTurnEntry {
  cancelled: boolean;
  cancel: () => void;
}

export const TIERED_APPROVAL_POLICY: v2.AskForApproval = {
  granular: {
    sandbox_approval: true,
    rules: true,
    skill_approval: true,
    request_permissions: true,
    mcp_elicitations: true,
  },
};

export const AUTO_SANDBOX_APPROVAL_POLICY: v2.AskForApproval = {
  granular: {
    sandbox_approval: true,
    rules: false,
    skill_approval: false,
    request_permissions: true,
    mcp_elicitations: true,
  },
};

/**
 * Ánh xạ ApprovalMode của người dùng sang AskForApproval gửi xuống codex app-server.
 * - "full": mở toàn quyền ("never") giống hệt nút Full access trên Codex Desktop.
 * - "auto" / "ask": giữ sandbox & cơ chế kiểm tra PathPolicy theo từng cấp độ.
 */
export function resolveTurnApprovalPolicy(mode: ApprovalMode): v2.AskForApproval {
  if (mode === "full") {
    return "never";
  }
  if (mode === "auto") {
    return AUTO_SANDBOX_APPROVAL_POLICY;
  }
  return TIERED_APPROVAL_POLICY;
}

export function resolveTurnSandboxMode(
  mode: ApprovalMode,
): "workspace-write" | "danger-full-access" {
  return mode === "full" ? "danger-full-access" : "workspace-write";
}

export function buildAssistantSandboxPolicy(
  workspaceDir: string,
  mode: ApprovalMode = "ask",
): v2.SandboxPolicy {
  if (mode === "full") {
    return { type: "dangerFullAccess" };
  }
  return {
    type: "workspaceWrite",
    writableRoots: [workspaceDir],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

export class TurnQueueManager {
  private readonly threadChains = new Map<string, Promise<void>>();
  private readonly providerChains = new Map<string, Promise<void>>();
  private readonly activeByCodexKey = new Map<string, ActiveTurnState>();
  private readonly activeByThreadKey = new Map<string, ActiveTurnState>();
  private readonly queuedTurnsByThreadKey = new Map<string, Set<QueuedTurnEntry>>();
  private readonly codexThreadToKey = new Map<string, string>();
  private readonly appliedApprovalPolicyByThreadKey = new Map<string, string>();
  private readonly pendingRequestToTurn = new Map<
    string,
    { codexKey: string; startedAt: number }
  >();
  private serverRequestHandler:
    | ((
        req: IncomingServerRequest,
        thread: ThreadRecord | null,
        context: ServerRequestContext,
      ) => void | Promise<void>)
    | null = null;

  constructor(
    private readonly client: CodexAppServerClient,
    private readonly paths: AssistantPaths,
    private readonly settingsStore: SettingsStore,
    private readonly homeSync: CodexHomeSynchronizer,
    private readonly threadStore: ThreadStore,
    private readonly memoryLoader: MemoryLoader,
    private readonly pathPolicy: PathPolicy,
    private readonly auditStore: AuditStore,
    private readonly approvalModeStore?: Pick<ApprovalModeStore, "getMode">,
  ) {
    this.client.on("notification", (notif: IncomingServerNotification) => {
      this.handleCodexNotification(notif);
    });
    this.client.on("serverRequest", (req: IncomingServerRequest) => {
      this.handleCodexServerRequest(req);
    });
    this.client.on("serverRequestResolved", (ev: { id: unknown }) => {
      this.resolvePendingRequestWait(ev?.id);
    });
    this.client.on("exit", () => {
      this.codexThreadToKey.clear();
      this.pendingRequestToTurn.clear();
      for (const active of Array.from(this.activeByThreadKey.values())) {
        this.finishActiveTurn(active, {
          status: "failed",
          finalText: active.textBuffer,
          error: "Tiến trình codex app-server đã dừng đột ngột.",
        });
      }
    });
  }

  setServerRequestHandler(
    handler: (
      req: IncomingServerRequest,
      thread: ThreadRecord | null,
      context: ServerRequestContext,
    ) => void | Promise<void>,
  ): void {
    this.serverRequestHandler = handler;
  }

  getActiveTurnsSnapshot(): Array<{
    threadKey: string;
    codexThreadId: string;
    turnId: string;
    model: string;
    provider: string;
    statusLine: string;
  }> {
    return Array.from(this.activeByThreadKey.values()).map((t) => ({
      threadKey: t.threadKey,
      codexThreadId: t.codexThreadId,
      turnId: t.turnId,
      model: t.model,
      provider: t.provider,
      statusLine: t.statusLine,
    }));
  }

  hasActiveTurnForToken(threadToken: string): ThreadRecord | null {
    const thread = this.threadStore.getByToken(threadToken);
    if (!thread) return null;
    if (this.activeByThreadKey.has(thread.threadKey)) {
      return thread;
    }
    return null;
  }

  async interruptByThreadKey(threadKey: string): Promise<boolean> {
    let handled = false;
    const queuedSet = this.queuedTurnsByThreadKey.get(threadKey);
    if (queuedSet && queuedSet.size > 0) {
      for (const entry of Array.from(queuedSet)) {
        if (!entry.cancelled) {
          entry.cancelled = true;
          entry.cancel();
          handled = true;
        }
      }
    }

    const active = this.activeByThreadKey.get(threadKey);
    if (active) {
      await this.client.interruptTurn(active.codexThreadId, active.turnId);
      handled = true;
    }

    return handled;
  }

  async listWorkspaceSkills(forceReload = false): Promise<v2.SkillMetadata[]> {
    const res = await this.client.listSkills({
      cwds: [this.paths.workspaceDir],
      forceReload,
    });
    const dedup = new Map<string, v2.SkillMetadata>();
    for (const entry of res?.data ?? []) {
      for (const skill of entry.skills ?? []) {
        const key = `${skill.name}::${skill.path}`;
        if (!dedup.has(key)) {
          dedup.set(key, skill);
        }
      }
    }
    return Array.from(dedup.values());
  }

  async listMcpServerStatus(codexThreadId?: string | null): Promise<v2.McpServerStatus[]> {
    // Chỉ truyền threadId nếu phiên đó đã được nạp trong codex app-server hiện tại;
    // nếu không, app-server sẽ báo lỗi "thread not found".
    if (codexThreadId && this.codexThreadToKey.has(codexThreadId)) {
      try {
        return await this.fetchMcpServerStatusPages(codexThreadId);
      } catch {
        // Fallback về truy vấn global nếu thread không còn trong bộ nhớ của app-server.
      }
    }
    return this.fetchMcpServerStatusPages();
  }

  async reloadMcpServers(): Promise<void> {
    await this.client.reloadMcpServers();
  }

  private async fetchMcpServerStatusPages(threadId?: string): Promise<v2.McpServerStatus[]> {
    const items: v2.McpServerStatus[] = [];
    let cursor: string | null | undefined = undefined;
    for (let page = 0; page < 10; page++) {
      const res = await this.client.listMcpServerStatus({
        detail: "toolsAndAuthOnly",
        ...(threadId ? { threadId } : {}),
        ...(cursor ? { cursor } : {}),
      });
      items.push(...(res?.data ?? []));
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return items;
  }

  async enqueueTurn(input: EnqueueTurnInput): Promise<TurnExecutionResult> {
    const thread = this.threadStore.getOrCreate(
      input.chatId,
      input.topicId,
      input.topicTitle ?? "",
    );

    const prevThreadChain = this.threadChains.get(thread.threadKey) ?? Promise.resolve();
    let releaseThread!: () => void;
    const threadGate = new Promise<void>((r) => {
      releaseThread = r;
    });
    this.threadChains.set(thread.threadKey, threadGate);

    const settings = this.settingsStore.getInternal();
    const targetModel =
      thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
    const provider = inferProviderFromSlug(targetModel);
    const fallbackEffort = thread.reasoningEffort ?? settings.gateway.reasoningEffort;

    let cancelQueueWait!: () => void;
    const cancelPromise = new Promise<"cancelled">((resolve) => {
      cancelQueueWait = () => resolve("cancelled");
    });
    const queueEntry: QueuedTurnEntry = {
      cancelled: false,
      cancel: cancelQueueWait,
    };
    let threadQueueSet = this.queuedTurnsByThreadKey.get(thread.threadKey);
    if (!threadQueueSet) {
      threadQueueSet = new Set();
      this.queuedTurnsByThreadKey.set(thread.threadKey, threadQueueSet);
    }
    threadQueueSet.add(queueEntry);

    const removeQueueEntry = (): void => {
      const set = this.queuedTurnsByThreadKey.get(thread.threadKey);
      if (set) {
        set.delete(queueEntry);
        if (set.size === 0) {
          this.queuedTurnsByThreadKey.delete(thread.threadKey);
        }
      }
    };

    const makeCancelledResult = (): TurnExecutionResult => ({
      status: "interrupted",
      finalText: "",
      codexThreadId: thread.codexThreadId ?? "",
      turnId: "",
      model: targetModel,
      reasoningEffort: fallbackEffort,
      workedMs: 0,
      approvalWaitMs: 0,
      activities: [],
    });

    const threadWaitOutcome = await Promise.race([
      prevThreadChain.then(() => "ready" as const),
      cancelPromise,
    ]);
    if (threadWaitOutcome === "cancelled" || queueEntry.cancelled) {
      removeQueueEntry();
      void prevThreadChain.finally(() => {
        if (this.threadChains.get(thread.threadKey) === threadGate) {
          this.threadChains.delete(thread.threadKey);
        }
        releaseThread();
      });
      return makeCancelledResult();
    }

    try {
      if (provider === "m365-copilot" && !settings.gateway.allowM365Copilot) {
        removeQueueEntry();
        return {
          status: "failed",
          finalText: "",
          error:
            "Model M365 Copilot đang bị khóa trên Telegram theo cài đặt bảo mật. Hãy chọn model khác (/model) hoặc bật cho phép trên Web UI.",
          codexThreadId: thread.codexThreadId ?? "",
          turnId: "",
          model: targetModel,
          reasoningEffort: fallbackEffort,
          workedMs: 0,
          approvalWaitMs: 0,
          activities: [],
        };
      }

      // Khóa tuần tự tối đa 1 lượt/provider tại một thời điểm để tránh ProviderBusyError.
      const prevProviderChain = this.providerChains.get(provider) ?? Promise.resolve();
      let releaseProvider!: () => void;
      const providerGate = new Promise<void>((r) => {
        releaseProvider = r;
      });
      this.providerChains.set(provider, providerGate);

      const providerWaitOutcome = await Promise.race([
        prevProviderChain.then(() => "ready" as const),
        cancelPromise,
      ]);
      if (providerWaitOutcome === "cancelled" || queueEntry.cancelled) {
        removeQueueEntry();
        void prevProviderChain.finally(() => {
          if (this.providerChains.get(provider) === providerGate) {
            this.providerChains.delete(provider);
          }
          releaseProvider();
        });
        return makeCancelledResult();
      }

      removeQueueEntry();

      try {
        return await this.runSingleTurn(thread, targetModel, provider, input);
      } finally {
        if (this.providerChains.get(provider) === providerGate) {
          this.providerChains.delete(provider);
        }
        releaseProvider();
      }
    } finally {
      removeQueueEntry();
      if (this.threadChains.get(thread.threadKey) === threadGate) {
        this.threadChains.delete(thread.threadKey);
      }
      releaseThread();
    }
  }

  private async runSingleTurn(
    thread: ThreadRecord,
    model: string,
    provider: string,
    input: EnqueueTurnInput,
  ): Promise<TurnExecutionResult> {
    const settings = this.settingsStore.getInternal();
    this.homeSync.sync(settings);

    const developerInstructions = this.memoryLoader.buildDeveloperInstructions({
      threadToken: thread.threadToken,
      allowedRoots: settings.security.allowedRoots,
      hardDenylistSummary: this.pathPolicy.getHardDenylistSummary(),
    });

    const effectiveEffort = thread.reasoningEffort ?? settings.gateway.reasoningEffort;
    const normalizedUserId =
      typeof input.userId === "string" && input.userId.trim().length > 0
        ? input.userId.trim()
        : null;
    const expectedUserId = String(settings.telegram.allowedUserId || "").trim();
    const expectedChats = String(settings.telegram.allowedChatId || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const hasAuthorizedTelegramUser =
      Boolean(this.approvalModeStore) &&
      Boolean(normalizedUserId) &&
      Boolean(expectedUserId) &&
      normalizedUserId === expectedUserId &&
      expectedChats.includes(String(input.chatId || "").trim());
    const effectiveApprovalMode: ApprovalMode = hasAuthorizedTelegramUser
      ? this.approvalModeStore!.getMode(buildApprovalUserScopeKey(normalizedUserId!))
      : DEFAULT_APPROVAL_MODE;
    const effectiveApprovalPolicy = resolveTurnApprovalPolicy(effectiveApprovalMode);
    const effectiveSandboxMode = resolveTurnSandboxMode(effectiveApprovalMode);
    const effectiveSandboxPolicy = buildAssistantSandboxPolicy(
      this.paths.workspaceDir,
      effectiveApprovalMode,
    );
    const effectiveApprovalPolicyJson = JSON.stringify(effectiveApprovalPolicy);
    const effectivePolicyKey = JSON.stringify({
      approvalPolicy: effectiveApprovalPolicy,
      sandbox: effectiveSandboxMode,
    });

    let codexThreadId = thread.codexThreadId;
    if (codexThreadId) {
      try {
        let resumed = await this.client.resumeThread({
          threadId: codexThreadId,
          model,
          reasoningEffort: effectiveEffort,
          cwd: this.paths.workspaceDir,
          approvalPolicy: effectiveApprovalPolicy,
          sandbox: effectiveSandboxMode,
          developerInstructions,
        });
        // codex app-server giữ nguyên config cũ nếu thread đã nạp trong bộ nhớ;
        // cần unsubscribe để ép nạp lại model_reasoning_effort / model / approvalPolicy / sandbox mới.
        const effortMismatch =
          resumed.reasoningEffort !== undefined && resumed.reasoningEffort !== effectiveEffort;
        const modelMismatch = Boolean(resumed.model) && resumed.model !== model;
        const prevAppliedPolicy = this.appliedApprovalPolicyByThreadKey.get(thread.threadKey);
        const policyMismatch =
          (resumed.approvalPolicy !== undefined &&
            JSON.stringify(resumed.approvalPolicy) !== effectiveApprovalPolicyJson) ||
          (prevAppliedPolicy !== undefined && prevAppliedPolicy !== effectivePolicyKey);
        if (effortMismatch || modelMismatch || policyMismatch) {
          await this.client.unsubscribeThread(codexThreadId);
          resumed = await this.client.resumeThread({
            threadId: codexThreadId,
            model,
            reasoningEffort: effectiveEffort,
            cwd: this.paths.workspaceDir,
            approvalPolicy: effectiveApprovalPolicy,
            sandbox: effectiveSandboxMode,
            developerInstructions,
          });
        }
        codexThreadId = resumed.threadId;
      } catch {
        codexThreadId = null;
      }
    }

    if (!codexThreadId) {
      const started = await this.client.startThread({
        model,
        reasoningEffort: effectiveEffort,
        cwd: this.paths.workspaceDir,
        approvalPolicy: effectiveApprovalPolicy,
        sandbox: effectiveSandboxMode,
        developerInstructions,
      });
      codexThreadId = started.threadId;
      this.threadStore.setCodexThreadId(thread.threadKey, codexThreadId);
    }

    this.codexThreadToKey.set(codexThreadId, thread.threadKey);
    this.appliedApprovalPolicyByThreadKey.set(thread.threadKey, effectivePolicyKey);

    const userInputs: v2.UserInput[] = [];
    if (input.promptText.trim()) {
      userInputs.push({
        type: "text",
        text: input.promptText.trim(),
        text_elements: [],
      });
    }
    for (const imgPath of input.localImages ?? []) {
      userInputs.push({
        type: "localImage",
        path: imgPath,
      });
    }
    for (const skill of input.skills ?? []) {
      userInputs.push({
        type: "skill",
        name: skill.name,
        path: skill.path,
      });
    }

    this.auditStore.log({
      kind: "turn.started",
      threadKey: thread.threadKey,
      actor: "telegram-user",
      summary: input.promptText.slice(0, 160),
      detail: {
        model,
        effort: effectiveEffort,
        provider,
        images: input.localImages ?? [],
        skills: (input.skills ?? []).map((s) => s.name),
      },
    });

    const { turnId } = await this.client.startTurn({
      threadId: codexThreadId,
      input: userInputs,
      cwd: this.paths.workspaceDir,
      model,
      effort: effectiveEffort,
      approvalPolicy: effectiveApprovalPolicy,
      sandboxPolicy: effectiveSandboxPolicy,
    });

    return await new Promise<TurnExecutionResult>((resolve) => {
      const state: ActiveTurnState = {
        threadKey: thread.threadKey,
        codexThreadId: codexThreadId!,
        turnId,
        userId: normalizedUserId,
        model,
        reasoningEffort: effectiveEffort,
        provider,
        startedAtMs: Date.now(),
        approvalWaitMs: 0,
        pendingRequestIds: new Set(),
        activities: [],
        activityIndexById: new Map(),
        textBuffer: "",
        statusLine: "Đang suy nghĩ...",
        onProgress: input.onProgress,
        resolve,
      };
      this.activeByCodexKey.set(`${codexThreadId}:${turnId}`, state);
      this.activeByThreadKey.set(thread.threadKey, state);

      Promise.resolve(
        state.onProgress?.({
          type: "started",
          turnId,
          codexThreadId: codexThreadId!,
          model: state.model,
          reasoningEffort: state.reasoningEffort,
          startedAtMs: state.startedAtMs,
          approvalWaitMs: state.approvalWaitMs,
          activities: [],
          statusLine: state.statusLine,
        }),
      ).catch(() => {});
    });
  }

  private emitProgress(
    active: ActiveTurnState,
    type: TurnProgressEvent["type"],
    isExecutingTool: boolean,
  ): void {
    Promise.resolve(
      active.onProgress?.({
        type,
        statusLine: active.statusLine,
        isExecutingTool,
        text: active.textBuffer,
        turnId: active.turnId,
        codexThreadId: active.codexThreadId,
        model: active.model,
        reasoningEffort: active.reasoningEffort,
        startedAtMs: active.startedAtMs,
        approvalWaitMs: active.approvalWaitMs,
        activities: active.activities.map((item) => ({ ...item })),
      }),
    ).catch(() => {});
  }

  private upsertActivity(active: ActiveTurnState, next: TurnActivityItem): void {
    const existingIdx = active.activityIndexById.get(next.id);
    if (existingIdx !== undefined) {
      const prev = active.activities[existingIdx];
      active.activities[existingIdx] = {
        ...prev,
        ...next,
        label: next.label || prev.label,
      };
      return;
    }
    active.activityIndexById.set(next.id, active.activities.length);
    active.activities.push(next);
  }

  private resolvePendingRequestWait(requestId: unknown): void {
    if (requestId === undefined || requestId === null) return;
    const key = String(requestId);
    const entry = this.pendingRequestToTurn.get(key);
    if (!entry) return;
    this.pendingRequestToTurn.delete(key);
    const active = this.activeByCodexKey.get(entry.codexKey);
    if (!active) return;
    active.pendingRequestIds.delete(key);
    active.approvalWaitMs += Math.max(0, Date.now() - entry.startedAt);
  }

  private handleCodexNotification(notif: IncomingServerNotification): void {
    const params = notif.params;
    if (notif.method === "serverRequest/resolved") {
      this.resolvePendingRequestWait(params.requestId);
      return;
    }

    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const turnId =
      typeof params.turnId === "string"
        ? params.turnId
        : typeof (params.turn as { id?: unknown } | undefined)?.id === "string"
          ? String((params.turn as { id: string }).id)
          : "";

    if (!threadId || !turnId) return;
    const active = this.activeByCodexKey.get(`${threadId}:${turnId}`);
    if (!active) return;

    if (notif.method === "model/rerouted") {
      const toModel = typeof params.toModel === "string" ? params.toModel.trim() : "";
      if (toModel) {
        active.model = toModel;
      }
      return;
    }

    if (notif.method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        active.textBuffer += delta;
        active.statusLine = "Đang trả lời...";
        this.emitProgress(active, "delta", false);
      }
      return;
    }

    if (notif.method === "item/started") {
      const item = params.item as
        | {
            id?: string;
            type?: string;
            command?: string;
            commandActions?: v2.CommandAction[];
            changes?: Array<{ path?: string }>;
            tool?: string;
            server?: string;
            query?: string;
          }
        | undefined;
      const itemId = typeof item?.id === "string" && item.id ? item.id : `item_${active.activities.length + 1}`;
      let isExecutingTool = false;

      if (item?.type === "agentMessage") {
        // Bắt đầu agentMessage mới (ví dụ sau bước gọi tool): xóa buffer cũ tránh ghép dính commentary + final answer.
        active.textBuffer = "";
        active.statusLine = "Đang trả lời...";
      } else if (item?.type === "commandExecution") {
        isExecutingTool = true;
        const desc = buildCommandActivityDescriptor(
          { command: item.command, commandActions: item.commandActions },
          this.paths.workspaceDir,
        );
        this.upsertActivity(active, {
          id: itemId,
          kind: desc.kind,
          status: "running",
          label: desc.label,
          rawCommand: desc.rawCommand,
        });
        active.statusLine = desc.label;
      } else if (item?.type === "fileChange") {
        isExecutingTool = true;
        const desc = buildFileChangeActivityDescriptor(item.changes, this.paths.workspaceDir);
        this.upsertActivity(active, {
          id: itemId,
          kind: "fileChange",
          status: "running",
          label: desc.label,
          ...(desc.detail ? { detail: desc.detail } : {}),
        });
        active.statusLine = desc.label;
      } else if (item?.type === "mcpToolCall") {
        isExecutingTool = true;
        const label = `🔌 MCP ${item.server || ""}/${item.tool || ""}`.trim();
        this.upsertActivity(active, {
          id: itemId,
          kind: "mcp",
          status: "running",
          label,
          detail: `${item.server || ""}/${item.tool || ""}`,
        });
        active.statusLine = label;
      } else if (item?.type === "webSearch") {
        isExecutingTool = true;
        const q = sanitizeActivityText(String(item.query || ""), this.paths.workspaceDir);
        const label = q ? `🌐 Tìm web: ${truncateActivityText(q, 48)}` : "🌐 Tìm kiếm web";
        this.upsertActivity(active, {
          id: itemId,
          kind: "webSearch",
          status: "running",
          label,
        });
        active.statusLine = label;
      }
      this.emitProgress(active, "status", isExecutingTool);
      return;
    }

    if (notif.method === "item/completed") {
      const item = params.item as
        | {
            id?: string;
            type?: string;
            text?: string;
            command?: string;
            commandActions?: v2.CommandAction[];
            status?: string;
            exitCode?: number | null;
            durationMs?: number | null;
            aggregatedOutput?: string | null;
            changes?: Array<{ path?: string }>;
            server?: string;
            tool?: string;
            error?: { message?: string } | string | null;
            query?: string;
          }
        | undefined;
      if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
        active.textBuffer = item.text;
        return;
      }

      const itemId = typeof item?.id === "string" && item.id ? item.id : "";
      if (!itemId) return;

      if (item?.type === "commandExecution") {
        const desc = buildCommandActivityDescriptor(
          { command: item.command, commandActions: item.commandActions },
          this.paths.workspaceDir,
        );
        const failed =
          item.status === "failed" ||
          (typeof item.exitCode === "number" && item.exitCode !== 0);
        const declined = item.status === "declined";
        const status = declined ? "declined" : failed ? "failed" : "completed";
        const errorOutput = failed
          ? trimErrorOutputTail(item.aggregatedOutput, this.paths.workspaceDir)
          : undefined;
        this.upsertActivity(active, {
          id: itemId,
          kind: desc.kind,
          status,
          label: desc.label,
          rawCommand: desc.rawCommand,
          exitCode: item.exitCode ?? null,
          durationMs: item.durationMs ?? null,
          ...(errorOutput ? { errorOutput } : {}),
        });
        const stillRunning = active.activities.some((a) => a.status === "running");
        this.emitProgress(active, "status", stillRunning);
      } else if (item?.type === "fileChange") {
        const desc = buildFileChangeActivityDescriptor(item.changes, this.paths.workspaceDir);
        const status =
          item.status === "declined"
            ? "declined"
            : item.status === "failed"
              ? "failed"
              : "completed";
        this.upsertActivity(active, {
          id: itemId,
          kind: "fileChange",
          status,
          label: desc.label,
          ...(desc.detail ? { detail: desc.detail } : {}),
        });
        const stillRunning = active.activities.some((a) => a.status === "running");
        this.emitProgress(active, "status", stillRunning);
      } else if (item?.type === "mcpToolCall") {
        const label = `🔌 MCP ${item.server || ""}/${item.tool || ""}`.trim();
        const failed = item.status === "failed" || Boolean(item.error);
        const errMsg =
          typeof item.error === "string"
            ? item.error
            : typeof item.error?.message === "string"
              ? item.error.message
              : "";
        const errorOutput = failed
          ? trimErrorOutputTail(errMsg, this.paths.workspaceDir)
          : undefined;
        this.upsertActivity(active, {
          id: itemId,
          kind: "mcp",
          status: failed ? "failed" : "completed",
          label,
          durationMs: item.durationMs ?? null,
          detail: `${item.server || ""}/${item.tool || ""}`,
          ...(errorOutput ? { errorOutput } : {}),
        });
        const stillRunning = active.activities.some((a) => a.status === "running");
        this.emitProgress(active, "status", stillRunning);
      } else if (item?.type === "webSearch") {
        const q = sanitizeActivityText(String(item.query || ""), this.paths.workspaceDir);
        this.upsertActivity(active, {
          id: itemId,
          kind: "webSearch",
          status: "completed",
          label: q ? `🌐 Tìm web: ${truncateActivityText(q, 48)}` : "🌐 Tìm kiếm web",
        });
        const stillRunning = active.activities.some((a) => a.status === "running");
        this.emitProgress(active, "status", stillRunning);
      }
      return;
    }

    if (notif.method === "turn/completed") {
      const turn = params.turn as {
        status?: string;
        error?: { message?: string } | null;
        durationMs?: number | null;
      };
      const turnStatus = String(turn?.status || "completed");
      const rawDurationMs =
        typeof turn?.durationMs === "number" && turn.durationMs >= 0 ? turn.durationMs : undefined;
      if (turnStatus === "interrupted") {
        this.finishActiveTurn(active, {
          status: "interrupted",
          finalText: active.textBuffer,
          rawDurationMs,
        });
      } else if (turnStatus === "failed") {
        this.finishActiveTurn(active, {
          status: "failed",
          finalText: active.textBuffer,
          error: turn?.error?.message || "Lượt chạy Codex gặp lỗi.",
          rawDurationMs,
        });
      } else {
        this.finishActiveTurn(active, {
          status: "completed",
          finalText: active.textBuffer,
          rawDurationMs,
        });
      }
    }
  }

  private handleCodexServerRequest(req: IncomingServerRequest): void {
    const threadId = typeof req.params.threadId === "string" ? req.params.threadId : "";
    const turnId = typeof req.params.turnId === "string" ? req.params.turnId : "";
    const threadKey = threadId ? this.codexThreadToKey.get(threadId) : undefined;
    const thread = threadKey ? this.threadStore.getByKey(threadKey) : null;

    // Chỉ xác định phạm vi userId bằng tương quan chính xác threadId + turnId đang chạy;
    // không bao giờ fallback theo threadId đơn lẻ cho tự động duyệt.
    const exactActive =
      threadId && turnId ? this.activeByCodexKey.get(`${threadId}:${turnId}`) : undefined;
    const context: ServerRequestContext = {
      exactTurnMatched: Boolean(exactActive),
      userId: exactActive?.userId ?? null,
    };

    let active = exactActive;
    if (!active && threadId) {
      for (const candidate of this.activeByCodexKey.values()) {
        if (candidate.codexThreadId === threadId) {
          active = candidate;
          break;
        }
      }
    }
    if (active) {
      const reqKey = String(req.id);
      active.pendingRequestIds.add(reqKey);
      this.pendingRequestToTurn.set(reqKey, {
        codexKey: `${active.codexThreadId}:${active.turnId}`,
        startedAt: Date.now(),
      });
    }

    if (!this.serverRequestHandler) {
      this.client.respondErrorToServerRequest(req.id, "Chưa gắn bộ xử lý duyệt yêu cầu.");
      return;
    }

    Promise.resolve(this.serverRequestHandler(req, thread, context)).catch((err) => {
      this.client.respondErrorToServerRequest(
        req.id,
        err instanceof Error ? err.message : String(err),
      );
    });
  }

  private finishActiveTurn(
    active: ActiveTurnState,
    outcome: {
      status: "completed" | "interrupted" | "failed";
      finalText: string;
      error?: string;
      rawDurationMs?: number;
    },
  ): void {
    const now = Date.now();
    for (const reqKey of Array.from(active.pendingRequestIds)) {
      const entry = this.pendingRequestToTurn.get(reqKey);
      if (entry) {
        active.approvalWaitMs += Math.max(0, now - entry.startedAt);
        this.pendingRequestToTurn.delete(reqKey);
      }
      active.pendingRequestIds.delete(reqKey);
    }

    const rawElapsedMs =
      typeof outcome.rawDurationMs === "number"
        ? outcome.rawDurationMs
        : Math.max(0, now - active.startedAtMs);
    const workedMs = Math.max(0, rawElapsedMs - active.approvalWaitMs);

    const result: TurnExecutionResult = {
      status: outcome.status,
      finalText: outcome.finalText,
      ...(outcome.error ? { error: outcome.error } : {}),
      codexThreadId: active.codexThreadId,
      turnId: active.turnId,
      model: active.model,
      reasoningEffort: active.reasoningEffort,
      workedMs,
      approvalWaitMs: active.approvalWaitMs,
      activities: active.activities.map((item) => ({
        ...item,
        status: item.status === "running" ? (outcome.status === "completed" ? "completed" : "failed") : item.status,
      })),
    };

    this.activeByCodexKey.delete(`${active.codexThreadId}:${active.turnId}`);
    if (this.activeByThreadKey.get(active.threadKey) === active) {
      this.activeByThreadKey.delete(active.threadKey);
    }

    this.auditStore.log({
      kind: `turn.${result.status}`,
      threadKey: active.threadKey,
      actor: "assistant",
      summary:
        result.status === "completed"
          ? result.finalText.slice(0, 160)
          : result.error || result.status,
      detail: {
        model: result.model,
        effort: result.reasoningEffort,
        workedMs: result.workedMs,
        approvalWaitMs: result.approvalWaitMs,
        activitiesCount: result.activities.length,
        turnId: result.turnId,
      },
    });

    active.resolve(result);
  }
}
