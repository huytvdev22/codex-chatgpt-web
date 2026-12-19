import type { Page } from "playwright-core";
import {
  hasActualPriorAssistantReply,
  resolveRequestedProfileId,
  type IncomingMeta,
  type ManagedTurnRequest,
  type ManagedTurnResult,
  type RawTurnRequest,
  type RawTurnResult,
  type UsageLimitCheckRequest,
} from "../base";
import type { AdapterEvent, CodexParsedRequest } from "../../types";
import {
  ProfileFailoverCoordinator,
  type ProviderLimitCheckResult,
} from "../../limits";
import type { DiscoveredModelEntry } from "../../models/types";
import {
  adapterFailureFromMessage,
  isModelTemporarilyUnavailableMessage,
} from "../../lib/errors";
import {
  personalizationPromptBuilder,
  personalizationStore,
} from "../../personalization";
import {
  skillPromptBuilder,
  skillsStore,
} from "../../skills";
import {
  computeAccurateTurnUsage,
  UsageFooterFormatter,
  usageHistoryStore,
  usageSettingsStore,
  type ProviderReportedTokens,
} from "../../usage";
import {
  BrowserComposerBusyError,
  BrowserIdleTimeoutError,
} from "./browser/base-browser-worker";
import { buildWebConversationKey } from "./conversation/conversation-key";
import type { NormalizedImageAttachment } from "./normalization/canonical-types";
import { compileWebPrompt } from "./compile-prompt";
import { CodexPayloadNormalizer, CodexRawPayload } from "./normalization";
import {
  buildFormatRetryPrompt,
  buildRepeatedFailedToolRecoveryPrompt,
  isApplyPatchVerificationError,
  isImplementingPlanRequest,
  isStructuredJsonOutputTurn,
  isToolResultError,
  mcpToolCatalogRenderer,
  SHORT_OUTPUT_FORMAT_ANCHOR,
} from "./prompt";
import {
  hasStandaloneProposedPlanTag,
  parseStrictWebResponse,
  stripStandaloneProposedPlanTags,
  type StrictWebResponseResult,
  type StrictWebToolCall,
} from "./protocol/strict-response-parser";
import {
  ResponseParseDiagnostics,
  responseParseDiagnostics,
} from "./diagnostics";
import { validateWebProtocolResponse } from "./protocol/validate-response";
import { runWebProtocolRetry } from "./protocol/retry-response";
import { emitWebProtocolResponse } from "./protocol/emit-response";
import {
  conversationGuard,
  isAssistantFinalAnswer,
  TurnTraceRecorder,
  webPromptSessionStore,
  WebPromptSessionStore,
  WebTurnLoopGuard,
} from "./execution";
import { createHash } from "node:crypto";
import {
  INTERNAL_TOOL_DESCRIBE_NAME,
  internalBridgeToolHandler,
  WebToolRegistry,
} from "./tools";
import {
  activeWebTurnRegistry,
  resolveWebThreadId,
  resolveWebTurnTraceId,
} from "./turn-identity";
import type { LocalBrowserRuntime } from "./local-browser-runtime";
import { resolveLauncherDescriptorPath } from "./launcher-runtime";
import { requestLauncherExternalSessionRefresh } from "../../launcher-browser-host";
import type {
  WebAttachmentAttemptKind,
  WebProviderDefinition,
  WebTurnFinalStatus,
} from "./definition";
import {
  acquireWebTurnSurface,
  releaseWebTurnSurface,
  type AcquiredWebTurnSurface,
  type WebRuntimeLifecycleOps,
} from "./runtime-lifecycle";

const MAX_TOOL_DESCRIBE_ROUNDS = 2;
const MAX_INTERNAL_BRIDGE_ROUNDS = 4;
const DEFAULT_CANNED_REFUSAL_RELOAD_DELAY_MS: readonly [number, number] = [1_500, 2_500];
const inFlightDiscoveries = new Set<string>();
const inFlightLimitChecks = new Set<string>();

function waitAbortableDelay(
  ms: number,
  signal?: AbortSignal,
  abortMessage = "Turn aborted",
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException(abortMessage, "AbortError"));
  }
  const duration = Math.max(0, Math.round(ms));
  if (duration <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    let onAbort: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (onAbort && signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, duration);

    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException(abortMessage, "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Lỗi đánh dấu provider đang bận chạy turn hoặc đang refresh danh mục model.
 */
export class ProviderBusyError extends Error {
  public readonly statusCode = 409;

  constructor(
    public readonly providerId: string,
    message = `Provider '${providerId}' is currently busy. Wait for the active turn to finish before refreshing models.`,
  ) {
    super(message);
    this.name = "ProviderBusyError";
  }
}

function extractRequestedToolNames(calls: StrictWebToolCall[]): string[] {
  const names: string[] = [];
  for (const call of calls) {
    const rawArgs = call.arguments;
    let obj: Record<string, unknown> = {};
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      obj = rawArgs as Record<string, unknown>;
    } else if (typeof rawArgs === "string") {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        // Bỏ qua JSON không hợp lệ
      }
    }

    const wantsFullCatalog =
      obj.full === 1 ||
      obj.full === true ||
      obj.all === 1 ||
      obj.all === true;
    if (wantsFullCatalog && !names.includes("*")) {
      names.push("*");
    }

    const candidates = Array.isArray(obj.names)
      ? obj.names
      : Array.isArray(obj.tools)
        ? obj.tools
        : typeof obj.name === "string"
          ? [obj.name]
          : typeof obj.tool === "string"
            ? [obj.tool]
            : typeof obj.names === "string"
              ? obj.names.split(",")
              : [];

    for (const item of candidates) {
      const cleaned = String(item || "").trim();
      if (cleaned && !names.includes(cleaned)) {
        names.push(cleaned);
      }
    }
  }
  return names;
}

export interface EphemeralTaskTraceOptions<T = unknown> {
  endpoint: string;
  operation: string;
  modelId: string;
  threadId?: string;
  conversationId?: string;
  promptText: string;
  rawRequest?: unknown;
  summarizeResult?: (result: T) => {
    preview: string;
    conversationId?: string;
    outcomeMeta?: Record<string, unknown>;
  };
}

/**
 * WebTurnEngine: Orchestrator duy nhất điều phối toàn bộ vòng đời một lượt tương tác (turn)
 * cho tất cả các Web Provider theo cấu hình WebProviderDefinition.
 */
export class WebTurnEngine {
  private readonly loopGuard = new WebTurnLoopGuard();
  private readonly traceRecorder: TurnTraceRecorder;
  private readonly sessionStore: WebPromptSessionStore;
  private readonly failoverCoordinator: ProfileFailoverCoordinator;
  private readonly diagnostics: ResponseParseDiagnostics;

  constructor(
    private readonly definition: WebProviderDefinition,
    private readonly localBrowser?: LocalBrowserRuntime,
    private readonly lifecycleOps?: Partial<WebRuntimeLifecycleOps>,
    traceRecorder?: TurnTraceRecorder,
    sessionStore?: WebPromptSessionStore,
    failoverCoordinator?: ProfileFailoverCoordinator,
    diagnostics?: ResponseParseDiagnostics,
  ) {
    this.traceRecorder = traceRecorder ?? new TurnTraceRecorder();
    this.sessionStore = sessionStore ?? webPromptSessionStore;
    this.failoverCoordinator =
      failoverCoordinator ?? ProfileFailoverCoordinator.getInstance();
    this.diagnostics = diagnostics ?? responseParseDiagnostics;
  }

  public isLoadBalanceEnabled(): boolean {
    return this.failoverCoordinator.isLoadBalanceEnabled(this.definition.id);
  }

  private tryHandleFailoverError(params: {
    error: unknown;
    aborted: boolean;
    modelId: string;
    profileId?: string;
    threadId?: string;
    pinnedByCaller: boolean;
    attemptedProfileIds: ReadonlySet<string>;
    hasEmittedOutput: boolean;
    descriptorPath?: string;
    allowFailover?: boolean;
    traceId: string;
    traceFilePath?: string;
    conversationId?: string;
    attempt?: number;
  }): {
    isAuthFailure: boolean;
    retryNextProfileId?: string;
    reason?: "quota" | "auth";
  } {
    if (params.aborted) {
      return { isAuthFailure: false };
    }
    const rawMsg =
      params.error instanceof Error ? params.error.message : String(params.error);
    const classified = adapterFailureFromMessage(rawMsg);
    if (classified.error.code === "insufficient_quota") {
      if (params.allowFailover === false) {
        return { isAuthFailure: false };
      }
      const failover = this.failoverCoordinator.handleQuotaFailure({
        providerId: this.definition.id,
        modelId: params.modelId,
        profileId: params.profileId,
        threadId: params.threadId,
        errorMessage: rawMsg,
        pinnedByCaller: params.pinnedByCaller,
        attemptedProfileIds: params.attemptedProfileIds,
        hasEmittedOutput: params.hasEmittedOutput,
        descriptorPath: params.descriptorPath,
      });
      if (failover.shouldFailover && failover.nextProfileId) {
        this.diagnostics.recordRuntimeEvent({
          providerId: this.definition.id,
          ...(params.profileId?.trim() ? { profileId: params.profileId.trim() } : {}),
          category: "quota",
          severity: "warn",
          errorCode: "QUOTA_PROFILE_FAILOVER",
          errorMessage: `Profile '${params.profileId || "default"}' hết hạn mức model '${params.modelId}'; tự động chuyển sang profile '${failover.nextProfileId}'.`,
          traceId: params.traceId,
          traceFilePath: params.traceFilePath,
          conversationId: params.conversationId,
          ...(params.attempt !== undefined ? { attempt: params.attempt } : {}),
          source: "web",
        });
        return {
          isAuthFailure: false,
          retryNextProfileId: failover.nextProfileId,
          reason: "quota",
        };
      }
      return { isAuthFailure: false };
    }

    if (classified.error.type === "authentication_error") {
      const failover = this.failoverCoordinator.handleAuthFailure({
        providerId: this.definition.id,
        modelId: params.modelId,
        profileId: params.profileId,
        threadId: params.threadId,
        errorMessage: rawMsg,
        pinnedByCaller: params.pinnedByCaller || params.allowFailover === false,
        attemptedProfileIds: params.attemptedProfileIds,
        hasEmittedOutput: params.hasEmittedOutput,
        descriptorPath: params.descriptorPath,
      });
      if (
        params.allowFailover !== false &&
        failover.shouldFailover &&
        failover.nextProfileId
      ) {
        this.diagnostics.recordRuntimeEvent({
          providerId: this.definition.id,
          ...(params.profileId?.trim() ? { profileId: params.profileId.trim() } : {}),
          category: "browser",
          severity: "warn",
          errorCode: "AUTH_PROFILE_FAILOVER",
          errorMessage: `Profile '${params.profileId || "default"}' hết phiên đăng nhập; tự động chuyển sang profile '${failover.nextProfileId}'.`,
          traceId: params.traceId,
          traceFilePath: params.traceFilePath,
          conversationId: params.conversationId,
          ...(params.attempt !== undefined ? { attempt: params.attempt } : {}),
          source: "web",
        });
        return {
          isAuthFailure: true,
          retryNextProfileId: failover.nextProfileId,
          reason: "auth",
        };
      }
      return { isAuthFailure: true };
    }

    return { isAuthFailure: false };
  }

  private async trySilentRefreshOnAuthError(params: {
    error: unknown;
    aborted: boolean;
    hasEmittedOutput: boolean;
    profileId?: string;
    descriptorPath?: string;
    refreshedProfileIds: Set<string>;
    signal?: AbortSignal;
    traceId: string;
    traceFilePath?: string;
    conversationId?: string;
    attempt?: number;
  }): Promise<boolean> {
    if (
      params.aborted ||
      params.hasEmittedOutput ||
      !params.descriptorPath ||
      (this.definition.policies?.manageLauncherLeaseInEngine === false &&
        !this.lifecycleOps?.refreshExternalSession)
    ) {
      return false;
    }
    if (this.definition.id !== "ai-studio" && this.definition.id !== "gemini") {
      return false;
    }
    const rawMsg =
      params.error instanceof Error ? params.error.message : String(params.error);
    const classified = adapterFailureFromMessage(rawMsg);
    if (classified.error.type !== "authentication_error") {
      return false;
    }
    const profileKey = params.profileId?.trim().toLowerCase() || "default";
    if (params.refreshedProfileIds.has(profileKey)) {
      return false;
    }
    params.refreshedProfileIds.add(profileKey);

    const refreshFn =
      this.lifecycleOps?.refreshExternalSession ??
      ((opts: {
        descriptorPath: string;
        provider: string;
        profileId?: string;
        signal?: AbortSignal;
      }) =>
        requestLauncherExternalSessionRefresh(opts.descriptorPath, {
          provider: opts.provider,
          profileId: opts.profileId,
          signal: opts.signal,
        }));

    try {
      const result = await refreshFn({
        descriptorPath: params.descriptorPath,
        provider: this.definition.id,
        profileId: profileKey,
        signal: params.signal,
      });
      if (result?.refreshed === true) {
        console.info(
          `[${this.definition.logPrefix}] Đã làm mới ngầm phiên Chrome cho profile '${profileKey}'; thử lại lượt hiện tại.`,
        );
        this.diagnostics.recordRuntimeEvent({
          providerId: this.definition.id,
          profileId: profileKey,
          category: "browser",
          severity: "info",
          errorCode: "AUTH_SILENT_REFRESH_RECOVERED",
          errorMessage: `Đã tự động làm mới ngầm phiên đăng nhập Chrome cho profile '${profileKey}' và thử lại lượt chạy.`,
          traceId: params.traceId,
          traceFilePath: params.traceFilePath,
          conversationId: params.conversationId,
          ...(params.attempt !== undefined ? { attempt: params.attempt } : {}),
          source: "web",
        });
        return true;
      }
    } catch (refreshError) {
      if (params.signal?.aborted) {
        throw refreshError;
      }
    }
    return false;
  }

  async runTurn(
    parsed: CodexParsedRequest,
    incoming: IncomingMeta,
    emit: (event: AdapterEvent) => void,
  ): Promise<void> {
    if (incoming.abortSignal?.aborted) {
      throw new DOMException(
        this.definition.abortMessage ||
          `${this.definition.assistantName} turn aborted before start`,
        "AbortError",
      );
    }

    const turnTraceId = resolveWebTurnTraceId({
      headers: incoming.headers,
      ...this.definition.policies?.traceIdOptions,
    });

    const threadId = this.definition.conversation.resolveThreadId
      ? this.definition.conversation.resolveThreadId(parsed, incoming)
      : resolveWebThreadId(parsed._rawBody, parsed, incoming.headers);

    const conversationKey =
      this.definition.conversation.resolveConversationKey({
        parsed,
        incoming,
        threadId,
        turnTraceId,
      });

    const hasPriorAssistantReply = hasActualPriorAssistantReply(
      parsed.context.messages,
    );

    if (this.definition.policies?.enableEarlyExitOnFinalAnswer) {
      const allMsgs = parsed.context.messages || [];
      const lastMsg = allMsgs[allMsgs.length - 1];
      if (isAssistantFinalAnswer(lastMsg)) {
        console.log(
          `[${this.definition.logPrefix}] Cuộc hội thoại đã kết thúc bằng phản hồi của trợ lý và không có pending tool call hoặc input mới. Hoàn tất lượt.`,
        );
        if (conversationKey) {
          conversationGuard.delete(conversationKey);
        }
        emit({
          type: "done",
          stopReason: "stop",
          endTurn: true,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        });
        return;
      }
    }

    const turnRegistration = activeWebTurnRegistry.register(
      turnTraceId,
      incoming.abortSignal,
      this.definition.id,
    );
    const turnIncoming: IncomingMeta = {
      ...incoming,
      abortSignal: turnRegistration.signal,
    };

    try {
      const resolvedDescriptorPath =
        (this.lifecycleOps?.resolveDescriptorPath ?? resolveLauncherDescriptorPath)(
          this.definition.browser.descriptorPath,
          this.definition.browser.descriptorSubdirs,
        ) ?? undefined;
      const initialProfile = this.failoverCoordinator.resolveInitialProfile({
        providerId: this.definition.id,
        modelId: parsed.modelId,
        threadId,
        explicitProfileId: resolveRequestedProfileId(incoming.headers),
        descriptorPath: resolvedDescriptorPath,
        allowLoadBalance: !hasPriorAssistantReply,
      });
      let currentProfileId = initialProfile.profileId;
      let forceNewConversation = initialProfile.switchedFromStickyOrActive;
      const attemptedProfileIds = new Set<string>();
      const refreshedProfileIds = new Set<string>();
      let idleTimeoutRecoveryCount = 0;
      let forceReloadAfterRecovery = false;
      if (currentProfileId) {
        attemptedProfileIds.add(currentProfileId);
      }

      for (let failoverAttempt = 0; ; failoverAttempt += 1) {
        const releaseInFlight = this.failoverCoordinator.acquireInFlight(
          this.definition.id,
          currentProfileId,
          parsed.modelId,
        );
        turnRegistration.setProfileId(currentProfileId);
        try {
        const initialUrl = this.definition.browser.resolveInitialUrl?.({
          modelId: parsed.modelId,
        });
        const acquireStartedAt = new Date();
        let acquired: AcquiredWebTurnSurface;
        try {
          acquired = await acquireWebTurnSurface({
            definition: this.definition,
            localBrowser: this.localBrowser,
            turnTraceId,
            conversationKey,
            conversationIntent: hasPriorAssistantReply
              ? "resume"
              : !forceNewConversation && failoverAttempt === 0 ? "new" : "unknown",
            ...(initialUrl ? { initialUrl } : {}),
            ...(currentProfileId ? { profileId: currentProfileId } : {}),
            abortSignal: turnRegistration.signal,
            ops: this.lifecycleOps,
          });
        } catch (acquireErr) {
          if (this.traceRecorder.isEnabled()) {
            this.traceRecorder.recordEarlyTermination({
              providerId: this.definition.id,
              ...(currentProfileId ? { profileId: currentProfileId } : {}),
              assistantName: this.definition.assistantName,
              modelId: parsed.modelId,
              threadId,
              turnTraceId,
              conversationKey,
              isNewConversation: !hasPriorAssistantReply || forceNewConversation,
              usedCustomCompilePrompt: Boolean(this.definition.compilePrompt),
              parsed,
              status: turnRegistration.signal.aborted ? "aborted" : "failed",
              capturedAt: acquireStartedAt,
              error: acquireErr,
            });
          }
          throw acquireErr;
        }

        const baseStateResolution = this.definition.conversation.resolveState
          ? this.definition.conversation.resolveState({
              parsed,
              incoming: turnIncoming,
              threadId,
              conversationKey,
              leaseConversationId: acquired.leaseConversationId,
              launcherReused: acquired.launcherReused,
              hasPriorAssistantReply,
            })
          : {
              existingConversationId: acquired.leaseConversationId,
              isNewConversation: !hasPriorAssistantReply,
            };

        const existingConversationId = forceNewConversation
          ? undefined
          : baseStateResolution.existingConversationId;
        const isNewConversation = forceNewConversation
          ? true
          : baseStateResolution.isNewConversation;
        let activeConversationId = existingConversationId;
        let hasEmittedOutput = false;
        const trackedEmit = (event: AdapterEvent): void => {
          if (
            event.type === "text_delta" ||
            event.type === "thinking_delta" ||
            event.type === "reasoning_raw_delta" ||
            event.type === "tool_call_start" ||
            event.type === "tool_call_delta" ||
            event.type === "tool_call_end" ||
            event.type === "done" ||
            event.type === "incomplete"
          ) {
            hasEmittedOutput = true;
          }
          emit(event);
        };

      const rawPayload = CodexRawPayload.from(parsed._rawBody || parsed);
      const normalized = CodexPayloadNormalizer.normalize(rawPayload, {
        maxImages: this.definition.attachments?.maxInputImages,
        parsed,
      });
      const hasToolResults = normalized.trailingToolResults.length > 0;
      const structuredOutputFormat = isStructuredJsonOutputTurn(parsed, hasToolResults)
        ? parsed.options.outputFormat
        : undefined;
      const retainTurn = this.definition.conversation.resolveEndTurnBinding
        ? (this.definition.conversation.resolveEndTurnBinding({
            finalStatus: "completed",
            activeConversationId,
            conversationKey,
            parsed,
            hasPriorAssistantReply,
            hasToolResults,
          }).retain ?? true)
        : true;

      const sessionKey = conversationKey || threadId;
      const useCompiledPrompt = !structuredOutputFormat && !this.definition.compilePrompt;
      const personalizationSnapshot = useCompiledPrompt
        ? personalizationStore.getSnapshot()
        : undefined;
      const skillsSnapshot = useCompiledPrompt
        ? skillsStore.getSnapshot()
        : undefined;
      if (normalized.availableSkills && normalized.availableSkills.length > 0) {
        skillsStore.recordDiscoveredSkills(normalized.availableSkills);
      }
      const directorySkills =
        useCompiledPrompt && skillsSnapshot
          ? skillsStore.getDirectorySkills(skillsSnapshot.settings)
          : [];
      const mergedSkills =
        useCompiledPrompt && skillsSnapshot
          ? skillPromptBuilder.mergeSkills(normalized.availableSkills, directorySkills)
          : [];
      const filteredHostSkills =
        useCompiledPrompt && skillsSnapshot
          ? skillPromptBuilder.filterHostSkills(mergedSkills, skillsSnapshot.settings)
          : [];
      const resolvedSelectedSkills =
        useCompiledPrompt && skillsSnapshot
          ? skillPromptBuilder.resolveExplicitSkillMentions(
              normalized.latestUserInstruction,
              mergedSkills,
              normalized.selectedSkills,
              skillsSnapshot.settings,
            )
          : [];
      const availableSkillsDigest =
        useCompiledPrompt && skillsSnapshot
          ? skillPromptBuilder.computeAvailableSkillsDigest(
              filteredHostSkills,
              skillsSnapshot.settings,
            )
          : undefined;
      const selectedSkillsDigest =
        useCompiledPrompt && skillsSnapshot
          ? skillPromptBuilder.computeSelectedSkillsDigest(
              resolvedSelectedSkills,
              skillsSnapshot.settings,
            )
          : undefined;

      const workspaceMemoryHintCandidate =
        useCompiledPrompt && personalizationSnapshot
          ? personalizationPromptBuilder.buildWorkspaceMemoryHint(
              normalized.workspaceCwd,
              personalizationSnapshot.settings.enabled &&
                personalizationSnapshot.settings.workspaceMemoryEnabled,
            )
          : "";
      const workspaceMemoryDigest = workspaceMemoryHintCandidate
        ? createHash("sha256")
            .update(workspaceMemoryHintCandidate)
            .digest("hex")
            .slice(0, 16)
        : undefined;

      const directives = useCompiledPrompt
        ? this.sessionStore.resolveTurnDirectives(sessionKey, {
            isNewConversation,
            normalized,
            personalizationDigest: personalizationSnapshot?.digest,
            workspaceMemoryDigest,
            availableSkillsDigest,
            selectedSkillsDigest,
          })
        : undefined;

      const personalizationText =
        useCompiledPrompt && directives?.includePersonalization && personalizationSnapshot
          ? personalizationPromptBuilder.buildGlobalSection(personalizationSnapshot.settings)
          : "";
      const workspaceMemoryHintText =
        useCompiledPrompt && directives?.includeWorkspaceMemoryHint
          ? workspaceMemoryHintCandidate
          : "";
      const availableSkillsText =
        useCompiledPrompt && directives?.includeAvailableSkills
          ? skillPromptBuilder.buildAvailableSkillsSection(filteredHostSkills)
          : "";
      const selectedSkillsMaxChars = Math.max(
        2_500,
        Math.floor((this.definition.policies?.maxPromptChars ?? 95_000) * 0.35),
      );
      const selectedSkillsText =
        useCompiledPrompt && directives?.includeSelectedSkills && skillsSnapshot
          ? skillPromptBuilder.buildSelectedSkillsSection(
              resolvedSelectedSkills,
              skillsSnapshot.settings,
              { maxChars: selectedSkillsMaxChars },
            )
          : "";

      const compileResult = this.definition.compilePrompt
        ? undefined
        : compileWebPrompt(parsed, {
            assistantName: this.definition.assistantName,
            isNewConversation,
            maxPromptChars: this.definition.policies?.maxPromptChars,
            maxInputImages: this.definition.attachments?.maxInputImages,
            normalized,
            toolDelta: directives?.toolDelta,
            includeEnvironment: directives?.includeEnvironment,
            includeUserInstruction: directives?.includeUserInstruction,
            includeBridgeRefresh: directives?.includeBridgeRefresh,
            includePersonalization: !structuredOutputFormat,
            personalizationText,
            workspaceMemoryHintText,
            includeSkills: !structuredOutputFormat,
            availableSkillsText,
            selectedSkillsText,
            allowHistoryAttachment: Boolean(
              this.definition.attachments?.supportsTextDocumentAttachment,
            ),
          });
      const initialPrompt = this.definition.compilePrompt
        ? this.definition.compilePrompt(parsed, isNewConversation, normalized)
        : compileResult!.finalPrompt;
      const isImplementingPlan =
        compileResult?.isImplementingPlan ?? isImplementingPlanRequest(parsed);
      const isPlanMode =
        compileResult?.isPlanMode ??
        (!isImplementingPlan && normalized.collaborationMode === "plan");

      const traceSession = this.traceRecorder.beginTurn({
        providerId: this.definition.id,
        ...(currentProfileId ? { profileId: currentProfileId } : {}),
        assistantName: this.definition.assistantName,
        modelId: parsed.modelId,
        threadId,
        turnId: normalized.turnId,
        turnTraceId,
        conversationKey,
        existingConversationId,
        launcherReused: acquired.launcherReused,
        ...(acquired.acquisitionKind ? { acquisitionKind: acquired.acquisitionKind } : {}),
        isNewConversation,
        usedCustomCompilePrompt: Boolean(this.definition.compilePrompt),
        parsed,
        normalized,
        compileResult,
      });

      const reasoningEffort = this.definition.capability?.resolveReasoningEffort
        ? this.definition.capability.resolveReasoningEffort(parsed)
        : parsed.options.reasoning;

      const turnStartedAt = Date.now();
      let finalStatus: WebTurnFinalStatus = "failed";
      let totalPromptChars = 0;
      const attemptPrompts: string[] = [];
      const attemptOutputs: string[] = [];
      let firstBeforeContextTokens: number | undefined;
      let latestAfterContextTokens: number | undefined;
      let latestReportedSource: ProviderReportedTokens["source"] | undefined;
      let lastRaw = "";
      let traceError: unknown;
      const describedToolNames: string[] = [];
      let lastFailedToolName: string | undefined;
      let lastProtocolError: { code: string; message: string } | undefined;
      let recordedAttemptRuntimeError = false;

      let retryNextProfileId: string | undefined;
      let retryFailoverReason: "quota" | "auth" | undefined;
      let retrySameProfileAfterRefresh = false;
      let retryAfterIdleTimeout = false;
      let isAuthFailure = false;
      const forceReloadThisAttempt = forceReloadAfterRecovery;
      forceReloadAfterRecovery = false;
      const turnHeartbeat = async (): Promise<void> => {
        if (!turnRegistration.signal.aborted) {
          trackedEmit({ type: "heartbeat" });
        }
        await acquired.heartbeat?.();
      };
      try {
        const configuredMaxRetries = this.definition.policies?.maxFormatRetries;
        const maxRetries =
          typeof configuredMaxRetries === "function"
            ? configuredMaxRetries()
            : (configuredMaxRetries ?? 2);

        let roundPrompt = initialPrompt;
        let isInitialRound = true;
        let originalMessageSubmitted = false;
        let currentRoundKind: "initial" | "tool_describe" | "tool_recovery" =
          "initial";
        let describeRoundsUsed = 0;
        let internalBridgeRoundsUsed = 0;
        const failedToolResults =
          normalized.trailingToolResults.filter(isToolResultError);
        const previousToolFailed = failedToolResults.length > 0;
        const previousApplyPatchFailed = failedToolResults.some(
          isApplyPatchVerificationError,
        );
        const previousErrorSnippet = failedToolResults[0]?.output
          ?.trim()
          .slice(0, 400);
        let didRepeatedFailedToolNudge = false;
        let hadFormatRetryInTurn = false;
        let protocolResult!: Exclude<StrictWebResponseResult, { kind: "protocol_error" }>;

        for (let describeRound = 0; ; describeRound += 1) {
          let pendingDescribeCalls: StrictWebToolCall[] | undefined;
          let pendingExternalCallsCount = 0;

          protocolResult = await runWebProtocolRetry({
            initialPrompt: roundPrompt,
            maxRetries,
            providerName: this.definition.assistantName,
            outputFormat: structuredOutputFormat,
            abortSignal: turnRegistration.signal,
            execute: async ({ attempt, prompt, isRetry, previousErrorCode }) => {
              pendingDescribeCalls = undefined;
              pendingExternalCallsCount = 0;
              if (isRetry) hadFormatRetryInTurn = true;
              totalPromptChars += prompt.length;
              attemptPrompts.push(prompt);
              traceSession?.recordAttemptPrompt({
                attempt: describeRound * (maxRetries + 1) + attempt,
                isRetry: isRetry || !isInitialRound,
                prompt,
              });
              let rawWebResponseForTrace: string | undefined;
              try {
                const isFirstExternalAttempt = isInitialRound && attempt === 0;
                const forceReloadConversation =
                  (isFirstExternalAttempt && forceReloadThisAttempt) ||
                  (isRetry &&
                    previousErrorCode === "CANNED_REFUSAL" &&
                    this.definition.policies?.reloadConversationOnCannedRefusal === true);
                const effectiveIsNewConversation = isFirstExternalAttempt
                  ? isNewConversation
                  : false;
                const retryKind: WebAttachmentAttemptKind = isFirstExternalAttempt
                  ? failoverAttempt > 0
                    ? "failover"
                    : "initial"
                  : isRetry
                    ? "format"
                    : currentRoundKind;
                const isPostSubmitRetry =
                  !isFirstExternalAttempt && originalMessageSubmitted;
                const attachments = this.definition.attachments?.extractAttachments
                  ? this.definition.attachments.extractAttachments({
                      parsed,
                      attempt: isFirstExternalAttempt ? 0 : attempt + describeRound,
                      normalized,
                      isNewConversation: effectiveIsNewConversation,
                      isPostSubmitRetry,
                      originalMessageSubmitted,
                      retryKind,
                    })
                  : isFirstExternalAttempt
                    ? (normalized.images ?? [])
                    : [];

                const result = await this.definition.browser.executeTurn({
                  page: acquired.page!,
                  prompt,
                  attempt: isFirstExternalAttempt ? 0 : Math.max(1, attempt + describeRound),
                  parsed,
                  incoming: turnIncoming,
                  turnMode: structuredOutputFormat ? "structured_json" : "codex",
                  ...(currentProfileId ? { profileId: currentProfileId } : {}),
                  reasoningEffort,
                  conversationKey,
                  existingConversationId: activeConversationId,
                  launcherReused: forceReloadConversation ? false : acquired.launcherReused,
                  ...(forceReloadConversation ? { forceReloadConversation: true } : {}),
                  isNewConversation: effectiveIsNewConversation,
                  retain: retainTurn,
                  attachments,
                  ...(isFirstExternalAttempt &&
                  compileResult?.documentAttachments &&
                  compileResult.documentAttachments.length > 0
                    ? {
                        documentAttachments: compileResult.documentAttachments,
                        ...(compileResult.fallbackPromptWithoutDocuments !== undefined
                          ? {
                              fallbackPromptWithoutDocuments:
                                compileResult.fallbackPromptWithoutDocuments,
                            }
                          : {}),
                      }
                    : {}),
                  turnTraceId,
                  heartbeat: turnHeartbeat,
                });
                originalMessageSubmitted = true;
                rawWebResponseForTrace = result.rawResponse;
                attemptOutputs.push(result.rawResponse);
                if (result.providerReportedTokens) {
                  latestReportedSource = result.providerReportedTokens.source;
                  if (
                    firstBeforeContextTokens === undefined &&
                    result.providerReportedTokens.beforeContextTokens !== undefined
                  ) {
                    firstBeforeContextTokens =
                      result.providerReportedTokens.beforeContextTokens;
                  }
                  if (result.providerReportedTokens.contextTokens !== undefined) {
                    latestAfterContextTokens =
                      result.providerReportedTokens.contextTokens;
                  }
                }

                if (this.definition.conversation.onConversationUpdated) {
                  const updatedId =
                    this.definition.conversation.onConversationUpdated({
                      threadId,
                      conversationKey,
                      conversationId: result.conversationId,
                    });
                  if (updatedId) {
                    activeConversationId = updatedId;
                  }
                } else if (result.conversationId) {
                  activeConversationId = result.conversationId;
                }

                lastRaw = this.definition.response?.sanitizeRawResponse
                  ? this.definition.response.sanitizeRawResponse(result.rawResponse)
                  : result.rawResponse;

                const parseDiagContext = {
                  providerId: this.definition.id,
                  ...(currentProfileId ? { profileId: currentProfileId } : {}),
                  traceId: turnTraceId,
                  traceFilePath: traceSession?.getFilePath(),
                  conversationId: activeConversationId,
                  attempt: describeRound * (maxRetries + 1) + attempt + 1,
                  source: result.responseSource ?? ("web" as const),
                  extractedResponse: rawWebResponseForTrace,
                  normalizedResponse: lastRaw,
                };

                if (structuredOutputFormat) {
                  const jsonResult = this.diagnostics.parseJsonSchema(
                    lastRaw,
                    structuredOutputFormat,
                    parseDiagContext,
                  );
                  traceSession?.recordAttemptOutcome({
                    rawWebResponse: rawWebResponseForTrace,
                    sanitizedWebResponse: lastRaw,
                    parsedProtocolResult: jsonResult,
                  });
                  return jsonResult;
                }

                const parseStart = performance.now();
                let parsedProtocol: StrictWebResponseResult =
                  parseStrictWebResponse(lastRaw);
                const parserDurationMs =
                  Math.round((performance.now() - parseStart) * 100) / 100;

                if (
                  parsedProtocol.kind === "protocol_error" &&
                  this.definition.response?.tolerantNaturalTextFallback
                ) {
                  const isWrapperError =
                    parsedProtocol.code === "MISSING_TRANSPORT_FENCE" ||
                    parsedProtocol.code === "MISSING_RESPONSE_ENVELOPE";
                  const hasActionMarkers =
                    lastRaw.includes("<tool_call>") ||
                    lastRaw.includes("<custom_tool_call") ||
                    lastRaw.includes("*** Begin Patch");

                  if (
                    isWrapperError &&
                    !hasActionMarkers &&
                    lastRaw.trim().length > 0
                  ) {
                    parsedProtocol = {
                      kind: "final_answer",
                      content: lastRaw.replace(/<\/?webResponse>/gi, "").trim(),
                      rawResponse: lastRaw,
                    };
                  }
                }

                if (parsedProtocol.kind === "tool_calls") {
                  lastFailedToolName = parsedProtocol.calls[0]?.name;
                  const internalCalls = parsedProtocol.calls.filter((call) =>
                    internalBridgeToolHandler.isInternalCall(call),
                  );
                  if (internalCalls.length > 0) {
                    const hasToolDescribeCall = internalCalls.some((call) =>
                      WebToolRegistry.isInternalDescribeTool(call.name),
                    );
                    const exceededToolDescribe =
                      hasToolDescribeCall && describeRoundsUsed >= MAX_TOOL_DESCRIBE_ROUNDS;
                    const exceededTotalInternal =
                      internalBridgeRoundsUsed >= MAX_INTERNAL_BRIDGE_ROUNDS;
                    if (exceededToolDescribe || exceededTotalInternal) {
                      const limitMessage = exceededToolDescribe
                        ? "Đã đạt giới hạn số lần gọi tools.describe trong lượt này. Hãy gọi trực tiếp tool thực thi hoặc xuất câu trả lời cuối cùng."
                        : "Đã đạt giới hạn số lần tra cứu nội bộ (tools.describe / skills.describe) trong lượt này. Hãy gọi trực tiếp tool thực thi hoặc xuất câu trả lời cuối cùng.";
                      const limitError: Extract<StrictWebResponseResult, { kind: "protocol_error" }> = {
                        kind: "protocol_error",
                        code: "INVALID_TOOL_CALL",
                        message: limitMessage,
                        rawResponse: lastRaw,
                      };
                      this.diagnostics.record(
                        { ...parseDiagContext, parserDurationMs },
                        limitError,
                      );
                      traceSession?.recordAttemptOutcome({
                        rawWebResponse: rawWebResponseForTrace,
                        sanitizedWebResponse: lastRaw,
                        parsedProtocolResult: limitError,
                      });
                      return limitError;
                    }

                    pendingDescribeCalls = internalCalls;
                    pendingExternalCallsCount = parsedProtocol.calls.length - internalCalls.length;
                    this.diagnostics.record(
                      { ...parseDiagContext, parserDurationMs },
                      parsedProtocol,
                    );
                    traceSession?.recordAttemptOutcome({
                      rawWebResponse: rawWebResponseForTrace,
                      sanitizedWebResponse: lastRaw,
                      parsedProtocolResult: {
                        kind: "internal_tool_describe",
                        requestedNames: internalCalls.map((c) => {
                          const norm = WebToolRegistry.normalizeToolName(c.name);
                          return norm === INTERNAL_TOOL_DESCRIBE_NAME
                            ? extractRequestedToolNames([c]).join(",") || "list"
                            : `${norm}:${JSON.stringify(c.arguments ?? {}).slice(0, 80)}`;
                        }),
                      },
                    });
                    return parsedProtocol;
                  }
                }

                let validatedResult = validateWebProtocolResponse(
                  parsedProtocol,
                  parsed.context.tools || [],
                  this.definition.response?.classifyValidationFailure
                    ? {
                        classifyFailure:
                          this.definition.response.classifyValidationFailure,
                      }
                    : undefined,
                );
                if (
                  validatedResult.kind === "final_answer" &&
                  !isPlanMode &&
                  hasStandaloneProposedPlanTag(validatedResult.content)
                ) {
                  if (isImplementingPlan) {
                    validatedResult = {
                      kind: "protocol_error",
                      code: "UNEXPECTED_PROPOSED_PLAN",
                      message:
                        'Kế hoạch đã được duyệt. Không xuất lại thẻ <proposed_plan>; hãy gọi <custom_tool_call name="apply_patch"> hoặc <tool_call> để triển khai.',
                      rawResponse: validatedResult.rawResponse,
                    };
                  } else {
                    const cleanedContent = stripStandaloneProposedPlanTags(
                      validatedResult.content,
                    );
                    validatedResult = cleanedContent
                      ? { ...validatedResult, content: cleanedContent }
                      : {
                          kind: "protocol_error",
                          code: "EMPTY_RESPONSE",
                          message:
                            "Phản hồi không còn nội dung hợp lệ sau khi loại bỏ thẻ <proposed_plan> ở Default Mode.",
                          rawResponse: validatedResult.rawResponse,
                        };
                  }
                }
                if (validatedResult.kind !== "protocol_error") {
                  lastFailedToolName = undefined;
                  lastProtocolError = undefined;
                }
                this.diagnostics.record(
                  { ...parseDiagContext, parserDurationMs },
                  validatedResult,
                );
                traceSession?.recordAttemptOutcome({
                  rawWebResponse: rawWebResponseForTrace,
                  sanitizedWebResponse: lastRaw,
                  parsedProtocolResult: validatedResult,
                });
                return validatedResult;
              } catch (attemptError) {
                const willRecover = this.isEligibleForIdleTimeoutRecovery({
                  error: attemptError,
                  aborted: turnRegistration.signal.aborted,
                  hasEmittedOutput,
                  recoveriesUsed: idleTimeoutRecoveryCount,
                });
                if (!turnRegistration.signal.aborted && !willRecover) {
                  const recorded = this.diagnostics.recordRuntimeError(
                    attemptError,
                    {
                      providerId: this.definition.id,
                      ...(currentProfileId ? { profileId: currentProfileId } : {}),
                      traceId: turnTraceId,
                      traceFilePath: traceSession?.getFilePath(),
                      conversationId: activeConversationId,
                      attempt: describeRound * (maxRetries + 1) + attempt + 1,
                      source: "web",
                      rawResponse: rawWebResponseForTrace || undefined,
                      extractedResponse: rawWebResponseForTrace || undefined,
                      normalizedResponse: lastRaw || undefined,
                    },
                  );
                  if (recorded) {
                    recordedAttemptRuntimeError = true;
                  }
                }
                traceSession?.recordAttemptOutcome({
                  rawWebResponse: rawWebResponseForTrace,
                  sanitizedWebResponse: lastRaw || undefined,
                  error: attemptError,
                });
                throw attemptError;
              }
            },
            onProtocolError: result => {
              lastProtocolError = { code: result.code, message: result.message };
              console.warn(
                `[${this.definition.logPrefix}] [Format Error] Lỗi giao thức (${result.code}): ${result.message}`,
              );
            },
            beforeRetry: async (result, context) => {
              if (
                result.code === "CANNED_REFUSAL" &&
                this.definition.policies?.reloadConversationOnCannedRefusal === true
              ) {
                const [minMs, maxMs] =
                  this.definition.policies.cannedRefusalReloadDelayMs ??
                  DEFAULT_CANNED_REFUSAL_RELOAD_DELAY_MS;
                const backoffFactor = context.attempt >= 1 ? 1.5 : 1;
                const safeMin = Math.max(0, Math.round(minMs * backoffFactor));
                const safeMax = Math.max(safeMin, Math.round(maxMs * backoffFactor));
                if (safeMax > 0) {
                  const delayMs =
                    safeMin + Math.floor(Math.random() * (safeMax - safeMin + 1));
                  await waitAbortableDelay(
                    delayMs,
                    turnRegistration.signal,
                    this.definition.policies.abortedTurnMessage ||
                      `${this.definition.assistantName} turn aborted`,
                  );
                }
              }
            },
            resolveRetryPrompt: (result, context) => {
              if (
                result.code === "CANNED_REFUSAL" &&
                this.definition.policies?.reloadConversationOnCannedRefusal === true
              ) {
                console.warn(
                  `[${this.definition.logPrefix}] Phát hiện CANNED_REFUSAL ở attempt ${context.attempt + 1} — reload sạch hội thoại và gửi lại nguyên văn prompt gốc.`,
                );
                return roundPrompt;
              }
              if (structuredOutputFormat) return undefined;
              if (
                result.code !== "UNKNOWN_TOOL" &&
                result.code !== "INVALID_TOOL_CALL" &&
                result.code !== "INVALID_TOOL_SHAPE"
              ) {
                return undefined;
              }
              const detailCode =
                /^(UNKNOWN_TOOL|MISSING_ARGUMENT|INVALID_ARGUMENT):/.exec(result.message)?.[1] ||
                result.code;
              const schemaHint = mcpToolCatalogRenderer.renderToolDelta({
                currentTools: normalized.activeCodingTools,
                failedToolName: lastFailedToolName,
                failedErrorCode: detailCode,
                failedErrorMessage: result.message,
              });
              const baseRetry = buildFormatRetryPrompt({
                code: result.code,
                message: result.message,
                attempt: context.attempt,
                outputFormat: structuredOutputFormat,
              });
              return schemaHint ? `${baseRetry}\n\n${schemaHint}` : baseRetry;
            },
          });

          if (!pendingDescribeCalls || pendingDescribeCalls.length === 0) {
            if (
              this.definition.policies?.enableToolLoopGuard &&
              previousToolFailed &&
              !didRepeatedFailedToolNudge &&
              this.loopGuard.wouldRepeatPreviousToolCall({
                protocolResult,
                clientTools: parsed.context.tools || [],
                conversationKey,
              })
            ) {
              didRepeatedFailedToolNudge = true;
              const repeatedToolName =
                protocolResult.kind === "tool_calls"
                  ? protocolResult.calls[0]?.name || "unknown"
                  : "unknown";
              console.warn(
                `[${this.definition.logPrefix}] Phát hiện model lặp lại công cụ vừa lỗi (${repeatedToolName}); gửi nhắc sửa hướng nội bộ trước khi forward.`,
              );
              this.diagnostics.recordRuntimeEvent({
                providerId: this.definition.id,
                ...(currentProfileId ? { profileId: currentProfileId } : {}),
                category: "loop_guard",
                severity: "warn",
                errorCode: "REPEATED_FAILED_TOOL_NUDGE",
                errorMessage: `Phát hiện model lặp lại công cụ vừa lỗi (${repeatedToolName}); gửi nhắc sửa hướng nội bộ.`,
                traceId: turnTraceId,
                traceFilePath: traceSession?.getFilePath(),
                conversationId: activeConversationId,
                source: "web",
              });
              const isWindowsShell = Boolean(
                normalized.environmentContext &&
                  /\b(?:powershell|pwsh|cmd\.exe|win32)\b|[A-Z]:\\/i.test(
                    normalized.environmentContext,
                  ),
              );
              const hasReadFileTool = normalized.activeCodingTools.some(
                (t) => (t.identity.qualifiedName || t.identity.name) === "read_file",
              );
              roundPrompt = buildRepeatedFailedToolRecoveryPrompt({
                toolName: repeatedToolName,
                isApplyPatch:
                  previousApplyPatchFailed || repeatedToolName === "apply_patch",
                errorSnippet: previousErrorSnippet,
                isWindowsShell,
                hasReadFileTool,
              });
              currentRoundKind = "tool_recovery";
              isInitialRound = false;
              continue;
            }
            break;
          }

          internalBridgeRoundsUsed += 1;
          if (
            pendingDescribeCalls.some((call) =>
              WebToolRegistry.isInternalDescribeTool(call.name),
            )
          ) {
            describeRoundsUsed += 1;
          }

          const internalPayloadBudget = Math.min(
            24_000,
            Math.max(
              6_000,
              Math.floor((this.definition.policies?.maxPromptChars ?? 95_000) * 0.25),
            ),
          );
          const dispatchResult = internalBridgeToolHandler.dispatch(
            pendingDescribeCalls,
            {
              activeTools: normalized.activeCodingTools,
              deferredNamespaces: normalized.deferredNamespaces,
              availableSkills: normalized.availableSkills,
              skillsSettings: skillsSnapshot?.settings,
              maxPayloadChars: internalPayloadBudget,
            },
          );
          for (const itemName of dispatchResult.describedToolNames) {
            if (!describedToolNames.includes(itemName)) {
              describedToolNames.push(itemName);
            }
          }

          roundPrompt = internalBridgeToolHandler.formatFollowUpPrompt(
            dispatchResult,
            {
              pendingExternalCallsCount,
              anchor: SHORT_OUTPUT_FORMAT_ANCHOR,
            },
          );
          currentRoundKind = "tool_describe";
          isInitialRound = false;
        }

        const aggregatedReportedTokens: ProviderReportedTokens | undefined =
          latestReportedSource && latestAfterContextTokens !== undefined && latestAfterContextTokens > 0
            ? {
                ...(firstBeforeContextTokens !== undefined
                  ? { beforeContextTokens: firstBeforeContextTokens }
                  : {}),
                contextTokens: latestAfterContextTokens,
                ...(firstBeforeContextTokens !== undefined &&
                latestAfterContextTokens > firstBeforeContextTokens
                  ? {
                      turnDeltaTokens:
                        latestAfterContextTokens - firstBeforeContextTokens,
                    }
                  : firstBeforeContextTokens === undefined
                    ? { turnDeltaTokens: latestAfterContextTokens }
                    : {}),
                source: latestReportedSource,
              }
            : undefined;

        const accurateUsage = computeAccurateTurnUsage({
          prompts: attemptPrompts.length > 0 ? attemptPrompts : [initialPrompt],
          rawOutputs: attemptOutputs.length > 0 ? attemptOutputs : [lastRaw],
          providerReportedTokens: aggregatedReportedTokens,
          modelId: parsed.modelId,
        });

        const usage = this.definition.response?.computeUsage
          ? this.definition.response.computeUsage({
              initialPrompt,
              totalPromptChars,
              lastRaw,
              prompts: attemptPrompts,
              rawOutputs: attemptOutputs,
              providerReportedTokens: aggregatedReportedTokens,
            })
          : undefined;
        const trackedUsage = usage ?? accurateUsage.usage;

        const turnDurationMs = Math.max(0, Date.now() - turnStartedAt);
        const totalTokensForRecord =
          trackedUsage.totalTokens ?? trackedUsage.inputTokens + trackedUsage.outputTokens;
        const { sessionContextTokens, taskUsage } = !structuredOutputFormat
          ? this.sessionStore.previewTaskUsage(sessionKey, normalized, {
              inputTokens: trackedUsage.inputTokens,
              outputTokens: trackedUsage.outputTokens,
              totalTokens: totalTokensForRecord,
              contextTokens: accurateUsage.contextTokens,
              turnStartedAt,
            })
          : {
              sessionContextTokens: accurateUsage.contextTokens ?? totalTokensForRecord,
              taskUsage: undefined,
            };

        const codexWindowUsage = usage
          ? (!structuredOutputFormat && sessionContextTokens > totalTokensForRecord
              ? {
                  inputTokens: Math.max(
                    trackedUsage.inputTokens,
                    sessionContextTokens - trackedUsage.outputTokens,
                  ),
                  outputTokens: trackedUsage.outputTokens,
                  totalTokens: Math.max(totalTokensForRecord, sessionContextTokens),
                }
              : usage)
          : undefined;

        const recordTurnUsage = () => {
          usageHistoryStore.append({
            id: turnTraceId,
            timestamp: new Date().toISOString(),
            providerId: this.definition.id,
            ...(currentProfileId ? { profileId: currentProfileId } : {}),
            modelId: parsed.modelId,
            threadId,
            conversationKey,
            scenario: compileResult?.scenario,
            status: "completed",
            inputTokens: trackedUsage.inputTokens,
            outputTokens: trackedUsage.outputTokens,
            totalTokens: totalTokensForRecord,
            contextTokens: sessionContextTokens,
            tokenSource: accurateUsage.tokenSource,
            durationMs: turnDurationMs,
            attempts: Math.max(1, attemptPrompts.length),
            ...(compileResult
              ? {
                  breakdown: {
                    toolDeclarationChars: compileResult.metrics.toolDeclaration,
                    developerChars: compileResult.metrics.developerInstructions,
                    historyChars: compileResult.metrics.history,
                    toolResultsChars: compileResult.metrics.toolResults,
                    environmentChars: compileResult.metrics.environment,
                    userRequestChars: compileResult.metrics.userRequest,
                    finalPromptChars: compileResult.metrics.finalPrompt,
                  },
                }
              : {}),
          });
        };

          if (
          this.definition.policies?.enableToolLoopGuard &&
          this.loopGuard.evaluate({
            protocolResult,
            clientTools: parsed.context.tools || [],
            conversationKey,
            logPrefix: this.definition.logPrefix,
            emit: trackedEmit,
            usage: codexWindowUsage,
            previousToolFailed,
            nudgedRepeatedFailure: didRepeatedFailedToolNudge,
          })
        ) {
          this.diagnostics.recordRuntimeEvent({
            providerId: this.definition.id,
            ...(currentProfileId ? { profileId: currentProfileId } : {}),
            category: "loop_guard",
            severity: "error",
            errorCode: "LOOP_GUARD_ABORTED",
            errorMessage:
              "Ngắt vòng lặp công cụ tự động do vượt ngưỡng lặp lại hoặc giới hạn lượt.",
            traceId: turnTraceId,
            traceFilePath: traceSession?.getFilePath(),
            conversationId: activeConversationId,
            source: "web",
          });
          if (!structuredOutputFormat) {
            this.sessionStore.commitTurnPrompt(
              sessionKey,
              normalized,
              describedToolNames,
              personalizationSnapshot?.digest,
              {
                availableSkillsDigest,
                selectedSkillsDigest,
                workspaceMemoryDigest,
              },
              {
                sessionContextTokens,
                activeTaskUsage: taskUsage,
              },
              {
                usedTools: true,
                droppedEnvelope: false,
                hadFormatError: hadFormatRetryInTurn,
                bridgeRefreshed: Boolean(directives?.includeBridgeRefresh),
              },
            );
          }
          recordTurnUsage();
          this.failoverCoordinator.recordTurnSuccess({
            providerId: this.definition.id,
            modelId: parsed.modelId,
            profileId: currentProfileId,
            threadId,
            tokensUsed: totalTokensForRecord,
          });
          finalStatus = "completed";
          return;
        }

        const usageSettings = usageSettingsStore.getSnapshot().settings;
        const resultToEmit =
          !structuredOutputFormat &&
          usageSettings.showChatFooter &&
          protocolResult.kind === "final_answer"
            ? {
                ...protocolResult,
                content: UsageFooterFormatter.appendFooter(protocolResult.content, {
                  modelId: parsed.modelId,
                  stepsCount: taskUsage?.stepsCount ?? 1,
                  inputTokens: taskUsage?.inputTokens ?? trackedUsage.inputTokens,
                  outputTokens: taskUsage?.outputTokens ?? trackedUsage.outputTokens,
                  totalTokens: taskUsage?.totalTokens ?? totalTokensForRecord,
                  contextTokens: sessionContextTokens,
                  tokenSource: accurateUsage.tokenSource,
                  durationMs: taskUsage
                    ? Math.max(turnDurationMs, Date.now() - taskUsage.startedAt)
                    : turnDurationMs,
                }),
              }
            : protocolResult;

        emitWebProtocolResponse({
          result: resultToEmit,
          clientTools: parsed.context.tools || [],
          deferredNamespaces: normalized.deferredNamespaces,
          emit: trackedEmit,
          createCallId:
            this.definition.response?.createCallId ??
            (() =>
              `call_${this.definition.browser.launcherProviderId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
          usage: codexWindowUsage,
          includeDetailedDoneEvent:
            this.definition.response?.includeDetailedDoneEvent,
          toolCallStopReason: this.definition.response?.toolCallStopReason,
          toolCallEndTurn: this.definition.response?.toolCallEndTurn,
        });

        if (!structuredOutputFormat) {
          this.sessionStore.commitTurnPrompt(
            sessionKey,
            normalized,
            describedToolNames,
            personalizationSnapshot?.digest,
            {
              availableSkillsDigest,
              selectedSkillsDigest,
              workspaceMemoryDigest,
            },
            {
              sessionContextTokens,
              activeTaskUsage: taskUsage,
            },
            {
              usedTools:
                normalized.trailingToolResults.length > 0 ||
                protocolResult.kind === "tool_calls",
              droppedEnvelope:
                protocolResult.kind === "final_answer" &&
                protocolResult.hasEnvelope === false,
              hadFormatError: hadFormatRetryInTurn,
              bridgeRefreshed: Boolean(directives?.includeBridgeRefresh),
            },
          );
        }

        recordTurnUsage();
        this.failoverCoordinator.recordTurnSuccess({
          providerId: this.definition.id,
          modelId: parsed.modelId,
          profileId: currentProfileId,
          threadId,
          tokensUsed: totalTokensForRecord,
        });
        finalStatus = "completed";
      } catch (error) {
        if (!structuredOutputFormat && lastProtocolError && lastFailedToolName) {
          this.sessionStore.recordValidationFailure(sessionKey, {
            toolName: lastFailedToolName,
            code: lastProtocolError.code,
            message: lastProtocolError.message,
          });
        } else if (!structuredOutputFormat && lastProtocolError) {
          this.sessionStore.recordFormatError(sessionKey);
        }
        traceError = error;
        if (this.definition.policies?.enableToolLoopGuard && conversationKey) {
          conversationGuard.delete(conversationKey);
        }
        finalStatus = turnRegistration.signal.aborted ? "aborted" : "failed";

        if (
          turnRegistration.signal.aborted &&
          !(this.definition.policies?.rethrowError ?? true)
        ) {
          throw new DOMException(
            this.definition.policies?.abortedTurnMessage ||
              `${this.definition.assistantName} turn aborted`,
            "AbortError",
          );
        }

        const rawMsg = error instanceof Error ? error.message : String(error);
        const classified = adapterFailureFromMessage(rawMsg);
        retrySameProfileAfterRefresh = await this.trySilentRefreshOnAuthError({
          error,
          aborted: turnRegistration.signal.aborted,
          hasEmittedOutput,
          profileId: currentProfileId,
          descriptorPath: resolvedDescriptorPath,
          refreshedProfileIds,
          signal: turnRegistration.signal,
          traceId: turnTraceId,
          traceFilePath: traceSession?.getFilePath(),
          conversationId: activeConversationId,
          attempt: failoverAttempt + 1,
        });
        if (!retrySameProfileAfterRefresh) {
          const failoverOutcome = this.tryHandleFailoverError({
            error,
            aborted: turnRegistration.signal.aborted,
            modelId: parsed.modelId,
            profileId: currentProfileId,
            threadId,
            pinnedByCaller: initialProfile.pinnedByCaller,
            attemptedProfileIds,
            hasEmittedOutput,
            descriptorPath: resolvedDescriptorPath,
            traceId: turnTraceId,
            traceFilePath: traceSession?.getFilePath(),
            conversationId: activeConversationId,
            attempt: failoverAttempt + 1,
          });
          isAuthFailure = failoverOutcome.isAuthFailure;
          if (failoverOutcome.retryNextProfileId) {
            retryNextProfileId = failoverOutcome.retryNextProfileId;
            retryFailoverReason = failoverOutcome.reason;
          }

          if (!retryNextProfileId) {
            retryAfterIdleTimeout = this.tryScheduleIdleTimeoutRecovery({
              error,
              aborted: turnRegistration.signal.aborted,
              hasEmittedOutput,
              recoveriesUsed: idleTimeoutRecoveryCount,
              profileId: currentProfileId,
              traceId: turnTraceId,
              traceFilePath: traceSession?.getFilePath(),
              conversationId: activeConversationId,
              attempt: failoverAttempt + 1,
            });
            if (retryAfterIdleTimeout) {
              idleTimeoutRecoveryCount += 1;
              forceReloadAfterRecovery = true;
            }
          }

          if (!retryNextProfileId && !retryAfterIdleTimeout) {
            if (!turnRegistration.signal.aborted && !recordedAttemptRuntimeError) {
              this.diagnostics.recordRuntimeError(error, {
                providerId: this.definition.id,
                ...(currentProfileId ? { profileId: currentProfileId } : {}),
                traceId: turnTraceId,
                traceFilePath: traceSession?.getFilePath(),
                conversationId: activeConversationId,
                source: "web",
              });
            }
            if (this.definition.policies?.emitErrorEventOnFailure ?? true) {
              const prefix = this.definition.policies?.errorMessagePrefix;
              emit({
                type: "error",
                message: prefix ? `${prefix} ${rawMsg}` : rawMsg,
                ...(classified.error.code === "insufficient_quota" ||
                classified.error.type === "authentication_error" ||
                isModelTemporarilyUnavailableMessage(rawMsg)
                  ? { retryable: false }
                  : {}),
              });
            }

            if (this.definition.policies?.rethrowError ?? true) {
              throw error;
            }
          }
        }
      } finally {
        traceSession?.finalize(finalStatus, activeConversationId, traceError);
        const prewarmProfileId =
          finalStatus === "completed" &&
          !retrySameProfileAfterRefresh &&
          !retryNextProfileId &&
          !retryAfterIdleTimeout
            ? this.failoverCoordinator.peekNextPrewarmProfile({
                providerId: this.definition.id,
                modelId: parsed.modelId,
                currentProfileId,
                descriptorPath: resolvedDescriptorPath,
              })
            : undefined;
        await releaseWebTurnSurface({
          definition: this.definition,
          acquired,
          turnTraceId,
          finalStatus,
          activeConversationId,
          conversationKey,
          parsed,
          hasPriorAssistantReply,
          hasToolResults,
          ...(retrySameProfileAfterRefresh || retryNextProfileId || retryAfterIdleTimeout
            ? { retainOverride: false }
            : {}),
          ...(isAuthFailure ? { authenticationRequired: true } : {}),
          ...(prewarmProfileId ? { prewarmProfileId } : {}),
          abortSignal: turnRegistration.signal,
          ops: this.lifecycleOps,
        });
      }

      if (retrySameProfileAfterRefresh || retryAfterIdleTimeout) {
        continue;
      }
      if (retryNextProfileId) {
        const reasonLabel =
          retryFailoverReason === "auth"
            ? "hết phiên đăng nhập"
            : `hết hạn mức model '${parsed.modelId}'`;
        console.warn(
          `[${this.definition.logPrefix}] Profile '${currentProfileId || "default"}' ${reasonLabel}; tự động chuyển sang profile '${retryNextProfileId}' (attempt=${failoverAttempt + 1}).`,
        );
        currentProfileId = retryNextProfileId;
        attemptedProfileIds.add(retryNextProfileId);
        forceNewConversation = true;
        forceReloadAfterRecovery = false;
        continue;
      }
      break;
        } finally {
          releaseInFlight();
        }
      }
    } finally {
      turnRegistration.finish();
    }
  }

  /**
   * Thực thi lượt Raw Passthrough cho `/v2/responses`:
   * gửi nguyên văn `prompt` tới Web UI và trả về nguyên bản câu trả lời,
   * bỏ qua toàn bộ prompt compiler, retry định dạng và strict response parser.
   */
  async runRawTurn(
    request: RawTurnRequest,
    incoming: IncomingMeta,
  ): Promise<RawTurnResult> {
    if (incoming.abortSignal?.aborted) {
      throw new DOMException(
        this.definition.abortMessage ||
          `${this.definition.assistantName} turn aborted before start`,
        "AbortError",
      );
    }

    const turnTraceId = resolveWebTurnTraceId({
      headers: incoming.headers,
      ...this.definition.policies?.traceIdOptions,
    });
    const conversationKey = buildWebConversationKey({
      provider: this.definition.id,
      source: request.conversationKey ? `v2:${request.conversationKey}` : `v2:${turnTraceId}`,
      modelId: "raw-v2",
    });

    const turnRegistration = activeWebTurnRegistry.register(
      turnTraceId,
      incoming.abortSignal,
      this.definition.id,
    );
    const turnIncoming: IncomingMeta = {
      ...incoming,
      abortSignal: turnRegistration.signal,
    };

    try {
      const resolvedDescriptorPath =
        (this.lifecycleOps?.resolveDescriptorPath ?? resolveLauncherDescriptorPath)(
          this.definition.browser.descriptorPath,
          this.definition.browser.descriptorSubdirs,
        ) ?? undefined;
      const explicitProfile =
        request.profileId?.trim().toLowerCase() ||
        resolveRequestedProfileId(incoming.headers);
      const initialProfile = this.failoverCoordinator.resolveInitialProfile({
        providerId: this.definition.id,
        modelId: request.modelId,
        threadId: request.conversationKey,
        explicitProfileId: explicitProfile,
        descriptorPath: resolvedDescriptorPath,
        allowLoadBalance: !request.existingConversationId,
      });
      let currentProfileId = initialProfile.profileId;
      let forceNewConversation = initialProfile.switchedFromStickyOrActive;
      const attemptedProfileIds = new Set<string>();
      const refreshedProfileIds = new Set<string>();
      let idleTimeoutRecoveryCount = 0;
      let forceReloadAfterRecovery = false;
      if (currentProfileId) {
        attemptedProfileIds.add(currentProfileId);
      }

      const rawRequestSummary = {
        endpoint: "/v2/responses",
        modelId: request.modelId,
        prompt: request.prompt,
        reasoning: request.reasoning,
        conversationKey: request.conversationKey,
        existingConversationId: request.existingConversationId,
        imagesCount: request.images?.length ?? 0,
      };

      for (let failoverAttempt = 0; ; failoverAttempt += 1) {
        const releaseInFlight = this.failoverCoordinator.acquireInFlight(
          this.definition.id,
          currentProfileId,
          request.modelId,
        );
        turnRegistration.setProfileId(currentProfileId);
        try {
        const effectiveExistingId = forceNewConversation
          ? undefined
          : request.existingConversationId;
        const initialUrl = this.definition.browser.resolveInitialUrl?.({
          modelId: request.modelId,
          existingConversationId: effectiveExistingId,
        });
        const acquireStartedAt = new Date();
        let acquired: Awaited<ReturnType<typeof acquireWebTurnSurface>>;
        try {
          acquired = await acquireWebTurnSurface({
            definition: this.definition,
            localBrowser: this.localBrowser,
            turnTraceId,
            conversationKey,
            ...(initialUrl ? { initialUrl } : {}),
            ...(currentProfileId ? { profileId: currentProfileId } : {}),
            abortSignal: turnRegistration.signal,
            ops: this.lifecycleOps,
          });
        } catch (acquireErr) {
          if (this.traceRecorder.isEnabled()) {
            this.traceRecorder.recordEarlyTermination({
              providerId: this.definition.id,
              ...(currentProfileId ? { profileId: currentProfileId } : {}),
              assistantName: this.definition.assistantName,
              modelId: request.modelId,
              threadId: request.conversationKey,
              turnTraceId,
              conversationKey,
              isNewConversation:
                forceNewConversation || !effectiveExistingId,
              usedCustomCompilePrompt: false,
              endpoint: "/v2/responses",
              operation: "RAW_V2",
              rawRequest: rawRequestSummary,
              status: turnRegistration.signal.aborted ? "aborted" : "failed",
              capturedAt: acquireStartedAt,
              error: acquireErr,
            });
          }
          if (!turnRegistration.signal.aborted) {
            this.diagnostics.recordRuntimeError(acquireErr, {
              providerId: this.definition.id,
              ...(currentProfileId ? { profileId: currentProfileId } : {}),
              traceId: turnTraceId,
              conversationId: effectiveExistingId,
              attempt: failoverAttempt + 1,
              source: "web",
            });
          }
          throw acquireErr;
        }

        let activeConversationId = forceNewConversation
          ? undefined
          : effectiveExistingId || acquired.leaseConversationId;
        const isNewConversation =
          forceNewConversation ||
          (!acquired.launcherReused && !activeConversationId);
        const syntheticParsed: CodexParsedRequest = {
          modelId: request.modelId,
          stream: false,
          context: { messages: [], tools: [] },
          options: {
            ...(request.reasoning ? { reasoning: request.reasoning } : {}),
          },
        };
        const maxImages = this.definition.attachments?.maxInputImages ?? 3;
        const attachments: NormalizedImageAttachment[] = (request.images ?? [])
          .slice(0, maxImages)
          .map((image, index) => ({
            ref: `v2-img-${index}`,
            name: image.name || `image-${index + 1}.png`,
            mimeType: image.mimeType,
            dataUrl: image.dataUrl,
            buffer: image.buffer,
          }));

        const traceSession = this.traceRecorder.beginApiTurn({
          providerId: this.definition.id,
          ...(currentProfileId ? { profileId: currentProfileId } : {}),
          assistantName: this.definition.assistantName,
          modelId: request.modelId,
          endpoint: "/v2/responses",
          operation: "RAW_V2",
          threadId: request.conversationKey,
          turnTraceId,
          conversationKey,
          existingConversationId: activeConversationId,
          launcherReused: forceNewConversation ? false : acquired.launcherReused,
          acquisitionKind: acquired.acquisitionKind,
          isNewConversation,
          rawRequest: rawRequestSummary,
        });

        let finalStatus: WebTurnFinalStatus = "failed";
        let retryNextProfileId: string | undefined;
        let retryFailoverReason: "quota" | "auth" | undefined;
        let retrySameProfileAfterRefresh = false;
        let retryAfterIdleTimeout = false;
        let isAuthFailure = false;
        let traceError: unknown;
        const forceReloadThisAttempt = forceReloadAfterRecovery;
        forceReloadAfterRecovery = false;
        try {
          traceSession?.recordAttemptPrompt({
            attempt: failoverAttempt + 1,
            isRetry: failoverAttempt > 0,
            prompt: request.prompt,
          });
          const result = await this.definition.browser.executeTurn({
            page: acquired.page!,
            prompt: request.prompt,
            attempt: failoverAttempt,
            parsed: syntheticParsed,
            incoming: turnIncoming,
            turnMode: "raw",
            ...(currentProfileId ? { profileId: currentProfileId } : {}),
            reasoningEffort: request.reasoning,
            conversationKey,
            existingConversationId: activeConversationId,
            launcherReused:
              forceNewConversation || forceReloadThisAttempt
                ? false
                : acquired.launcherReused,
            ...(forceReloadThisAttempt ? { forceReloadConversation: true } : {}),
            isNewConversation,
            retain: true,
            attachments,
            turnTraceId,
            heartbeat: acquired.heartbeat,
          });

          if (this.definition.conversation.onConversationUpdated) {
            const updatedId = this.definition.conversation.onConversationUpdated({
              conversationKey,
              conversationId: result.conversationId,
            });
            if (updatedId) {
              activeConversationId = updatedId;
            }
          } else if (result.conversationId) {
            activeConversationId = result.conversationId;
          }

          const outputText = this.definition.response?.sanitizeRawResponse
            ? this.definition.response.sanitizeRawResponse(result.rawResponse)
            : result.rawResponse;

          const rawTurnUsage = computeAccurateTurnUsage({
            prompts: [request.prompt],
            rawOutputs: [outputText],
            modelId: request.modelId,
          }).usage;
          this.failoverCoordinator.recordTurnSuccess({
            providerId: this.definition.id,
            modelId: request.modelId,
            profileId: currentProfileId,
            threadId: request.conversationKey,
            tokensUsed:
              rawTurnUsage.totalTokens ??
              rawTurnUsage.inputTokens + rawTurnUsage.outputTokens,
          });
          traceSession?.recordAttemptOutcome({
            rawWebResponse: result.rawResponse,
            sanitizedWebResponse: outputText,
          });
          this.diagnostics.record(
            {
              providerId: this.definition.id,
              ...(currentProfileId ? { profileId: currentProfileId } : {}),
              category: "bridge",
              severity: "info",
              traceId: turnTraceId,
              traceFilePath: traceSession?.getFilePath(),
              conversationId: activeConversationId,
              attempt: failoverAttempt + 1,
              source: "web",
            },
            {
              kind: "final_answer",
              content: outputText,
              rawResponse: outputText,
            },
          );
          finalStatus = "completed";
          return {
            outputText,
            ...(activeConversationId ? { conversationId: activeConversationId } : {}),
          };
        } catch (error) {
          traceError = error;
          finalStatus = turnRegistration.signal.aborted ? "aborted" : "failed";
          traceSession?.recordAttemptOutcome({ error });
          retrySameProfileAfterRefresh = await this.trySilentRefreshOnAuthError({
            error,
            aborted: turnRegistration.signal.aborted,
            hasEmittedOutput: false,
            profileId: currentProfileId,
            descriptorPath: resolvedDescriptorPath,
            refreshedProfileIds,
            signal: turnRegistration.signal,
            traceId: turnTraceId,
            traceFilePath: traceSession?.getFilePath(),
            conversationId: activeConversationId,
            attempt: failoverAttempt + 1,
          });
          if (!retrySameProfileAfterRefresh) {
            const failoverOutcome = this.tryHandleFailoverError({
              error,
              aborted: turnRegistration.signal.aborted,
              modelId: request.modelId,
              profileId: currentProfileId,
              threadId: request.conversationKey,
              // Nếu đã có conversationId trên profile cũ, /v2/responses không giữ full history để tự dựng lại
              pinnedByCaller:
                initialProfile.pinnedByCaller || Boolean(activeConversationId),
              attemptedProfileIds,
              hasEmittedOutput: false,
              descriptorPath: resolvedDescriptorPath,
              traceId: turnTraceId,
              traceFilePath: traceSession?.getFilePath(),
              conversationId: activeConversationId,
              attempt: failoverAttempt + 1,
            });
            isAuthFailure = failoverOutcome.isAuthFailure;
            if (failoverOutcome.retryNextProfileId) {
              retryNextProfileId = failoverOutcome.retryNextProfileId;
              retryFailoverReason = failoverOutcome.reason;
            }
            if (!retryNextProfileId) {
              retryAfterIdleTimeout = this.tryScheduleIdleTimeoutRecovery({
                error,
                aborted: turnRegistration.signal.aborted,
                hasEmittedOutput: false,
                recoveriesUsed: idleTimeoutRecoveryCount,
                profileId: currentProfileId,
                traceId: turnTraceId,
                traceFilePath: traceSession?.getFilePath(),
                conversationId: activeConversationId,
                attempt: failoverAttempt + 1,
              });
              if (retryAfterIdleTimeout) {
                idleTimeoutRecoveryCount += 1;
                forceReloadAfterRecovery = true;
              }
            }
            if (!retryNextProfileId && !retryAfterIdleTimeout) {
              if (!turnRegistration.signal.aborted) {
                this.diagnostics.recordRuntimeError(error, {
                  providerId: this.definition.id,
                  ...(currentProfileId ? { profileId: currentProfileId } : {}),
                  traceId: turnTraceId,
                  traceFilePath: traceSession?.getFilePath(),
                  conversationId: activeConversationId,
                  attempt: failoverAttempt + 1,
                  source: "web",
                });
              }
              throw error;
            }
          }
        } finally {
          traceSession?.finalize(finalStatus, activeConversationId, traceError);
          const prewarmProfileId =
            finalStatus === "completed" &&
            !retrySameProfileAfterRefresh &&
            !retryNextProfileId &&
            !retryAfterIdleTimeout
              ? this.failoverCoordinator.peekNextPrewarmProfile({
                  providerId: this.definition.id,
                  modelId: request.modelId,
                  currentProfileId,
                  descriptorPath: resolvedDescriptorPath,
                })
              : undefined;
          await releaseWebTurnSurface({
            definition: this.definition,
            acquired,
            turnTraceId,
            finalStatus,
            activeConversationId,
            conversationKey,
            parsed: syntheticParsed,
            hasPriorAssistantReply: !isNewConversation,
            hasToolResults: false,
            ...(retrySameProfileAfterRefresh || retryNextProfileId || retryAfterIdleTimeout
              ? { retainOverride: false }
              : {}),
            ...(isAuthFailure ? { authenticationRequired: true } : {}),
            ...(prewarmProfileId ? { prewarmProfileId } : {}),
            abortSignal: turnRegistration.signal,
            ops: this.lifecycleOps,
          });
        }

        if (retrySameProfileAfterRefresh || retryAfterIdleTimeout) {
          continue;
        }
        if (retryNextProfileId) {
          const reasonLabel =
            retryFailoverReason === "auth"
              ? "hết phiên đăng nhập"
              : `hết hạn mức model '${request.modelId}'`;
          console.warn(
            `[${this.definition.logPrefix}] Profile '${currentProfileId || "default"}' ${reasonLabel}; tự động chuyển sang profile '${retryNextProfileId}' (/v2/responses attempt=${failoverAttempt + 1}).`,
          );
          currentProfileId = retryNextProfileId;
          attemptedProfileIds.add(retryNextProfileId);
          forceNewConversation = true;
          forceReloadAfterRecovery = false;
          continue;
        }
        throw new Error(`[${this.definition.logPrefix}] Raw turn exited unexpectedly without result`);
        } finally {
          releaseInFlight();
        }
      }
    } finally {
      turnRegistration.finish();
    }
  }

  /**
   * Tầng transport độc lập cho các client ngoài Codex IDE (như module `src/assistant/`):
   * chỉ quản lý vòng đời tab Launcher, abort, heartbeat và streaming snapshot opt-in;
   * không chạy prompt compiler, personalization, skills store hay usage footer của Codex IDE.
   */
  async runManagedTurn(
    request: ManagedTurnRequest,
    incoming: IncomingMeta,
  ): Promise<ManagedTurnResult> {
    if (incoming.abortSignal?.aborted) {
      throw new DOMException(
        this.definition.abortMessage ||
          `${this.definition.assistantName} turn aborted before start`,
        "AbortError",
      );
    }

    const turnTraceId = resolveWebTurnTraceId({
      headers: incoming.headers,
      ...this.definition.policies?.traceIdOptions,
    });
    const conversationKey = request.conversationKey;

    const turnRegistration = activeWebTurnRegistry.register(
      turnTraceId,
      incoming.abortSignal,
      this.definition.id,
    );
    const turnIncoming: IncomingMeta = {
      ...incoming,
      abortSignal: turnRegistration.signal,
    };

    try {
      const resolvedDescriptorPath =
        (this.lifecycleOps?.resolveDescriptorPath ?? resolveLauncherDescriptorPath)(
          this.definition.browser.descriptorPath,
          this.definition.browser.descriptorSubdirs,
        ) ?? undefined;
      const initialProfile = this.failoverCoordinator.resolveInitialProfile({
        providerId: this.definition.id,
        modelId: request.modelId,
        threadId: request.conversationKey,
        explicitProfileId: request.profileId,
        descriptorPath: resolvedDescriptorPath,
        allowLoadBalance:
          !request.existingConversationId && request.isNewConversation !== false,
      });
      let currentProfileId = initialProfile.profileId;
      let forceNewConversation = initialProfile.switchedFromStickyOrActive;
      const attemptedProfileIds = new Set<string>();
      const refreshedProfileIds = new Set<string>();
      let idleTimeoutRecoveryCount = 0;
      let forceReloadAfterRecovery = false;
      if (currentProfileId) {
        attemptedProfileIds.add(currentProfileId);
      }

      for (let failoverAttempt = 0; ; failoverAttempt += 1) {
        const releaseInFlight = this.failoverCoordinator.acquireInFlight(
          this.definition.id,
          currentProfileId,
          request.modelId,
        );
        turnRegistration.setProfileId(currentProfileId);
        try {
        const effectiveExistingId = forceNewConversation
          ? undefined
          : request.existingConversationId;
        const initialUrl = this.definition.browser.resolveInitialUrl?.({
          modelId: request.modelId,
          existingConversationId: effectiveExistingId,
        });
        const acquired = await acquireWebTurnSurface({
          definition: this.definition,
          localBrowser: this.localBrowser,
          turnTraceId,
          conversationKey,
          ...(request.connectorIdentity ? { connectorIdentity: request.connectorIdentity } : {}),
          conversationIntent: effectiveExistingId || request.isNewConversation === false
            ? "resume"
            : request.isNewConversation === true
              && request.retain !== false
              && !forceNewConversation
              && failoverAttempt === 0
              ? "new"
              : "unknown",
          ...(initialUrl ? { initialUrl } : {}),
          ...(currentProfileId ? { profileId: currentProfileId } : {}),
          abortSignal: turnRegistration.signal,
          ops: this.lifecycleOps,
        });

        let activeConversationId = forceNewConversation
          ? undefined
          : effectiveExistingId || acquired.leaseConversationId;
        const isNewConversation = forceNewConversation
          ? true
          : request.isNewConversation !== undefined
            ? request.isNewConversation && !acquired.launcherReused && !activeConversationId
            : !acquired.launcherReused && !activeConversationId;
        const retain = request.retain ?? true;
        const syntheticParsed: CodexParsedRequest = {
          modelId: request.modelId,
          stream: request.streamIncremental === true,
          context: { messages: [], tools: [] },
          options: {
            ...(request.reasoning ? { reasoning: request.reasoning } : {}),
          },
        };
        const maxImages = this.definition.attachments?.maxInputImages ?? 3;
        const attachments: NormalizedImageAttachment[] = (request.images ?? [])
          .slice(0, maxImages)
          .map((image, index) => ({
            ref: `managed-img-${index}`,
            name: image.name || `image-${index + 1}.png`,
            mimeType: image.mimeType,
            dataUrl: image.dataUrl,
            buffer: image.buffer,
          }));

        let hasEmittedOutput = false;
        let finalStatus: WebTurnFinalStatus = "failed";
        let retryNextProfileId: string | undefined;
        let retrySameProfileAfterRefresh = false;
        let retryAfterIdleTimeout = false;
        let isAuthFailure = false;
        const forceReloadThisAttempt =
          Boolean(request.forceReloadConversation) || forceReloadAfterRecovery;
        forceReloadAfterRecovery = false;
        try {
          const result = await this.definition.browser.executeTurn({
            page: acquired.page!,
            prompt: request.prompt,
            attempt: failoverAttempt > 0 ? failoverAttempt : (request.attempt ?? 0),
            parsed: syntheticParsed,
            incoming: turnIncoming,
            turnMode: "assistant",
            ...(currentProfileId ? { profileId: currentProfileId } : {}),
            reasoningEffort: request.reasoning,
            conversationKey,
            existingConversationId: activeConversationId,
            launcherReused:
              forceNewConversation || forceReloadThisAttempt
                ? false
                : acquired.launcherReused,
            ...(forceReloadThisAttempt
              ? { forceReloadConversation: true }
              : {}),
            isNewConversation,
            retain,
            attachments,
            turnTraceId,
            streamIncremental: request.streamIncremental === true,
            onChunk: request.onChunk
              ? (chunk: string) => {
                  if (chunk.trim().length > 0) hasEmittedOutput = true;
                  request.onChunk?.(chunk);
                }
              : undefined,
            onTextSnapshot: request.onTextSnapshot
              ? (snapshot: string) => {
                  if (snapshot.trim().length > 0) hasEmittedOutput = true;
                  request.onTextSnapshot?.(snapshot);
                }
              : undefined,
            heartbeat: acquired.heartbeat,
          });

          if (this.definition.conversation.onConversationUpdated) {
            const updatedId = this.definition.conversation.onConversationUpdated({
              conversationKey,
              conversationId: result.conversationId,
            });
            if (updatedId) {
              activeConversationId = updatedId;
            }
          } else if (result.conversationId) {
            activeConversationId = result.conversationId;
          }

          const rawResponse = this.definition.response?.sanitizeRawResponse
            ? this.definition.response.sanitizeRawResponse(result.rawResponse)
            : result.rawResponse;

          const managedTurnUsage = computeAccurateTurnUsage({
            prompts: [request.prompt],
            rawOutputs: [rawResponse],
            providerReportedTokens: result.providerReportedTokens,
            modelId: request.modelId,
          }).usage;
          this.failoverCoordinator.recordTurnSuccess({
            providerId: this.definition.id,
            modelId: request.modelId,
            profileId: currentProfileId,
            threadId: request.conversationKey,
            tokensUsed:
              managedTurnUsage.totalTokens ??
              managedTurnUsage.inputTokens + managedTurnUsage.outputTokens,
          });
          finalStatus = "completed";
          return {
            rawResponse,
            launcherReused: forceNewConversation ? false : acquired.launcherReused,
            ...(activeConversationId ? { conversationId: activeConversationId } : {}),
            ...(result.providerReportedTokens
              ? { providerReportedTokens: result.providerReportedTokens }
              : {}),
          };
        } catch (error) {
          finalStatus = turnRegistration.signal.aborted ? "aborted" : "failed";
          retrySameProfileAfterRefresh = await this.trySilentRefreshOnAuthError({
            error,
            aborted: turnRegistration.signal.aborted,
            hasEmittedOutput,
            profileId: currentProfileId,
            descriptorPath: resolvedDescriptorPath,
            refreshedProfileIds,
            signal: turnRegistration.signal,
            traceId: turnTraceId,
            conversationId: activeConversationId,
            attempt: failoverAttempt + 1,
          });
          if (!retrySameProfileAfterRefresh) {
            const failoverOutcome = this.tryHandleFailoverError({
              error,
              aborted: turnRegistration.signal.aborted,
              modelId: request.modelId,
              profileId: currentProfileId,
              threadId: request.conversationKey,
              pinnedByCaller:
                initialProfile.pinnedByCaller || Boolean(activeConversationId),
              attemptedProfileIds,
              hasEmittedOutput,
              descriptorPath: resolvedDescriptorPath,
              traceId: turnTraceId,
              conversationId: activeConversationId,
              attempt: failoverAttempt + 1,
            });
            isAuthFailure = failoverOutcome.isAuthFailure;
            if (failoverOutcome.retryNextProfileId) {
              retryNextProfileId = failoverOutcome.retryNextProfileId;
            }
            if (!retryNextProfileId) {
              retryAfterIdleTimeout = this.tryScheduleIdleTimeoutRecovery({
                error,
                aborted: turnRegistration.signal.aborted,
                hasEmittedOutput,
                recoveriesUsed: idleTimeoutRecoveryCount,
                profileId: currentProfileId,
                traceId: turnTraceId,
                conversationId: activeConversationId,
                attempt: failoverAttempt + 1,
              });
              if (retryAfterIdleTimeout) {
                idleTimeoutRecoveryCount += 1;
                forceReloadAfterRecovery = true;
              }
            }
            if (!retryNextProfileId && !retryAfterIdleTimeout) {
              throw error;
            }
          }
        } finally {
          const prewarmProfileId =
            finalStatus === "completed" &&
            !retrySameProfileAfterRefresh &&
            !retryNextProfileId &&
            !retryAfterIdleTimeout
              ? this.failoverCoordinator.peekNextPrewarmProfile({
                  providerId: this.definition.id,
                  modelId: request.modelId,
                  currentProfileId,
                  descriptorPath: resolvedDescriptorPath,
                })
              : undefined;
          await releaseWebTurnSurface({
            definition: this.definition,
            acquired,
            turnTraceId,
            finalStatus,
            activeConversationId,
            conversationKey,
            parsed: syntheticParsed,
            hasPriorAssistantReply: !isNewConversation,
            hasToolResults: false,
            retainOverride:
              retrySameProfileAfterRefresh ||
              retryNextProfileId ||
              retryAfterIdleTimeout
                ? false
                : retain
                  ? undefined
                  : false,
            ...(isAuthFailure ? { authenticationRequired: true } : {}),
            ...(prewarmProfileId ? { prewarmProfileId } : {}),
            abortSignal: turnRegistration.signal,
            ops: this.lifecycleOps,
          });
        }

        if (retrySameProfileAfterRefresh || retryAfterIdleTimeout) {
          continue;
        }
        if (retryNextProfileId) {
          currentProfileId = retryNextProfileId;
          attemptedProfileIds.add(retryNextProfileId);
          forceNewConversation = true;
          forceReloadAfterRecovery = false;
          continue;
        }
        throw new Error(`[${this.definition.logPrefix}] Raw turn exited unexpectedly without result`);
        } finally {
          releaseInFlight();
        }
      }
    } finally {
      turnRegistration.finish();
    }
  }

  /**
   * Cấp phát một tab Launcher cho tác vụ chuyên biệt (ví dụ Google AI Studio Speech Generation)
   * với tùy chọn tái sử dụng tab theo `conversationKeySource` khi lượt trước thành công.
   */
  async runEphemeralSurfaceTask<T>(
    incoming: IncomingMeta,
    task: (context: {
      page: Page;
      launcherReused: boolean;
      signal: AbortSignal;
      heartbeat?: () => Promise<void>;
      profileId?: string;
      failoverAttempt: number;
    }) => Promise<T>,
    options?: {
      initialUrl?:
        | string
        | ((context: {
            profileId?: string;
            failoverAttempt: number;
          }) => string | undefined);
      profileId?: string;
      conversationKeySource?:
        | string
        | ((context: {
            profileId?: string;
            failoverAttempt: number;
          }) => string);
      retainOnCompleted?:
        | boolean
        | ((context: {
            profileId?: string;
            loadBalanced: boolean;
          }) => boolean);
      omitConnectorIdentity?: boolean;
      suppressDownloads?: boolean;
      trace?: EphemeralTaskTraceOptions<T>;
      failover?: {
        modelId: string;
        threadId?: string;
        pinned?: boolean;
        allowLoadBalance?: boolean;
        ignoreStickyForLoadBalance?: boolean;
        estimateTokens?: (result: T) => number | undefined;
      };
    },
  ): Promise<T> {
    if (incoming.abortSignal?.aborted) {
      throw new DOMException(
        this.definition.abortMessage ||
          `${this.definition.assistantName} task aborted before start`,
        "AbortError",
      );
    }

    const turnTraceId = resolveWebTurnTraceId({
      headers: incoming.headers,
      ...this.definition.policies?.traceIdOptions,
    });

    const turnRegistration = activeWebTurnRegistry.register(
      turnTraceId,
      incoming.abortSignal,
      this.definition.id,
    );
    const turnSignal = turnRegistration.signal;
    const traceSpec = options?.trace;
    const failoverConfig = options?.failover;
    const resolvedDescriptorPath =
      (this.lifecycleOps?.resolveDescriptorPath ?? resolveLauncherDescriptorPath)(
        this.definition.browser.descriptorPath,
        this.definition.browser.descriptorSubdirs,
      ) ?? undefined;
    const initialProfile = failoverConfig
      ? this.failoverCoordinator.resolveInitialProfile({
          providerId: this.definition.id,
          modelId: failoverConfig.modelId,
          threadId: failoverConfig.threadId,
          explicitProfileId: options?.profileId,
          descriptorPath: resolvedDescriptorPath,
          allowLoadBalance: failoverConfig.allowLoadBalance,
          ignoreStickyForLoadBalance: failoverConfig.ignoreStickyForLoadBalance,
        })
      : {
          profileId: options?.profileId,
          pinnedByCaller: Boolean(options?.profileId),
          switchedFromStickyOrActive: false,
          loadBalanced: false,
          eligibleProfileIds: options?.profileId ? [options.profileId] : [],
        };

    let currentProfileId = initialProfile.profileId;
    const attemptedProfileIds = new Set<string>();
    const refreshedProfileIds = new Set<string>();
    if (currentProfileId) {
      attemptedProfileIds.add(currentProfileId);
    }

    try {
      for (let failoverAttempt = 0; ; failoverAttempt += 1) {
        const releaseInFlight = failoverConfig
          ? this.failoverCoordinator.acquireInFlight(
              this.definition.id,
              currentProfileId,
              failoverConfig.modelId,
            )
          : () => {};
        try {
        const resolvedInitialUrl =
          typeof options?.initialUrl === "function"
            ? options.initialUrl({
                profileId: currentProfileId,
                failoverAttempt,
              })
            : options?.initialUrl;
        const resolvedConvKeySource =
          typeof options?.conversationKeySource === "function"
            ? options.conversationKeySource({
                profileId: currentProfileId,
                failoverAttempt,
              })
            : options?.conversationKeySource;
        const conversationKey = buildWebConversationKey({
          provider: this.definition.id,
          source: resolvedConvKeySource || `ephemeral:${turnTraceId}`,
          modelId: resolvedConvKeySource ? "surface" : "ephemeral",
        });

        const acquireStartedAt = new Date();
        let acquired: Awaited<ReturnType<typeof acquireWebTurnSurface>>;
        try {
          acquired = await acquireWebTurnSurface({
            definition: this.definition,
            localBrowser: this.localBrowser,
            turnTraceId,
            conversationKey,
            omitConnectorIdentity: options?.omitConnectorIdentity,
            initialUrl: resolvedInitialUrl,
            profileId: currentProfileId,
            suppressDownloads: options?.suppressDownloads,
            abortSignal: turnSignal,
            ops: this.lifecycleOps,
          });
        } catch (acquireErr) {
          if (traceSpec) {
            if (this.traceRecorder.isEnabled()) {
              this.traceRecorder.recordEarlyTermination({
                providerId: this.definition.id,
                ...(currentProfileId ? { profileId: currentProfileId } : {}),
                assistantName: this.definition.assistantName,
                modelId: traceSpec.modelId,
                threadId: traceSpec.threadId,
                turnTraceId,
                conversationKey,
                isNewConversation: true,
                usedCustomCompilePrompt: false,
                endpoint: traceSpec.endpoint,
                operation: traceSpec.operation,
                rawRequest: traceSpec.rawRequest ?? {
                  endpoint: traceSpec.endpoint,
                  operation: traceSpec.operation,
                  modelId: traceSpec.modelId,
                  prompt: traceSpec.promptText,
                },
                status: turnSignal.aborted ? "aborted" : "failed",
                capturedAt: acquireStartedAt,
                error: acquireErr,
              });
            }
            if (!turnSignal.aborted) {
              this.diagnostics.recordRuntimeError(acquireErr, {
                providerId: this.definition.id,
                ...(currentProfileId ? { profileId: currentProfileId } : {}),
                traceId: turnTraceId,
                conversationId: traceSpec.conversationId,
                attempt: failoverAttempt + 1,
                source: "web",
              });
            }
          }
          throw acquireErr;
        }

        if (!acquired.page) {
          const noPageErr = new Error(
            `[${this.definition.logPrefix}] Không có trình duyệt khả dụng để thực thi tác vụ.`,
          );
          if (traceSpec && !turnSignal.aborted) {
            this.diagnostics.recordRuntimeError(noPageErr, {
              providerId: this.definition.id,
              ...(currentProfileId ? { profileId: currentProfileId } : {}),
              traceId: turnTraceId,
              conversationId: traceSpec.conversationId,
              attempt: failoverAttempt + 1,
              source: "web",
            });
          }
          throw noPageErr;
        }

        const traceSession = traceSpec
          ? this.traceRecorder.beginApiTurn({
              providerId: this.definition.id,
              ...(currentProfileId ? { profileId: currentProfileId } : {}),
              assistantName: this.definition.assistantName,
              modelId: traceSpec.modelId,
              endpoint: traceSpec.endpoint,
              operation: traceSpec.operation,
              threadId: traceSpec.threadId,
              turnTraceId,
              conversationKey,
              existingConversationId: traceSpec.conversationId,
              launcherReused: acquired.launcherReused,
              acquisitionKind: acquired.acquisitionKind,
              isNewConversation: !traceSpec.conversationId && !acquired.launcherReused,
              rawRequest: traceSpec.rawRequest ?? {
                endpoint: traceSpec.endpoint,
                operation: traceSpec.operation,
                modelId: traceSpec.modelId,
                prompt: traceSpec.promptText,
              },
            })
          : null;

        let finalStatus: WebTurnFinalStatus = "failed";
        let resolvedConvId = traceSpec?.conversationId;
        let traceError: unknown;
        let retryNextProfileId: string | undefined;
        let retryFailoverReason: "quota" | "auth" | undefined;
        let retrySameProfileAfterRefresh = false;
        let isAuthFailure = false;
        try {
          traceSession?.recordAttemptPrompt({
            attempt: failoverAttempt + 1,
            isRetry: failoverAttempt > 0,
            prompt: traceSpec?.promptText ?? "",
          });
          const result = await task({
            page: acquired.page,
            launcherReused: acquired.launcherReused,
            signal: turnSignal,
            heartbeat: acquired.heartbeat,
            profileId: currentProfileId,
            failoverAttempt,
          });
          finalStatus = "completed";
          if (failoverConfig) {
            this.failoverCoordinator.recordTurnSuccess({
              providerId: this.definition.id,
              modelId: failoverConfig.modelId,
              profileId: currentProfileId,
              threadId:
                failoverConfig.ignoreStickyForLoadBalance &&
                initialProfile.loadBalanced
                  ? undefined
                  : failoverConfig.threadId,
              tokensUsed: failoverConfig.estimateTokens?.(result),
            });
          }
          if (traceSpec) {
            const summary = traceSpec.summarizeResult?.(result);
            const previewText =
              summary?.preview || `[${traceSpec.operation}] completed`;
            resolvedConvId = summary?.conversationId ?? resolvedConvId;
            traceSession?.recordAttemptOutcome({
              sanitizedWebResponse: previewText,
              ...(summary?.outcomeMeta !== undefined
                ? { parsedProtocolResult: summary.outcomeMeta }
                : {}),
            });
            this.diagnostics.record(
              {
                providerId: this.definition.id,
                ...(currentProfileId ? { profileId: currentProfileId } : {}),
                category: "bridge",
                severity: "info",
                traceId: turnTraceId,
                traceFilePath: traceSession?.getFilePath(),
                conversationId: resolvedConvId,
                attempt: failoverAttempt + 1,
                source: "web",
              },
              {
                kind: "final_answer",
                content: previewText,
                rawResponse: previewText,
              },
            );
          }
          return result;
        } catch (error) {
          traceError = error;
          finalStatus = turnSignal.aborted ? "aborted" : "failed";
          traceSession?.recordAttemptOutcome({ error });
          retrySameProfileAfterRefresh = await this.trySilentRefreshOnAuthError({
            error,
            aborted: turnSignal.aborted,
            hasEmittedOutput: false,
            profileId: currentProfileId,
            descriptorPath: resolvedDescriptorPath,
            refreshedProfileIds,
            signal: turnSignal,
            traceId: turnTraceId,
            traceFilePath: traceSession?.getFilePath(),
            conversationId: resolvedConvId,
            attempt: failoverAttempt + 1,
          });
          if (!retrySameProfileAfterRefresh) {
            const failoverOutcome = this.tryHandleFailoverError({
              error,
              aborted: turnSignal.aborted,
              modelId: failoverConfig?.modelId ?? traceSpec?.modelId ?? "default",
              profileId: currentProfileId,
              threadId: failoverConfig?.threadId,
              pinnedByCaller:
                initialProfile.pinnedByCaller || failoverConfig?.pinned === true,
              attemptedProfileIds,
              hasEmittedOutput: false,
              descriptorPath: resolvedDescriptorPath,
              allowFailover: Boolean(failoverConfig),
              traceId: turnTraceId,
              traceFilePath: traceSession?.getFilePath(),
              conversationId: resolvedConvId,
              attempt: failoverAttempt + 1,
            });
            isAuthFailure = failoverOutcome.isAuthFailure;
            if (failoverOutcome.retryNextProfileId) {
              retryNextProfileId = failoverOutcome.retryNextProfileId;
              retryFailoverReason = failoverOutcome.reason;
            }
            if (!retryNextProfileId) {
              if (traceSpec && !turnSignal.aborted) {
                this.diagnostics.recordRuntimeError(error, {
                  providerId: this.definition.id,
                  ...(currentProfileId ? { profileId: currentProfileId } : {}),
                  traceId: turnTraceId,
                  traceFilePath: traceSession?.getFilePath(),
                  conversationId: resolvedConvId,
                  attempt: failoverAttempt + 1,
                  source: "web",
                });
              }
              throw error;
            }
          }
        } finally {
          traceSession?.finalize(finalStatus, resolvedConvId, traceError);
          const shouldRetainCompleted =
            typeof options?.retainOnCompleted === "function"
              ? options.retainOnCompleted({
                  profileId: currentProfileId,
                  loadBalanced: Boolean(initialProfile.loadBalanced),
                })
              : Boolean(options?.retainOnCompleted);
          await releaseWebTurnSurface({
            definition: this.definition,
            acquired,
            turnTraceId,
            finalStatus,
            conversationKey,
            retainOverride:
              retrySameProfileAfterRefresh || retryNextProfileId
                ? false
                : Boolean(shouldRetainCompleted && finalStatus === "completed"),
            ...(isAuthFailure ? { authenticationRequired: true } : {}),
            abortSignal: turnSignal,
            ops: this.lifecycleOps,
          });
        }

        if (retrySameProfileAfterRefresh) {
          continue;
        }
        if (retryNextProfileId) {
          const reasonLabel =
            retryFailoverReason === "auth"
              ? "hết phiên đăng nhập"
              : `hết hạn mức model '${failoverConfig!.modelId}'`;
          console.warn(
            `[${this.definition.logPrefix}] Profile '${currentProfileId || "default"}' ${reasonLabel}; tự động chuyển sang profile '${retryNextProfileId}' (ephemeral attempt=${failoverAttempt + 1}).`,
          );
          currentProfileId = retryNextProfileId;
          attemptedProfileIds.add(retryNextProfileId);
          continue;
        }
        break;
        } finally {
          releaseInFlight();
        }
      }
      throw new Error(
        `[${this.definition.logPrefix}] Ephemeral task exited unexpectedly without result`,
      );
    } finally {
      turnRegistration.finish();
    }
  }

  /**
   * Quét danh sách model khả dụng trực tiếp trên Web UI của provider thông qua một tab Launcher tạm,
   * đảm bảo không chen ngang lượt đang chạy (`ProviderBusyError`) và tự đóng tab sau khi quét xong.
   */
  async discoverModels(
    incoming: IncomingMeta = { headers: new Headers() },
  ): Promise<DiscoveredModelEntry[]> {
    const discover = this.definition.browser.discoverModels;
    if (typeof discover !== "function") {
      throw new Error(
        `[${this.definition.logPrefix}] Provider '${this.definition.id}' chưa cài đặt logic quét model.`,
      );
    }

    const requestedProfileId = resolveRequestedProfileId(incoming.headers);
    const discoveryKey = `${this.definition.id}:${requestedProfileId || "active"}`;
    const isBusy = requestedProfileId
      ? activeWebTurnRegistry.hasActiveTurnForProfile(
          this.definition.id,
          requestedProfileId,
        ) || inFlightDiscoveries.has(discoveryKey)
      : activeWebTurnRegistry.hasActiveTurnForProvider(this.definition.id) ||
        inFlightDiscoveries.has(discoveryKey);
    if (isBusy) {
      throw new ProviderBusyError(
        requestedProfileId
          ? `${this.definition.id}:${requestedProfileId}`
          : this.definition.id,
      );
    }

    inFlightDiscoveries.add(discoveryKey);
    try {
      const initialUrl = this.definition.browser.resolveInitialUrl?.({ modelId: "" });
      return await this.runEphemeralSurfaceTask(
        incoming,
        async ({ page, signal, heartbeat }) => {
          await heartbeat?.().catch(() => {});
          return await discover({ page, abortSignal: signal });
        },
        {
          ...(initialUrl ? { initialUrl } : {}),
          ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
          retainOnCompleted: false,
          omitConnectorIdentity: true,
        },
      );
    } finally {
      inFlightDiscoveries.delete(discoveryKey);
    }
  }

  /**
   * Kiểm tra thuần túy (không side-effect) xem lỗi hiện tại có an toàn để phục hồi 1 lần không:
   * - `BrowserComposerBusyError`: chưa hề bấm Send (nút Stop từ lượt cũ kẹt).
   * - `BrowserIdleTimeoutError` ở pha `awaiting_start` (chưa từng có tín hiệu khởi chạy,
   *   `networkState !== "in_flight"` và `hasNewResponse !== true`).
   * Tuyệt đối KHÔNG retry pha `generating_stall` kể cả khi `hasNewResponse === false`,
   * để tránh gửi đúp prompt khi model đang thinking sâu trên server.
   */
  private isEligibleForIdleTimeoutRecovery(params: {
    error: unknown;
    aborted: boolean;
    hasEmittedOutput: boolean;
    recoveriesUsed: number;
  }): boolean {
    if (params.aborted || params.hasEmittedOutput || params.recoveriesUsed >= 1) {
      return false;
    }

    if (params.error instanceof BrowserComposerBusyError) {
      return true;
    }

    return (
      params.error instanceof BrowserIdleTimeoutError &&
      params.error.context?.phase === "awaiting_start" &&
      params.error.context?.networkState !== "in_flight" &&
      params.error.context?.hasNewResponse !== true
    );
  }

  /**
   * Phục hồi 1 lần an toàn (Phương án A) khi thỏa `isEligibleForIdleTimeoutRecovery`.
   */
  private tryScheduleIdleTimeoutRecovery(params: {
    error: unknown;
    aborted: boolean;
    hasEmittedOutput: boolean;
    recoveriesUsed: number;
    profileId?: string;
    traceId: string;
    traceFilePath?: string;
    conversationId?: string;
    attempt: number;
  }): boolean {
    if (!this.isEligibleForIdleTimeoutRecovery(params)) {
      return false;
    }

    const rawMsg =
      params.error instanceof Error
        ? params.error.message
        : String(params.error);
    console.warn(
      `[${this.definition.logPrefix}] Tự phục hồi 1 lần (hủy tab cũ và tải sạch lại) sau lỗi an toàn chưa có phản hồi mới: ${rawMsg}`,
    );
    this.diagnostics.recordRuntimeEvent({
      providerId: this.definition.id,
      ...(params.profileId ? { profileId: params.profileId } : {}),
      category: "browser",
      severity: "warn",
      errorCode: "BROWSER_IDLE_TIMEOUT_RECOVERY",
      errorMessage: rawMsg,
      traceId: params.traceId,
      traceFilePath: params.traceFilePath,
      conversationId: params.conversationId,
      attempt: params.attempt,
      source: "web",
    });
    return true;
  }

  /**
   * Kiểm tra hạn mức sử dụng trực tiếp trên Web UI / API nội bộ của provider cho một profile cụ thể
   * thông qua tab Launcher tạm (không chen ngang lượt đang chạy, không đổi activeProfileId).
   */
  async checkUsageLimit(
    request: UsageLimitCheckRequest = {},
    incoming: IncomingMeta = { headers: new Headers() },
  ): Promise<ProviderLimitCheckResult> {
    const checker = this.definition.browser.checkUsageLimit;
    if (typeof checker !== "function") {
      throw new Error(
        `[${this.definition.logPrefix}] Provider '${this.definition.id}' chưa hỗ trợ kiểm tra limit trực tiếp.`,
      );
    }

    const profileId = request.profileId?.trim().toLowerCase() || "default";
    const lockKey = `${this.definition.id}::${profileId}`;
    if (
      activeWebTurnRegistry.hasActiveTurnForProvider(this.definition.id) ||
      inFlightLimitChecks.has(lockKey)
    ) {
      throw new ProviderBusyError(this.definition.id);
    }

    inFlightLimitChecks.add(lockKey);
    try {
      const initialUrl =
        this.definition.browser.usageLimitUrl ??
        this.definition.browser.resolveInitialUrl?.({ modelId: "" });
      return await this.runEphemeralSurfaceTask(
        incoming,
        async ({ page, signal, heartbeat }) => {
          await heartbeat?.().catch(() => {});
          return await checker({ page, abortSignal: signal });
        },
        {
          ...(initialUrl ? { initialUrl } : {}),
          profileId,
          retainOnCompleted: false,
          omitConnectorIdentity: true,
        },
      );
    } finally {
      inFlightLimitChecks.delete(lockKey);
    }
  }
}
