import { describe, expect, test } from "bun:test";
import { AdapterRegistry } from "../src/adapters/adapter-registry";
import {
  CHATGPT_DEFAULT_MODEL_SLUG,
  ChatGptAdapter,
  ChatGptModelProvider,
} from "../src/adapters/chatgpt";
import { WebProviderAdapter } from "../src/adapters/web/web-provider-adapter";
import { ModelConfigStore } from "../src/models/model-config-store";
import { ModelRegistry } from "../src/models/model-registry";

describe("ChatGptModelProvider & Registry integration", () => {
  test("chỉ đăng ký duy nhất chatgpt/auto làm built-in trong ModelRegistry & AdapterRegistry", () => {
    const modelProvider = ChatGptModelProvider.getInstance();
    expect(modelProvider.id).toBe("chatgpt");
    expect(modelProvider.routes.map((route) => route.slug)).toEqual(["chatgpt/auto"]);
    expect(CHATGPT_DEFAULT_MODEL_SLUG).toBe("chatgpt/auto");
    expect(modelProvider.routes[0]?.alwaysAvailable).toBe(true);
    expect(modelProvider.routes[0]?.skipCapabilitySelection).toBe(true);

    expect(modelProvider.matchModelSlug("chatgpt")).toBe(true);
    expect(modelProvider.matchModelSlug("chatgpt/auto")).toBe(true);
    expect(modelProvider.matchModelSlug("chatgpt/gpt-6.2")).toBe(true);
    expect(modelProvider.matchModelSlug("chatgpt-web/gpt-5")).toBe(false);

    const registry = ModelRegistry.getInstance();
    expect(registry.findProvider("chatgpt/gpt-6.2")?.id).toBe("chatgpt");
    expect(registry.findProvider("chatgpt")?.id).toBe("chatgpt");
    expect(registry.findRoute("chatgpt")?.slug).toBe(CHATGPT_DEFAULT_MODEL_SLUG);

    const adapterRegistry = AdapterRegistry.getInstance();
    expect(adapterRegistry.has("chatgpt")).toBe(true);
    const adapter = adapterRegistry.createAdapter("chatgpt");
    expect(adapter).toBeInstanceOf(ChatGptAdapter);
    expect(adapter).toBeInstanceOf(WebProviderAdapter);
    expect(adapter.name).toBe("chatgpt");
  });

  test("resolveThinkingEffort & resolveCapabilityTarget ánh xạ chuẩn Instant (none) / Medium / High cho discovered models", () => {
    const provider = ChatGptModelProvider.getInstance();
    const store = ModelConfigStore.getInstance();
    const allProviders = ModelRegistry.getInstance().listProviders();

    expect(provider.resolveCapabilityTarget("chatgpt/auto")).toEqual({
      modelSlug: "chatgpt/auto",
      modelLabel: "Auto",
      shortUiVersion: undefined,
      isAccountDefault: undefined,
      skipCapabilitySelection: true,
      thinkingEffort: "medium",
    });

    store.applyDiscoveryResult(allProviders, "chatgpt", [
      {
        slug: "chatgpt/gpt-6.2",
        providerId: "chatgpt",
        displayName: "ChatGPT - GPT-6.2",
        uiLabel: "GPT-6.2",
        shortUiVersion: "6.2",
        isAccountDefault: true,
      },
      {
        slug: "chatgpt/gpt-6",
        providerId: "chatgpt",
        displayName: "ChatGPT - GPT-6",
        uiLabel: "GPT-6",
        shortUiVersion: "6",
      },
      {
        slug: "chatgpt/gpt-5.6-sol",
        providerId: "chatgpt",
        displayName: "ChatGPT - GPT-5.6 Sol",
        uiLabel: "GPT-5.6 Sol",
        shortUiVersion: "5.6",
      },
    ]);

    try {
      expect(provider.resolveThinkingEffort("chatgpt/gpt-6.2", "low")).toBe("none");
      expect(provider.resolveThinkingEffort("chatgpt/gpt-6.2", "medium")).toBe("medium");
      expect(provider.resolveThinkingEffort("chatgpt/gpt-6.2", "high")).toBe("high");
      expect(provider.resolveThinkingEffort("chatgpt/gpt-6.2", undefined)).toBe("medium");

      expect(provider.resolveCapabilityTarget("chatgpt/gpt-6.2", "high")).toEqual({
        modelSlug: "chatgpt/gpt-6.2",
        modelLabel: "GPT-6.2",
        shortUiVersion: "6.2",
        isAccountDefault: true,
        thinkingEffort: "high",
      });

      expect(provider.resolveCapabilityTarget("chatgpt/gpt-6", "low")).toEqual({
        modelSlug: "chatgpt/gpt-6",
        modelLabel: "GPT-6",
        shortUiVersion: "6",
        isAccountDefault: undefined,
        thinkingEffort: "none",
      });

      expect(provider.resolveCapabilityTarget("chatgpt/gpt-5.6-sol", "medium")).toEqual({
        modelSlug: "chatgpt/gpt-5.6-sol",
        modelLabel: "GPT-5.6 Sol",
        shortUiVersion: "5.6",
        isAccountDefault: undefined,
        thinkingEffort: "medium",
      });
    } finally {
      store.resetAll(allProviders);
    }
  });
});
