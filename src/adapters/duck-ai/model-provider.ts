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
    "duck-ai/gpt-6-luna",
    "duck-ai/gpt-5.4-mini",
    "duck-ai/claude-haiku-5.5",
    "duck-ai/mistral-small-4",
    "duck-ai/gpt-oss-120b",
    "duck-ai/gemma-4-31b",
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
      skipCapabilitySelection: true,
    },
    {
      slug: "duck-ai/gpt-6-luna",
      uiLabel: "GPT-6 Luna",
      isAccountDefault: true,
      displayName: "Duck.ai - GPT-6 Luna",
      description: "Best for everyday use — GPT-6 Luna qua Duck.ai",
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "low",
      reasoningLevels: DUCK_AI_REASONING_LEVELS,
    },
    {
      slug: "duck-ai/gpt-5.4-mini",
      uiLabel: "GPT-5.4 mini",
      displayName: "Duck.ai - GPT-5.4 mini",
      description: "Solid but hits limits sooner — GPT-5.4 mini qua Duck.ai",
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "low",
      reasoningLevels: DUCK_AI_REASONING_LEVELS,
    },
    {
      slug: "duck-ai/claude-haiku-5.5",
      uiLabel: "Claude Haiku 5.5",
      displayName: "Duck.ai - Claude Haiku 5.5",
      description: "Solid but hits limits sooner — Claude Haiku 5.5 qua Duck.ai",
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "low",
      reasoningLevels: DUCK_AI_REASONING_LEVELS,
    },
    {
      slug: "duck-ai/mistral-small-4",
      uiLabel: "Mistral Small 4",
      displayName: "Duck.ai - Mistral Small 4",
      description: "Mistral Small 4 qua Duck.ai",
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "low",
      reasoningLevels: DUCK_AI_REASONING_LEVELS,
    },
    {
      slug: "duck-ai/gpt-oss-120b",
      uiLabel: "gpt-oss 120B",
      displayName: "Duck.ai - gpt-oss 120B",
      description: "gpt-oss 120B qua Duck.ai",
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "low",
      reasoningLevels: DUCK_AI_REASONING_LEVELS,
    },
    {
      slug: "duck-ai/gemma-4-31b",
      uiLabel: "Gemma 4 31B",
      displayName: "Duck.ai - Gemma 4 31B",
      description: "Gemma 4 31B qua Duck.ai",
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "low",
      reasoningLevels: DUCK_AI_REASONING_LEVELS,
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
