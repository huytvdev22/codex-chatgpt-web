import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import {
  AI_STUDIO_AUTH_REQUIRED_MESSAGE,
  AiStudioAdapter,
  AiStudioAuthRequiredError,
  AiStudioSpeechWorker,
  SpeechSurfaceSlotPool,
  buildAiStudioSpeechUrl,
  buildSpeechConversationKeySource,
  isTransientAiStudioSpeechError,
  orderSpeakersByTranscript,
  parseGeminiSpeechScript,
} from "../src/adapters/ai-studio";
import type { SpeechTurnRequest } from "../src/adapters/base";
import {
  ResponseParseDiagnostics,
  ResponseParseLogStore,
} from "../src/adapters/web/diagnostics";
import { defaultConfig } from "../src/config";
import { GeminiSpeechController } from "../src/controllers/gemini-speech-controller";
import { startServer } from "../src/server";
import { GeminiSpeechService } from "../src/services/gemini-speech-service";

const SAMPLE_PODCAST_PROMPT = [
  "Read the following transcript based on the audio profile and director's note.",
  "",
  "# Audio Profile",
  "For Speaker 1: An authoritative main news anchor.",
  "For Speaker 2: A professional field correspondent.",
  "",
  "# Director's note",
  "For Speaker 1: Style: Vocal Smile. Pace: Rapid Fire. Accent: American (Gen).",
  "For Speaker 2: Style: Newscaster. Pace: Rapid Fire. Accent: American (Gen).",
  "",
  "## Scene:",
  "A high-quality recording studio, two friends talking casually into dynamic mics.",
  "",
  "## Sample Context:",
  "Podcast style. Fast, slightly overlapping pacing. Tone is energetic, conversational, and warm.",
  "",
  "## Transcript:",
  "Speaker 1: [enthusiastic] Welcome back to the show!",
  "Speaker 2: [agreement] Exactly.",
].join("\n");

interface MockSpeechPageOptions {
  initialUrl?: string;
  baselineAudioSrc?: string;
  cards?: Array<{ alias: string; voice: string }>;
  availableVoices?: string[];
  pollStates?: Array<{ detectedError: string; audioSrc: string; isGenerating: boolean }>;
  onBotGuardProbe?: () => void;
  audioBytesText?: string;
  autoPlayOnGenerate?: boolean;
  hasPauseButton?: boolean;
}

function createMockSpeechPage(opts: MockSpeechPageOptions = {}) {
  let currentUrl =
    opts.initialUrl ??
    "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts";
  const cards = opts.cards ?? [];
  const availableVoices = opts.availableVoices ?? ["Callirrhoe", "Umbriel", "Charon", "Aoede"];
  const filledFields: Record<string, string> = {};
  const gotoUrls: string[] = [];
  let drawerOpen = false;
  let openedCardIdx = -1;
  let runClicked = false;
  let audioPlaying = false;
  let pauseClickedCount = 0;
  let lateGuardInstalled = false;
  let pollIdx = 0;
  let botGuardProbeCount = 0;

  const makeSimpleLoc = (sel: string, visible = true) => {
    const isPauseSel = sel.includes('aria-label="Pause"');
    const loc: Record<string, unknown> = {
      page: () => page,
      first: () => loc,
      waitFor: async () => {},
      isVisible: async () =>
        isPauseSel ? audioPlaying && opts.hasPauseButton !== false : visible,
      count: async () => (visible ? 1 : 0),
      getAttribute: async () => (sel.includes("TEXT") ? "true" : null),
      scrollIntoViewIfNeeded: async () => {},
      hover: async () => {},
      click: async () => {
        if (isPauseSel) {
          pauseClickedCount += 1;
          audioPlaying = false;
          return;
        }
        if (sel.includes("ctrl-enter-submits")) {
          runClicked = true;
          if (opts.autoPlayOnGenerate) audioPlaying = true;
        }
      },
      fill: async (val: string) => {
        filledFields[sel] = val;
      },
    };
    return loc;
  };

  const voicesRegion = {
    first: () => voicesRegion,
    waitFor: async () => {},
    isVisible: async () => drawerOpen,
    locator: (sel: string) => {
      if (sel === ".voice-card") {
        return {
          count: async () => availableVoices.length,
          nth: (vIdx: number) => ({
            getAttribute: async () => availableVoices[vIdx],
            locator: () => ({
              first: () => ({
                innerText: async () => availableVoices[vIdx],
                count: async () => 1,
                page: () => page,
                scrollIntoViewIfNeeded: async () => {},
                hover: async () => {},
                click: async () => {
                  if (openedCardIdx >= 0) cards[openedCardIdx].voice = availableVoices[vIdx];
                },
              }),
            }),
          }),
        };
      }
      return { count: async () => 0, first: () => ({ isVisible: async () => false }) };
    },
  };

  const makeCardLocator = (cardIdx: number) => ({
    scrollIntoViewIfNeeded: async () => {},
    hover: async () => {},
    locator: (sel: string) => {
      if (sel.includes("speaker-alias-input")) {
        const aliasLoc = {
          first: () => aliasLoc,
          count: async () => 1,
          isVisible: async () => false,
          inputValue: async () => cards[cardIdx].alias,
          evaluate: async (_fn: unknown, arg?: string) => {
            if (typeof arg === "string") cards[cardIdx].alias = arg;
          },
        };
        return aliasLoc;
      }
      if (sel.includes("voice-persona")) {
        return { first: () => ({ isVisible: async () => false }) };
      }
      if (sel.includes("active-voice-card-trigger")) {
        return {
          first: () => ({
            page: () => page,
            scrollIntoViewIfNeeded: async () => {},
            hover: async () => {},
            click: async () => {
              openedCardIdx = cardIdx;
              drawerOpen = true;
            },
          }),
        };
      }
      return { first: () => ({ isVisible: async () => false, count: async () => 0 }) };
    },
  });

  const page = {
    url: () => currentUrl,
    goto: async (url: string) => {
      currentUrl = url;
      gotoUrls.push(url);
    },
    waitForTimeout: async () => {},
    keyboard: {
      press: async () => {
        drawerOpen = false;
      },
    },
    on: () => {},
    off: () => {},
    locator: (sel: string) => {
      if (sel === "ms-voice-settings") {
        return {
          count: async () => cards.length,
          nth: (idx: number) => makeCardLocator(idx),
        };
      }
      if (sel.includes("Available voices") || sel.includes("mat-dialog-container")) {
        return voicesRegion;
      }
      if (sel.includes("Close panel")) {
        return {
          first: () => ({
            page: () => page,
            isVisible: async () => drawerOpen,
            scrollIntoViewIfNeeded: async () => {},
            hover: async () => {},
            click: async () => {
              drawerOpen = false;
            },
          }),
        };
      }
      if (sel.includes("Scene") || sel.includes("Sample Context")) {
        return makeSimpleLoc(sel, false);
      }
      return makeSimpleLoc(sel, true);
    },
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (typeof arg === "string") {
        const text = opts.audioBytesText ?? `WAV_FROM_${arg}`;
        return {
          mimeType: "audio/wav",
          audioBase64: Buffer.from(text).toString("base64"),
          byteLength: text.length,
        };
      }
      if (arg && typeof arg === "object" && "cardSel" in (arg as Record<string, unknown>)) {
        return cards.map((c, idx) => ({
          index: idx,
          alias: c.alias,
          aliasLower: c.alias.toLowerCase(),
          hasAliasInput: true,
          currentVoice: c.voice,
          currentVoiceLower: c.voice.toLowerCase(),
        }));
      }
      if (arg && typeof arg === "object" && "action" in (arg as Record<string, unknown>)) {
        const typedArg = arg as { action: string; allowDomPause?: boolean };
        if (typedArg.action === "checkAudioPlaybackState") {
          if (audioPlaying && typedArg.allowDomPause) {
            audioPlaying = false;
          }
          return { audioCount: 1, playingCount: audioPlaying ? 1 : 0 };
        }
        if (typedArg.action === "installLateAutoPauseGuard") {
          lateGuardInstalled = true;
          audioPlaying = false;
          return true;
        }
      }
      if (arg && typeof arg === "object" && "errorSelector" in (arg as Record<string, unknown>)) {
        if (opts.pollStates && opts.pollStates.length > 0) {
          const idx = Math.min(pollIdx, opts.pollStates.length - 1);
          pollIdx += 1;
          return opts.pollStates[idx];
        }
        return {
          detectedError: "",
          audioSrc: runClicked ? "blob:https://aistudio.google.com/new-audio" : opts.baselineAudioSrc ?? "",
          isGenerating: false,
        };
      }
      const fnSrc = String(fn);
      if (fnSrc.includes("querySelector(\"audio\")")) {
        return opts.baselineAudioSrc ?? "";
      }
      if (fnSrc.includes("waa-pa")) {
        botGuardProbeCount += 1;
        opts.onBotGuardProbe?.();
        return { waaReady: true, pageAgeMs: 2_500 };
      }
      return null;
    },
  };

  return {
    page: page as unknown as Page,
    cards,
    filledFields,
    gotoUrls,
    getBotGuardProbeCount: () => botGuardProbeCount,
    getPauseClickedCount: () => pauseClickedCount,
    isAudioPlaying: () => audioPlaying,
    isLateGuardInstalled: () => lateGuardInstalled,
  };
}

describe("Gemini Speech (TTS / Podcast) via AI Studio UI", () => {
  test("parseGeminiSpeechScript tách đúng Scene, Sample Context, Transcript, Audio Profile và Director's note", () => {
    const parsed = parseGeminiSpeechScript(SAMPLE_PODCAST_PROMPT);
    expect(parsed.scene).toBe(
      "A high-quality recording studio, two friends talking casually into dynamic mics.",
    );
    expect(parsed.sampleContext).toBe(
      "Podcast style. Fast, slightly overlapping pacing. Tone is energetic, conversational, and warm.",
    );
    expect(parsed.transcript).toBe(
      "Speaker 1: [enthusiastic] Welcome back to the show!\nSpeaker 2: [agreement] Exactly.",
    );
    expect(parsed.audioProfiles["speaker 1"]).toBe("An authoritative main news anchor.");
    expect(parsed.audioProfiles["speaker 2"]).toBe("A professional field correspondent.");
    expect(parsed.directorNotes["speaker 1"]).toEqual({
      style: "Vocal Smile",
      pace: "Rapid Fire",
      accent: "American (Gen)",
    });

    const plain = parseGeminiSpeechScript("Speaker 2: Hello!\nSpeaker 1: Hi!");
    expect(plain.scene).toBe("");
    expect(plain.sampleContext).toBe("");
    expect(plain.transcript).toBe("Speaker 2: Hello!\nSpeaker 1: Hi!");

    expect(buildAiStudioSpeechUrl("gemini-2.5-pro-preview-tts")).toBe(
      "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts",
    );
    expect(buildAiStudioSpeechUrl("ai-studio/gemini-2.5-flash-preview-tts")).toBe(
      "https://aistudio.google.com/generate-speech?model=gemini-2.5-flash-preview-tts",
    );
  });

  test("orderSpeakersByTranscript & AiStudioSpeechWorker đảo thứ tự Card 0 ⇄ Card 1 theo speaker mở đầu", async () => {
    const ordered = orderSpeakersByTranscript(
      [
        { speaker: "Speaker 1", voiceName: "Umbriel" },
        { speaker: "Speaker 2", voiceName: "Callirrhoe" },
      ],
      "Speaker 2: [agreement] Exactly.\nSpeaker 1: [enthusiastic] Welcome back!",
    );
    expect(ordered).toEqual([
      { speaker: "Speaker 2", voiceName: "Callirrhoe" },
      { speaker: "Speaker 1", voiceName: "Umbriel" },
    ]);

    const worker = new AiStudioSpeechWorker();
    const mock = createMockSpeechPage({
      cards: [
        { alias: "Speaker 1", voice: "Puck" },
        { alias: "Speaker 2", voice: "Zephyr" },
      ],
      audioBytesText: "WAV_SPEAKERS",
    });

    const result = await worker.executeSpeech(mock.page, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Speaker 2: Chào bạn\nSpeaker 1: Xin chào!",
      speakers: [
        { speaker: "Speaker 1", voiceName: "Umbriel" },
        { speaker: "Speaker 2", voiceName: "Callirrhoe" },
      ],
    });

    expect(mock.cards).toEqual([
      { alias: "Speaker 2", voice: "Callirrhoe" },
      { alias: "Speaker 1", voice: "Umbriel" },
    ]);
    expect(Buffer.from(result.audioBase64, "base64").toString()).toBe("WAV_SPEAKERS");
  });

  test("GeminiSpeechService hỗ trợ generateContent, streamGenerateContent (JSON array & SSE) và validate payload", async () => {
    const service = new GeminiSpeechService();
    const seenRequests: SpeechTurnRequest[] = [];
    const audioSampleBase64 = Buffer.from("RIFF_MOCK_WAV_BYTES").toString("base64");

    const adapterFactory = () => ({
      name: "ai-studio",
      runTurn: async () => {},
      runSpeechTurn: async (req: SpeechTurnRequest) => {
        seenRequests.push(req);
        return { audioBase64: audioSampleBase64, mimeType: "audio/wav" };
      },
    });

    const payload = {
      contents: [{ role: "user", parts: [{ text: SAMPLE_PODCAST_PROMPT }] }],
      generationConfig: {
        responseModalities: ["audio"],
        temperature: 1,
        speech_config: {
          multi_speaker_voice_config: {
            speaker_voice_configs: [
              { speaker: "Speaker 1", voice_config: { prebuilt_voice_config: { voice_name: "Puck" } } },
              { speaker: "Speaker 2", voice_config: { prebuilt_voice_config: { voice_name: "Zephyr" } } },
            ],
          },
        },
      },
    };

    const streamRes = await service.executeSpeech({
      req: new Request(
        "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:streamGenerateContent?key=fake",
        { method: "POST" },
      ),
      modelId: "gemini-2.5-pro-preview-tts",
      method: "streamGenerateContent",
      raw: payload,
      adapterFactory,
    });
    expect(streamRes.status).toBe(200);
    const streamJson = (await streamRes.json()) as Array<any>;
    expect(Array.isArray(streamJson)).toBe(true);
    expect(streamJson[0].candidates[0].content.parts[0].inlineData).toEqual({
      mimeType: "audio/wav",
      data: audioSampleBase64,
    });
    expect(seenRequests[0].speakers).toEqual([
      { speaker: "Speaker 1", voiceName: "Puck" },
      { speaker: "Speaker 2", voiceName: "Zephyr" },
    ]);

    const sseRes = await service.executeSpeech({
      req: new Request(
        "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:streamGenerateContent?alt=sse",
        { method: "POST" },
      ),
      modelId: "gemini-2.5-pro-preview-tts",
      method: "streamGenerateContent",
      raw: payload,
      adapterFactory,
    });
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(await sseRes.text()).toContain(audioSampleBase64);

    const invalidTempRes = await service.executeSpeech({
      req: new Request(
        "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:generateContent",
        { method: "POST" },
      ),
      modelId: "gemini-2.5-pro-preview-tts",
      method: "generateContent",
      raw: { ...payload, generationConfig: { temperature: 99 } },
      adapterFactory,
    });
    expect(invalidTempRes.status).toBe(400);

    const profiledRes = await service.executeSpeech({
      req: new Request(
        "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:generateContent",
        { method: "POST", headers: { "x-gateway-profile-id": "Account-2" } },
      ),
      modelId: "gemini-2.5-pro-preview-tts",
      method: "generateContent",
      raw: payload,
      adapterFactory,
    });
    expect(profiledRes.status).toBe(200);
    expect(seenRequests.at(-1)?.profileId).toBe("account-2");
  });

  test("HTTP server định tuyến POST /v1beta/models/:model:streamGenerateContent và Swagger có tài liệu TTS", async () => {
    const cfg = defaultConfig("browser-only");
    cfg.port = 0;
    const mockBase64 = Buffer.from("WAV_OK").toString("base64");

    const server = startServer(cfg, {
      adapterFactory: () => ({
        name: "ai-studio",
        runTurn: async () => {},
        runSpeechTurn: async () => ({ audioBase64: mockBase64, mimeType: "audio/wav" }),
      }),
    });

    try {
      const res = await fetch(
        `http://127.0.0.1:${server.port}/v1beta/models/gemini-2.5-pro-preview-tts:streamGenerateContent?key=dummy`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "Speaker 1: Hello!" }] }],
            generationConfig: { responseModalities: ["audio"], temperature: 1 },
          }),
        },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<any>;
      expect(body[0].candidates[0].content.parts[0].inlineData.data).toBe(mockBase64);

      const openApiRes = await fetch(`http://127.0.0.1:${server.port}/openapi.json`);
      expect(openApiRes.status).toBe(200);
      const openApiSpec = (await openApiRes.json()) as { paths?: Record<string, unknown> };
      expect(openApiSpec.paths?.["/v1beta/models/{model}:streamGenerateContent"]).toBeTruthy();
      expect(openApiSpec.paths?.["/v1beta/models/{model}:generateContent"]).toBeTruthy();

      const swaggerHtml = readFileSync(join(process.cwd(), "docs", "swagger.html"), "utf8");
      expect(swaggerHtml).toContain("gemini-2.5-pro-preview-tts:streamGenerateContent");
      expect(swaggerHtml).toContain("/openapi.json");
    } finally {
      await server.stop(true);
    }
  });

  test("executeSpeech điều phối qua Playwright Page, điền transcript, cấu hình temperature và trích xuất WAV", async () => {
    const worker = new AiStudioSpeechWorker();
    const mock = createMockSpeechPage({
      initialUrl: "https://aistudio.google.com/prompts/new_chat",
      baselineAudioSrc: "https://www.gstatic.com/aistudio/tts/enthusiastic-co-host.wav",
      cards: [{ alias: "Speaker 1", voice: "Puck" }],
      audioBytesText: "WAV_NEW",
    });

    const result = await worker.executeSpeech(mock.page, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Speaker 1: Test Playwright TTS",
      temperature: 0.9,
      speakers: [{ speaker: "Speaker 1", voiceName: "Charon" }],
    });

    expect(mock.gotoUrls).toEqual([
      "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts",
    ]);
    expect(mock.filledFields['textarea[aria-label="Enter a prompt"]']).toBe(
      "Speaker 1: Test Playwright TTS",
    );
    expect(mock.filledFields['input.slider-number-input[role="spinbutton"]']).toBe("0.9");
    expect(mock.cards[0]?.voice).toBe("Charon");
    expect(mock.getBotGuardProbeCount()).toBeGreaterThan(0);
    expect(result.mimeType).toBe("audio/wav");
    expect(Buffer.from(result.audioBase64, "base64").toString()).toBe("WAV_NEW");
  });

  test("waitForGeneratedAudio fail-fast ngay khi AI Studio hiện banner lỗi HTTP 403 / 400-500", async () => {
    const worker = new AiStudioSpeechWorker();
    const mock = createMockSpeechPage({
      pollStates: [
        {
          detectedError: "Http response at 400 or 500 level, error: , http status code: 403",
          audioSrc: "",
          isGenerating: false,
        },
      ],
    });

    await expect(
      (worker as any).waitForGeneratedAudio(
        mock.page,
        "",
        {
          modelId: "gemini-2.5-pro-preview-tts",
          text: "hi",
          speakers: [],
        },
        () => false,
      ),
    ).rejects.toThrow("http status code: 403");
  });

  test("executeSpeech bỏ qua page.goto nếu tab Launcher đã mở sẵn đúng URL /generate-speech?model=...", async () => {
    const worker = new AiStudioSpeechWorker();
    const mock = createMockSpeechPage({
      initialUrl: "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts",
      audioBytesText: "WAV_PRELOADED",
    });

    const result = await worker.executeSpeech(mock.page, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Speaker 1: Preloaded tab test",
      speakers: [],
    });

    expect(mock.gotoUrls).toEqual([]);
    expect(Buffer.from(result.audioBase64, "base64").toString()).toBe("WAV_PRELOADED");
  });

  test("executeSpeech tái sử dụng tab không bốc nhầm audio blob cũ của lượt trước và bỏ qua BotGuard wait", async () => {
    const worker = new AiStudioSpeechWorker();
    const mock = createMockSpeechPage({
      initialUrl: "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts",
      baselineAudioSrc: "blob:https://aistudio.google.com/chunk-1-old",
      cards: [
        { alias: "Minh", voice: "Charon" },
        { alias: "Linh", voice: "Aoede" },
      ],
      pollStates: [
        {
          detectedError: "",
          audioSrc: "blob:https://aistudio.google.com/chunk-1-old",
          isGenerating: true,
        },
        {
          detectedError: "",
          audioSrc: "blob:https://aistudio.google.com/chunk-1-old",
          isGenerating: false,
        },
        {
          detectedError: "",
          audioSrc: "blob:https://aistudio.google.com/chunk-2-new",
          isGenerating: false,
        },
      ],
    });

    const result = await worker.executeSpeech(mock.page, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Linh: Chunk 2\nMinh: Ok",
      speakers: [
        { speaker: "Minh", voiceName: "Charon" },
        { speaker: "Linh", voiceName: "Aoede" },
      ],
      reusedSurface: true,
    });

    expect(mock.getBotGuardProbeCount()).toBe(0);
    expect(mock.cards).toEqual([
      { alias: "Linh", voice: "Aoede" },
      { alias: "Minh", voice: "Charon" },
    ]);
    expect(Buffer.from(result.audioBase64, "base64").toString()).toBe(
      "WAV_FROM_blob:https://aistudio.google.com/chunk-2-new",
    );
  });

  test("executeSpeech tự động click nút Pause UI sau khi tạo voice xong để dừng autoplay", async () => {
    const worker = new AiStudioSpeechWorker();
    const mock = createMockSpeechPage({
      autoPlayOnGenerate: true,
      hasPauseButton: true,
    });

    await worker.executeSpeech(mock.page, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Speaker 1: Auto pause test",
      speakers: [],
    });

    expect(mock.getPauseClickedCount()).toBe(1);
    expect(mock.isAudioPlaying()).toBe(false);
    expect(mock.isLateGuardInstalled()).toBe(true);
  });

  test("executeSpeech ép dừng DOM <audio> khi không thấy nút Pause UI mà trình phát vẫn đang chạy", async () => {
    const worker = new AiStudioSpeechWorker();
    const mock = createMockSpeechPage({
      autoPlayOnGenerate: true,
      hasPauseButton: false,
    });

    await worker.executeSpeech(mock.page, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Speaker 1: DOM pause fallback test",
      speakers: [],
    });

    expect(mock.getPauseClickedCount()).toBe(0);
    expect(mock.isAudioPlaying()).toBe(false);
    expect(mock.isLateGuardInstalled()).toBe(true);
  });

  test("executeSpeech tự reload và retry 1 lần khi gặp lỗi 403/permission denied tạm thời, không retry khi quota exceeded", async () => {
    expect(isTransientAiStudioSpeechError(new Error("[AI Studio Web Error] http status code: 403"))).toBe(true);
    expect(isTransientAiStudioSpeechError(new Error("[AI Studio Web Error] Quota exceeded"))).toBe(false);

    const worker = new AiStudioSpeechWorker();
    let runAttempt = 0;
    let reloadCount = 0;
    let runClicked = false;

    const fakePage = {
      url: () => "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts",
      goto: async () => {},
      reload: async () => {
        reloadCount += 1;
        runClicked = false;
      },
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      on: () => {},
      off: () => {},
      locator: (sel: string) => {
        const loc: Record<string, unknown> = {
          page: () => fakePage,
          first: () => loc,
          waitFor: async () => {},
          isVisible: async () =>
            sel.includes("Enter a prompt") || sel.includes("ctrl-enter-submits") || sel.includes("TEXT"),
          count: async () => 1,
          getAttribute: async () => (sel.includes("TEXT") ? "true" : null),
          scrollIntoViewIfNeeded: async () => {},
          hover: async () => {},
          click: async () => {
            if (sel === "button.ctrl-enter-submits") {
              runAttempt += 1;
              runClicked = true;
            }
          },
          fill: async () => {},
        };
        return loc;
      },
      evaluate: async (fn: unknown, arg?: unknown) => {
        if (typeof arg === "string") {
          return {
            mimeType: "audio/wav",
            audioBase64: Buffer.from("WAV_RETRY_OK").toString("base64"),
            byteLength: 12,
          };
        }
        if (arg && typeof arg === "object" && "errorSelector" in (arg as Record<string, unknown>)) {
          if (runAttempt === 1) {
            return {
              detectedError: "Http response at 400 or 500 level, http status code: 403",
              audioSrc: "",
              isGenerating: false,
            };
          }
          return {
            detectedError: "",
            audioSrc: runClicked ? "blob:https://aistudio.google.com/retry-audio" : "",
            isGenerating: false,
          };
        }
        if (String(fn).includes("waa-pa")) {
          return { waaReady: true, pageAgeMs: 2_500 };
        }
        return "";
      },
    } as unknown as Page;

    const result = await worker.executeSpeech(fakePage, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Speaker 1: Retry test",
      speakers: [],
    });
    expect(reloadCount).toBe(1);
    expect(runAttempt).toBe(2);
    expect(Buffer.from(result.audioBase64, "base64").toString()).toBe("WAV_RETRY_OK");
  });

  test("executeSpeech giữ nguyên fill() nguyên tử cho transcript (không gõ từng ký tự) nhưng vẫn đi đường chuột Bézier + click có position", async () => {
    const worker = new AiStudioSpeechWorker();
    const events: string[] = [];
    let filledTranscript = "";
    let keyboardTypeCalled = false;
    let runClicked = false;

    const fakePage = {
      url: () => "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts",
      goto: async () => {},
      waitForTimeout: async () => {},
      mouse: {
        move: async (x: number, y: number) => {
          events.push(`mouse:${Math.round(x)},${Math.round(y)}`);
        },
      },
      keyboard: {
        press: async () => {},
        type: async () => {
          keyboardTypeCalled = true;
        },
        insertText: async () => {
          keyboardTypeCalled = true;
        },
      },
      on: () => {},
      off: () => {},
      locator: (sel: string) => {
        const isTranscript = sel.includes("Enter a prompt");
        const isRun = sel === "button.ctrl-enter-submits";
        const loc: Record<string, unknown> = {
          page: () => fakePage,
          first: () => loc,
          waitFor: async () => {},
          isVisible: async () => isTranscript || isRun || sel.includes("TEXT"),
          count: async () => 1,
          getAttribute: async () => (sel.includes("TEXT") ? "true" : null),
          boundingBox: async () => ({ x: 50, y: 120, width: 320, height: 80 }),
          scrollIntoViewIfNeeded: async () => {},
          hover: async (opts?: { position?: { x: number; y: number } }) => {
            if (isTranscript && opts?.position) {
              events.push("hover:transcript:pos");
            }
          },
          click: async (opts?: { position?: { x: number; y: number } }) => {
            if (isTranscript && opts?.position) {
              events.push("click:transcript:pos");
            }
            if (isRun) runClicked = true;
          },
          fill: async (val: string) => {
            if (isTranscript) filledTranscript = val;
          },
        };
        return loc;
      },
      evaluate: async (fn: unknown, arg?: unknown) => {
        if (typeof arg === "string") {
          return {
            mimeType: "audio/wav",
            audioBase64: Buffer.from("WAV_ATOMIC_FILL").toString("base64"),
            byteLength: 15,
          };
        }
        if (arg && typeof arg === "object" && "errorSelector" in (arg as Record<string, unknown>)) {
          return {
            detectedError: "",
            audioSrc: runClicked ? "blob:https://aistudio.google.com/atomic-fill" : "",
            isGenerating: false,
          };
        }
        if (String(fn).includes("waa-pa")) {
          return { waaReady: true, pageAgeMs: 2_500 };
        }
        return "";
      },
    } as unknown as Page;

    await worker.executeSpeech(fakePage, {
      modelId: "gemini-2.5-pro-preview-tts",
      text: "Speaker 1: Xin chào Podcast",
      speakers: [],
    });

    expect(keyboardTypeCalled).toBe(false);
    expect(filledTranscript).toBe("Speaker 1: Xin chào Podcast");
    expect(events.filter((e) => e.startsWith("mouse:")).length).toBeGreaterThanOrEqual(7);
    expect(events).toContain("hover:transcript:pos");
    expect(events).toContain("click:transcript:pos");
  });

  test("SpeechSurfaceSlotPool & buildSpeechConversationKeySource cấp phát slot song song, tái sử dụng slot rảnh và giữ tương thích slot 0", () => {
    const pool = new SpeechSurfaceSlotPool();
    const s0 = pool.acquire("default:gemini-2.5-pro-preview-tts");
    const s1 = pool.acquire("default:gemini-2.5-pro-preview-tts");
    const s2 = pool.acquire("default:gemini-2.5-pro-preview-tts");
    const s3 = pool.acquire("default:gemini-2.5-pro-preview-tts");
    const otherProfile = pool.acquire("work:gemini-2.5-pro-preview-tts");

    expect([s0.slotIndex, s1.slotIndex, s2.slotIndex, s3.slotIndex]).toEqual([0, 1, 2, 3]);
    expect(otherProfile.slotIndex).toBe(0);
    expect(pool.getActiveCount("default:gemini-2.5-pro-preview-tts")).toBe(4);

    // Giải phóng slot 1 -> request mới lấy lại ngay slot 1; gọi release() lần 2 không giải phóng nhầm slot vừa cấp lại
    s1.release();
    const reused1 = pool.acquire("default:gemini-2.5-pro-preview-tts");
    expect(reused1.slotIndex).toBe(1);
    s1.release();
    expect(pool.getActiveCount("default:gemini-2.5-pro-preview-tts")).toBe(4);

    s0.release();
    reused1.release();
    s2.release();
    s3.release();
    otherProfile.release();
    expect(pool.getActiveCount()).toBe(0);

    expect(
      buildSpeechConversationKeySource({
        profileId: "default",
        modelId: "gemini-2.5-pro-preview-tts",
        slotIndex: 0,
      }),
    ).toBe("speech:default:gemini-2.5-pro-preview-tts");
    expect(
      buildSpeechConversationKeySource({
        profileId: "default",
        modelId: "gemini-2.5-pro-preview-tts",
        slotIndex: 2,
      }),
    ).toBe("speech:default:gemini-2.5-pro-preview-tts:slot-2");
    expect(
      buildSpeechConversationKeySource({
        profileId: "default",
        modelId: "gemini-2.5-pro-preview-tts",
        explicitConversationKey: "worker-slot-3",
        slotIndex: 1,
      }),
    ).toBe("speech:default:gemini-2.5-pro-preview-tts:key:worker-slot-3");
  });

  test("AiStudioAdapter.runSpeechTurn cấp 4 conversationKeySource tách biệt khi chạy song song, tái sử dụng tab khi rảnh và hỗ trợ x-codex-conversation-key", async () => {
    const slotPool = new SpeechSurfaceSlotPool();
    class StubSpeechAdapter extends AiStudioAdapter {
      public readonly dispatches: Array<{
        text: string;
        keySource: string;
        threadId?: string;
        resolve: (value: { audioBase64: string; mimeType: string }) => void;
        reject: (err: Error) => void;
      }> = [];

      constructor() {
        super(slotPool);
        (
          this.engine as unknown as {
            runEphemeralSurfaceTask: (
              incoming: unknown,
              task: unknown,
              options?: {
                conversationKeySource?:
                  | string
                  | ((ctx: { profileId?: string; failoverAttempt: number }) => string);
                trace?: { threadId?: string };
                rawRequest?: { text?: string };
              },
            ) => Promise<unknown>;
          }
        ).runEphemeralSurfaceTask = async (
          _incoming,
          _task,
          options,
        ) => {
          const keySource =
            typeof options?.conversationKeySource === "function"
              ? options.conversationKeySource({ profileId: "default", failoverAttempt: 0 })
              : String(options?.conversationKeySource ?? "");
          return await new Promise((resolve, reject) => {
            this.dispatches.push({
              text: String(options?.rawRequest?.text ?? ""),
              keySource,
              threadId: options?.trace?.threadId,
              resolve,
              reject,
            });
          });
        };
      }
    }

    const adapter = new StubSpeechAdapter();
    const makeIncoming = (headers: Record<string, string> = {}) => ({
      headers: new Headers(headers),
    });

    // 4 chunk chạy đồng thời trên cùng profile mặc định
    const p1 = adapter.runSpeechTurn(
      { modelId: "gemini-2.5-pro-preview-tts", text: "chunk 1", speakers: [] },
      makeIncoming(),
    );
    const p2 = adapter.runSpeechTurn(
      { modelId: "gemini-2.5-pro-preview-tts", text: "chunk 2", speakers: [] },
      makeIncoming(),
    );
    const p3 = adapter.runSpeechTurn(
      { modelId: "gemini-2.5-pro-preview-tts", text: "chunk 3", speakers: [] },
      makeIncoming(),
    );
    const p4 = adapter.runSpeechTurn(
      { modelId: "gemini-2.5-pro-preview-tts", text: "chunk 4", speakers: [] },
      makeIncoming(),
    );

    expect(adapter.dispatches.map(d => d.keySource)).toEqual([
      "speech:default:gemini-2.5-pro-preview-tts",
      "speech:default:gemini-2.5-pro-preview-tts:slot-1",
      "speech:default:gemini-2.5-pro-preview-tts:slot-2",
      "speech:default:gemini-2.5-pro-preview-tts:slot-3",
    ]);
    expect(slotPool.getActiveCount()).toBe(4);

    // Chunk 2 fail -> slot-1 vẫn được giải phóng để chunk 5 tái sử dụng ngay
    adapter.dispatches[1]!.reject(new Error("transient failure"));
    await expect(p2).rejects.toThrow("transient failure");
    expect(slotPool.getActiveCount()).toBe(3);

    const p5 = adapter.runSpeechTurn(
      { modelId: "gemini-2.5-pro-preview-tts", text: "chunk 5", speakers: [] },
      makeIncoming(),
    );
    expect(adapter.dispatches[4]!.keySource).toBe(
      "speech:default:gemini-2.5-pro-preview-tts:slot-1",
    );

    // Request có header x-codex-conversation-key tường minh không chiếm slot của pool
    const pExplicit = adapter.runSpeechTurn(
      { modelId: "gemini-2.5-pro-preview-tts", text: "chunk explicit", speakers: [] },
      makeIncoming({ "x-codex-conversation-key": "custom-worker-a" }),
    );
    expect(adapter.dispatches[5]!.keySource).toBe(
      "speech:default:gemini-2.5-pro-preview-tts:key:custom-worker-a",
    );
    expect(slotPool.getActiveCount()).toBe(4);

    for (const idx of [0, 2, 3, 4, 5]) {
      adapter.dispatches[idx]!.resolve({ audioBase64: "QQ==", mimeType: "audio/wav" });
    }
    await Promise.all([p1, p3, p4, p5, pExplicit]);
    expect(slotPool.getActiveCount()).toBe(0);
  });

  test("executeSpeech fail-fast ngay khi page.url() đang ở accounts.google.com/v3/signin/accountchooser (không goto, không retry)", async () => {
    const worker = new AiStudioSpeechWorker();
    let gotoCount = 0;
    let reloadCount = 0;
    let waitForCount = 0;
    const fakePage = {
      url: () => "https://accounts.google.com/v3/signin/accountchooser?continue=https%3A%2F%2Faistudio.google.com%2F",
      goto: async () => {
        gotoCount += 1;
      },
      reload: async () => {
        reloadCount += 1;
      },
      waitForTimeout: async () => {},
      locator: () => {
        const loc: Record<string, unknown> = {
          first: () => loc,
          waitFor: async () => {
            waitForCount += 1;
          },
          isVisible: async () => false,
        };
        return loc;
      },
      evaluate: async () => false,
    } as unknown as Page;

    await expect(
      worker.executeSpeech(fakePage, {
        modelId: "gemini-2.5-pro-preview-tts",
        text: "Speaker 1: Hello",
        speakers: [],
      }),
    ).rejects.toThrow(AI_STUDIO_AUTH_REQUIRED_MESSAGE);

    expect(gotoCount).toBe(0);
    expect(reloadCount).toBe(0);
    expect(waitForCount).toBe(0);
    expect(isTransientAiStudioSpeechError(new AiStudioAuthRequiredError())).toBe(false);
  });

  test("executeSpeech fail-fast khi page.goto hoặc framenavigated redirect sang màn hình đăng nhập Google", async () => {
    const worker = new AiStudioSpeechWorker();
    let currentUrl = "about:blank";
    let waitForCalls = 0;
    const listeners = new Map<string, Set<(frame: unknown) => void>>();

    const pageA = {
      url: () => currentUrl,
      goto: async () => {
        currentUrl = "https://accounts.google.com/v3/signin/accountchooser";
      },
      waitForTimeout: async () => {},
      locator: () => {
        const loc: Record<string, unknown> = {
          first: () => loc,
          waitFor: async () => {
            waitForCalls += 1;
          },
          isVisible: async () => false,
        };
        return loc;
      },
      evaluate: async () => false,
    } as unknown as Page;

    await expect(
      worker.executeSpeech(pageA, {
        modelId: "gemini-2.5-pro-preview-tts",
        text: "Speaker 1: Hello",
        speakers: [],
      }),
    ).rejects.toThrow(/Phiên đăng nhập Google AI Studio/);
    expect(waitForCalls).toBe(0);

    // Kịch bản 2: sau goto đang ở AI Studio, đang chờ promptTextarea trong waitForLocatorOrAuthRedirect nhưng framenavigated sang accounts.google.com
    let urlB = "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts";
    const mainFrame = { url: () => urlB };
    const pageB = {
      url: () => urlB,
      mainFrame: () => mainFrame,
      on: (event: string, fn: (frame: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      },
      off: (event: string, fn: (frame: unknown) => void) => {
        listeners.get(event)?.delete(fn);
      },
      waitForTimeout: async (ms = 10) => {
        await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20)));
      },
      evaluate: async () => false,
      locator: (sel: string) => {
        const isTextToggle = sel.includes('data-value="TEXT"');
        const loc: Record<string, unknown> = {
          first: () => loc,
          isVisible: async () => isTextToggle,
          getAttribute: async () => (isTextToggle ? "true" : null),
          waitFor: async () => {
            if (sel.includes('Enter a prompt')) {
              await new Promise<void>((resolve) => {
                setTimeout(() => {
                  urlB = "https://accounts.google.com/v3/signin/accountchooser";
                  for (const fn of listeners.get("framenavigated") ?? []) {
                    fn(mainFrame);
                  }
                  setTimeout(resolve, 2_000);
                }, 40);
              });
            }
          },
        };
        return loc;
      },
    } as unknown as Page;

    const startedAt = Date.now();
    await expect(
      worker.executeSpeech(pageB, {
        modelId: "gemini-2.5-pro-preview-tts",
        text: "Speaker 1: Hello",
        speakers: [],
      }),
    ).rejects.toThrow(/Phiên đăng nhập Google AI Studio/);
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    // Kịch bản 3: chưa thấy control nào trong vòng lặp prepareEditor, trang chuyển sang accounts.google.com -> thoát ngay ở nhịp poll tiếp theo
    let urlC = "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts";
    const pageC = {
      url: () => urlC,
      waitForTimeout: async (ms = 20) => {
        await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 30)));
        urlC = "https://accounts.google.com/v3/signin/accountchooser";
      },
      evaluate: async () => false,
      locator: () => {
        const loc: Record<string, unknown> = {
          first: () => loc,
          isVisible: async () => false,
          waitFor: async () => {},
        };
        return loc;
      },
    } as unknown as Page;

    const startedAtC = Date.now();
    await expect(
      worker.executeSpeech(pageC, {
        modelId: "gemini-2.5-pro-preview-tts",
        text: "Speaker 1: Hello",
        speakers: [],
      }),
    ).rejects.toThrow(/Phiên đăng nhập Google AI Studio/);
    expect(Date.now() - startedAtC).toBeLessThan(1_000);
  });

  test("executeSpeech bắt được màn hình Sign-in trong DOM thay vì trả waitFor Timeout 15000ms exceeded", async () => {
    const worker = new AiStudioSpeechWorker();
    const fakePage = {
      url: () => "https://aistudio.google.com/generate-speech?model=gemini-2.5-pro-preview-tts",
      waitForTimeout: async () => {},
      evaluate: async () => true,
      locator: () => {
        const loc: Record<string, unknown> = {
          first: () => loc,
          isVisible: async () => false,
          waitFor: async () => {
            throw new Error(
              'locator.waitFor: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator(\'textarea[aria-label="Enter a prompt"]\').first() to be visible',
            );
          },
        };
        return loc;
      },
    } as unknown as Page;

    await expect(
      worker.executeSpeech(fakePage, {
        modelId: "gemini-2.5-pro-preview-tts",
        text: "Speaker 1: Hello",
        speakers: [],
      }),
    ).rejects.toThrow(AI_STUDIO_AUTH_REQUIRED_MESSAGE);
  });

  test("GeminiSpeechService trả HTTP 401 authentication_error khi phiên hết hạn và 429 khi hết quota", async () => {
    const service = new GeminiSpeechService();
    const payload = {
      contents: [{ role: "user", parts: [{ text: "Speaker 1: Hello" }] }],
      generationConfig: { responseModalities: ["audio"] },
    };

    const authRes = await service.executeSpeech({
      req: new Request(
        "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:generateContent",
        { method: "POST" },
      ),
      modelId: "gemini-2.5-pro-preview-tts",
      method: "generateContent",
      raw: payload,
      adapterFactory: () => ({
        name: "ai-studio",
        runTurn: async () => {},
        runSpeechTurn: async () => {
          throw new AiStudioAuthRequiredError();
        },
      }),
    });
    expect(authRes.status).toBe(401);
    const authJson = (await authRes.json()) as { error: { type: string; code: string; message: string } };
    expect(authJson.error.type).toBe("authentication_error");
    expect(authJson.error.code).toBe("invalid_api_key");
    expect(authJson.error.message).toContain("Phiên đăng nhập");

    const quotaRes = await service.executeSpeech({
      req: new Request(
        "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:generateContent",
        { method: "POST" },
      ),
      modelId: "gemini-2.5-pro-preview-tts",
      method: "generateContent",
      raw: payload,
      adapterFactory: () => ({
        name: "ai-studio",
        runTurn: async () => {},
        runSpeechTurn: async () => {
          throw new Error("Quota exceeded for quota metric");
        },
      }),
    });
    expect(quotaRes.status).toBe(429);
    const quotaJson = (await quotaRes.json()) as { error: { type: string; code: string } };
    expect(quotaJson.error.type).toBe("insufficient_quota");
    expect(quotaJson.error.code).toBe("insufficient_quota");
  });

  test("ghi lỗi 400 pre-flight/validation (JSON hỏng, sai payload, adapter không hỗ trợ) vào Diagnostics", async () => {
    const dir = mkdtempSync(join(tmpdir(), "speech-diag-test-"));
    try {
      const store = new ResponseParseLogStore({
        filePath: join(dir, "diagnostics", "response-parse.jsonl"),
        enabled: true,
      });
      const diagnostics = new ResponseParseDiagnostics(store);
      const service = new GeminiSpeechService(undefined, diagnostics);
      const controller = new GeminiSpeechController(service);

      const badJsonRes = await controller.handleSpeech(
        new Request(
          "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:generateContent",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-gateway-profile-id": "profile-tts-1",
            },
            body: "{not-json",
          },
        ),
        "gemini-2.5-pro-preview-tts",
        "generateContent",
      );
      expect(badJsonRes.status).toBe(400);

      const invalidPayloadRes = await controller.handleSpeech(
        new Request(
          "http://127.0.0.1/v1beta/models/gemini-2.5-flash:generateContent",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "hello" }] }],
            }),
          },
        ),
        "gemini-2.5-flash",
        "generateContent",
      );
      expect(invalidPayloadRes.status).toBe(400);

      const unsupportedRes = await service.executeSpeech({
        req: new Request(
          "http://127.0.0.1/v1beta/models/gemini-2.5-pro-preview-tts:generateContent",
          { method: "POST" },
        ),
        modelId: "gemini-2.5-pro-preview-tts",
        method: "generateContent",
        raw: {
          contents: [{ role: "user", parts: [{ text: "Speaker 1: Hi" }] }],
          generationConfig: { responseModalities: ["audio"] },
        },
        adapterFactory: () => ({
          name: "ai-studio",
          runTurn: async () => {},
        }),
      });
      expect(unsupportedRes.status).toBe(400);

      const records = store.snapshot().records;
      expect(records.map((r) => r.errorCode)).toEqual([
        "SPEECH_ADAPTER_UNSUPPORTED",
        "SPEECH_REQUEST_VALIDATION_FAILED",
        "SPEECH_REQUEST_INVALID_JSON",
      ]);
      expect(records.every((r) => r.providerId === "ai-studio" && r.category === "bridge" && r.severity === "error")).toBe(true);
      expect(records[2]?.profileId).toBe("profile-tts-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
