import { describe, expect, test } from "bun:test";
import { buildAiStudioDiscoveredModels, parseAiStudioContextWindow } from "../src/adapters/ai-studio";
import {
  buildChatGptDiscoveredModels,
  normalizeChatGptSlugFromLabel,
} from "../src/adapters/chatgpt";
import { buildGeminiDiscoveredModels, GEMINI_SELECTORS, GeminiModelDiscovery } from "../src/adapters/gemini";
import {
  buildDuckAiDiscoveredModels,
  normalizeDuckAiSlugFromLabel,
} from "../src/adapters/duck-ai";
import {
  buildM365DiscoveredModels,
  M365ModelProvider,
} from "../src/adapters/m365-copilot";

describe("Adapter Model Discovery Parsers", () => {
  test("AI Studio: lọc model non-chat (Imagen/Veo/TTS/Embedding) và parse context window", () => {
    expect(parseAiStudioContextWindow("1M tokens")).toBe(1_000_000);
    expect(parseAiStudioContextWindow("2.5M context")).toBe(2_500_000);
    expect(parseAiStudioContextWindow("128K tokens")).toBe(128_000);

    const models = buildAiStudioDiscoveredModels([
      {
        remoteModelId: "models/gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        contextText: "1M tokens",
      },
      {
        remoteModelId: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        contextText: "2M tokens",
      },
      {
        remoteModelId: "imagen-4.0-generate",
        displayName: "Imagen 4",
        categoryText: "Image generation",
      },
      {
        remoteModelId: "veo-3.0-generate",
        displayName: "Veo 3",
      },
      {
        remoteModelId: "gemini-3-pro-image",
        displayName: "Nano Banana Pro",
        description: "State-of-the-art image generation and editing model.",
      },
      {
        remoteModelId: "gemini-2.5-flash-preview-tts",
        displayName: "Gemini 2.5 Flash TTS",
      },
      {
        remoteModelId: "text-embedding-005",
        displayName: "Text Embedding",
      },
    ]);

    expect(models.map(m => m.slug)).toEqual([
      "ai-studio/gemini-4-hydrogen",
      "ai-studio/gemini-4-neon",
    ]);
    expect(models[1]).toMatchObject({
      remoteModelId: "gemini-4-neon",
      contextWindow: 2_000_000,
    });
  });

  test("ChatGPT: chuẩn hóa uiLabel thành slug built-in và model mới giữ shortUiVersion", () => {
    expect(normalizeChatGptSlugFromLabel("GPT-6.2")).toBe("chatgpt/gpt-6.2");
    expect(normalizeChatGptSlugFromLabel("GPT-6")).toBe("chatgpt/gpt-6");
    expect(normalizeChatGptSlugFromLabel("GPT-5.6 Sol")).toBe("chatgpt/gpt-5.6-sol");
    expect(normalizeChatGptSlugFromLabel("GPT-6.5 Mini")).toBe("chatgpt/gpt-6.5-mini");

    const models = buildChatGptDiscoveredModels([
      { uiLabel: "GPT-6.2", isAccountDefault: true },
      { uiLabel: "GPT-6" },
      { uiLabel: "GPT-5.6 Sol" },
      { uiLabel: "o4-mini" },
    ]);

    expect(models.map(m => m.slug)).toEqual([
      "chatgpt/gpt-6.2",
      "chatgpt/gpt-6",
      "chatgpt/gpt-5.6-sol",
      "chatgpt/o4-mini",
    ]);
    expect(models[1].shortUiVersion).toBe("6");
    expect(models[2].shortUiVersion).toBe("5.6");
  });

  test("M365 Copilot: gom cặp Quick/Think thành 1 model và build capability spec động cho model mới", () => {
    const models = buildM365DiscoveredModels([
      { label: "Auto", itemTestId: "gptSubMenuModelTrigger-Magic", iconTestId: "checkmark-Magic" },
      { label: "Quick response", itemTestId: "gptSubMenuModelTrigger-Chat", iconTestId: "checkmark-Chat" },
      { label: "Think deeper", itemTestId: "gptSubMenuModelTrigger-Reasoning", iconTestId: "checkmark-Reasoning" },
      {
        label: "GPT-5.6 Sol Quick response",
        itemTestId: "gptSubMenuModelTrigger-OpenAI",
        iconTestId: "checkmark-Gpt_5_6_Chat",
        isSubmenu: true,
        parentMenuTestId: "gptSubMenuModelTrigger-OpenAI",
        parentLabel: "GPT",
      },
      {
        label: "GPT-5.6 Sol Think deeper",
        itemTestId: "gptSubMenuModelTrigger-OpenAI",
        iconTestId: "checkmark-Gpt_5_6_Reasoning",
        isSubmenu: true,
        parentMenuTestId: "gptSubMenuModelTrigger-OpenAI",
        parentLabel: "GPT",
      },
      {
        label: "GPT-6.2 Quick response",
        itemTestId: "gptSubMenuModelTrigger-OpenAI",
        iconTestId: "checkmark-Gpt_6_2_Chat",
        isSubmenu: true,
        parentMenuTestId: "gptSubMenuModelTrigger-OpenAI",
        parentLabel: "GPT",
      },
      {
        label: "GPT-6.2 Think deeper",
        itemTestId: "gptSubMenuModelTrigger-OpenAI",
        iconTestId: "checkmark-Gpt_6_2_Reasoning",
        isSubmenu: true,
        parentMenuTestId: "gptSubMenuModelTrigger-OpenAI",
        parentLabel: "GPT",
      },
    ]);

    expect(models.map(m => m.slug)).toEqual([
      "m365-copilot/gpt-5.6",
      "m365-copilot/gpt-6.2",
      "m365-copilot",
    ]);

    const discoveredGpt62 = models.find(m => m.slug === "m365-copilot/gpt-6.2")!;
    expect(discoveredGpt62.capabilityMeta).toMatchObject({
      quickLabel: "GPT-6.2 Quick response",
      thinkLabel: "GPT-6.2 Think deeper",
      quickIconTestId: "checkmark-Gpt_6_2_Chat",
      thinkIconTestId: "checkmark-Gpt_6_2_Reasoning",
      isSubmenu: true,
      parentMenuTestId: "gptSubMenuModelTrigger-OpenAI",
    });

    const route = M365ModelProvider.getInstance().buildRouteFromDiscovered(discoveredGpt62);
    expect(route?.capabilityMeta?.thinkIconTestId).toBe("checkmark-Gpt_6_2_Reasoning");
  });

  test("Gemini: chuẩn hóa Mode Picker (Auto / 4 Hydrogen / 4 Neon) và mode cổ điển (Fast / Thinking / Pro)", () => {
    const newUiModels = buildGeminiDiscoveredModels(
      [
        { label: "Auto", sublabel: "Adapts to your needs", modeId: "8c46e95b1a07cecc", isChecked: false },
        { label: "Everyday help", sublabel: "4 Hydrogen", modeId: "56fdd199312815e2", isChecked: true },
        { label: "Deeper analysis", sublabel: "4 Neon New", modeId: "e6fa609c3fa255c0", isChecked: false },
      ],
      true,
    );
    expect(newUiModels.map(m => m.slug)).toEqual([
      "gemini/auto",
      "gemini/4-hydrogen",
      "gemini/4-neon",
    ]);
    expect(newUiModels[0]).toMatchObject({
      slug: "gemini/auto",
      uiLabel: "Auto",
      remoteModelId: "8c46e95b1a07cecc",
      isAccountDefault: true,
    });
    expect(newUiModels[1]).toMatchObject({
      slug: "gemini/4-hydrogen",
      uiLabel: "4 Hydrogen",
      remoteModelId: "56fdd199312815e2",
      isAccountDefault: false,
    });
    expect(newUiModels[2]).toMatchObject({
      slug: "gemini/4-neon",
      uiLabel: "4 Neon",
      remoteModelId: "e6fa609c3fa255c0",
      isAccountDefault: false,
    });

    const legacyUiModels = buildGeminiDiscoveredModels(
      [
        { label: "Fast", modeId: "fast" },
        { label: "Thinking", modeId: "thinking", isChecked: true },
        { label: "Pro", modeId: "pro" },
      ],
      false,
    );
    expect(legacyUiModels.map(m => m.slug)).toEqual(["gemini/auto"]);
    expect(legacyUiModels[0]?.isAutoOption).toBe(false);
    expect(buildGeminiDiscoveredModels([], true)).toEqual([]);

    const viUiModels = buildGeminiDiscoveredModels(
      [
        { label: "Tự động", sublabel: "Thích ứng với nhu cầu của bạn", modeId: "8c46e95b1a07cecc", isChecked: false },
        { label: "Trợ giúp hằng ngày", sublabel: "4 Hydrogen", modeId: "56fdd199312815e2", isChecked: true },
        { label: "Phân tích sâu hơn", sublabel: "4 Neon", modeId: "e6fa609c3fa255c0", isChecked: false },
        { label: "Lập trình và xử lý công việc phức tạp", sublabel: "Carbon", modeId: "upsell_MODE_CATEGORY_ULTRA", isChecked: false },
      ],
      true,
    );
    expect(viUiModels.map(m => m.slug)).toEqual([
      "gemini/auto",
      "gemini/4-hydrogen",
      "gemini/4-neon",
    ]);
  });

  test("GeminiModelDiscovery trích xuất được modeId từ data-test-id='bard-mode-option-*' và lọc check_small trên Base UI", async () => {
    const fakeMenu = {
      waitFor: async () => {},
      evaluate: async (fn: (menuEl: unknown, selectors: unknown) => unknown, selectors: unknown) => {
        const makeItem = (attrs: Record<string, string>, spans: Array<{ text: string; hidden?: boolean }>) => ({
          getAttribute: (k: string) => attrs[k] ?? null,
          closest: (sel: string) => (sel.includes("role=\"menu\"") ? fakeMenuEl : null),
          querySelector: () => null,
          querySelectorAll: (sel: string) =>
            sel === "span"
              ? spans.map(s => ({
                  getAttribute: (k: string) => (k === "aria-hidden" && s.hidden ? "true" : null),
                  innerText: s.text,
                  textContent: s.text,
                }))
              : [],
          innerText: spans.map(s => s.text).join("\n"),
        });
        const items = [
          makeItem(
            { "data-test-id": "bard-mode-option-8c46e95b1a07cecc", "aria-checked": "false" },
            [{ text: "Auto" }, { text: "Adapts to your needs" }],
          ),
          makeItem(
            { "data-test-id": "bard-mode-option-56fdd199312815e2", "aria-checked": "true" },
            [{ text: "check_small", hidden: true }, { text: "Everyday help" }, { text: "4 Hydrogen" }],
          ),
          makeItem(
            { "data-test-id": "bard-mode-option-e6fa609c3fa255c0", "aria-checked": "false" },
            [{ text: "Deeper analysis" }, { text: "4 Neon" }],
          ),
        ];
        const fakeMenuEl = {
          querySelector: (sel: string) => (sel.includes("aria-haspopup") ? {} : null),
          querySelectorAll: () => items,
        };
        return fn(fakeMenuEl, selectors);
      },
    };
    const fakePage = {
      url: () => "https://gemini.google.com/app",
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      locator: (sel: string) => {
        if (sel === GEMINI_SELECTORS.modeMenu) return { first: () => fakeMenu };
        return {
          first: () => ({
            waitFor: async () => {},
            isVisible: async () => true,
            click: async () => {},
          }),
        };
      },
    } as unknown as import("playwright-core").Page;

    const discovered = await new GeminiModelDiscovery().discoverModels(fakePage);
    expect(discovered.map(m => ({ slug: m.slug, remoteModelId: m.remoteModelId, isAccountDefault: m.isAccountDefault }))).toEqual([
      { slug: "gemini/auto", remoteModelId: "8c46e95b1a07cecc", isAccountDefault: true },
      { slug: "gemini/4-hydrogen", remoteModelId: "56fdd199312815e2", isAccountDefault: false },
      { slug: "gemini/4-neon", remoteModelId: "e6fa609c3fa255c0", isAccountDefault: false },
    ]);
  });

  test("Duck.ai: chuẩn hóa danh sách model từ Choose a model menu", () => {
    expect(normalizeDuckAiSlugFromLabel("GPT-6 Luna")).toBe("duck-ai/gpt-6-luna");
    expect(normalizeDuckAiSlugFromLabel("GPT-5.4 mini")).toBe("duck-ai/gpt-5.4-mini");
    expect(normalizeDuckAiSlugFromLabel("Gemma 4 31B")).toBe("duck-ai/gemma-4-31b");

    const models = buildDuckAiDiscoveredModels([
      { label: "GPT-6 Luna", sublabel: "Best for everyday use", isChecked: true },
      { label: "GPT-5.4 mini Solid but hits limits sooner", isChecked: false },
      { label: "Claude Haiku 5.5", sublabel: "Solid but hits limits sooner", isChecked: false },
      { label: "Mistral Small 4", isChecked: false },
      { label: "gpt-oss 120B", isChecked: false },
      { label: "Gemma 4 31B", isChecked: false },
    ]);

    expect(models.map(m => m.slug)).toEqual([
      "duck-ai/gpt-6-luna",
      "duck-ai/gpt-5.4-mini",
      "duck-ai/claude-haiku-5.5",
      "duck-ai/mistral-small-4",
      "duck-ai/gpt-oss-120b",
      "duck-ai/gemma-4-31b",
    ]);
    expect(models[0]?.isAccountDefault).toBe(true);
    expect(models[1]?.uiLabel).toBe("GPT-5.4 mini");
  });
});
