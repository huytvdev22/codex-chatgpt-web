import { randomUUID } from "node:crypto";
import {
  hasActualPriorAssistantReply,
  resolveRequestedProfileId,
  type IncomingMeta,
  type ProviderAdapter,
  type SpeechTurnRequest,
  type SpeechTurnResult,
} from "../base";
import type { CodexParsedRequest } from "../../types";
import { computeAccurateTurnUsage } from "../../usage";
import { CodexRawPayload } from "../web/normalization";
import { isStructuredJsonOutputTurn } from "../web/prompt";
import { WebProviderAdapter } from "../web/web-provider-adapter";
import { AiStudioModelDiscovery } from "./model-discovery";
import { AiStudioBrowserWorker } from "./ai-studio-browser-worker";
import {
  AI_STUDIO_DEFAULT_TTS_MODEL,
  AiStudioSpeechWorker,
  buildAiStudioSpeechUrl,
} from "./ai-studio-speech-worker";
import {
  buildSpeechConversationKeySource,
  SpeechSurfaceSlotPool,
  type SpeechSurfaceSlotLease,
} from "./speech-surface-slot-pool";
import { aiStudioConversationKey } from "./conversation-key";
import {
  buildAiStudioConversationUrl,
  buildAiStudioNewChatUrl,
} from "./conversation-url";
import { AI_STUDIO_DEFAULT_MODEL_SLUG } from "./model-provider";

export {
  AI_STUDIO_FAST_INSERT_CHAR_THRESHOLD,
  AI_STUDIO_FAST_INSERT_LINE_THRESHOLD,
  AiStudioBrowserWorker,
  isAiStudioGenerationRequest,
  resolveAiStudioSubmitShortcut,
  selectPreferredAiStudioResponse,
  shouldUseFastAiStudioDomInsert,
  type AiStudioBrowserRunOptions,
  type AiStudioTurnResult,
} from "./ai-studio-browser-worker";
export {
  AiStudioSpeechWorker,
  AI_STUDIO_DEFAULT_TTS_MODEL,
  buildAiStudioSpeechUrl,
  isTransientAiStudioSpeechError,
  orderSpeakersByTranscript,
  parseGeminiSpeechScript,
  type AiStudioSpeechResult,
  type AiStudioSpeechRunOptions,
  type ParsedSpeechScript,
  type SpeechSpeakerConfig,
} from "./ai-studio-speech-worker";
export {
  AI_STUDIO_DEFAULT_DISABLED_TOOLS,
  AiStudioCapabilityPicker,
  type AiStudioCapabilityResult,
  type AiStudioCapabilityTarget,
  type AiStudioToolToggleSpec,
  type AiStudioToolsDisableResult,
} from "./capability-picker";
export {
  AI_STUDIO_DEFAULT_MODEL_SLUG,
  AiStudioModelProvider,
  type AiStudioModelRouteDefinition,
  type AiStudioThinkingLevel,
} from "./model-provider";
export { aiStudioConversationKey } from "./conversation-key";
export {
  AI_STUDIO_AUTH_REQUIRED_MESSAGE,
  AI_STUDIO_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  AI_STUDIO_NEW_CHAT_URL,
  AI_STUDIO_ORIGIN,
  AiStudioAuthRequiredError,
  assertAiStudioNotAuthRedirect,
  assertAiStudioPageAuthenticated,
  buildAiStudioConversationUrl,
  buildAiStudioNewChatUrl,
  detectAiStudioSignedOutDom,
  isAiStudioAuthRequiredError,
  isAiStudioAuthUrl,
  isPassiveGoogleAuthUrl,
  normalizeAiStudioConversationId,
  parseAiStudioConversationId,
  waitForAiStudioConversationId,
  waitForLocatorOrAuthRedirect,
} from "./conversation-url";
export {
  AiStudioModelDiscovery,
  buildAiStudioDiscoveredModels,
  normalizeAiStudioRemoteModelId,
  parseAiStudioContextWindow,
} from "./model-discovery";
export {
  buildSpeechConversationKeySource,
  SpeechSurfaceSlotPool,
  type SpeechSurfaceSlotLease,
} from "./speech-surface-slot-pool";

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
 * Adapter Google AI Studio Web (`aistudio.google.com`) điều phối qua `WebTurnEngine`
 * và thực thi trực tiếp qua Playwright CDP trên tab Launcher.
 */
export class AiStudioAdapter extends WebProviderAdapter {
  override readonly name = "ai-studio";
  private readonly worker: AiStudioBrowserWorker;
  private readonly speechWorker = new AiStudioSpeechWorker();
  private readonly speechSlotPool: SpeechSurfaceSlotPool;

  constructor(
    speechSlotPool: SpeechSurfaceSlotPool = SpeechSurfaceSlotPool.getInstance(),
  ) {
    const worker = new AiStudioBrowserWorker();
    const modelDiscovery = new AiStudioModelDiscovery();
    super({
      id: "ai-studio",
      assistantName: "Gemini",
      logPrefix: "ai-studio-adapter",
      abortMessage: "AI Studio turn aborted before start",
      policies: {
        launcherFailureMode: "fail-closed",
        enableEarlyExitOnFinalAnswer: true,
        enableToolLoopGuard: true,
        emitErrorEventOnFailure: true,
        errorMessagePrefix: "[AI Studio]",
        rethrowError: false,
        abortedTurnMessage: "AI Studio turn aborted",
        maxPromptChars: 350_000,
      },
      conversation: {
        resolveConversationKey: ({ parsed, incoming, turnTraceId }) => {
          if (isEphemeralStructuredTurn(parsed)) {
            return aiStudioConversationKey(
              parsed,
              `ephemeral:${turnTraceId || randomUUID()}`,
            );
          }
          const rawPayload = CodexRawPayload.from(parsed._rawBody || parsed);
          const rawConversationKey =
            incoming.headers.get("x-codex-conversation-key") ||
            rawPayload.getThreadId() ||
            undefined;
          return aiStudioConversationKey(parsed, rawConversationKey);
        },
        resolveState: ({
          leaseConversationId,
          launcherReused,
        }) => ({
          existingConversationId: leaseConversationId,
          isNewConversation:
            !launcherReused &&
            !leaseConversationId,
        }),
        onConversationUpdated: ({ conversationId }) => conversationId,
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
          return {
            connectorBound: Boolean(activeConversationId),
            ...(activeConversationId ? { conversationId: activeConversationId } : {}),
            retain: true,
          };
        },
      },
      attachments: {
        maxInputImages: 3,
      },
      browser: {
        launcherProviderId: "ai-studio",
        resolveSurfaceId: (descriptor, leaseSurfaceId) =>
          leaseSurfaceId || descriptor.providerSurfaceIds?.["ai-studio"] || descriptor.surfaceId,
        resolveInitialUrl: ({ modelId, existingConversationId }) => {
          if (existingConversationId) {
            return buildAiStudioConversationUrl(existingConversationId);
          }
          return buildAiStudioNewChatUrl(modelId);
        },
        executeTurn: async ({
          page,
          prompt,
          attempt,
          parsed,
          incoming,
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
              "[ai-studio-adapter] Không có Playwright Page kết nối CDP tới Launcher.",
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
            isNewConversation: attempt === 0 ? isNewConversation : false,
            retain,
            heartbeat,
            modelSlug: parsed.modelId,
            reasoning: parsed.options.reasoning,
            images: attachments,
          });
        },
        discoverModels: async ({ page }) => await modelDiscovery.discoverModels(page),
      },
      response: {
        createCallId: () => `call_aistudio_${Math.random().toString(36).slice(2, 10)}`,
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
    this.speechSlotPool = speechSlotPool;
  }

  /**
   * Thực thi tác vụ Text-to-Speech / Podcast trên giao diện `/generate-speech`,
   * tái sử dụng tab Launcher đã giữ lại theo model khi lượt trước thành công
   * và đóng bỏ tab nếu gặp lỗi để lượt sau mở tab sạch mới.
   */
  async runSpeechTurn(
    request: SpeechTurnRequest,
    incoming: IncomingMeta,
  ): Promise<SpeechTurnResult> {
    const cleanModel =
      request.modelId.replace(/^ai-studio\//i, "").trim() ||
      AI_STUDIO_DEFAULT_TTS_MODEL;
    const profileId =
      request.profileId?.trim().toLowerCase() ||
      resolveRequestedProfileId(incoming.headers);
    const explicitConversationKey =
      incoming.headers.get("x-codex-conversation-key")?.trim() || undefined;
    const isIndependentSpeech = !profileId && !explicitConversationKey;
    const shouldLoadBalanceSpeech =
      isIndependentSpeech && this.engine.isLoadBalanceEnabled();
    const slotLease: SpeechSurfaceSlotLease | undefined =
      explicitConversationKey || shouldLoadBalanceSpeech
        ? undefined
        : this.speechSlotPool.acquire(`${profileId || "__auto__"}:${cleanModel}`);
    const baseSpeechThreadId = `speech:${cleanModel}`;
    const speechThreadKey = buildSpeechConversationKeySource({
      profileId,
      modelId: cleanModel,
      explicitConversationKey,
      slotIndex: slotLease?.slotIndex,
    });
    try {
      return await this.engine.runEphemeralSurfaceTask(
        incoming,
        async ({ page, launcherReused, signal, heartbeat }) => {
          if (!page) {
            throw new Error(
              "[ai-studio-adapter] Không có Playwright Page kết nối CDP cho Generate Speech.",
            );
          }
          return await this.speechWorker.executeSpeech(page, {
            modelId: cleanModel,
            text: request.text,
            temperature: request.temperature,
            speakers: request.speakers,
            reusedSurface: launcherReused,
            signal,
            heartbeat,
          });
        },
        {
          initialUrl: buildAiStudioSpeechUrl(cleanModel),
          conversationKeySource: ({ profileId: activePid }) =>
            buildSpeechConversationKeySource({
              profileId: activePid,
              modelId: cleanModel,
              explicitConversationKey,
              slotIndex: slotLease?.slotIndex,
            }),
          ...(profileId ? { profileId } : {}),
          retainOnCompleted: ({ loadBalanced }) => !loadBalanced,
          omitConnectorIdentity: true,
          failover: {
            modelId: cleanModel,
            ...(!profileId ? { threadId: baseSpeechThreadId } : {}),
            pinned: false,
            allowLoadBalance: isIndependentSpeech,
            ignoreStickyForLoadBalance: isIndependentSpeech,
            estimateTokens: () => 0,
          },
          trace: {
            endpoint: "/v1beta/models/:model:generateContent",
            operation: "SPEECH_TTS",
            modelId: cleanModel,
            threadId: speechThreadKey,
            promptText: request.text,
            rawRequest: {
              endpoint: "/v1beta/models/:model:generateContent",
              operation: "SPEECH_TTS",
              modelId: cleanModel,
              temperature: request.temperature,
              speakers: request.speakers,
              textLength: request.text.length,
              text: request.text,
            },
            summarizeResult: (res) => {
              const audioBytes = Buffer.byteLength(res.audioBase64 || "", "base64");
              return {
                preview: `[SPEECH_TTS] model=${cleanModel} mime=${res.mimeType} bytes=${audioBytes} | text: ${request.text.slice(0, 200)}`,
                outcomeMeta: {
                  mimeType: res.mimeType,
                  audioBytes,
                },
              };
            },
          },
        },
      );
    } finally {
      slotLease?.release();
    }
  }
}

/**
 * Factory khởi tạo đối tượng `AiStudioAdapter`.
 */
export function createAiStudioAdapter(): ProviderAdapter {
  return new AiStudioAdapter();
}
