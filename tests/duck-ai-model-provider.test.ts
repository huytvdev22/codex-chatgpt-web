import { describe, expect, test } from "bun:test";
import { AdapterRegistry } from "../src/adapters/adapter-registry";
import {
  DUCK_AI_DEFAULT_MODEL_SLUG,
  DuckAiAdapter,
  DuckAiModelProvider,
} from "../src/adapters/duck-ai";
import { WebProviderAdapter } from "../src/adapters/web/web-provider-adapter";
import { ModelRegistry } from "../src/models/model-registry";

describe("DuckAiModelProvider & Registry integration", () => {
  test("đăng ký đầy đủ 6 model Duck.ai trong ModelRegistry & AdapterRegistry và giữ alias duck-ai", () => {
    const modelProvider = DuckAiModelProvider.getInstance();
    expect(modelProvider.id).toBe("duck-ai");
    expect(modelProvider.routes.map((route) => route.slug)).toEqual([
      "duck-ai/auto",
      "duck-ai/gpt-6-luna",
      "duck-ai/gpt-5.4-mini",
      "duck-ai/claude-haiku-5.5",
      "duck-ai/mistral-small-4",
      "duck-ai/gpt-oss-120b",
      "duck-ai/gemma-4-31b",
    ]);
    expect(DUCK_AI_DEFAULT_MODEL_SLUG).toBe("duck-ai/auto");
    expect(modelProvider.routes[0]?.contextWindow).toBe(128_000);
    expect(modelProvider.routes[0]?.autoCompactTokenLimit).toBe(115_200);
    expect(modelProvider.routes[0]?.skipCapabilitySelection).toBe(true);
    expect(modelProvider.routes[1]?.defaultReasoningLevel).toBe("low");

    expect(modelProvider.matchModelSlug("duck-ai")).toBe(true);
    expect(modelProvider.matchModelSlug("duck-ai/auto")).toBe(true);
    expect(modelProvider.matchModelSlug("duck-ai/gpt-6-luna")).toBe(true);
    expect(modelProvider.matchModelSlug("duck-ai/gemma-4-31b")).toBe(true);
    expect(modelProvider.matchModelSlug("duckduckgo")).toBe(false);

    const registry = ModelRegistry.getInstance();
    expect(registry.findProvider("duck-ai")?.id).toBe("duck-ai");
    expect(registry.findProvider("duck-ai/gpt-6-luna")?.id).toBe("duck-ai");
    expect(registry.findProvider("duck-ai/claude-haiku-5.5")?.id).toBe("duck-ai");
    expect(registry.findRoute("duck-ai")?.slug).toBe(DUCK_AI_DEFAULT_MODEL_SLUG);

    const adapterRegistry = AdapterRegistry.getInstance();
    expect(adapterRegistry.has("duck-ai")).toBe(true);
    const adapter = adapterRegistry.createAdapter("duck-ai");
    expect(adapter).toBeInstanceOf(DuckAiAdapter);
    expect(adapter).toBeInstanceOf(WebProviderAdapter);
    expect(adapter.name).toBe("duck-ai");
  });

  test("resolveCapabilityTarget ánh xạ reasoningMode (fast / reasoning) và buildRouteFromDiscovered", () => {
    const provider = DuckAiModelProvider.getInstance();

    expect(provider.resolveCapabilityTarget("duck-ai/auto")).toEqual({
      modelSlug: "duck-ai/auto",
      modelLabel: "Auto",
      skipCapabilitySelection: true,
      reasoningMode: "fast",
    });

    expect(provider.resolveCapabilityTarget("duck-ai/gpt-6-luna", "low")).toEqual({
      modelSlug: "duck-ai/gpt-6-luna",
      modelLabel: "GPT-6 Luna",
      isAccountDefault: true,
      reasoningMode: "fast",
    });

    expect(provider.resolveCapabilityTarget("duck-ai/gemma-4-31b", "high")).toEqual({
      modelSlug: "duck-ai/gemma-4-31b",
      modelLabel: "Gemma 4 31B",
      isAccountDefault: undefined,
      reasoningMode: "reasoning",
    });

    expect(provider.resolveCapabilityTarget("duck-ai", "medium").reasoningMode).toBe(
      "reasoning",
    );

    const discoveredRoute = provider.buildRouteFromDiscovered({
      slug: "duck-ai/custom-model",
      providerId: "duck-ai",
      displayName: "Duck.ai - Custom Model",
      uiLabel: "Custom Model",
      isAccountDefault: false,
      contextWindow: 128_000,
    });
    expect(discoveredRoute).toMatchObject({
      slug: "duck-ai/custom-model",
      uiLabel: "Custom Model",
      isAccountDefault: false,
      contextWindow: 128_000,
      autoCompactTokenLimit: 115_200,
    });
  });
});
