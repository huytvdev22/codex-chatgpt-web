import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { CodexBinaryResolver, type CodexBinaryInspection } from "../config/codex-binary-resolver";
import type { v2 } from "./protocol/index";

export type JsonRpcId = string | number;

export interface IncomingServerRequest {
  id: JsonRpcId;
  method: string;
  params: Record<string, unknown>;
}

export interface IncomingServerNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface CodexClientOptions {
  codexHomeDir: string;
  command?: string;
  args?: string[];
  binaryPathProvider?: () => string;
  clientName?: string;
  clientVersion?: string;
  logger?: Pick<Console, "info" | "warn" | "error">;
  onServerRequest?: (request: IncomingServerRequest) => void | Promise<void>;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class CodexAppServerClient extends EventEmitter {
  private readonly options: CodexClientOptions;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly binaryResolver = new CodexBinaryResolver();
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private pending = new Map<string, PendingRpc>();
  private startPromise: Promise<void> | null = null;
  private initialized = false;
  private stopping = false;
  private lastError: string | null = null;
  private resolvedCommandPath: string | null = null;

  constructor(options: CodexClientOptions) {
    super();
    this.options = options;
    this.logger = options.logger ?? console;
  }

  inspectBinary(): CodexBinaryInspection {
    if (this.options.command) {
      return {
        found: true,
        path: this.options.command,
        version: null,
        source: "configured",
      };
    }
    return this.binaryResolver.inspect(this.options.binaryPathProvider?.());
  }

  getStatus(): {
    running: boolean;
    initialized: boolean;
    pid: number | null;
    lastError: string | null;
    commandPath: string | null;
  } {
    return {
      running: Boolean(this.child && !this.child.killed && this.child.exitCode === null),
      initialized: this.initialized,
      pid: this.child?.pid ?? null,
      lastError: this.lastError,
      commandPath: this.resolvedCommandPath,
    };
  }

  async ensureStarted(): Promise<void> {
    if (this.initialized && this.child && this.child.exitCode === null) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnAndInitialize().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private resolveSpawnCommand(): string {
    if (this.options.command) {
      return this.options.command;
    }
    const configured = this.options.binaryPathProvider?.();
    const resolved = this.binaryResolver.resolve(configured);
    if (!resolved.path) {
      const detail = resolved.error || "Không tìm thấy Codex CLI (`codex`).";
      this.lastError = detail;
      throw new Error(detail);
    }
    this.resolvedCommandPath = resolved.path;
    return resolved.path;
  }

  private async spawnAndInitialize(): Promise<void> {
    this.stopping = false;
    this.cleanupChild();

    const command = this.resolveSpawnCommand();
    const args = this.options.args ?? ["app-server", "--stdio"];
    const needsShellOnWindows =
      process.platform === "win32" && !this.options.command && /\.(cmd|bat)$/i.test(command);

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: needsShellOnWindows,
      env: {
        ...process.env,
        PATH: this.binaryResolver.buildAugmentedPath(process.env.PATH),
        CODEX_HOME: this.options.codexHomeDir,
      },
    });
    this.child = child;
    this.lastError = null;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        this.logger.warn("[CodexAppServerClient] Bỏ qua dòng không phải JSON:", trimmed.slice(0, 120));
        return;
      }
      this.handleIncomingFrame(frame);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      for (const line of text.split("\n")) {
        if (line.includes("ERROR") || line.includes("panic")) {
          this.logger.warn("[codex app-server]", line);
        }
      }
    });

    child.on("exit", (code, signal) => {
      const reason = `codex app-server thoát (code=${code}, signal=${signal})`;
      this.initialized = false;
      this.rejectAllPending(new Error(reason));
      if (!this.stopping) {
        this.lastError = reason;
        this.logger.warn(`[CodexAppServerClient] ${reason}`);
        this.emit("exit", { code, signal });
      }
    });

    child.on("error", (err) => {
      this.lastError = err.message;
      this.initialized = false;
      this.rejectAllPending(err);
    });

    await this.sendRequestRaw("initialize", {
      clientInfo: {
        name: this.options.clientName ?? "codex-assistant",
        title: "Codex Personal Assistant",
        version: this.options.clientVersion ?? "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    });

    this.sendNotificationRaw("initialized", {});
    this.initialized = true;
  }

  private handleIncomingFrame(frame: Record<string, unknown>): void {
    const hasId = frame.id !== undefined && frame.id !== null;
    const method = typeof frame.method === "string" ? frame.method : null;

    if (hasId && !method) {
      const key = String(frame.id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      clearTimeout(pending.timer);
      if (frame.error) {
        const errObj = frame.error as { message?: string; code?: number };
        pending.reject(
          new Error(errObj?.message || `JSON-RPC error (${pending.method})`),
        );
      } else {
        pending.resolve(frame.result);
      }
      return;
    }

    if (hasId && method) {
      const req: IncomingServerRequest = {
        id: frame.id as JsonRpcId,
        method,
        params:
          frame.params && typeof frame.params === "object"
            ? (frame.params as Record<string, unknown>)
            : {},
      };
      this.emit("serverRequest", req);
      if (this.options.onServerRequest) {
        Promise.resolve(this.options.onServerRequest(req)).catch((err) => {
          this.logger.error("[CodexAppServerClient] Lỗi xử lý ServerRequest:", err);
          this.respondErrorToServerRequest(
            req.id,
            err instanceof Error ? err.message : String(err),
          );
        });
      }
      return;
    }

    if (method) {
      const notification: IncomingServerNotification = {
        method,
        params:
          frame.params && typeof frame.params === "object"
            ? (frame.params as Record<string, unknown>)
            : {},
      };
      this.emit("notification", notification);
    }
  }

  private writeFrame(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("codex app-server chưa sẵn sàng để ghi dữ liệu.");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendNotificationRaw(method: string, params: Record<string, unknown>): void {
    this.writeFrame({ jsonrpc: "2.0", method, params });
  }

  private sendRequestRaw<T = unknown>(
    method: string,
    params: unknown,
    timeoutMs = 30000,
  ): Promise<T> {
    const id = this.nextId++;
    const key = String(id);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`Timeout JSON-RPC request: ${method}`));
      }, timeoutMs);

      this.pending.set(key, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async request<T = unknown>(method: string, params?: unknown, timeoutMs = 30000): Promise<T> {
    await this.ensureStarted();
    return this.sendRequestRaw<T>(method, params, timeoutMs);
  }

  respondToServerRequest(id: JsonRpcId, result: unknown): void {
    this.writeFrame({ jsonrpc: "2.0", id, result });
    this.emit("serverRequestResolved", { id });
  }

  respondErrorToServerRequest(id: JsonRpcId, message: string, code = -32000): void {
    this.writeFrame({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
    this.emit("serverRequestResolved", { id });
  }

  async startThread(params: {
    model?: string;
    reasoningEffort?: "low" | "medium" | "high";
    cwd: string;
    approvalPolicy: v2.AskForApproval;
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    developerInstructions?: string;
  }): Promise<{ threadId: string; model: string; reasoningEffort?: string | null }> {
    const res = await this.request<{
      thread: { id: string };
      model: string;
      reasoningEffort?: string | null;
    }>("thread/start", {
      model: params.model ?? null,
      cwd: params.cwd,
      approvalPolicy: params.approvalPolicy,
      sandbox: params.sandbox,
      config: params.reasoningEffort
        ? { model_reasoning_effort: params.reasoningEffort }
        : null,
      developerInstructions: params.developerInstructions ?? null,
    });
    return {
      threadId: res.thread.id,
      model: res.model,
      ...(res.reasoningEffort !== undefined ? { reasoningEffort: res.reasoningEffort } : {}),
    };
  }

  async resumeThread(params: {
    threadId: string;
    model?: string;
    reasoningEffort?: "low" | "medium" | "high";
    cwd: string;
    approvalPolicy: v2.AskForApproval;
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    developerInstructions?: string;
  }): Promise<{
    threadId: string;
    model: string;
    reasoningEffort?: string | null;
    approvalPolicy?: v2.AskForApproval;
  }> {
    const res = await this.request<{
      thread: { id: string };
      model: string;
      reasoningEffort?: string | null;
      approvalPolicy?: v2.AskForApproval;
    }>("thread/resume", {
      threadId: params.threadId,
      model: params.model ?? null,
      cwd: params.cwd,
      approvalPolicy: params.approvalPolicy,
      sandbox: params.sandbox,
      config: params.reasoningEffort
        ? { model_reasoning_effort: params.reasoningEffort }
        : null,
      developerInstructions: params.developerInstructions ?? null,
      excludeTurns: true,
    });
    return {
      threadId: res.thread.id,
      model: res.model,
      ...(res.reasoningEffort !== undefined ? { reasoningEffort: res.reasoningEffort } : {}),
      ...(res.approvalPolicy !== undefined ? { approvalPolicy: res.approvalPolicy } : {}),
    };
  }

  async unsubscribeThread(threadId: string): Promise<void> {
    await this.request("thread/unsubscribe", { threadId }, 10000);
  }

  async startTurn(params: {
    threadId: string;
    input: v2.UserInput[];
    cwd: string;
    model?: string;
    effort?: "low" | "medium" | "high";
    approvalPolicy: v2.AskForApproval;
    sandboxPolicy: v2.SandboxPolicy;
  }): Promise<{ turnId: string }> {
    const res = await this.request<{ turn: { id: string } }>("turn/start", {
      threadId: params.threadId,
      input: params.input,
      cwd: params.cwd,
      model: params.model ?? null,
      effort: params.effort ?? null,
      approvalPolicy: params.approvalPolicy,
      sandboxPolicy: params.sandboxPolicy,
    });
    return { turnId: res.turn.id };
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    await this.request("turn/interrupt", { threadId, turnId }, 10000);
  }

  async reloadMcpServers(): Promise<void> {
    if (!this.initialized) return;
    await this.request("config/mcpServer/reload", undefined, 15000);
  }

  async listMcpServerStatus(
    params: v2.ListMcpServerStatusParams = {},
  ): Promise<v2.ListMcpServerStatusResponse> {
    return this.request<v2.ListMcpServerStatusResponse>("mcpServerStatus/list", params, 15000);
  }

  async listSkills(params: v2.SkillsListParams = {}): Promise<v2.SkillsListResponse> {
    return this.request<v2.SkillsListResponse>("skills/list", params, 15000);
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.ensureStarted();
  }

  private rejectAllPending(err: Error): void {
    for (const [key, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(key);
    }
  }

  private cleanupChild(): void {
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // Ignore.
      }
      this.rl = null;
    }
    if (this.child) {
      try {
        if (this.child.exitCode === null) {
          this.child.kill("SIGTERM");
        }
      } catch {
        // Ignore.
      }
      this.child = null;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.initialized = false;
    this.rejectAllPending(new Error("CodexAppServerClient đã dừng."));

    const activeChild = this.child;
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // Ignore.
      }
      this.rl = null;
    }

    if (activeChild && activeChild.exitCode === null) {
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          try {
            activeChild.kill("SIGKILL");
          } catch {
            // Ignore.
          }
          resolve();
        }, 1500);

        activeChild.once("close", () => {
          clearTimeout(forceTimer);
          resolve();
        });

        try {
          activeChild.kill("SIGTERM");
        } catch {
          clearTimeout(forceTimer);
          resolve();
        }
      });
    }
    this.child = null;
  }
}
