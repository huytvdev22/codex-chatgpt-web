import { describe, expect, test } from "bun:test";
import { AdapterRegistry } from "../src/adapters/adapter-registry";
import {
  GEMINI_DEFAULT_MODEL_SLUG,
  GeminiAdapter,
  GeminiModelProvider,
} from "../src/adapters/gemini";
import { WebProviderAdapter } from "../src/adapters/web/web-provider-adapter";
import { ModelConfigStore } from "../src/models/model-config-store";
import { ModelRegistry } from "../src/models/model-registry";

describe("GeminiModelProvider & Registry integration", () => {
  test("chỉ đăng ký duy nhất gemini/auto làm built-in mặc định (click UI, bỏ qua thinking) và hỗ trợ prefix gemini/", () => {
    const modelProvider = GeminiModelProvider.getInstance();
    expect(modelProvider.id).toBe("gemini");
    expect(modelProvider.routes.map((route) => route.slug)).toEqual(["gemini/auto"]);
    expect(GEMINI_DEFAULT_MODEL_SLUG).toBe("gemini/auto");
    expect(modelProvider.routes[0]?.isAccountDefault).toBe(true);
    expect(modelProvider.routes[0]?.alwaysAvailable).toBe(true);
    expect(modelProvider.routes[0]?.isAutoOption).toBe(true);
    expect(modelProvider.routes[0]?.skipCapabilitySelection).toBeUndefined();
    expect(modelProvider.routes[0]?.skipThinkingSelection).toBe(true);
    expect(modelProvider.routes[0]?.contextWindow).toBe(1_000_000);
    expect(modelProvider.routes[0]?.autoCompactTokenLimit).toBe(900_000);

    expect(modelProvider.matchModelSlug("gemini")).toBe(true);
    expect(modelProvider.matchModelSlug("gemini/auto")).toBe(true);
    expect(modelProvider.matchModelSlug("gemini/helium")).toBe(true);
    expect(modelProvider.matchModelSlug("gemini/neon")).toBe(true);
    expect(modelProvider.matchModelSlug("gemini-pro")).toBe(false);

    const registry = ModelRegistry.getInstance();
    expect(registry.listProviders()[0]?.id).toBe("gemini");
    expect(registry.listEnabledRoutes()[0]?.slug).toBe("gemini/auto");
    expect(registry.findProvider("gemini")?.id).toBe("gemini");
    expect(registry.findProvider("gemini/helium")?.id).toBe("gemini");
    expect(registry.findProvider("gemini/neon")?.id).toBe("gemini");
    expect(registry.findRoute("gemini")?.slug).toBe(GEMINI_DEFAULT_MODEL_SLUG);

    const adapterRegistry = AdapterRegistry.getInstance();
    expect(adapterRegistry.has("gemini")).toBe(true);
    const adapter = adapterRegistry.createAdapter("gemini");
    expect(adapter).toBeInstanceOf(GeminiAdapter);
    expect(adapter).toBeInstanceOf(WebProviderAdapter);
    expect(adapter.name).toBe("gemini");
  });

  test("resolveThinkingEffort & resolveCapabilityTarget ánh xạ Auto / model discovered và buildRouteFromDiscovered", () => {
    const provider = GeminiModelProvider.getInstance();
    const store = ModelConfigStore.getInstance();
    const allProviders = ModelRegistry.getInstance().listProviders();

    expect(provider.resolveCapabilityTarget("gemini/auto")).toEqual({
      modelSlug: "gemini/auto",
      modelLabel: "Auto",
      isAccountDefault: true,
      isAutoOption: true,
      skipThinkingSelection: true,
      thinkingEffort: "medium",
    });

    store.applyProfileDiscoveryResult(allProviders, "gemini", "default", [
      {
        slug: "gemini/auto",
        providerId: "gemini",
        displayName: "Gemini Web - Auto",
        uiLabel: "Auto",
        remoteModelId: "8c46e95b1a07cecc",
        isAccountDefault: true,
        isAutoOption: true,
        hasThinkingSubmenu: false,
      },
      {
        slug: "gemini/helium",
        providerId: "gemini",
        displayName: "Gemini Web - Helium",
        uiLabel: "Helium",
        remoteModelId: "56fdd199312815e2",
        hasThinkingSubmenu: true,
      },
      {
        slug: "gemini/neon",
        providerId: "gemini",
        displayName: "Gemini Web - Neon",
        uiLabel: "Neon",
        remoteModelId: "e6fa609c3fa255c0",
        hasThinkingSubmenu: true,
      },
    ]);

    try {
      expect(provider.resolveThinkingEffort("gemini/helium", "low")).toBe("low");
      expect(provider.resolveThinkingEffort("gemini/helium", "medium")).toBe("medium");
      expect(provider.resolveThinkingEffort("gemini/helium", "high")).toBe("high");
      expect(provider.resolveThinkingEffort("gemini", undefined)).toBe("medium");

      expect(provider.resolveCapabilityTarget("gemini/helium", "high", "default")).toEqual({
        modelSlug: "gemini/helium",
        modelLabel: "Helium",
        remoteModelId: "56fdd199312815e2",
        hasThinkingSubmenu: true,
        thinkingEffort: "high",
      });

      expect(provider.resolveCapabilityTarget("gemini/neon", "medium", "default")).toEqual({
        modelSlug: "gemini/neon",
        modelLabel: "Neon",
        remoteModelId: "e6fa609c3fa255c0",
        hasThinkingSubmenu: true,
        thinkingEffort: "medium",
      });
    } finally {
      store.resetAll(allProviders);
    }

    const discoveredRoute = provider.buildRouteFromDiscovered({
      slug: "gemini/auto",
      providerId: "gemini",
      displayName: "Gemini Web - Auto",
      uiLabel: "Auto",
      remoteModelId: "8c46e95b1a07cecc",
      isAccountDefault: true,
      isAutoOption: true,
      contextWindow: 1_000_000,
    });
    expect(discoveredRoute).toMatchObject({
      slug: "gemini/auto",
      uiLabel: "Auto",
      remoteModelId: "8c46e95b1a07cecc",
      isAccountDefault: true,
      isAutoOption: true,
      alwaysAvailable: true,
      skipThinkingSelection: true,
      contextWindow: 1_000_000,
      autoCompactTokenLimit: 900_000,
    });
  });
});
