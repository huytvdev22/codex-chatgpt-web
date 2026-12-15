import { describe, expect, test } from "bun:test";
import { AdapterRegistry } from "../src/adapters/adapter-registry";
import {
  CLAUDE_DEFAULT_MODEL_SLUG,
  ClaudeAdapter,
  ClaudeModelProvider,
} from "../src/adapters/claude";
import { WebProviderAdapter } from "../src/adapters/web/web-provider-adapter";
import { ModelRegistry } from "../src/models/model-registry";

describe("ClaudeModelProvider & Registry integration", () => {
  test("đăng ký đầy đủ model Claude Web trong ModelRegistry & AdapterRegistry và giữ alias claude", () => {
    const modelProvider = ClaudeModelProvider.getInstance();
    expect(modelProvider.id).toBe("claude");
    expect(modelProvider.routes.map((route) => route.slug)).toEqual([
      "claude/auto",
      "claude/sonnet-5.5",
      "claude/haiku-5.5",
      "claude/opus-5.5",
    ]);
    expect(CLAUDE_DEFAULT_MODEL_SLUG).toBe("claude/auto");
    expect(modelProvider.routes[0]?.contextWindow).toBe(200_000);
    expect(modelProvider.routes[0]?.autoCompactTokenLimit).toBe(180_000);
    expect(modelProvider.routes[0]?.skipCapabilitySelection).toBe(true);
    expect(modelProvider.routes[1]?.defaultReasoningLevel).toBe("medium");

    expect(modelProvider.matchModelSlug("claude")).toBe(true);
    expect(modelProvider.matchModelSlug("claude/auto")).toBe(true);
    expect(modelProvider.matchModelSlug("claude/sonnet-5.5")).toBe(true);
    expect(modelProvider.matchModelSlug("claude/haiku-5.5")).toBe(true);
    expect(modelProvider.matchModelSlug("claude/opus-5.5")).toBe(true);
    expect(modelProvider.matchModelSlug("anthropic")).toBe(false);

    const registry = ModelRegistry.getInstance();
    expect(registry.findProvider("claude")?.id).toBe("claude");
    expect(registry.findProvider("claude/sonnet-5.5")?.id).toBe("claude");
    expect(registry.findProvider("claude/opus-5.5")?.id).toBe("claude");
    expect(registry.findRoute("claude")?.slug).toBe(CLAUDE_DEFAULT_MODEL_SLUG);

    const adapterRegistry = AdapterRegistry.getInstance();
    expect(adapterRegistry.has("claude")).toBe(true);
    const adapter = adapterRegistry.createAdapter("claude");
    expect(adapter).toBeInstanceOf(ClaudeAdapter);
    expect(adapter).toBeInstanceOf(WebProviderAdapter);
    expect(adapter.name).toBe("claude");
  });

  test("resolveCapabilityTarget ánh xạ effort và buildRouteFromDiscovered", () => {
    const provider = ClaudeModelProvider.getInstance();

    expect(provider.resolveCapabilityTarget("claude/auto")).toEqual({
      modelSlug: "claude/auto",
      modelLabel: "Auto",
      skipCapabilitySelection: true,
      effort: "medium",
    });

    expect(provider.resolveCapabilityTarget("claude/sonnet-5.5", "low")).toEqual({
      modelSlug: "claude/sonnet-5.5",
      modelLabel: "Sonnet 5.5",
      isAccountDefault: true,
      effort: "low",
    });

    expect(provider.resolveCapabilityTarget("claude/opus-5.5", "high")).toEqual({
      modelSlug: "claude/opus-5.5",
      modelLabel: "Opus 5.5",
      effort: "high",
    });

    expect(provider.resolveCapabilityTarget("claude/sonnet-5.5", "xhigh").effort).toBe("extra");

    const discoveredRoute = provider.buildRouteFromDiscovered({
      slug: "claude/sonnet-5",
      providerId: "claude",
      displayName: "Claude Web - Sonnet 5",
      uiLabel: "Sonnet 5",
      isAccountDefault: false,
      contextWindow: 200_000,
    });
    expect(discoveredRoute).toMatchObject({
      slug: "claude/sonnet-5",
      uiLabel: "Sonnet 5",
      isAccountDefault: false,
      contextWindow: 200_000,
      autoCompactTokenLimit: 180_000,
    });
  });
});
