import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiStudioModelProvider } from "../src/adapters/ai-studio/model-provider";
import { ChatGptModelProvider } from "../src/adapters/chatgpt/model-provider";
import { GeminiModelProvider } from "../src/adapters/gemini/model-provider";
import { M365ModelProvider } from "../src/adapters/m365-copilot/model-provider";
import type { AppConfig } from "../src/config";
import { ModelCatalog } from "../src/models/model-catalog";
import { ModelConfigError, ModelConfigStore } from "../src/models/model-config-store";
import { ModelRegistry } from "../src/models/model-registry";

const nativeConfig = {
  subagentProtocol: "native",
} as AppConfig;

function createIsolatedHarness() {
  const dir = mkdtempSync(join(tmpdir(), "codex-model-config-"));
  const store = new ModelConfigStore(() => dir);
  const providers = [
    M365ModelProvider.getInstance(),
    AiStudioModelProvider.getInstance(),
    GeminiModelProvider.getInstance(),
    ChatGptModelProvider.getInstance(),
  ];
  const registry = new ModelRegistry(providers, store);
  const catalog = new ModelCatalog(registry);
  return {
    dir,
    store,
    providers,
    registry,
    catalog,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("ModelConfigStore overlay, auto-discovery merge & constraints", () => {
  test("mặc định chỉ bật các built-in <provider>/auto khi chưa có models.json", () => {
    const h = createIsolatedHarness();
    try {
      const snap = h.registry.getManagedSnapshot();
      expect(snap.totalEnabledCount).toBe(4);
      expect(h.registry.listEnabledRoutes().map(r => r.slug)).toEqual([
        "m365-copilot/auto",
        "ai-studio/auto",
        "gemini/auto",
        "chatgpt/auto",
      ]);
      expect(h.registry.getModelStatus("gemini/auto").status).toBe("enabled");
    } finally {
      h.cleanup();
    }
  });

  test("chặn tắt model bật cuối cùng (AT_LEAST_ONE_MODEL_REQUIRED) cả ở mức model và provider", () => {
    const h = createIsolatedHarness();
    try {
      h.store.setProviderEnabled(h.providers, "m365-copilot", false);
      h.store.setProviderEnabled(h.providers, "ai-studio", false);
      h.store.setProviderEnabled(h.providers, "gemini", false);

      const beforeFinal = h.registry.getManagedSnapshot();
      expect(beforeFinal.totalEnabledCount).toBe(1);

      expect(() =>
        h.store.updateOverride(h.providers, "chatgpt/auto", { enabled: false }),
      ).toThrow(ModelConfigError);

      try {
        h.store.setProviderEnabled(h.providers, "chatgpt", false);
        throw new Error("Expected setProviderEnabled to fail");
      } catch (err) {
        expect(err).toBeInstanceOf(ModelConfigError);
        expect((err as ModelConfigError).code).toBe("AT_LEAST_ONE_MODEL_REQUIRED");
      }
    } finally {
      h.cleanup();
    }
  });

  test("model mới phát hiện qua Refresh mặc định ON; model biến mất thành unavailable nhưng giữ nguyên override", () => {
    const h = createIsolatedHarness();
    try {
      // Refresh lần 1 phát hiện 3 model mới của ChatGPT
      const outcome1 = h.store.applyDiscoveryResult(h.providers, "chatgpt", [
        {
          slug: "chatgpt/gpt-6.2",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6.2",
          uiLabel: "GPT-6.2",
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
          slug: "chatgpt/gpt-6.5",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6.5",
          uiLabel: "GPT-6.5",
          shortUiVersion: "6.5",
        },
      ]);

      expect(outcome1.addedCount).toBe(3);
      expect(outcome1.unavailableCount).toBe(0);

      const gpt65 = h.registry.listManagedModels("chatgpt").find(m => m.slug === "chatgpt/gpt-6.5");
      expect(gpt65).toBeDefined();
      expect(gpt65!.source).toBe("discovered");
      expect(gpt65!.available).toBe(true);
      expect(gpt65!.enabled).toBe(true);
      expect(h.registry.getModelStatus("chatgpt/gpt-6.5").status).toBe("enabled");

      // User chỉnh tên tùy biến cho chatgpt/gpt-6 và tắt chatgpt/gpt-6.5
      h.store.updateOverride(h.providers, "chatgpt/gpt-6", {
        displayName: "My GPT-6",
        contextWindow: 200_000,
      });
      h.store.updateOverride(h.providers, "chatgpt/gpt-6.5", { enabled: false });
      expect(h.registry.getModelStatus("chatgpt/gpt-6.5").status).toBe("disabled");

      // Refresh lần 2: gpt-6 biến mất tạm thời -> unavailable
      h.store.applyDiscoveryResult(h.providers, "chatgpt", [
        {
          slug: "chatgpt/gpt-6.2",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6.2",
          uiLabel: "GPT-6.2",
          isAccountDefault: true,
        },
        {
          slug: "chatgpt/gpt-6.5",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6.5",
          uiLabel: "GPT-6.5",
          shortUiVersion: "6.5",
        },
      ]);
      expect(h.registry.getModelStatus("chatgpt/gpt-6").status).toBe("unavailable");
      expect(h.registry.getModelStatus("chatgpt/gpt-6.5").status).toBe("disabled");

      // Refresh lần 3: gpt-6 xuất hiện lại -> vẫn giữ nguyên custom displayName & contextWindow
      h.store.applyDiscoveryResult(h.providers, "chatgpt", [
        {
          slug: "chatgpt/gpt-6.2",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6.2",
          uiLabel: "GPT-6.2",
          isAccountDefault: true,
        },
        {
          slug: "chatgpt/gpt-6",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6",
          uiLabel: "GPT-6",
          shortUiVersion: "6",
        },
      ]);
      const restoredGpt6 = h.registry.listManagedModels("chatgpt").find(m => m.slug === "chatgpt/gpt-6");
      expect(restoredGpt6!.available).toBe(true);
      expect(restoredGpt6!.displayName).toBe("My GPT-6");
      expect(restoredGpt6!.contextWindow).toBe(200_000);
      expect(restoredGpt6!.autoCompactTokenLimit).toBe(180_000);
    } finally {
      h.cleanup();
    }
  });

  test("hot-reload khi models.json bị chỉnh tay bên ngoài & đồng bộ catalog.json chỉ chứa model ON", () => {
    const h = createIsolatedHarness();
    try {
      h.store.applyDiscoveryResult(h.providers, "ai-studio", [
        {
          slug: "ai-studio/gemini-4-hydrogen",
          providerId: "ai-studio",
          displayName: "Gemini 4 Hydrogen",
          remoteModelId: "gemini-4-hydrogen",
        },
      ]);
      h.store.applyDiscoveryResult(h.providers, "chatgpt", [
        {
          slug: "chatgpt/gpt-6",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6",
          uiLabel: "GPT-6",
        },
      ]);

      h.store.updateOverride(h.providers, "ai-studio/gemini-4-hydrogen", {
        displayName: "Gemini 4 Custom",
        contextWindow: 500_000,
        inputModalities: ["text"],
        defaultReasoningLevel: "medium",
      });
      h.store.updateOverride(h.providers, "chatgpt/gpt-6", { enabled: false });

      const built = h.catalog.buildCatalog(nativeConfig);
      expect(built.models.some(m => m.slug === "chatgpt/gpt-6")).toBe(false);
      const gemini = built.models.find(m => m.slug === "ai-studio/gemini-4-hydrogen");
      expect(gemini).toMatchObject({
        display_name: "Gemini 4 Custom",
        context_window: 500_000,
        auto_compact_token_limit: 999_999_999,
        input_modalities: ["text"],
        default_reasoning_level: "medium",
      });

      const catalogPath = join(h.dir, "catalog.json");
      h.catalog.ensureManagedCatalogFile(nativeConfig, catalogPath);
      expect(JSON.parse(readFileSync(catalogPath, "utf8")).models).toHaveLength(5);

      // Sửa tay models.json trực tiếp trên đĩa để bật lại chatgpt/gpt-6
      const filePath = h.store.getConfigPath();
      const rawJson = JSON.parse(readFileSync(filePath, "utf8"));
      delete rawJson.overrides["chatgpt/gpt-6"];
      writeFileSync(filePath, `${JSON.stringify(rawJson, null, 2)}\n`);

      expect(h.registry.getModelStatus("chatgpt/gpt-6").status).toBe("enabled");
      h.catalog.ensureManagedCatalogFile(nativeConfig, catalogPath);
      expect(JSON.parse(readFileSync(catalogPath, "utf8")).models).toHaveLength(6);
    } finally {
      h.cleanup();
    }
  });

  test("model <provider>/auto luôn đứng đầu, available=true; gemini/auto merge remoteModelId để click UI còn chatgpt/auto giữ skipCapabilitySelection=true", () => {
    const h = createIsolatedHarness();
    try {
      h.store.applyDiscoveryResult(h.providers, "chatgpt", [
        {
          slug: "chatgpt/gpt-6.2",
          providerId: "chatgpt",
          displayName: "ChatGPT - GPT-6.2",
          uiLabel: "GPT-6.2",
          isAccountDefault: true,
        },
      ]);

      const chatgptModels = h.registry.listManagedModels("chatgpt");
      expect(chatgptModels[0]?.slug).toBe("chatgpt/auto");
      expect(chatgptModels[0]?.available).toBe(true);
      expect(chatgptModels[0]?.effectiveEnabled).toBe(true);
      expect(chatgptModels[0]?.route.skipCapabilitySelection).toBe(true);

      h.store.applyDiscoveryResult(h.providers, "gemini", [
        {
          slug: "gemini/auto",
          providerId: "gemini",
          displayName: "Gemini Web - Auto",
          uiLabel: "Auto",
          remoteModelId: "8c46e95b1a07cecc",
          isAccountDefault: true,
          isAutoOption: true,
        },
        {
          slug: "gemini/helium",
          providerId: "gemini",
          displayName: "Gemini Web - Helium",
          uiLabel: "Helium",
          remoteModelId: "56fdd199312815e2",
          isAccountDefault: false,
          hasThinkingSubmenu: true,
        },
      ]);

      const geminiAuto = h.registry
        .listManagedModels("gemini")
        .find(model => model.slug === "gemini/auto");
      expect(geminiAuto?.available).toBe(true);
      expect(geminiAuto?.effectiveEnabled).toBe(true);
      expect(geminiAuto?.route.skipCapabilitySelection).toBeUndefined();
      expect(geminiAuto?.route.remoteModelId).toBe("8c46e95b1a07cecc");
    } finally {
      h.cleanup();
    }
  });

  test("per-profile discovery gom trùng Helium (EN) & Heli (VI) theo remoteModelId, hỗ trợ findResolvedRouteForProfile, ngữ nghĩa kép auto và self-healing", () => {
    const h = createIsolatedHarness();
    const geminiProvider = GeminiModelProvider.getInstance();
    try {
      // Profile EN ("default"): có Auto, Helium, Neon
      h.store.applyProfileDiscoveryResult(h.providers, "gemini", "default", [
        {
          slug: "gemini/auto",
          providerId: "gemini",
          displayName: "Gemini Web - Auto",
          uiLabel: "Auto",
          remoteModelId: "8c46e95b1a07cecc",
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

      // Profile VI ("p5"): chỉ có Heli (cùng remoteModelId với Helium!), KHÔNG có Auto và KHÔNG có Neon
      h.store.applyProfileDiscoveryResult(h.providers, "gemini", "p5", [
        {
          slug: "gemini/heli",
          providerId: "gemini",
          displayName: "Gemini Web - Heli",
          uiLabel: "Heli",
          remoteModelId: "56fdd199312815e2",
          hasThinkingSubmenu: true,
        },
      ]);

      const geminiModels = h.registry.listManagedModels("gemini");
      // Không được nhân đôi gemini/helium và gemini/heli!
      expect(geminiModels.map((m) => m.slug)).toEqual([
        "gemini/auto",
        "gemini/helium",
        "gemini/neon",
      ]);

      const helium = geminiModels.find((m) => m.slug === "gemini/helium")!;
      expect(helium.effectiveEnabled).toBe(true);
      expect(helium.route.uiLabel).toBe("Helium"); // Ưu tiên nhãn EN/ASCII
      expect(helium.availableProfileIds).toEqual(["default", "p5"]);

      const neon = geminiModels.find((m) => m.slug === "gemini/neon")!;
      expect(neon.availableProfileIds).toEqual(["default"]);

      // findResolvedRouteForProfile trả đúng nhãn theo ngôn ngữ của từng profile
      expect(
        h.store.findResolvedRouteForProfile(geminiProvider, "gemini/helium", "default")?.uiLabel,
      ).toBe("Helium");
      expect(
        h.store.findResolvedRouteForProfile(geminiProvider, "gemini/helium", "p5")?.uiLabel,
      ).toBe("Heli");

      // Ngữ nghĩa kép: profile "p5" đã quét nhưng không có mục Auto -> skipCapabilitySelection=true
      expect(
        h.store.findResolvedRouteForProfile(geminiProvider, "gemini/auto", "default")?.skipCapabilitySelection,
      ).toBeUndefined();
      expect(
        h.store.findResolvedRouteForProfile(geminiProvider, "gemini/auto", "p5")?.skipCapabilitySelection,
      ).toBe(true);

      // getProfileSupportForModel
      expect(h.store.getProfileSupportForModel("gemini", "gemini/auto", "p5")).toBe("supported");
      expect(h.store.getProfileSupportForModel("gemini", "gemini/helium", "p5")).toBe("supported");
      expect(h.store.getProfileSupportForModel("gemini", "gemini/neon", "default")).toBe("supported");
      expect(h.store.getProfileSupportForModel("gemini", "gemini/neon", "p5")).toBe("unsupported");
      expect(h.store.getProfileSupportForModel("gemini", "gemini/neon", "p99")).toBe("unknown");

      // reconcileProfileRuntimeModels: trả false khi không đổi, true khi đổi tên model
      const unchanged = h.store.reconcileProfileRuntimeModels(h.providers, "gemini", "p5", [
        {
          slug: "gemini/heli",
          providerId: "gemini",
          displayName: "Gemini Web - Heli",
          uiLabel: "Heli",
          remoteModelId: "56fdd199312815e2",
          hasThinkingSubmenu: true,
        },
      ]);
      expect(unchanged).toBe(false);

      const changed = h.store.reconcileProfileRuntimeModels(h.providers, "gemini", "p5", [
        {
          slug: "gemini/heli-v2",
          providerId: "gemini",
          displayName: "Gemini Web - Heli v2",
          uiLabel: "Heli v2",
          remoteModelId: "56fdd199312815e2",
          hasThinkingSubmenu: true,
        },
      ]);
      expect(changed).toBe(true);
      expect(
        h.store.findResolvedRouteForProfile(geminiProvider, "gemini/helium", "p5")?.uiLabel,
      ).toBe("Heli v2");
    } finally {
      h.cleanup();
    }
  });
});
