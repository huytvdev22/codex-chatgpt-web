import { createHash } from "node:crypto";
import { AdapterRegistry, type ProviderAdapterFactory } from "../adapters/adapter-registry";
import { readCodexConfiguredModel } from "../codex-integration-document";
import { extractCodexTurnIdentityFromBody } from "../responses/turn-identity";
import { adapterFailureFromMessage, bridgeToResponsesSSE, buildResponseJSON, formatErrorResponse } from "../bridge";
import { AsyncEventQueue } from "../event-queue";
import type { BaseModelProvider } from "../models/base-model-provider";
import { ModelRegistry } from "../models/model-registry";
import type { ModelProviderId } from "../models/types";
import { parseRequest } from "../responses/parser";
import { expandPreviousResponseInput, rememberResponseState } from "../responses/state";
import { namespacedToolName, type AdapterEvent, type CodexParsedRequest } from "../types";
import type { NativeCodexTurnIdentity } from "../controllers/http-turn-counter";
import {
  ThreadProviderBindingStore,
  threadProviderBindingStore,
} from "./thread-provider-binding-store";
import { generateLocalCodexThreadTitle } from "./local-thread-title-generator";
import { isModelTemporarilyUnavailableMessage } from "../lib/errors";

export interface ResponseRequestOptions {
  /** DEV and other in-process harnesses can keep continuation state in their own canonical store. */
  rememberState?: boolean;
  /** Observe the exact production adapter stream when invoking the handler in-process. */
  onAdapterEvent?: (event: AdapterEvent) => void;
  /** Bind the physical HTTP stream to the exact native Codex turn that owns it. */
  onTurnIdentity?: (identity: NativeCodexTurnIdentity) => void;
}

export type ProviderResolutionResult =
  | { ok: true; provider: BaseModelProvider; requestedModel: string }
  | { ok: false; message: string };

export interface ActiveTurnContext {
  providerId: string;
  modelId: string;
  reasoning?: string;
}

const RECENT_PRIMARY_MODEL_TTL_MS = 60_000;
const ACTIVE_TURN_CONTEXT_TTL_MS = 30 * 60_000;
const MAX_ACTIVE_TURN_CONTEXTS = 256;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function extractInputTexts(input: unknown): string[] {
  if (typeof input === "string") return [input];
  if (!Array.isArray(input)) return [];
  const texts: string[] = [];
  for (const item of input) {
    const obj = asRecord(item);
    if (!obj) continue;
    if (typeof obj.content === "string") {
      texts.push(obj.content);
    } else if (Array.isArray(obj.content)) {
      for (const part of obj.content) {
        const partObj = asRecord(part);
        if (partObj && typeof partObj.text === "string") {
          texts.push(partObj.text);
        }
      }
    }
  }
  return texts;
}

/**
 * Nhận diện request nền của Codex tự sinh tiêu đề thread (`tui/src/app/thread_title.rs`)
 * khi model nhỏ nội bộ không có trong catalog và Codex tự fallback về model đầu tiên.
 */
export function isCodexThreadTitleRequest(raw: unknown): boolean {
  const obj = asRecord(raw);
  if (!obj || typeof obj.previous_response_id === "string") return false;

  const textObj = asRecord(obj.text);
  const format = asRecord(textObj?.format);
  if (format?.type !== "json_schema" || format?.name !== "codex_output_schema") {
    return false;
  }

  const schema = asRecord(format.schema);
  const props = asRecord(schema?.properties);
  if (!props || !("title" in props) || !("description" in props)) {
    return false;
  }

  return extractInputTexts(obj.input).some((text) =>
    /provide a short title for a task/i.test(text),
  );
}

/**
 * Tầng nghiệp vụ điều phối các lượt `/v1/responses` và `/v1/responses/compact`:
 * phân giải model qua `ModelRegistry`, khởi tạo `ProviderAdapter` qua `AdapterRegistry`,
 * chạy turn và chuyển đổi sự kiện sang SSE hoặc JSON Responses API.
 */
export class ResponsesService {
  private recentPrimaryModel: { modelId: string; recordedAt: number } | null = null;
  private readonly recentPrimaryModelByThread = new Map<
    string,
    { modelId: string; recordedAt: number }
  >();
  private recentPrimaryContext: (ActiveTurnContext & { recordedAt: number }) | null = null;
  private readonly turnContextsByThread = new Map<string, ActiveTurnContext & { recordedAt: number }>();

  constructor(
    private readonly modelRegistry: ModelRegistry = ModelRegistry.getInstance(),
    private readonly adapterRegistry: AdapterRegistry = AdapterRegistry.getInstance(),
    private readonly readConfiguredModel: () => string | undefined = readCodexConfiguredModel,
    private readonly threadBindingStore: ThreadProviderBindingStore = threadProviderBindingStore,
  ) {}

  private rememberActiveTurnContext(
    threadId: string | undefined,
    context: ActiveTurnContext,
  ): void {
    const entry = { ...context, recordedAt: Date.now() };
    this.recentPrimaryContext = entry;
    if (!threadId || threadId === "default") return;
    this.turnContextsByThread.delete(threadId);
    this.turnContextsByThread.set(threadId, entry);
    while (this.turnContextsByThread.size > MAX_ACTIVE_TURN_CONTEXTS) {
      const oldest = this.turnContextsByThread.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.turnContextsByThread.delete(oldest);
    }
  }

  /**
   * Tra cứu provider/model/reasoning đang hoạt động theo `threadId` hoặc turn chính gần nhất.
   */
  public resolveActiveTurnContext(identity?: {
    threadId?: string;
    turnId?: string;
  }): ActiveTurnContext | undefined {
    const now = Date.now();
    const threadId = identity?.threadId?.trim();
    if (threadId) {
      const byThread = this.turnContextsByThread.get(threadId);
      if (byThread && now - byThread.recordedAt <= ACTIVE_TURN_CONTEXT_TTL_MS) {
        return {
          providerId: byThread.providerId,
          modelId: byThread.modelId,
          ...(byThread.reasoning ? { reasoning: byThread.reasoning } : {}),
        };
      }
    }

    const recent = this.recentPrimaryContext;
    if (recent && now - recent.recordedAt <= ACTIVE_TURN_CONTEXT_TTL_MS) {
      return {
        providerId: recent.providerId,
        modelId: recent.modelId,
        ...(recent.reasoning ? { reasoning: recent.reasoning } : {}),
      };
    }

    return undefined;
  }

  /**
   * Tra cứu context chỉ khớp chính xác theo `threadId` (không fallback sang recentPrimaryContext).
   */
  public resolveThreadTurnContext(threadId?: string): ActiveTurnContext | undefined {
    const cleanId = threadId?.trim();
    if (!cleanId) return undefined;
    const entry = this.turnContextsByThread.get(cleanId);
    if (!entry || Date.now() - entry.recordedAt > ACTIVE_TURN_CONTEXT_TTL_MS) {
      return undefined;
    }
    return {
      providerId: entry.providerId,
      modelId: entry.modelId,
      ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
    };
  }

  /**
   * Tìm `BaseModelProvider` sở hữu `requestedModel` và kiểm tra trạng thái ON/OFF trong `ModelRegistry`.
   */
  public resolveProvider(requestedModel: unknown): ProviderResolutionResult {
    const access = this.modelRegistry.resolveProviderAccess(requestedModel);
    if (!access.ok) return access;
    return {
      ok: true,
      provider: access.provider,
      requestedModel: access.requestedModel,
    };
  }

  /**
   * Trích xuất và gắn `NativeCodexTurnIdentity` (nếu payload có đủ `threadId` và `turnId`).
   */
  public bindTurnIdentity(raw: unknown, options: ResponseRequestOptions): void {
    const identity = extractCodexTurnIdentityFromBody(raw);
    if (identity.threadId && identity.turnId) {
      options.onTurnIdentity?.({ threadId: identity.threadId, turnId: identity.turnId });
    }
  }

  /**
   * Chuẩn hóa payload & headers cho yêu cầu `/v1/responses/compact` trước khi chuyển tiếp vào luồng responses.
   */
  public prepareCompactionRequest(
    req: Request,
    raw: Record<string, unknown>,
  ): { request: Request; payload: Record<string, unknown> } {
    let payload = raw;
    const headerTurnMetadata = req.headers.get("x-codex-turn-metadata");
    if (headerTurnMetadata) {
      const existingMetadata = raw.client_metadata;
      const clientMetadata = existingMetadata && typeof existingMetadata === "object" && !Array.isArray(existingMetadata)
        ? existingMetadata as Record<string, unknown>
        : {};
      payload = {
        ...raw,
        client_metadata: {
          ...clientMetadata,
          // `/responses/compact` carries native turn authority in this canonical Codex header,
          // unlike ordinary `/responses` payloads where the same value also appears in the body.
          "x-codex-turn-metadata": headerTurnMetadata,
        },
      };
    }

    const input = Array.isArray(payload.input) ? payload.input : [];
    const headers = new Headers(req.headers);
    headers.set("content-type", "application/json");
    headers.set("x-codex-compact-v1", "1");
    const compactionPayload: Record<string, unknown> = {
      ...payload,
      stream: false,
      input: [...input, { type: "compaction_trigger" }],
    };

    const request = new Request("http://127.0.0.1/v1/responses", {
      method: "POST",
      headers,
      body: JSON.stringify(compactionPayload),
      signal: req.signal,
    });

    return { request, payload: compactionPayload };
  }

  /**
   * Thực thi một lượt Responses API hoàn chỉnh cho bất kỳ `ProviderAdapter` nào.
   */
  public async executeTurn(params: {
    req: Request;
    raw: unknown;
    requestedModel: string;
    providerId: string;
    options?: ResponseRequestOptions;
    adapterFactory?: ProviderAdapterFactory;
  }): Promise<Response> {
    const {
      req,
      raw,
      requestedModel,
      providerId,
      options = {},
      adapterFactory,
    } = params;

    const effectiveTarget = this.resolveEffectiveTurnTarget(
      raw,
      requestedModel,
      providerId,
      req.headers,
    );
    const effectiveModel = effectiveTarget.modelId;
    const effectiveProviderId = effectiveTarget.providerId;

    const requestedPreviousResponseId = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as { previous_response_id?: unknown }).previous_response_id
      : undefined;
    const rawObj = (raw && typeof raw === "object" && !Array.isArray(raw))
      ? (raw as Record<string, unknown>)
      : {};
    const requestId = typeof rawObj.id === "string"
      ? rawObj.id
      : `req_${createHash("sha256").update(JSON.stringify(raw)).digest("hex").slice(0, 12)}`;

    const expandedRaw = expandPreviousResponseInput(raw);
    if (typeof requestedPreviousResponseId === "string" && expandedRaw === raw) {
      return formatErrorResponse(
        409,
        "invalid_request_error",
        `Local continuation state for previous_response_id is unavailable; refusing to run provider '${effectiveProviderId}' with partial Codex context. Compact the Codex task or start a new task before retrying.`,
      );
    }

    const expanded =
      effectiveModel !== requestedModel &&
      expandedRaw &&
      typeof expandedRaw === "object" &&
      !Array.isArray(expandedRaw)
        ? { ...(expandedRaw as Record<string, unknown>), model: effectiveModel }
        : expandedRaw;

    let parsed: CodexParsedRequest;
    try {
      parsed = parseRequest(expanded);
      this.bindTurnIdentity(expanded, options);
    } catch (error) {
      return formatErrorResponse(
        400,
        "invalid_request_error",
        error instanceof Error ? error.message : String(error),
      );
    }

    const identity = extractCodexTurnIdentityFromBody(expanded);
    const headerConversationKey = req.headers.get("x-codex-conversation-key")?.trim();
    const persistentThreadId =
      identity.threadId && identity.threadId !== "default"
        ? identity.threadId
        : headerConversationKey && headerConversationKey !== "default"
          ? headerConversationKey
          : undefined;
    const conversationId = identity.threadId || (headerConversationKey || "default");
    const isTitleRequest = isCodexThreadTitleRequest(raw);

    if (!isTitleRequest && persistentThreadId) {
      const existingBinding = this.threadBindingStore.get(persistentThreadId);
      if (existingBinding && existingBinding.providerId !== effectiveProviderId) {
        const sameProviderModels = this.modelRegistry
          .listEnabledRoutes(existingBinding.providerId as ModelProviderId)
          .map(route => route.slug);
        const allowedListText = sameProviderModels.length > 0
          ? `các model hợp lệ cùng provider: ${sameProviderModels.join(", ")}`
          : `vui lòng chọn lại model thuộc provider '${existingBinding.providerId}'`;
        console.warn(
          `[responses-service] Blocked cross-provider switch on threadId=${persistentThreadId}: locked=${existingBinding.providerId} (${existingBinding.modelId}) requested=${effectiveProviderId} (${effectiveModel})`,
        );
        return formatErrorResponse(
          400,
          "invalid_request_error",
          `Không thể đổi sang provider '${effectiveProviderId}' (${effectiveModel}) trong cuộc trò chuyện hiện tại vì thread này đang gắn với provider '${existingBinding.providerId}' (model '${existingBinding.modelId}'). Hãy chọn lại model cùng provider '${existingBinding.providerId}' (${allowedListText}) để tiếp tục trên cùng link chat web, hoặc mở một cuộc trò chuyện Codex mới nếu muốn dùng '${effectiveModel}'.`,
        );
      }
      if (
        existingBinding &&
        existingBinding.providerId === effectiveProviderId &&
        existingBinding.modelId !== effectiveModel
      ) {
        console.log(
          `[responses-service] Same-provider model switch on threadId=${persistentThreadId} (provider=${effectiveProviderId}): ${existingBinding.modelId} -> ${effectiveModel}`,
        );
      }
    }

    if (!isTitleRequest) {
      this.rememberActiveTurnContext(identity.threadId, {
        providerId: effectiveProviderId,
        modelId: effectiveModel,
        ...(parsed.options.reasoning ? { reasoning: parsed.options.reasoning } : {}),
      });
    }
    const turnTag = `[${effectiveProviderId}-turn]`;
    const streamTag = `[${effectiveProviderId}-stream]`;
    const useLocalThreadTitle =
      isTitleRequest && process.env.CODEX_WEB_GPT_REMOTE_THREAD_TITLE !== "1";

    console.log(`${turnTag} [start] requestId=${requestId} conversationId=${conversationId} turnId=${identity.turnId ?? "none"} model=${effectiveModel}`);

    const queue = new AsyncEventQueue<AdapterEvent>();
    const abort = new AbortController();
    if (req.signal.aborted) abort.abort();
    else req.signal.addEventListener("abort", () => abort.abort(), { once: true });

    let run: () => Promise<void>;
    if (useLocalThreadTitle) {
      const localTitle = generateLocalCodexThreadTitle(raw);
      const titleJson = JSON.stringify(localTitle);
      console.log(
        `[responses-service] Synthesized local Codex thread-title (no web tab): title=${JSON.stringify(localTitle.title)}`,
      );
      run = async () => {
        try {
          const deltaEvent: AdapterEvent = { type: "text_delta", text: titleJson };
          options.onAdapterEvent?.(deltaEvent);
          queue.push(deltaEvent);
          const doneEvent: AdapterEvent = { type: "done" };
          options.onAdapterEvent?.(doneEvent);
          queue.push(doneEvent);
        } finally {
          queue.close();
        }
      };
    } else {
      const adapter = adapterFactory
        ? adapterFactory()
        : this.adapterRegistry.createAdapter(effectiveProviderId);
      run = async () => {
        console.log(`${turnTag} [busy] requestId=${requestId} conversationId=${conversationId} queueSize=${queue.size()}`);
        try {
          await adapter.runTurn(parsed, { headers: req.headers, abortSignal: abort.signal }, event => {
            options.onAdapterEvent?.(event);
            queue.push(event);
          });
          console.log(`${turnTag} [completed] requestId=${requestId} conversationId=${conversationId} queueSize=${queue.size()}`);
        } catch (error) {
          const rawMsg = error instanceof Error ? error.message : String(error);
          console.error(`${turnTag} [error] requestId=${requestId} conversationId=${conversationId} error=${rawMsg}`);
          const classified = adapterFailureFromMessage(rawMsg);
          const event: AdapterEvent = {
            type: "error",
            message: rawMsg,
            ...(classified.error.code === "insufficient_quota" ||
            isModelTemporarilyUnavailableMessage(rawMsg)
              ? { retryable: false }
              : {}),
          };
          options.onAdapterEvent?.(event);
          queue.push(event);
        } finally {
          queue.close();
          console.log(`${turnTag} [idle] requestId=${requestId} conversationId=${conversationId} queueSize=${queue.size()} closed=true`);
        }
      };
    }

    const maps = this.buildToolBridgeMaps(parsed);
    const rememberCompletedResponse = (response: Record<string, unknown>): void => {
      if (response.status === "completed" && !isTitleRequest && persistentThreadId) {
        this.threadBindingStore.bind(persistentThreadId, {
          providerId: effectiveProviderId,
          modelId: effectiveModel,
          ...(parsed.options.reasoning ? { reasoning: parsed.options.reasoning } : {}),
        });
      }
      if (options.rememberState !== false) {
        rememberResponseState(parsed._rawBody, response, { force: true });
      }
    };

    const isV1UnaryCompact = req.headers.get("x-codex-compact-v1") === "1";
    const emitV2CompactionItem =
      parsed._compactionRequest === true &&
      parsed._compactionResponseFormat !== "message" &&
      !isV1UnaryCompact;

    if (parsed.stream) {
      console.log(`${streamTag} [open] requestId=${requestId} conversationId=${conversationId}`);
      void run();
      const stream = bridgeToResponsesSSE(
        queue,
        requestedModel,
        maps.toolNsMap,
        maps.freeformToolNames,
        maps.toolSearchToolNames,
        () => {
          console.log(`${streamTag} [abort] requestId=${requestId} conversationId=${conversationId}`);
          abort.abort();
        },
        2_000,
        {
          hideThinkingSummary: parsed.options.hideThinkingSummary,
          compaction: emitV2CompactionItem,
          onCompletedResponse: rememberCompletedResponse,
          onTerminal: status => {
            console.log(`${streamTag} [terminal] requestId=${requestId} conversationId=${conversationId} status=${status}`);
          },
        },
      );
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    await run();
    const events = await queue.collect();
    const json = buildResponseJSON(events, requestedModel, {
      hideThinkingSummary: parsed.options.hideThinkingSummary,
      compaction: emitV2CompactionItem,
      toolNsMap: maps.toolNsMap,
      freeformToolNames: maps.freeformToolNames,
      toolSearchToolNames: maps.toolSearchToolNames,
    });
    rememberCompletedResponse(json);
    return Response.json(json);
  }

  private buildToolBridgeMaps(parsed: CodexParsedRequest): {
    toolNsMap: Map<string, { namespace: string; name: string }>;
    freeformToolNames: Set<string>;
    toolSearchToolNames: Set<string>;
  } {
    const toolNsMap = new Map<string, { namespace: string; name: string }>();
    const freeformToolNames = new Set<string>();
    const toolSearchToolNames = new Set<string>();
    for (const tool of parsed.context.tools ?? []) {
      if (tool.namespace) {
        toolNsMap.set(namespacedToolName(tool.namespace, tool.name), {
          namespace: tool.namespace,
          name: tool.name,
        });
      }
      if (tool.freeform) freeformToolNames.add(tool.name);
      if (tool.toolSearch) toolSearchToolNames.add(tool.name);
    }
    return { toolNsMap, freeformToolNames, toolSearchToolNames };
  }

  private resolveRequestThreadKey(raw: unknown, headers?: Headers): string | undefined {
    const bodyThreadId = extractCodexTurnIdentityFromBody(raw).threadId?.trim();
    if (bodyThreadId && bodyThreadId !== "default") return bodyThreadId;
    const headerConvKey = headers?.get("x-codex-conversation-key")?.trim();
    if (headerConvKey && headerConvKey !== "default") return headerConvKey;
    const headerThreadId = headers?.get("x-codex-thread-id")?.trim();
    if (headerThreadId && headerThreadId !== "default") return headerThreadId;
    return undefined;
  }

  private rememberPrimaryModelForThread(threadKey: string | undefined, modelId: string): void {
    const recordedAt = Date.now();
    this.recentPrimaryModel = { modelId, recordedAt };
    if (!threadKey) return;
    this.recentPrimaryModelByThread.delete(threadKey);
    this.recentPrimaryModelByThread.set(threadKey, { modelId, recordedAt });
    while (this.recentPrimaryModelByThread.size > MAX_ACTIVE_TURN_CONTEXTS) {
      const oldest = this.recentPrimaryModelByThread.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.recentPrimaryModelByThread.delete(oldest);
    }
  }

  /**
   * Khi Codex gửi request nền sinh tiêu đề (`codex_output_schema`) bằng model fallback đầu tiên
   * của catalog (`m365-copilot/gpt-5.6`) thay vì model người dùng đang chọn, tự định tuyến
   * về model của thread tương ứng, turn chính gần nhất, hoặc model cấu hình trong `~/.codex/config.toml`.
   */
  private resolveEffectiveTurnTarget(
    raw: unknown,
    requestedModel: string,
    providerId: string,
    headers?: Headers,
  ): { modelId: string; providerId: string } {
    const threadKey = this.resolveRequestThreadKey(raw, headers);
    if (!isCodexThreadTitleRequest(raw)) {
      this.rememberPrimaryModelForThread(threadKey, requestedModel);
      return { modelId: requestedModel, providerId };
    }

    const catalogDefaultModel = this.modelRegistry.listEnabledRoutes()[0]?.slug;
    if (!catalogDefaultModel || requestedModel !== catalogDefaultModel) {
      return { modelId: requestedModel, providerId };
    }

    const byThread = threadKey ? this.recentPrimaryModelByThread.get(threadKey) : undefined;
    const recent = this.recentPrimaryModel;
    const preferredModel =
      byThread && Date.now() - byThread.recordedAt <= RECENT_PRIMARY_MODEL_TTL_MS
        ? byThread.modelId
        : recent && Date.now() - recent.recordedAt <= RECENT_PRIMARY_MODEL_TTL_MS
          ? recent.modelId
          : this.readConfiguredModel();

    if (!preferredModel || preferredModel === requestedModel) {
      return { modelId: requestedModel, providerId };
    }

    const preferredStatus = this.modelRegistry.getModelStatus(preferredModel);
    if (preferredStatus.status !== "enabled" || !preferredStatus.providerId) {
      return { modelId: requestedModel, providerId };
    }
    const targetProvider = this.modelRegistry.getProvider(preferredStatus.providerId);
    if (!targetProvider) {
      return { modelId: requestedModel, providerId };
    }

    console.log(
      `[responses-service] Rerouted Codex thread-title request from '${requestedModel}' to '${preferredModel}' (provider=${targetProvider.id})`,
    );
    return { modelId: preferredModel, providerId: targetProvider.id };
  }
}
