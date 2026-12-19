import { randomUUID } from "node:crypto";
import { hasActualPriorAssistantReply, type ProviderAdapter } from "../base";
import type { CodexParsedRequest } from "../../types";
import { computeAccurateTurnUsage } from "../../usage";
import { CodexPayloadNormalizer, CodexRawPayload } from "../web/normalization";
import { isStructuredJsonOutputTurn } from "../web/prompt";
import { WebProviderAdapter } from "../web/web-provider-adapter";
import type { WebAttachmentExtractContext } from "../web/definition";
import {
  ClaudeBrowserWorker,
  isClaudeGenerationRequest,
  type ClaudeBrowserRunOptions,
  type ClaudeTurnResult,
} from "./claude-browser-worker";
import {
  ClaudeClipboardSalvage,
  normalizeCopiedClaudeSnippet,
  selectPreferredClaudeResponse,
} from "./claude-clipboard-salvage";
import {
  ClaudeDomObserver,
  detectClaudeSafeguardPausedError,
  detectClaudeUsageLimitError,
  type ClaudeDomStatus,
  type ClaudeObserverRuntimeState,
  type ClaudeResponseBaseline,
  type ClaudeResponseObservation,
} from "./claude-dom-observer";
import {
  ClaudeCapabilityPicker,
  parseClaudeTriggerLabel,
  type ClaudeCapabilityEnsureOptions,
  type ClaudeCapabilityResult,
  type ClaudeTriggerState,
} from "./capability-picker";
import {
  ClaudeAttachments,
  claudeImageFilePayloads,
  type ClaudeAttachmentOptions,
  type ClaudeAttachmentPayload,
} from "./attachments";
import { claudeConversationKey } from "./conversation-key";
import {
  buildClaudeConversationUrl,
  CLAUDE_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  CLAUDE_HOME_URL,
  CLAUDE_ORIGIN,
  isClaudeAuthUrl,
  normalizeClaudeConversationId,
  parseClaudeConversationId,
  waitForClaudeConversationId,
} from "./conversation-url";
import {
  buildClaudeDiscoveredModels,
  ClaudeModelDiscovery,
  normalizeClaudeSlugFromLabel,
  type RawClaudeDomModelItem,
} from "./model-discovery";
import {
  CLAUDE_DEFAULT_MODEL_SLUG,
  ClaudeModelProvider,
  type ClaudeCapabilityTarget,
  type ClaudeEffortLevel,
  type ClaudeModelRouteDefinition,
} from "./model-provider";
import { CLAUDE_SELECTORS } from "./selectors";

export {
  ClaudeBrowserWorker,
  isClaudeGenerationRequest,
  type ClaudeBrowserRunOptions,
  type ClaudeTurnResult,
};
export {
  ClaudeClipboardSalvage,
  normalizeCopiedClaudeSnippet,
  selectPreferredClaudeResponse,
};
export {
  ClaudeDomObserver,
  detectClaudeSafeguardPausedError,
  detectClaudeUsageLimitError,
  type ClaudeDomStatus,
  type ClaudeObserverRuntimeState,
  type ClaudeResponseBaseline,
  type ClaudeResponseObservation,
};
export {
  ClaudeCapabilityPicker,
  parseClaudeTriggerLabel,
  type ClaudeCapabilityEnsureOptions,
  type ClaudeCapabilityResult,
  type ClaudeTriggerState,
};
export {
  ClaudeAttachments,
  claudeImageFilePayloads,
  type ClaudeAttachmentOptions,
  type ClaudeAttachmentPayload,
};
export { claudeConversationKey };
export {
  buildClaudeConversationUrl,
  CLAUDE_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  CLAUDE_HOME_URL,
  CLAUDE_ORIGIN,
  isClaudeAuthUrl,
  normalizeClaudeConversationId,
  parseClaudeConversationId,
  waitForClaudeConversationId,
};
export {
  buildClaudeDiscoveredModels,
  ClaudeModelDiscovery,
  normalizeClaudeSlugFromLabel,
  type RawClaudeDomModelItem,
};
export {
  CLAUDE_DEFAULT_MODEL_SLUG,
  ClaudeModelProvider,
  type ClaudeCapabilityTarget,
  type ClaudeEffortLevel,
  type ClaudeModelRouteDefinition,
};
export { CLAUDE_SELECTORS };

function shouldIncludeClaudeAttachments(
  context: WebAttachmentExtractContext,
): boolean {
  if (
    context.isPostSubmitRetry === true ||
    context.retryKind === "format" ||
    context.retryKind === "tool_describe" ||
    context.retryKind === "tool_recovery"
  ) {
    return false;
  }

  if (
    context.originalMessageSubmitted === true &&
    context.isNewConversation !== true
  ) {
    return false;
  }

  if (
    context.isNewConversation === true ||
    context.retryKind === "initial" ||
    context.retryKind === "pre_submit" ||
    context.retryKind === "transport" ||
    context.retryKind === "failover" ||
    context.originalMessageSubmitted === false
  ) {
    return true;
  }

  return context.attempt === 0;
}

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

/**
 * Adapter Claude Web (`claude.ai`) điều phối qua `WebTurnEngine`
 * và thực thi trực tiếp qua Playwright CDP trên tab Launcher.
 */
export class ClaudeAdapter extends WebProviderAdapter {
  override readonly name = "claude";
  private readonly worker: ClaudeBrowserWorker;

  constructor() {
    const worker = new ClaudeBrowserWorker();
    const modelDiscovery = new ClaudeModelDiscovery();
    super({
      id: "claude",
      assistantName: "Claude",
      logPrefix: "claude-adapter",
      abortMessage: "Claude turn aborted before start",
      policies: {
        launcherFailureMode: "fail-closed",
        enableEarlyExitOnFinalAnswer: true,
        enableToolLoopGuard: true,
        emitErrorEventOnFailure: true,
        errorMessagePrefix: "[Claude]",
        rethrowError: false,
        abortedTurnMessage: "Claude turn aborted",
        maxPromptChars: 120_000,
      },
      conversation: {
        resolveConversationKey: ({ parsed, incoming, turnTraceId }) => {
          if (isEphemeralStructuredTurn(parsed)) {
            return claudeConversationKey(
              parsed,
              `ephemeral:${turnTraceId || randomUUID()}`,
            );
          }
          const rawPayload = CodexRawPayload.from(parsed._rawBody || parsed);
          const rawConversationKey =
            incoming.headers.get("x-codex-conversation-key") ||
            rawPayload.getThreadId() ||
            undefined;
          return claudeConversationKey(parsed, rawConversationKey);
        },
        resolveState: ({ leaseConversationId, launcherReused }) => {
          const existingConversationId =
            normalizeClaudeConversationId(leaseConversationId);
          return {
            existingConversationId,
            isNewConversation: !launcherReused && !existingConversationId,
          };
        },
        onConversationUpdated: ({ conversationId }) =>
          normalizeClaudeConversationId(conversationId),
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
            normalizeClaudeConversationId(activeConversationId);
          return {
            connectorBound: Boolean(normalizedId),
            ...(normalizedId ? { conversationId: normalizedId } : {}),
            retain: true,
          };
        },
      },
      capability: {
        resolveReasoningEffort: (parsed) => parsed.options.reasoning || "medium",
      },
      attachments: {
        maxInputImages: 3,
        supportsTextDocumentAttachment: true,
        extractAttachments: (context) => {
          if (!shouldIncludeClaudeAttachments(context)) return [];
          const { parsed, normalized } = context;
          if (normalized) return (normalized.images ?? []).slice(0, 3);
          const payload = CodexRawPayload.from(parsed._rawBody || parsed);
          return (
            CodexPayloadNormalizer.normalize(payload, { maxImages: 3 })
              .images ?? []
          );
        },
      },
      browser: {
        launcherProviderId: "claude",
        connectorIdentity: "claude",
        resolveSurfaceId: (descriptor, leaseSurfaceId) =>
          leaseSurfaceId ||
          descriptor.providerSurfaceIds?.claude ||
          descriptor.surfaceId,
        resolveInitialUrl: ({ existingConversationId }) =>
          existingConversationId
            ? buildClaudeConversationUrl(existingConversationId)
            : CLAUDE_HOME_URL,
        executeTurn: async ({
          page,
          prompt,
          parsed,
          incoming,
          conversationKey,
          existingConversationId,
          launcherReused,
          forceReloadConversation,
          isNewConversation,
          retain,
          attachments,
          documentAttachments,
          fallbackPromptWithoutDocuments,
          streamIncremental,
          onChunk,
          onTextSnapshot,
          heartbeat,
        }) => {
          if (!page) {
            throw new Error(
              "[claude-adapter] Không có Playwright Page kết nối CDP tới Launcher.",
            );
          }
          return worker.executeTurn(page, {
            prompt,
            onChunk: onChunk ?? (() => {}),
            onTextSnapshot,
            streamIncremental: streamIncremental === true,
            signal: incoming.abortSignal,
            conversationKey,
            existingConversationId,
            launcherReused,
            ...(forceReloadConversation ? { forceReloadConversation } : {}),
            isNewConversation,
            retain,
            heartbeat,
            modelSlug: parsed.modelId,
            reasoning: parsed.options.reasoning,
            images: attachments,
            ...(documentAttachments && documentAttachments.length > 0
              ? {
                  documents: documentAttachments,
                  ...(fallbackPromptWithoutDocuments !== undefined
                    ? { fallbackPromptWithoutDocuments }
                    : {}),
                }
              : {}),
          });
        },
        discoverModels: async ({ page, abortSignal }) =>
          await modelDiscovery.discoverModels(page, abortSignal),
      },
      response: {
        createCallId: () =>
          `call_claude_${Math.random().toString(36).slice(2, 10)}`,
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
            providerReportedTokens,
          }).usage,
      },
    });
    this.worker = worker;
  }
}

/**
 * Factory khởi tạo đối tượng `ClaudeAdapter`.
 */
export function createClaudeAdapter(): ProviderAdapter {
  return new ClaudeAdapter();
}
