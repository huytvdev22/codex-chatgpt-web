import { createHash } from "node:crypto";
import { mcpSettingsStore } from "../../../mcp";
import type { NormalizedCodexRequest, NormalizedTool } from "../normalization/canonical-types";
import type { McpToolDeltaOptions } from "../prompt/mcp-tool-catalog-renderer";
import { GUARD_TTL_MS } from "./turn-guard";

export const BRIDGE_REFRESH_TURN_INTERVAL = 8;
export const BRIDGE_REFRESH_CONTEXT_GROWTH_TOKENS = 20_000;

export interface PendingSchemaErrorState {
  toolName: string;
  code: string;
  message: string;
}

export interface TaskUsageAccumulator {
  userInstructionDigest?: string;
  stepsCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  startedAt: number;
}

export interface WebPromptSessionSnapshot {
  announcedToolDigests: Map<string, string>;
  announcedDeferredNamespaces?: Set<string>;
  describedTools: Set<string>;
  lastUserInstructionDigest?: string;
  lastEnvironmentDigest?: string;
  lastPersonalizationDigest?: string;
  lastWorkspaceMemoryDigest?: string;
  lastAvailableSkillsDigest?: string;
  lastSelectedSkillsDigest?: string;
  lastCollaborationMode?: "default" | "plan";
  pendingSchemaError?: PendingSchemaErrorState;
  sessionContextTokens?: number;
  activeTaskUsage?: TaskUsageAccumulator;
  turnsSinceBridgeRefresh?: number;
  contextTokensAtLastBridgeRefresh?: number;
  lastTurnDroppedEnvelope?: boolean;
  lastTurnHadFormatError?: boolean;
  updatedAt: number;
}

export interface BridgeCommitState {
  /** Lượt này có sử dụng tool (có trailingToolResults hoặc model vừa xuất tool_calls hợp lệ). */
  usedTools?: boolean;
  /** Model trả final_answer nhưng bỏ qua `<webResponse>` envelope. */
  droppedEnvelope?: boolean;
  /** Lượt này phải retry do lỗi format/protocol. */
  hadFormatError?: boolean;
  /** Lượt này vừa gửi Capability Refresh Card. */
  bridgeRefreshed?: boolean;
}

export interface PromptTurnDirectives {
  includeEnvironment: boolean;
  includeUserInstruction: boolean;
  includePersonalization: boolean;
  includeWorkspaceMemoryHint: boolean;
  includeAvailableSkills: boolean;
  includeSelectedSkills: boolean;
  includeBridgeRefresh: boolean;
  toolDelta?: McpToolDeltaOptions;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Loại bỏ dòng timestamp động (`- Thời gian: ...`) trước khi hash `environmentContext`
 * để tránh vô hiệu hóa cơ chế chống lặp `Môi trường làm việc:` + `Quyền chạy lệnh:` qua mỗi giây ở Turn 2+.
 */
function normalizeEnvironmentForDigest(environmentContext: string): string {
  return environmentContext
    .split(/\r?\n/)
    .filter((line) => !/^\s*-\s*Thời gian\s*:/i.test(line))
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function normalizeDeferredNamespaces(list?: readonly string[]): string[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  const dedup: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const trimmed = String(raw || "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    dedup.push(trimmed);
  }
  return dedup;
}

function computeToolDigest(tool: NormalizedTool): string {
  const payload =
    tool.kind === "custom"
      ? { kind: "custom", name: tool.identity.qualifiedName, description: tool.description }
      : {
          kind: "function",
          name: tool.identity.qualifiedName,
          description: tool.description,
          rawParameters: tool.rawParameters || {},
        };
  return sha256(JSON.stringify(payload));
}

/**
 * Lưu trữ trạng thái prompt theo phiên (`conversationKey` / `threadId`) để:
 * 1. Bỏ lặp tool list, environment và user instruction cũ ở Turn 2+.
 * 2. Bơm `[MCP TOOL DELTA]` ngay khi danh sách tool thay đổi (ví dụ sau tool_search)
 *    hoặc khi lượt trước gặp lỗi schema/validation.
 * 3. Ghi nhớ các tool đã được tra cứu qua internal `tools.describe`.
 */
export class WebPromptSessionStore {
  private readonly sessions = new Map<string, WebPromptSessionSnapshot>();
  private readonly maxSessions = 1_000;

  clear(sessionKey?: string): void {
    if (!sessionKey) return;
    this.sessions.delete(sessionKey);
  }

  get(sessionKey?: string): WebPromptSessionSnapshot | undefined {
    if (!sessionKey) return undefined;
    this.pruneExpired();
    return this.sessions.get(sessionKey);
  }

  resolveTurnDirectives(
    sessionKey: string | undefined,
    input: {
      isNewConversation: boolean;
      normalized: NormalizedCodexRequest;
      personalizationDigest?: string;
      workspaceMemoryDigest?: string;
      availableSkillsDigest?: string;
      selectedSkillsDigest?: string;
    },
  ): PromptTurnDirectives {
    const {
      isNewConversation,
      normalized,
      personalizationDigest = "",
      workspaceMemoryDigest = "",
      availableSkillsDigest = "",
      selectedSkillsDigest = "",
    } = input;
    const hasToolResults = normalized.trailingToolResults.length > 0;
    const hasPersonalization = personalizationDigest.length > 0;
    const hasWorkspaceMemory = workspaceMemoryDigest.length > 0;
    const hasAvailableSkills = availableSkillsDigest.length > 0;
    const hasSelectedSkills = selectedSkillsDigest.length > 0;

    if (!sessionKey) {
      return {
        includeEnvironment: isNewConversation || !hasToolResults,
        includeUserInstruction: true,
        includePersonalization: isNewConversation && hasPersonalization,
        includeWorkspaceMemoryHint: isNewConversation && hasWorkspaceMemory,
        includeAvailableSkills: isNewConversation && hasAvailableSkills,
        includeSelectedSkills: hasSelectedSkills && (isNewConversation || !hasToolResults),
        includeBridgeRefresh: false,
        toolDelta: undefined,
      };
    }

    if (isNewConversation) {
      this.sessions.delete(sessionKey);
      return {
        includeEnvironment: true,
        includeUserInstruction: true,
        includePersonalization: hasPersonalization,
        includeWorkspaceMemoryHint: hasWorkspaceMemory,
        includeAvailableSkills: hasAvailableSkills,
        includeSelectedSkills: hasSelectedSkills,
        includeBridgeRefresh: false,
        toolDelta: undefined,
      };
    }

    this.pruneExpired();
    const snapshot = this.sessions.get(sessionKey);
    if (!snapshot) {
      // Sau khi restart process trên một phiên đã tồn tại: không lặp lại full tool catalog,
      // nhưng kèm thẻ Refresh Card ngắn ở lượt chat chữ để tránh model quên cầu nối.
      return {
        includeEnvironment: !hasToolResults,
        includeUserInstruction: true,
        includePersonalization: hasPersonalization && !hasToolResults,
        includeWorkspaceMemoryHint: hasWorkspaceMemory && !hasToolResults,
        includeAvailableSkills: hasAvailableSkills && !hasToolResults,
        includeSelectedSkills: hasSelectedSkills && !hasToolResults,
        includeBridgeRefresh: !hasToolResults,
        toolDelta: undefined,
      };
    }

    const stableEnvText = normalized.environmentContext
      ? normalizeEnvironmentForDigest(normalized.environmentContext)
      : "";
    const currentEnvDigest = stableEnvText ? sha256(stableEnvText) : undefined;
    const currentUserDigest = normalized.latestUserInstruction
      ? sha256(normalized.latestUserInstruction)
      : undefined;

    const includeEnvironment =
      Boolean(currentEnvDigest) && currentEnvDigest !== snapshot.lastEnvironmentDigest;

    // Trong vòng lặp tool_call nhiều bước (hasToolResults), Codex luôn replay nguyên user instruction cũ.
    // Chỉ hiển thị lại khi thực sự có yêu cầu mới từ người dùng.
    const includeUserInstruction = !hasToolResults
      ? true
      : Boolean(currentUserDigest) && currentUserDigest !== snapshot.lastUserInstructionDigest;

    const includePersonalization =
      hasPersonalization && personalizationDigest !== (snapshot.lastPersonalizationDigest ?? "");

    const includeWorkspaceMemoryHint =
      hasWorkspaceMemory &&
      !hasToolResults &&
      workspaceMemoryDigest !== (snapshot.lastWorkspaceMemoryDigest ?? "");

    const includeAvailableSkills =
      hasAvailableSkills &&
      !hasToolResults &&
      availableSkillsDigest !== (snapshot.lastAvailableSkillsDigest ?? "");

    const includeSelectedSkills =
      hasSelectedSkills &&
      (!hasToolResults || selectedSkillsDigest !== (snapshot.lastSelectedSkillsDigest ?? ""));

    const visibleTools = mcpSettingsStore.filterVisibleTools(normalized.activeCodingTools);
    const addedTools: NormalizedTool[] = [];
    const currentNames = new Set<string>();
    for (const tool of visibleTools) {
      const qName = tool.identity.qualifiedName || tool.identity.name;
      currentNames.add(qName);
      const digest = computeToolDigest(tool);
      const prevDigest = snapshot.announcedToolDigests.get(qName);
      if (prevDigest !== digest) {
        addedTools.push(tool);
      }
    }

    const removedToolNames: string[] = [];
    for (const prevName of snapshot.announcedToolDigests.keys()) {
      if (!currentNames.has(prevName)) {
        removedToolNames.push(prevName);
      }
    }

    const currentDeferred = normalizeDeferredNamespaces(normalized.deferredNamespaces);
    const currentDeferredSet = new Set(currentDeferred);
    const prevDeferredSet = snapshot.announcedDeferredNamespaces ?? new Set<string>();
    const addedDeferredNamespaces = currentDeferred.filter((ns) => !prevDeferredSet.has(ns));
    const removedDeferredNamespaces: string[] = [];
    for (const prevNs of prevDeferredSet) {
      if (!currentDeferredSet.has(prevNs)) {
        removedDeferredNamespaces.push(prevNs);
      }
    }

    const pendingErr = snapshot.pendingSchemaError;
    const hasDelta =
      addedTools.length > 0 ||
      removedToolNames.length > 0 ||
      addedDeferredNamespaces.length > 0 ||
      removedDeferredNamespaces.length > 0 ||
      pendingErr !== undefined;

    const hasContextGrowthTrigger =
      snapshot.sessionContextTokens !== undefined &&
      snapshot.sessionContextTokens - (snapshot.contextTokensAtLastBridgeRefresh ?? 0) >=
        BRIDGE_REFRESH_CONTEXT_GROWTH_TOKENS;
    const hasTurnIntervalTrigger =
      (snapshot.turnsSinceBridgeRefresh ?? 0) + 1 >= BRIDGE_REFRESH_TURN_INTERVAL;
    const includeBridgeRefresh =
      !hasToolResults &&
      (hasTurnIntervalTrigger ||
        hasContextGrowthTrigger ||
        snapshot.lastTurnDroppedEnvelope === true ||
        snapshot.lastTurnHadFormatError === true);

    return {
      includeEnvironment,
      includeUserInstruction,
      includePersonalization,
      includeWorkspaceMemoryHint,
      includeAvailableSkills,
      includeSelectedSkills,
      includeBridgeRefresh,
      toolDelta: hasDelta
        ? {
            currentTools: visibleTools,
            addedTools,
            removedToolNames,
            ...(addedDeferredNamespaces.length > 0 ? { addedDeferredNamespaces } : {}),
            ...(removedDeferredNamespaces.length > 0 ? { removedDeferredNamespaces } : {}),
            ...(pendingErr
              ? {
                  failedToolName: pendingErr.toolName,
                  failedErrorCode: pendingErr.code,
                  failedErrorMessage: pendingErr.message,
                }
              : {}),
          }
        : undefined,
    };
  }

  commitTurnPrompt(
    sessionKey: string | undefined,
    normalized: NormalizedCodexRequest,
    describedNames: string[] = [],
    personalizationDigest?: string,
    skillsDigests?: {
      availableSkillsDigest?: string;
      selectedSkillsDigest?: string;
      workspaceMemoryDigest?: string;
    },
    usageSnapshot?: {
      sessionContextTokens?: number;
      activeTaskUsage?: TaskUsageAccumulator;
    },
    bridgeState?: BridgeCommitState,
  ): void {
    if (!sessionKey) return;
    this.pruneExpired();

    const existing = this.sessions.get(sessionKey);
    const visibleTools = mcpSettingsStore.filterVisibleTools(normalized.activeCodingTools);
    const announcedToolDigests = new Map<string, string>();
    for (const tool of visibleTools) {
      const qName = tool.identity.qualifiedName || tool.identity.name;
      announcedToolDigests.set(qName, computeToolDigest(tool));
    }

    const describedTools = new Set<string>(existing?.describedTools ?? []);
    for (const name of describedNames) {
      if (name) describedTools.add(name);
    }

    const nextSessionContextTokens =
      usageSnapshot?.sessionContextTokens !== undefined
        ? usageSnapshot.sessionContextTokens
        : existing?.sessionContextTokens;
    const usedTools =
      bridgeState?.usedTools === true || normalized.trailingToolResults.length > 0;
    const shouldResetBridgeCounter =
      usedTools || bridgeState?.bridgeRefreshed === true || !existing;
    const nextTurnsSinceBridgeRefresh = shouldResetBridgeCounter
      ? 0
      : (existing?.turnsSinceBridgeRefresh ?? 0) + 1;
    const nextContextTokensAtLastBridgeRefresh = shouldResetBridgeCounter
      ? (nextSessionContextTokens ?? 0)
      : (existing?.contextTokensAtLastBridgeRefresh ?? nextSessionContextTokens ?? 0);

    this.sessions.set(sessionKey, {
      announcedToolDigests,
      announcedDeferredNamespaces: new Set(
        normalizeDeferredNamespaces(normalized.deferredNamespaces),
      ),
      describedTools,
      lastUserInstructionDigest: normalized.latestUserInstruction
        ? sha256(normalized.latestUserInstruction)
        : existing?.lastUserInstructionDigest,
      lastEnvironmentDigest: normalized.environmentContext
        ? (() => {
            const stable = normalizeEnvironmentForDigest(normalized.environmentContext);
            return stable ? sha256(stable) : existing?.lastEnvironmentDigest;
          })()
        : existing?.lastEnvironmentDigest,
      lastPersonalizationDigest:
        personalizationDigest !== undefined
          ? personalizationDigest
          : existing?.lastPersonalizationDigest,
      lastWorkspaceMemoryDigest:
        skillsDigests?.workspaceMemoryDigest !== undefined
          ? skillsDigests.workspaceMemoryDigest
          : existing?.lastWorkspaceMemoryDigest,
      lastAvailableSkillsDigest:
        skillsDigests?.availableSkillsDigest !== undefined
          ? skillsDigests.availableSkillsDigest
          : existing?.lastAvailableSkillsDigest,
      lastSelectedSkillsDigest:
        skillsDigests?.selectedSkillsDigest !== undefined
          ? skillsDigests.selectedSkillsDigest
          : existing?.lastSelectedSkillsDigest,
      lastCollaborationMode: normalized.collaborationMode,
      pendingSchemaError: undefined,
      sessionContextTokens: nextSessionContextTokens,
      activeTaskUsage:
        usageSnapshot?.activeTaskUsage !== undefined
          ? usageSnapshot.activeTaskUsage
          : existing?.activeTaskUsage,
      turnsSinceBridgeRefresh: nextTurnsSinceBridgeRefresh,
      contextTokensAtLastBridgeRefresh: nextContextTokensAtLastBridgeRefresh,
      lastTurnDroppedEnvelope: Boolean(bridgeState?.droppedEnvelope),
      lastTurnHadFormatError: Boolean(bridgeState?.hadFormatError),
      updatedAt: Date.now(),
    });
  }

  public previewTaskUsage(
    sessionKey: string | undefined,
    normalized: NormalizedCodexRequest,
    turnUsage: {
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      contextTokens?: number;
      turnStartedAt: number;
    },
  ): {
    sessionContextTokens: number;
    taskUsage: TaskUsageAccumulator;
  } {
    const existing = sessionKey ? this.get(sessionKey) : undefined;
    const currentUserDigest = normalized.latestUserInstruction
      ? sha256(normalized.latestUserInstruction)
      : undefined;
    const hasToolResults = normalized.trailingToolResults.length > 0;

    const prevTask = existing?.activeTaskUsage;
    const isSameTask =
      Boolean(prevTask) &&
      hasToolResults &&
      (!currentUserDigest ||
        !prevTask?.userInstructionDigest ||
        prevTask.userInstructionDigest === currentUserDigest);

    const taskUsage: TaskUsageAccumulator = isSameTask && prevTask
      ? {
          userInstructionDigest: currentUserDigest ?? prevTask.userInstructionDigest,
          stepsCount: prevTask.stepsCount + 1,
          inputTokens: prevTask.inputTokens + turnUsage.inputTokens,
          outputTokens: prevTask.outputTokens + turnUsage.outputTokens,
          totalTokens: prevTask.totalTokens + turnUsage.totalTokens,
          startedAt: prevTask.startedAt,
        }
      : {
          userInstructionDigest: currentUserDigest,
          stepsCount: 1,
          inputTokens: turnUsage.inputTokens,
          outputTokens: turnUsage.outputTokens,
          totalTokens: turnUsage.totalTokens,
          startedAt: turnUsage.turnStartedAt,
        };

    const prevContext = existing?.sessionContextTokens ?? 0;
    const sessionContextTokens =
      typeof turnUsage.contextTokens === "number" && turnUsage.contextTokens > 0
        ? turnUsage.contextTokens
        : prevContext + turnUsage.totalTokens;

    return { sessionContextTokens, taskUsage };
  }

  recordValidationFailure(
    sessionKey: string | undefined,
    failure: PendingSchemaErrorState,
  ): void {
    if (!sessionKey) return;
    const existing = this.sessions.get(sessionKey);
    if (!existing) return;
    existing.pendingSchemaError = failure;
    existing.lastTurnHadFormatError = true;
    existing.updatedAt = Date.now();
  }

  recordFormatError(sessionKey: string | undefined): void {
    if (!sessionKey) return;
    const existing = this.sessions.get(sessionKey);
    if (!existing) return;
    existing.lastTurnHadFormatError = true;
    existing.updatedAt = Date.now();
  }

  private pruneExpired(now = Date.now()): void {
    for (const [key, state] of this.sessions.entries()) {
      if (now - state.updatedAt > GUARD_TTL_MS) {
        this.sessions.delete(key);
      }
    }
    if (this.sessions.size > this.maxSessions) {
      const oldest = [...this.sessions.entries()]
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
        .slice(0, Math.min(200, this.sessions.size));
      for (const [key] of oldest) {
        this.sessions.delete(key);
      }
    }
  }
}

export const webPromptSessionStore = new WebPromptSessionStore();
