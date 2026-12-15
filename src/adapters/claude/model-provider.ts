import { BaseModelProvider } from "../../models/base-model-provider";
import { ModelConfigStore } from "../../models/model-config-store";
import type {
  DiscoveredModelEntry,
  ModelRouteDefinition,
} from "../../models/types";

export type ClaudeEffortLevel = "low" | "medium" | "high" | "extra";

export interface ClaudeModelRouteDefinition
  extends ModelRouteDefinition<ClaudeEffortLevel> {
  readonly uiLabel: string;
  readonly isAccountDefault?: boolean;
}

export interface ClaudeCapabilityTarget {
  readonly modelSlug: string;
  readonly modelLabel: string;
  readonly isAccountDefault?: boolean;
  readonly skipCapabilitySelection?: boolean;
  readonly effort: ClaudeEffortLevel;
}

export const CLAUDE_DEFAULT_MODEL_SLUG = "claude/auto";

const CLAUDE_REASONING_LEVELS: ClaudeModelRouteDefinition["reasoningLevels"] = [
  { effort: "low", description: "Low effort", mode: "low" },
  { effort: "medium", description: "Medium effort (Recommended)", mode: "medium" },
  { effort: "high", description: "High effort", mode: "high" },
];

/**
 * Danh mục model và ánh xạ Effort cho Claude Web (`claude.ai`).
 */
export class ClaudeModelProvider extends BaseModelProvider<ClaudeModelRouteDefinition> {
  private static readonly instance = new ClaudeModelProvider();

  public readonly id = "claude";
  public readonly exactSlugs = [
    "claude",
    "claude/auto",
    "claude/sonnet-5.5",
    "claude/haiku-5.5",
    "claude/opus-5.5",
  ] as const;
  public readonly slugPrefixes = ["claude/"] as const;
  public readonly routes: readonly ClaudeModelRouteDefinition[] = [
    {
      slug: "claude/auto",
      uiLabel: "Auto",
      displayName: "Claude Web - Auto",
      description: "Auto — giữ nguyên model và effort hiện tại trên Claude Web",
      contextWindow: 200_000,
      autoCompactTokenLimit: 180_000,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
      reasoningLevels: [
        { effort: "medium", description: "Auto (giữ nguyên mặc định trên web)", mode: "medium" },
      ],
      skipCapabilitySelection: true,
    },
    {
      slug: "claude/sonnet-5.5",
      uiLabel: "Sonnet 5.5",
      isAccountDefault: true,
      displayName: "Claude Web - Sonnet 5.5",
      description: "Most efficient for simpler tasks — Sonnet 5.5 qua Claude Web",
      contextWindow: 200_000,
      autoCompactTokenLimit: 180_000,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
      reasoningLevels: CLAUDE_REASONING_LEVELS,
    },
    {
      slug: "claude/haiku-5.5",
      uiLabel: "Haiku 5.5",
      displayName: "Claude Web - Haiku 5.5",
      description: "Fastest for quick answers — Haiku 5.5 qua Claude Web",
      contextWindow: 200_000,
      autoCompactTokenLimit: 180_000,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
      reasoningLevels: CLAUDE_REASONING_LEVELS,
    },
    {
      slug: "claude/opus-5.5",
      uiLabel: "Opus 5.5",
      displayName: "Claude Web - Opus 5.5",
      description: "For complex work and everyday tasks — Opus 5.5 qua Claude Web",
      contextWindow: 200_000,
      autoCompactTokenLimit: 180_000,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
      reasoningLevels: CLAUDE_REASONING_LEVELS,
    },
  ];

  public static getInstance(): ClaudeModelProvider {
    return ClaudeModelProvider.instance;
  }

  public override buildRouteFromDiscovered(
    entry: DiscoveredModelEntry,
  ): ClaudeModelRouteDefinition | undefined {
    const cleanSlug = entry.slug.trim();
    if (!cleanSlug) return undefined;
    const normalizedSlug =
      cleanSlug === "claude"
        ? CLAUDE_DEFAULT_MODEL_SLUG
        : cleanSlug.startsWith("claude/")
          ? cleanSlug
          : `claude/${cleanSlug}`;

    const uiLabel = (
      entry.uiLabel ||
      entry.displayName.replace(/^Claude(?:\s+Web)?\s*-\s*/i, "")
    ).trim();
    if (!uiLabel) return undefined;

    const contextWindow = entry.contextWindow ?? 200_000;
    const effectiveContextWindowPercent = 90;

    return {
      slug: normalizedSlug,
      uiLabel,
      ...(entry.isAccountDefault !== undefined
        ? { isAccountDefault: entry.isAccountDefault }
        : {}),
      ...(entry.remoteModelId ? { remoteModelId: entry.remoteModelId } : {}),
      displayName: entry.displayName,
      description: entry.description || `${uiLabel} qua Claude Web`,
      contextWindow,
      autoCompactTokenLimit: Math.round(
        contextWindow * (effectiveContextWindowPercent / 100),
      ),
      effectiveContextWindowPercent,
      inputModalities: entry.inputModalities ?? ["text", "image"],
      defaultReasoningLevel: entry.defaultReasoningLevel ?? "medium",
      reasoningLevels: CLAUDE_REASONING_LEVELS,
    };
  }

  public override findRoute(
    modelId: string,
  ): ClaudeModelRouteDefinition | undefined {
    const exact = super.findRoute(modelId);
    if (exact) return exact;
    if (modelId === "claude" || modelId.startsWith("claude/")) {
      return this.routes[0];
    }
    return undefined;
  }

  private resolveManagedRoute(modelId: string): ClaudeModelRouteDefinition {
    const resolved = ModelConfigStore.getInstance().findResolvedRoute(
      this,
      modelId,
    ) as ClaudeModelRouteDefinition | undefined;
    return resolved ?? this.findRoute(modelId) ?? this.routes[0]!;
  }

  public resolveEffort(
    modelId = CLAUDE_DEFAULT_MODEL_SLUG,
    requestedEffort?: string,
  ): ClaudeEffortLevel {
    const raw = requestedEffort?.trim().toLowerCase();
    if (raw === "xhigh" || raw === "extra") {
      return "extra";
    }
    const route = this.resolveManagedRoute(modelId);
    return this.resolveReasoning(route, requestedEffort).mode ?? "medium";
  }

  public resolveCapabilityTarget(
    modelId = CLAUDE_DEFAULT_MODEL_SLUG,
    requestedEffort?: string,
  ): ClaudeCapabilityTarget {
    const route = this.resolveManagedRoute(modelId);
    const effort = route.skipCapabilitySelection
      ? "medium"
      : this.resolveEffort(modelId, requestedEffort);
    const uiLabel =
      route.uiLabel ||
      route.displayName.replace(/^Claude(?:\s+Web)?\s*-\s*/i, "");
    return {
      modelSlug: route.slug,
      modelLabel: uiLabel,
      ...(route.isAccountDefault !== undefined
        ? { isAccountDefault: route.isAccountDefault }
        : {}),
      ...(route.skipCapabilitySelection ? { skipCapabilitySelection: true } : {}),
      effort,
    };
  }
}
