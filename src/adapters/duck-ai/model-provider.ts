import { BaseModelProvider } from "../../models/base-model-provider";
import { ModelConfigStore } from "../../models/model-config-store";
import type {
  DiscoveredModelEntry,
  ModelRouteDefinition,
} from "../../models/types";

export type DuckAiReasoningMode = "fast" | "reasoning";

export interface DuckAiModelRouteDefinition
  extends ModelRouteDefinition<DuckAiReasoningMode> {
  readonly uiLabel: string;
  readonly isAccountDefault?: boolean;
}

export interface DuckAiCapabilityTarget {
  readonly modelSlug: string;
  readonly modelLabel: string;
  readonly isAccountDefault?: boolean;
  readonly skipCapabilitySelection?: boolean;
  readonly reasoningMode: DuckAiReasoningMode;
}

export const DUCK_AI_DEFAULT_MODEL_SLUG = "duck-ai/auto";

const DUCK_AI_REASONING_LEVELS: DuckAiModelRouteDefinition["reasoningLevels"] = [
  {
    effort: "low",
    description: "Fast — Answers right away",
    mode: "fast",
  },
  {
    effort: "high",
    description: "Reasoning — Takes longer to respond",
    mode: "reasoning",
  },
];

/**
 * Danh mục model và ánh xạ Reasoning Mode cho Duck.ai (`https://duck.ai/`).
 */
export class DuckAiModelProvider extends BaseModelProvider<DuckAiModelRouteDefinition> {
  private static readonly instance = new DuckAiModelProvider();

  public readonly id = "duck-ai";
  public readonly exactSlugs = [
    "duck-ai",
    "duck-ai/auto",
  ] as const;
  public readonly slugPrefixes = ["duck-ai/"] as const;
  public readonly routes: readonly DuckAiModelRouteDefinition[] = [
    {
      slug: "duck-ai/auto",
      uiLabel: "Auto",
      displayName: "Duck.ai - Auto",
      description: "Auto — giữ nguyên model và reasoning hiện tại trên Duck.ai",
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
      reasoningLevels: [
        { effort: "medium", description: "Auto (giữ nguyên mặc định trên web)", mode: "fast" },
      ],
      alwaysAvailable: true,
      skipCapabilitySelection: true,
    },
  ];

  public static getInstance(): DuckAiModelProvider {
    return DuckAiModelProvider.instance;
  }

  public override buildRouteFromDiscovered(
    entry: DiscoveredModelEntry,
  ): DuckAiModelRouteDefinition | undefined {
    const cleanSlug = entry.slug.trim();
    if (!cleanSlug) return undefined;
    const normalizedSlug =
      cleanSlug === "duck-ai"
        ? DUCK_AI_DEFAULT_MODEL_SLUG
        : cleanSlug.startsWith("duck-ai/")
          ? cleanSlug
          : `duck-ai/${cleanSlug}`;

    const uiLabel = (
      entry.uiLabel ||
      entry.displayName.replace(/^Duck\.ai\s*-\s*/i, "")
    ).trim();
    if (!uiLabel) return undefined;

    const contextWindow = entry.contextWindow ?? 128_000;
    const effectiveContextWindowPercent = 90;

    return {
      slug: normalizedSlug,
      uiLabel,
      ...(entry.isAccountDefault !== undefined
        ? { isAccountDefault: entry.isAccountDefault }
        : {}),
      displayName: entry.displayName,
      description: entry.description || `${uiLabel} qua Duck.ai`,
      contextWindow,
      autoCompactTokenLimit: Math.round(
        contextWindow * (effectiveContextWindowPercent / 100),
      ),
      effectiveContextWindowPercent,
      inputModalities: entry.inputModalities ?? ["text", "image"],
      defaultReasoningLevel: entry.defaultReasoningLevel ?? "low",
      reasoningLevels: DUCK_AI_REASONING_LEVELS,
    };
  }

  public override findRoute(
    modelId: string,
  ): DuckAiModelRouteDefinition | undefined {
    const exact = super.findRoute(modelId);
    if (exact) return exact;
    if (modelId === "duck-ai" || modelId.startsWith("duck-ai/")) {
      return this.routes[0];
    }
    return undefined;
  }

  private resolveManagedRoute(modelId: string): DuckAiModelRouteDefinition {
    const resolved = ModelConfigStore.getInstance().findResolvedRoute(
      this,
      modelId,
    ) as DuckAiModelRouteDefinition | undefined;
    return resolved ?? this.findRoute(modelId) ?? this.routes[0]!;
  }

  /** Trả về contextWindow (mặc định 128_000) của model hiện tại để quy đổi từ % Conversation limit. */
  public resolveContextWindow(
    modelId = DUCK_AI_DEFAULT_MODEL_SLUG,
  ): number {
    return this.resolveManagedRoute(modelId).contextWindow;
  }

  /**
   * Phân giải target model + reasoning mode cho Duck.ai (`low`/`fast` hoặc `high`/`reasoning`).
   */
  public resolveCapabilityTarget(
    modelId = DUCK_AI_DEFAULT_MODEL_SLUG,
    requestedEffort?: string,
  ): DuckAiCapabilityTarget {
    const route = this.resolveManagedRoute(modelId);
    const reasoningMode: DuckAiReasoningMode =
      requestedEffort === "high" || requestedEffort === "medium"
        ? "reasoning"
        : requestedEffort === "low"
          ? "fast"
          : (this.resolveReasoning(route, requestedEffort).mode ?? "fast");
    const uiLabel =
      route.uiLabel ||
      route.displayName.replace(/^Duck\.ai\s*-\s*/i, "");
    return {
      modelSlug: route.slug,
      modelLabel: uiLabel,
      ...(route.isAccountDefault !== undefined
        ? { isAccountDefault: route.isAccountDefault }
        : {}),
      ...(route.skipCapabilitySelection ? { skipCapabilitySelection: true } : {}),
      reasoningMode,
    };
  }
}
