import { BaseModelProvider } from "../../models/base-model-provider";
import { ModelConfigStore } from "../../models/model-config-store";
import type {
  DiscoveredModelEntry,
  ModelRouteDefinition,
} from "../../models/types";

export type GeminiThinkingEffort = "low" | "medium" | "high";

export interface GeminiModelRouteDefinition
  extends ModelRouteDefinition<GeminiThinkingEffort> {
  readonly uiLabel: string;
  readonly isAccountDefault?: boolean;
  readonly skipThinkingSelection?: boolean;
}

export interface GeminiCapabilityTarget {
  readonly modelSlug: string;
  readonly modelLabel: string;
  readonly remoteModelId?: string;
  readonly isAccountDefault?: boolean;
  readonly isAutoOption?: boolean;
  readonly hasThinkingSubmenu?: boolean;
  readonly skipCapabilitySelection?: boolean;
  readonly skipThinkingSelection?: boolean;
  readonly thinkingEffort: GeminiThinkingEffort;
}

export const GEMINI_DEFAULT_MODEL_SLUG = "gemini/auto";

const GEMINI_REASONING_LEVELS: GeminiModelRouteDefinition["reasoningLevels"] = [
  { effort: "low", description: "Low thinking (Fast and efficient)", mode: "low" },
  { effort: "medium", description: "Medium thinking (Balanced depth)", mode: "medium" },
  { effort: "high", description: "High thinking (Extra thorough)", mode: "high" },
];

/**
 * Danh mục model và ánh xạ Thinking Level cho Gemini Web (`gemini.google.com`).
 */
export class GeminiModelProvider extends BaseModelProvider<GeminiModelRouteDefinition> {
  private static readonly instance = new GeminiModelProvider();

  public readonly id = "gemini";
  public readonly exactSlugs = [
    "gemini",
    "gemini/auto",
  ] as const;
  public readonly slugPrefixes = ["gemini/"] as const;
  public readonly routes: readonly GeminiModelRouteDefinition[] = [
    {
      slug: "gemini/auto",
      uiLabel: "Auto",
      isAccountDefault: true,
      alwaysAvailable: true,
      isAutoOption: true,
      skipThinkingSelection: true,
      displayName: "Gemini Web - Auto",
      description: "Auto — tự chọn chế độ Auto (hoặc giữ model mặc định nếu tài khoản không có mục Auto) trên Gemini Web",
      contextWindow: 1_000_000,
      autoCompactTokenLimit: 900_000,
      effectiveContextWindowPercent: 90,
      inputModalities: ["text", "image"],
      defaultReasoningLevel: "medium",
      reasoningLevels: [
        { effort: "medium", description: "Auto (Gemini tự điều chỉnh theo yêu cầu)", mode: "medium" },
      ],
    },
  ];

  public static getInstance(): GeminiModelProvider {
    return GeminiModelProvider.instance;
  }

  protected override resolveCatalogPriority(
    route: GeminiModelRouteDefinition,
  ): number {
    return route.slug === GEMINI_DEFAULT_MODEL_SLUG ? 0 : 10;
  }

  public override buildRouteFromDiscovered(
    entry: DiscoveredModelEntry,
  ): GeminiModelRouteDefinition | undefined {
    const cleanSlug = entry.slug.trim();
    if (!cleanSlug) return undefined;
    const normalizedSlug =
      cleanSlug === "gemini"
        ? GEMINI_DEFAULT_MODEL_SLUG
        : cleanSlug.startsWith("gemini/")
          ? cleanSlug
          : `gemini/${cleanSlug}`;

    const uiLabel = (
      entry.uiLabel ||
      entry.displayName.replace(/^Gemini(?:\s+Web)?\s*-\s*/i, "")
    ).trim();
    if (!uiLabel) return undefined;

    const contextWindow = entry.contextWindow ?? 1_000_000;
    const effectiveContextWindowPercent = 90;
    const isAutoRoute =
      normalizedSlug === GEMINI_DEFAULT_MODEL_SLUG || entry.isAutoOption === true;

    return {
      slug: normalizedSlug,
      uiLabel,
      ...(entry.isAccountDefault !== undefined
        ? { isAccountDefault: entry.isAccountDefault }
        : {}),
      ...(entry.remoteModelId ? { remoteModelId: entry.remoteModelId } : {}),
      ...(entry.hasThinkingSubmenu !== undefined
        ? { hasThinkingSubmenu: entry.hasThinkingSubmenu }
        : {}),
      ...(entry.isAutoOption !== undefined
        ? { isAutoOption: entry.isAutoOption }
        : {}),
      ...(isAutoRoute ? { alwaysAvailable: true, skipThinkingSelection: true, isAutoOption: true } : {}),
      displayName: entry.displayName,
      description: entry.description || `${uiLabel} qua Gemini Web`,
      contextWindow,
      autoCompactTokenLimit: Math.round(
        contextWindow * (effectiveContextWindowPercent / 100),
      ),
      effectiveContextWindowPercent,
      inputModalities: entry.inputModalities ?? ["text", "image"],
      defaultReasoningLevel: entry.defaultReasoningLevel ?? "medium",
      reasoningLevels: isAutoRoute
        ? [{ effort: "medium", description: "Auto (Gemini tự điều chỉnh theo yêu cầu)", mode: "medium" }]
        : GEMINI_REASONING_LEVELS,
    };
  }

  public override findRoute(
    modelId: string,
  ): GeminiModelRouteDefinition | undefined {
    const exact = super.findRoute(modelId);
    if (exact) return exact;
    if (modelId === "gemini" || modelId.startsWith("gemini/")) {
      return this.routes[0];
    }
    return undefined;
  }

  private resolveManagedRoute(
    modelId: string,
    profileId?: string,
  ): GeminiModelRouteDefinition {
    const resolved = ModelConfigStore.getInstance().findResolvedRouteForProfile(
      this,
      modelId,
      profileId,
    ) as GeminiModelRouteDefinition | undefined;
    return resolved ?? this.findRoute(modelId) ?? this.routes[0]!;
  }

  public resolveThinkingEffort(
    modelId = GEMINI_DEFAULT_MODEL_SLUG,
    requestedEffort?: string,
    profileId?: string,
  ): GeminiThinkingEffort {
    const route = this.resolveManagedRoute(modelId, profileId);
    return this.resolveReasoning(route, requestedEffort).mode ?? "medium";
  }

  public resolveCapabilityTarget(
    modelId = GEMINI_DEFAULT_MODEL_SLUG,
    requestedEffort?: string,
    profileId?: string,
  ): GeminiCapabilityTarget {
    const route = this.resolveManagedRoute(modelId, profileId);
    const thinkingEffort =
      this.resolveReasoning(route, requestedEffort).mode ?? "medium";
    const uiLabel =
      route.uiLabel ||
      route.displayName.replace(/^Gemini(?:\s+Web)?\s*-\s*/i, "");
    const isAuto =
      route.slug === GEMINI_DEFAULT_MODEL_SLUG && route.skipCapabilitySelection !== true;
    return {
      modelSlug: route.slug,
      modelLabel: uiLabel,
      ...(route.remoteModelId ? { remoteModelId: route.remoteModelId } : {}),
      ...(route.isAccountDefault !== undefined
        ? { isAccountDefault: route.isAccountDefault }
        : {}),
      ...(route.hasThinkingSubmenu !== undefined
        ? { hasThinkingSubmenu: route.hasThinkingSubmenu }
        : {}),
      ...(route.isAutoOption !== undefined
        ? { isAutoOption: route.isAutoOption }
        : isAuto
          ? { isAutoOption: true }
          : {}),
      ...(route.skipCapabilitySelection ? { skipCapabilitySelection: true } : {}),
      ...(route.skipThinkingSelection || isAuto ? { skipThinkingSelection: true } : {}),
      thinkingEffort,
    };
  }
}
