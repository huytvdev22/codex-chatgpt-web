import { describe, expect, test } from "bun:test";
import { AdapterRegistry } from "../src/adapters/adapter-registry";
import {
  DUCK_AI_DEFAULT_MODEL_SLUG,
  DuckAiAdapter,
  DuckAiModelProvider,
} from "../src/adapters/duck-ai";
import { WebProviderAdapter } from "../src/adapters/web/web-provider-adapter";
import { ModelConfigStore } from "../src/models/model-config-store";
import { ModelRegistry } from "../src/models/model-registry";

describe("DuckAiModelProvider & Registry integration", () => {
  test("chỉ đăng ký duy nhất duck-ai/auto làm built-in và giữ alias duck-ai", () => {
    const modelProvider = DuckAiModelProvider.getInstance();
    expect(modelProvider.id).toBe("duck-ai");
    expect(modelProvider.routes.map((route) => route.slug)).toEqual(["duck-ai/auto"]);
    expect(DUCK_AI_DEFAULT_MODEL_SLUG).toBe("duck-ai/auto");
    expect(modelProvider.routes[0]?.contextWindow).toBe(128_000);
    expect(modelProvider.routes[0]?.autoCompactTokenLimit).toBe(115_200);
    expect(modelProvider.routes[0]?.skipCapabilitySelection).toBe(true);
    expect(modelProvider.routes[0]?.alwaysAvailable).toBe(true);

    expect(modelProvider.matchModelSlug("duck-ai")).toBe(true);
    expect(modelProvider.matchModelSlug("duck-ai/auto")).toBe(true);
    expect(modelProvider.matchModelSlug("duck-ai/gpt-6-luna")).toBe(true);
    expect(modelProvider.matchModelSlug("duckduckgo")).toBe(false);

    const registry = ModelRegistry.getInstance();
    expect(registry.findProvider("duck-ai")?.id).toBe("duck-ai");
    expect(registry.findProvider("duck-ai/gpt-6-luna")?.id).toBe("duck-ai");
    expect(registry.findRoute("duck-ai")?.slug).toBe(DUCK_AI_DEFAULT_MODEL_SLUG);

    const adapterRegistry = AdapterRegistry.getInstance();
    expect(adapterRegistry.has("duck-ai")).toBe(true);
    const adapter = adapterRegistry.createAdapter("duck-ai");
    expect(adapter).toBeInstanceOf(DuckAiAdapter);
    expect(adapter).toBeInstanceOf(WebProviderAdapter);
    expect(adapter.name).toBe("duck-ai");
  });

  test("resolveCapabilityTarget ánh xạ reasoningMode (fast / reasoning) cho discovered models và buildRouteFromDiscovered", () => {
    const provider = DuckAiModelProvider.getInstance();
    const store = ModelConfigStore.getInstance();
    const allProviders = ModelRegistry.getInstance().listProviders();

    expect(provider.resolveCapabilityTarget("duck-ai/auto")).toEqual({
      modelSlug: "duck-ai/auto",
      modelLabel: "Auto",
      skipCapabilitySelection: true,
      reasoningMode: "fast",
    });

    store.applyDiscoveryResult(allProviders, "duck-ai", [
      {
        slug: "duck-ai/gpt-6-luna",
        providerId: "duck-ai",
        displayName: "Duck.ai - GPT-6 Luna",
        uiLabel: "GPT-6 Luna",
        isAccountDefault: true,
      },
      {
        slug: "duck-ai/gemma-4-31b",
        providerId: "duck-ai",
        displayName: "Duck.ai - Gemma 4 31B",
        uiLabel: "Gemma 4 31B",
      },
    ]);

    try {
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
    } finally {
      store.resetAll(allProviders);
    }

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
