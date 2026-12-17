import { randomUUID } from "node:crypto";
import {
  hasActualPriorAssistantReply,
  type IncomingMeta,
  type ManagedTurnResult,
  type ProviderAdapter,
} from "../base";
import type { AdapterEvent, CodexParsedRequest } from "../../types";
import { computeAccurateTurnUsage } from "../../usage";
import type { ProviderReportedTokens } from "../../usage/types";
import { CodexPayloadNormalizer, CodexRawPayload } from "../web/normalization";
import { isStructuredJsonOutputTurn } from "../web/prompt";
import { WebProviderAdapter } from "../web/web-provider-adapter";
import {
  DuckAiAttachments,
  duckAiImageFilePayloads,
  type DuckAiAttachmentPayload,
} from "./attachments";
import {
  DuckAiCapabilityPicker,
  type DuckAiCapabilityResult,
} from "./capability-picker";
import {
  buildDuckAiCustomizationSyncPlan,
  DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS,
  DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS,
  DUCK_AI_CUSTOMIZATION_ACTIVE_KEY,
  DUCK_AI_CUSTOMIZATION_STORAGE_KEY,
  DuckAiCustomizeResponsesHelper,
} from "./customize-responses-helper";
import { duckAiConversationKey } from "./conversation-key";
import {
  buildDuckAiConversationUrl,
  DUCK_AI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  DUCK_AI_HOME_URL,
  DUCK_AI_ORIGIN,
  isDuckAiOriginUrl,
  normalizeDuckAiConversationId,
  parseDuckAiConversationId,
  waitForDuckAiConversationId,
} from "./conversation-url";
import {
  clampDuckAiPromptLength,
  DUCK_AI_COMPOSER_SAFE_MAX_CHARS,
  DuckAiBrowserWorker,
  isDuckAiGenerationRequest,
  type DuckAiBrowserRunOptions,
  type DuckAiTurnResult,
} from "./duck-ai-browser-worker";
import {
  DuckAiClipboardSalvage,
  normalizeCopiedDuckAiSnippet,
  selectPreferredDuckAiResponse,
} from "./duck-ai-clipboard-salvage";
import {
  detectDuckAiDailyLimitError,
  DuckAiDomObserver,
  parseDuckAiConversationLimitPercent,
  restoreWebResponseOpeningTagFromCodeHeader,
  type DuckAiDomStatus,
  type DuckAiObserverRuntimeState,
  type DuckAiResponseBaseline,
  type DuckAiResponseObservation,
} from "./duck-ai-dom-observer";
import { DuckAiCompactionHandler } from "./duck-ai-compaction-handler";
import {
  buildDuckAiDiscoveredModels,
  DuckAiModelDiscovery,
  normalizeDuckAiSlugFromLabel,
  type RawDuckAiDomModelItem,
} from "./model-discovery";
import {
  DUCK_AI_DEFAULT_MODEL_SLUG,
  DuckAiModelProvider,
  type DuckAiCapabilityTarget,
  type DuckAiModelRouteDefinition,
  type DuckAiReasoningMode,
} from "./model-provider";
import { DUCK_AI_SELECTORS } from "./selectors";

export const DUCK_AI_MAX_PROMPT_CHARS = 15_500;

export {
  clampDuckAiPromptLength,
  DUCK_AI_COMPOSER_SAFE_MAX_CHARS,
  DuckAiBrowserWorker,
  isDuckAiGenerationRequest,
  type DuckAiBrowserRunOptions,
  type DuckAiTurnResult,
};
export {
  DuckAiClipboardSalvage,
  normalizeCopiedDuckAiSnippet,
  selectPreferredDuckAiResponse,
};
export {
  detectDuckAiDailyLimitError,
  DuckAiDomObserver,
  parseDuckAiConversationLimitPercent,
  restoreWebResponseOpeningTagFromCodeHeader,
  type DuckAiDomStatus,
  type DuckAiObserverRuntimeState,
  type DuckAiResponseBaseline,
  type DuckAiResponseObservation,
};
export { DuckAiCompactionHandler };
export { DuckAiCapabilityPicker, type DuckAiCapabilityResult };
export {
  buildDuckAiCustomizationSyncPlan,
  DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS,
  DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS,
  DUCK_AI_CUSTOMIZATION_ACTIVE_KEY,
  DUCK_AI_CUSTOMIZATION_STORAGE_KEY,
  DuckAiCustomizeResponsesHelper,
};
export {
  DuckAiAttachments,
  duckAiImageFilePayloads,
  type DuckAiAttachmentPayload,
};
export { duckAiConversationKey };
export {
  buildDuckAiConversationUrl,
  DUCK_AI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  DUCK_AI_HOME_URL,
  DUCK_AI_ORIGIN,
  isDuckAiOriginUrl,
  normalizeDuckAiConversationId,
  parseDuckAiConversationId,
  waitForDuckAiConversationId,
};
export {
  DUCK_AI_DEFAULT_MODEL_SLUG,
  DuckAiModelProvider,
  type DuckAiCapabilityTarget,
  type DuckAiModelRouteDefinition,
  type DuckAiReasoningMode,
};
export { DUCK_AI_SELECTORS };
export {
  buildDuckAiDiscoveredModels,
  DuckAiModelDiscovery,
  normalizeDuckAiSlugFromLabel,
  type RawDuckAiDomModelItem,
};

function isEphemeralStructuredTurn(
  parsed?: CodexParsedRequest,
  hasPriorAssistantReply?: boolean,
  hasToolResults?: boolean,
): boolean {
  if (!parsed) return false;
  const priorAssistant =
    hasPriorAssistantReply ??
    hasActualPriorAssistantReply(parsed.context?.messages);
  const trailingTools =
    hasToolResults ??
    parsed.context?.messages?.some((message) => message.role === "toolResult") ??
    false;
  return isStructuredJsonOutputTurn(parsed, trailingTools) && !priorAssistant;
}

function resolveAdapterConversationKey(
  parsed: CodexParsedRequest,
  incoming: IncomingMeta,
  turnTraceId?: string,
): string | undefined {
  if (isEphemeralStructuredTurn(parsed)) {
    return duckAiConversationKey(
      parsed,
      `ephemeral:${turnTraceId || randomUUID()}`,
    );
  }
  const rawPayload = CodexRawPayload.from(parsed._rawBody || parsed);
  const rawConversationKey =
    incoming.headers.get("x-codex-conversation-key") ||
    rawPayload.getThreadId() ||
    undefined;
  return duckAiConversationKey(parsed, rawConversationKey);
}

function sanitizeDuckAiReportedTokens(
  providerReportedTokens?:
    | ProviderReportedTokens
    | ManagedTurnResult["providerReportedTokens"],
): ProviderReportedTokens | undefined {
  if (!providerReportedTokens) return undefined;
  if (
    providerReportedTokens.source !== "duck-ai-dom" &&
    providerReportedTokens.source !== "ai-studio-dom"
  ) {
    return undefined;
  }
  const normalized: ProviderReportedTokens = {
    ...providerReportedTokens,
    source: providerReportedTokens.source,
  };
  if (
    normalized.source === "duck-ai-dom" &&
    normalized.beforeContextTokens === undefined
  ) {
    return {
      ...normalized,
      turnDeltaTokens: undefined,
    };
  }
  return normalized;
}

/**
 * Adapter Duck.ai (`https://duck.ai/`) điều phối qua `WebTurnEngine`
 * và thực thi trực tiếp qua Playwright CDP trên tab Launcher.
 */
export class DuckAiAdapter extends WebProviderAdapter {
  override readonly name = "duck-ai";
  private readonly compactionHandler = new DuckAiCompactionHandler();

  constructor() {
    const worker = new DuckAiBrowserWorker();
    const modelDiscovery = new DuckAiModelDiscovery();
    const compactionHandler = new DuckAiCompactionHandler();
    super({
      id: "duck-ai",
      assistantName: "Duck.ai",
      logPrefix: "duck-ai-adapter",
      abortMessage: "Duck.ai turn aborted before start",
      policies: {
        launcherFailureMode: "fail-closed",
        enableEarlyExitOnFinalAnswer: true,
        enableToolLoopGuard: true,
        emitErrorEventOnFailure: true,
        errorMessagePrefix: "[Duck.ai]",
        rethrowError: false,
        abortedTurnMessage: "Duck.ai turn aborted",
        maxPromptChars: DUCK_AI_MAX_PROMPT_CHARS,
      },
      conversation: {
        resolveConversationKey: ({ parsed, incoming, turnTraceId }) =>
          resolveAdapterConversationKey(parsed, incoming, turnTraceId),
        resolveState: ({ leaseConversationId, launcherReused }) => {
          const existingConversationId =
            normalizeDuckAiConversationId(leaseConversationId);
          return {
            existingConversationId,
            isNewConversation: !launcherReused && !existingConversationId,
          };
        },
        onConversationUpdated: ({ conversationId }) =>
          normalizeDuckAiConversationId(conversationId),
        resolveEndTurnBinding: ({
          finalStatus,
          activeConversationId,
          parsed,
          hasPriorAssistantReply,
          hasToolResults,
        }) => {
          if (
            finalStatus !== "completed" ||
            isEphemeralStructuredTurn(
              parsed,
              hasPriorAssistantReply,
              hasToolResults,
            )
          ) {
            return {
              connectorBound: false,
              retain: false,
            };
          }
          const normalizedId =
            normalizeDuckAiConversationId(activeConversationId);
          return {
            connectorBound: Boolean(normalizedId),
            ...(normalizedId ? { conversationId: normalizedId } : {}),
            retain: true,
          };
        },
      },
      capability: {
        resolveReasoningEffort: (parsed) => parsed.options.reasoning || "low",
      },
      attachments: {
        maxInputImages: 3,
        extractAttachments: ({ parsed, attempt, normalized }) => {
          if (attempt !== 0) return [];
          if (normalized) return normalized.images ?? [];
          const payload = CodexRawPayload.from(parsed._rawBody || parsed);
          return (
            CodexPayloadNormalizer.normalize(payload, { maxImages: 3 })
              .images ?? []
          );
        },
      },
      browser: {
        launcherProviderId: "duck-ai",
        connectorIdentity: "duck-ai",
        resolveSurfaceId: (descriptor, leaseSurfaceId) =>
          leaseSurfaceId ||
          descriptor.providerSurfaceIds?.["duck-ai"] ||
          descriptor.surfaceId,
        resolveInitialUrl: ({ existingConversationId }) =>
          existingConversationId
            ? buildDuckAiConversationUrl(existingConversationId)
            : DUCK_AI_HOME_URL,
        executeTurn: async ({
          page,
          prompt,
          attempt,
          parsed,
          incoming,
          turnMode,
          conversationKey,
          existingConversationId,
          launcherReused,
          forceReloadConversation,
          isNewConversation,
          retain,
          attachments,
          streamIncremental,
          onChunk,
          onTextSnapshot,
          heartbeat,
        }) => {
          if (!page) {
            throw new Error(
              "[duck-ai-adapter] Không có Playwright Page kết nối CDP tới Launcher.",
            );
          }
          let effectivePrompt = prompt;
          if (attempt === 0 && !isNewConversation) {
            const trailingSummary =
              compactionHandler.extractTrailingCompactionSummary(parsed);
            if (trailingSummary) {
              effectivePrompt = clampDuckAiPromptLength(
                compactionHandler.buildPostCompactionContinuationPrompt(
                  trailingSummary,
                ),
                DUCK_AI_MAX_PROMPT_CHARS,
              );
            }
          }
          return worker.executeTurn(page, {
            prompt: effectivePrompt,
            onChunk: onChunk ?? (() => {}),
            onTextSnapshot,
            streamIncremental: streamIncremental === true,
            signal: incoming.abortSignal,
            conversationKey,
            existingConversationId,
            launcherReused,
            ...(forceReloadConversation ? { forceReloadConversation } : {}),
            isNewConversation: attempt === 0 ? isNewConversation : false,
            retain,
            heartbeat,
            modelSlug: parsed.modelId,
            reasoning: parsed.options.reasoning,
            images: attachments,
            turnMode,
          });
        },
        discoverModels: async ({ page }) => await modelDiscovery.discoverModels(page),
      },
      response: {
        createCallId: () =>
          `call_duck_ai_${Math.random().toString(36).slice(2, 10)}`,
        includeDetailedDoneEvent: true,
        toolCallStopReason: "tool_use",
        toolCallEndTurn: false,
        computeUsage: ({
          initialPrompt,
          lastRaw,
          prompts,
          rawOutputs,
          providerReportedTokens,
        }) =>
          computeAccurateTurnUsage({
            prompts: prompts ?? [initialPrompt],
            rawOutputs: rawOutputs ?? [lastRaw],
            providerReportedTokens: sanitizeDuckAiReportedTokens(
              providerReportedTokens,
            ),
          }).usage,
      },
    });
  }

  override async runTurn(
    parsed: CodexParsedRequest,
    incoming: IncomingMeta,
    emit: (event: AdapterEvent) => void,
  ): Promise<void> {
    if (parsed._compactionRequest !== true) {
      await super.runTurn(parsed, incoming, emit);
      return;
    }

    if (incoming.abortSignal?.aborted) {
      emit({ type: "error", message: "[Duck.ai] Duck.ai turn aborted before start" });
      return;
    }

    const payload = CodexRawPayload.from(parsed._rawBody || parsed);
    const normalized = CodexPayloadNormalizer.normalize(payload, {
      parsed,
      maxImages: 3,
    });

    if (
      this.compactionHandler.isAutoMidTurnCompaction(
        parsed,
        normalized,
        incoming.headers,
      )
    ) {
      const summary =
        this.compactionHandler.buildLocalCompactionSummary(normalized);
      emit({ type: "text_delta", text: summary });
      emit({
        type: "done",
        finalText: summary,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      });
      return;
    }

    const localFallback =
      this.compactionHandler.buildLocalCompactionSummary(normalized);
    const conversationKey =
      resolveAdapterConversationKey(parsed, incoming) ||
      duckAiConversationKey(parsed, randomUUID()) ||
      `duck-ai-compact-${randomUUID()}`;
    const isNewConversation = !hasActualPriorAssistantReply(
      parsed.context?.messages,
    );
    const prompt = this.compactionHandler.buildManualCompactionPrompt(
      normalized,
      isNewConversation,
      DUCK_AI_MAX_PROMPT_CHARS,
    );

    let managed: ManagedTurnResult | null = null;
    try {
      managed = await this.runManagedTurn(
        {
          modelId: parsed.modelId,
          prompt,
          reasoning: parsed.options.reasoning,
          conversationKey,
          retain: true,
          streamIncremental: false,
        },
        incoming,
      );
    } catch (error) {
      if (
        incoming.abortSignal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        emit({
          type: "error",
          message: "[Duck.ai] Duck.ai turn aborted",
        });
        return;
      }
      console.warn(
        `[duck-ai-adapter] Manual compaction runManagedTurn lỗi, fallback sang local checkpoint: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const cleanSummary = managed
      ? this.compactionHandler.extractCleanCompactionSummary(managed.rawResponse)
      : null;
    const summary = cleanSummary || localFallback;
    const usage = managed
      ? computeAccurateTurnUsage({
          prompts: [prompt],
          rawOutputs: [managed.rawResponse],
          providerReportedTokens: sanitizeDuckAiReportedTokens(
            managed.providerReportedTokens,
          ),
          modelId: parsed.modelId,
        }).usage
      : { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    emit({ type: "text_delta", text: summary });
    emit({
      type: "done",
      finalText: summary,
      usage,
    });
  }
}

/**
 * Factory khởi tạo đối tượng `DuckAiAdapter`.
 */
export function createDuckAiAdapter(): ProviderAdapter {
  return new DuckAiAdapter();
}
