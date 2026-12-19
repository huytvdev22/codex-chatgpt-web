import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { AdapterRegistry } from "../src/adapters/adapter-registry";
import type { ManagedTurnRequest, ProviderAdapter } from "../src/adapters/base";
import {
  WebTurnEngine,
  type WebProviderDefinition,
  type WebRuntimeLifecycleOps,
} from "../src/adapters/web";
import { AssistantResponsesService } from "../src/assistant";
import { ThreadProviderBindingStore } from "../src/services/thread-provider-binding-store";
import {
  FAILOVER_CONFIGURABLE_PROVIDERS,
  formatResetRemainingText,
  LimitStore,
  parseQuotaResetDelayMs,
  ProfileCooldownStore,
  ProfileFailoverCoordinator,
  ProfileFailoverSettingsStore,
  ProfileQuotaCycleStore,
  ThreadProfileBindingStore,
} from "../src/limits";
import { AiStudioAuthRequiredError } from "../src/adapters/ai-studio";
import type { LauncherBrowserHostDescriptor } from "../src/launcher-browser-host";
import { ModelRegistry } from "../src/models/model-registry";
import { LimitManagementService } from "../src/services/limit-management-service";
import { adapterFailureFromMessage } from "../src/lib/errors";
import { classifyRuntimeDiagnosticError } from "../src/adapters/web/diagnostics/runtime-error-classifier";
import type { AdapterEvent, CodexParsedRequest } from "../src/types";

const require = createRequire(import.meta.url);
const { buildOfflineLimitsSnapshot } = require("../launcher/electron/infra/limits-store.cjs") as {
  buildOfflineLimitsSnapshot: (
    filePath: string,
    providersList: Array<Record<string, unknown>>,
  ) => {
    entries: Array<{
      providerId: string;
      profileId: string;
      status: string;
      buckets: Array<{ id: string; label: string; resetAt?: string | null }>;
      cycleUsage?: Array<{ modelSlug: string; tokensUsed: number; turnsUsed: number }>;
    }>;
  };
};

function createParsedRequest(
  messages: Array<{ role: string; content: string }>,
  threadId?: string,
): CodexParsedRequest {
  return {
    modelId: "ai-studio/gemini-4-hydrogen",
    stream: true,
    options: { reasoning: "high" } as never,
    context: {
      systemPrompt: ["System prompt"],
      messages: messages.map((m) => ({ ...m, timestamp: Date.now() })) as never,
      tools: [],
    },
    _rawBody: {
      model: "ai-studio/gemini-4-hydrogen",
      input: messages,
      ...(threadId
        ? { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId }) } }
        : {}),
    },
  };
}

describe("Profile Failover & Passive Quota Cooldown", () => {
  test("parseQuotaResetDelayMs & formatResetRemainingText parse chính xác thời gian reset từ lỗi AI Studio", () => {
    const msg =
      "[AI Studio] [AI Studio Web Error] error Failed to generate content, Quota exceeded: you have reached the daily limit of requests for this model (resets in 15 hours, 24 minutes). Please select a different model, or try again tomorrow. close";
    const delayMs = parseQuotaResetDelayMs(msg);
    expect(delayMs).toBe((15 * 60 + 24) * 60_000);
    expect(formatResetRemainingText(1_000_000 + delayMs, 1_000_000)).toBe("15h 24m");

    expect(parseQuotaResetDelayMs("resets in 45 minutes")).toBe(45 * 60_000);
    expect(parseQuotaResetDelayMs("Quota exceeded", 123_456)).toBe(123_456);
  });

  test("ProfileCooldownStore tách riêng theo (providerId, profileId, modelSlug) và tự hết hạn", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-cooldown-"));
    try {
      const store = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const now = 1_700_000_000_000;

      store.markExhausted({
        providerId: "ai-studio",
        profileId: "default",
        modelSlug: "gemini-4-hydrogen",
        message: "Quota exceeded (resets in 2 hours)",
        nowMs: now,
      });

      expect(
        store.isCoolingDown("ai-studio", "default", "gemini-4-hydrogen", now + 60_000),
      ).toBe(true);
      // Model khác trên cùng profile không bị khóa
      expect(
        store.isCoolingDown("ai-studio", "default", "gemini-2.5-pro", now + 60_000),
      ).toBe(false);
      // Profile khác trên cùng model không bị khóa
      expect(
        store.isCoolingDown("ai-studio", "p2", "gemini-4-hydrogen", now + 60_000),
      ).toBe(false);
      // Hết cooldown
      expect(
        store.isCoolingDown(
          "ai-studio",
          "default",
          "gemini-4-hydrogen",
          now + 2 * 60 * 60_000 + 1,
        ),
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProfileFailoverSettingsStore mặc định false và hot-reload khi lưu", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-failover-settings-"));
    try {
      const store = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      expect(store.isAutoSwitchEnabled()).toBe(false);
      store.save({ autoSwitchProfileOnQuotaLimit: true });
      store.clearCache();
      expect(store.isAutoSwitchEnabled()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("LimitManagementService & buildOfflineLimitsSnapshot hiển thị passive exhausted cho AI Studio và tự dọn khi hết hạn", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-passive-limit-"));
    try {
      const limitsFile = join(dir, "provider-limits.json");
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const limitStore = new LimitStore(limitsFile);
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });

      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        () => ({
          activeProfileId: "default",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
      );

      coordinator.handleQuotaFailure({
        providerId: "ai-studio",
        modelId: "ai-studio/gemini-4-hydrogen",
        profileId: "default",
        errorMessage: "Quota exceeded (resets in 1 hour)",
        pinnedByCaller: false,
        attemptedProfileIds: new Set(["default"]),
        hasEmittedOutput: false,
      });

      const descriptor: LauncherBrowserHostDescriptor = {
        version: 3,
        kind: "codex-web-gpt-launcher",
        profile: "production",
        pid: process.pid,
        endpoint: "http://127.0.0.1:17841",
        control: { endpoint: "http://127.0.0.1:17842", token: "tok" },
        helper: { executable: "electron", script: "helper.cjs" },
        partition: "persist:codex-web-aistudio",
        idleUrl: "about:blank",
        surfaceId: "s1",
        provider: "ai-studio",
        providerProfiles: {
          "ai-studio": {
            activeProfileId: "default",
            profiles: [
              { id: "default", name: "Default", authenticated: true },
              { id: "p2", name: "Account 2", authenticated: true },
            ],
          },
        },
        surfaceTargets: {},
        createdAt: new Date().toISOString(),
      };

      const limitService = new LimitManagementService(
        limitStore,
        undefined,
        undefined,
        () => descriptor,
        cooldownStore,
      );

      const snapshot = limitService.getSnapshot();
      const defaultEntry = snapshot.entries.find(
        (e) => e.providerId === "ai-studio" && e.profileId === "default",
      );
      const p2Entry = snapshot.entries.find(
        (e) => e.providerId === "ai-studio" && e.profileId === "p2",
      );
      expect(defaultEntry?.status).toBe("exhausted");
      expect(defaultEntry?.buckets[0]?.label).toBe("gemini-4-hydrogen");
      expect(p2Entry?.status).toBe("unsupported");

      const offlineSnap = buildOfflineLimitsSnapshot(limitsFile, [
        {
          id: "ai-studio",
          activeProfileId: "default",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        },
      ]);
      const offlineDefault = offlineSnap.entries.find(
        (e) => e.providerId === "ai-studio" && e.profileId === "default",
      );
      expect(offlineDefault?.status).toBe("exhausted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebTurnEngine tự động failover từ default sang p2 khi Auto-switch ON, mở chat mới kèm full history và sticky threadId -> p2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-engine-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const cooldownStore = new ProfileCooldownStore(
        join(dir, "profile-cooldowns.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));

      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        () => ({
          activeProfileId: "default",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
            { id: "p3", name: "Signed Out", authenticated: false },
          ],
        }),
      );

      const startCalls: Array<{ profileId?: string }> = [];
      const endCalls: Array<{ status: string; retain: boolean }> = [];
      const executeCalls: Array<{
        isNewConversation?: boolean;
        existingConversationId?: string;
        promptHasPriorHistory: boolean;
      }> = [];

      let currentAttemptProfile = "default";
      const definition: WebProviderDefinition = {
        id: "ai-studio",
        assistantName: "Gemini",
        logPrefix: "ai-studio-adapter",
        abortMessage: "AI Studio aborted",
        policies: {
          emitErrorEventOnFailure: true,
          errorMessagePrefix: "[AI Studio]",
          rethrowError: false,
        },
        conversation: {
          resolveConversationKey: () => "conv-failover-1",
          resolveState: ({ leaseConversationId, launcherReused }) => ({
            existingConversationId: leaseConversationId,
            isNewConversation: !launcherReused && !leaseConversationId,
          }),
        },
        browser: {
          launcherProviderId: "ai-studio",
          connectorIdentity: "ai-studio",
          executeTurn: async ({
            prompt,
            existingConversationId,
            isNewConversation,
          }) => {
            executeCalls.push({
              existingConversationId,
              isNewConversation,
              promptHasPriorHistory: prompt.includes("Lich su cu truoc do"),
            });
            if (currentAttemptProfile === "default") {
              throw new Error(
                "[AI Studio Web Error] error Failed to generate content, Quota exceeded: you have reached the daily limit of requests for this model (resets in 15 hours, 24 minutes). close",
              );
            }
            return {
              rawResponse: "````markdown\n<webResponse><final_answer>OK_FROM_P2</final_answer></webResponse>\n````",
              conversationId: "prompt-id-on-p2",
            };
          },
        },
      };

      const ops: Partial<WebRuntimeLifecycleOps> = {
        resolveDescriptorPath: () => "/tmp/fake-descriptor.json",
        startTurn: async ({ activity }) => {
          currentAttemptProfile = activity.profileId || "default";
          startCalls.push({ profileId: activity.profileId });
          const isTurnOnDefault = currentAttemptProfile === "default";
          return {
            surfaceId: `surface-${currentAttemptProfile}`,
            conversationId: isTurnOnDefault ? "prompt-id-on-default" : undefined,
            connectorBound: isTurnOnDefault,
            reused: isTurnOnDefault,
            connection: {
              descriptor: {} as never,
              context: {} as never,
              page: {} as never,
              browser: { close: async () => {} } as never,
            },
          };
        },
        heartbeatTurn: async () => {},
        endTurn: async ({ activity }) => {
          endCalls.push({
            status: activity.status,
            retain: activity.retain ?? false,
          });
        },
        closeTurn: async () => {},
      };

      const engine = new WebTurnEngine(
        definition,
        undefined,
        ops,
        undefined,
        undefined,
        coordinator,
      );

      const events: AdapterEvent[] = [];
      await engine.runTurn(
        createParsedRequest(
          [
            { role: "user", content: "Lich su cu truoc do" },
            { role: "assistant", content: "Da hieu" },
            { role: "user", content: "Cau hoi moi" },
          ],
          "thread-sticky-1",
        ),
        { headers: new Headers() },
        (ev) => events.push(ev),
      );

      // Turn 1 thử default (fail quota) -> release retain=false -> failover sang p2 (success)
      expect(startCalls.map((c) => c.profileId)).toEqual(["default", "p2"]);
      expect(endCalls).toEqual([
        { status: "failed", retain: false },
        { status: "completed", retain: true },
      ]);
      expect(executeCalls).toEqual([
        {
          existingConversationId: "prompt-id-on-default",
          isNewConversation: false,
          promptHasPriorHistory: false,
        },
        {
          existingConversationId: undefined,
          isNewConversation: true,
          promptHasPriorHistory: true,
        },
      ]);
      expect(
        events.some(
          (e) => e.type === "text_delta" && e.text.includes("OK_FROM_P2"),
        ),
      ).toBe(true);
      expect(events.some((e) => e.type === "error")).toBe(false);

      // Turn kế tiếp cùng threadId phải đi thẳng vào p2
      startCalls.length = 0;
      await engine.runTurn(
        createParsedRequest([{ role: "user", content: "Tiep tuc" }], "thread-sticky-1"),
        { headers: new Headers() },
        () => {},
      );
      expect(startCalls.map((c) => c.profileId)).toEqual(["p2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebTurnEngine dừng ngay sau khi thử hết mọi profile đã đăng nhập (không lặp vô hạn)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-engine-exhaust-all-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        new ProfileCooldownStore(join(dir, "profile-cooldowns.json")),
        new ThreadProfileBindingStore({
          filePath: join(dir, "thread-profile-bindings.json"),
          debounceMs: 0,
        }),
        new LimitStore(join(dir, "provider-limits.json")),
        () => ({
          activeProfileId: "default",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
      );

      let executeCount = 0;
      const startProfiles: Array<string | undefined> = [];
      const definition: WebProviderDefinition = {
        id: "ai-studio",
        assistantName: "Gemini",
        logPrefix: "ai-studio-adapter",
        abortMessage: "AI Studio aborted",
        policies: {
          emitErrorEventOnFailure: true,
          errorMessagePrefix: "[AI Studio]",
          rethrowError: false,
        },
        conversation: {
          resolveConversationKey: () => "conv-exhaust-all",
        },
        browser: {
          launcherProviderId: "ai-studio",
          connectorIdentity: "ai-studio",
          executeTurn: async () => {
            executeCount += 1;
            throw new Error(
              "[AI Studio Web Error] error Failed to generate content, Quota exceeded: you have reached the daily limit of requests for this model (resets in 10 hours). close",
            );
          },
        },
      };

      const ops: Partial<WebRuntimeLifecycleOps> = {
        resolveDescriptorPath: () => "/tmp/fake-descriptor.json",
        startTurn: async ({ activity }) => {
          startProfiles.push(activity.profileId);
          return {
            surfaceId: `s-${activity.profileId}`,
            conversationId: undefined,
            connectorBound: false,
            reused: false,
            connection: {
              descriptor: {} as never,
              context: {} as never,
              page: {} as never,
              browser: { close: async () => {} } as never,
            },
          };
        },
        heartbeatTurn: async () => {},
        endTurn: async () => {},
        closeTurn: async () => {},
      };

      const engine = new WebTurnEngine(
        definition,
        undefined,
        ops,
        undefined,
        undefined,
        coordinator,
      );
      const events: AdapterEvent[] = [];
      await engine.runTurn(
        createParsedRequest([{ role: "user", content: "xin chao" }], "thread-all-fail"),
        { headers: new Headers() },
        (ev) => events.push(ev),
      );

      expect(executeCount).toBe(2);
      expect(startProfiles).toEqual(["default", "p2"]);
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("error");
      if (events[0]?.type === "error") {
        expect(events[0].retryable).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AssistantResponsesService (Telegram) tự failover từ p2 sang p3 giữa chừng khi đang có conversationId cũ và biên dịch lại full context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-assistant-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        new ProfileCooldownStore(join(dir, "profile-cooldowns.json")),
        new ThreadProfileBindingStore({
          filePath: join(dir, "thread-profile-bindings.json"),
          debounceMs: 0,
        }),
        new LimitStore(join(dir, "provider-limits.json")),
        () => ({
          activeProfileId: "p2",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "huytv8895", authenticated: true },
            { id: "p3", name: "Account 3", authenticated: true },
          ],
        }),
      );

      const service = new AssistantResponsesService(
        undefined,
        undefined,
        new ThreadProviderBindingStore({
          filePath: join(dir, "assistant-thread-bindings.json"),
          debounceMs: 0,
        }),
        undefined,
        undefined,
        coordinator,
      );

      let failP2Now = false;
      const calls: Array<{
        profileId?: string;
        existingConversationId?: string;
        isNewConversation?: boolean;
        hasPriorHistory: boolean;
      }> = [];

      const fakeAdapter: ProviderAdapter = {
        name: "ai-studio",
        async runTurn() {},
        async runManagedTurn(req: ManagedTurnRequest) {
          calls.push({
            profileId: req.profileId,
            existingConversationId: req.existingConversationId,
            isNewConversation: req.isNewConversation,
            hasPriorHistory: req.prompt.includes("Lich su Telegram cu"),
          });
          if (req.profileId === "p2" && failP2Now) {
            throw new Error(
              "[AI Studio] [AI Studio Web Error] error Failed to generate content, Quota exceeded: you have reached the daily limit of requests for this model (resets in 6 hours, 55 minutes). close",
            );
          }
          return {
            rawResponse:
              req.profileId === "p3"
                ? "````markdown\n<webResponse>\nOK_FROM_P3_TG\n</webResponse>\n````"
                : "````markdown\n<webResponse>\nOK_TURN_1_P2\n</webResponse>\n````",
            conversationId: req.profileId === "p3" ? "prompt-p3-new" : "prompt-p2-old",
            launcherReused: false,
          };
        },
      };

      const sendTgTurn = async (
        input: Array<{ role: string; content: Array<{ type: string; text: string }> }>,
      ) => {
        const res = await service.executeTurn({
          req: new Request("http://127.0.0.1/clients/assistant/v1/responses", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-codex-turn-metadata": JSON.stringify({
                thread_id: "tg-gemini-web-thread",
                turn_id: `turn-${Date.now()}`,
              }),
            },
            body: JSON.stringify({
              model: "ai-studio/gemini-4-neon",
              stream: true,
              input,
            }),
          }),
          raw: {
            model: "ai-studio/gemini-4-neon",
            stream: true,
            input,
            client_metadata: {
              "x-codex-turn-metadata": JSON.stringify({
                thread_id: "tg-gemini-web-thread",
                turn_id: "turn-tg",
              }),
            },
          },
          requestedModel: "ai-studio/gemini-4-neon",
          providerId: "ai-studio",
          options: { rememberState: false },
          adapterFactory: () => fakeAdapter,
        });
        return await res.text();
      };

      // Turn 1 trên p2 thành công & lưu conversationId = "prompt-p2-old"
      const sse1 = await sendTgTurn([
        { role: "user", content: [{ type: "input_text", text: "Lich su Telegram cu" }] },
      ]);
      expect(sse1).toContain("OK_TURN_1_P2");
      expect(calls[0]?.profileId).toBe("p2");
      expect(calls[0]?.isNewConversation).toBe(true);

      // Turn 2: p2 dính Quota exceeded khi đang có existingConversationId="prompt-p2-old"
      // -> phải tự nhảy sang p3, xóa existingConversationId, ép isNewConversation=true & giữ lại lịch sử cũ
      failP2Now = true;
      calls.length = 0;
      const sse2 = await sendTgTurn([
        { role: "user", content: [{ type: "input_text", text: "Lich su Telegram cu" }] },
        { role: "assistant", content: [{ type: "output_text", text: "OK_TURN_1_P2" }] },
        { role: "user", content: [{ type: "input_text", text: "co" }] },
      ]);
      expect(sse2).toContain("OK_FROM_P3_TG");
      expect(sse2).not.toContain("response.failed");
      expect(calls).toEqual([
        {
          profileId: "p2",
          existingConversationId: "prompt-p2-old",
          isNewConversation: false,
          hasPriorHistory: false,
        },
        {
          profileId: "p3",
          existingConversationId: undefined,
          isNewConversation: true,
          hasPriorHistory: true,
        },
      ]);

      // Turn 3 tiếp theo cùng thread Telegram bám thẳng trên p3 và dùng prompt-p3-new
      calls.length = 0;
      const sse3 = await sendTgTurn([
        { role: "user", content: [{ type: "input_text", text: "Lich su Telegram cu" }] },
        { role: "assistant", content: [{ type: "output_text", text: "OK_TURN_1_P2" }] },
        { role: "user", content: [{ type: "input_text", text: "co" }] },
        { role: "assistant", content: [{ type: "output_text", text: "OK_FROM_P3_TG" }] },
        { role: "user", content: [{ type: "input_text", text: "lam tiep" }] },
      ]);
      expect(sse3).toContain("OK_FROM_P3_TG");
      expect(calls).toEqual([
        {
          profileId: "p3",
          existingConversationId: "prompt-p3-new",
          isNewConversation: false,
          hasPriorHistory: false,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProfileQuotaCycleStore đếm token theo chu kỳ và tự reset sau mốc mở lại hoặc cửa sổ 24h", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-quota-cycle-"));
    try {
      const store = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));
      const t0 = Date.UTC(2026, 10, 28, 1, 0, 0);

      store.recordTurnUsage({
        providerId: "ai-studio",
        profileId: "p1",
        modelSlug: "gemini-4-neon",
        tokensUsed: 120_000,
        nowMs: t0,
      });
      store.recordTurnUsage({
        providerId: "ai-studio",
        profileId: "p1",
        modelSlug: "gemini-4-neon",
        tokensUsed: 80_000,
        nowMs: t0 + 60_000,
      });
      expect(
        store.getTokensUsedInCurrentCycle("ai-studio", "p1", "gemini-4-neon", t0 + 120_000),
      ).toBe(200_000);

      // Gặp quota limit với thời điểm mở lại sau 6h: trước khi tới 6h vẫn giữ số liệu chu kỳ vừa chạy
      const resetAtMs = t0 + 6 * 60 * 60 * 1000;
      store.markExhaustedWindow({
        providerId: "ai-studio",
        profileId: "p1",
        modelSlug: "gemini-4-neon",
        resetAtMs,
        nowMs: t0 + 120_000,
      });
      expect(
        store.getTokensUsedInCurrentCycle("ai-studio", "p1", "gemini-4-neon", resetAtMs - 1_000),
      ).toBe(200_000);

      // Sau khi qua resetAtMs, bộ đếm tự reset về 0 và ghi tiếp chu kỳ mới
      expect(
        store.getTokensUsedInCurrentCycle("ai-studio", "p1", "gemini-4-neon", resetAtMs + 1_000),
      ).toBe(0);
      expect(store.listUsageForProfile("ai-studio", "p1", resetAtMs + 1_000)).toEqual([]);

      store.recordTurnUsage({
        providerId: "ai-studio",
        profileId: "p1",
        modelSlug: "gemini-4-neon",
        tokensUsed: 15_000,
        nowMs: resetAtMs + 2_000,
      });
      expect(
        store.getTokensUsedInCurrentCycle("ai-studio", "p1", "gemini-4-neon", resetAtMs + 10_000),
      ).toBe(15_000);

      // Nếu không có lỗi cooldown mới nhưng quá 24h kể từ resetAtMs, tự mở chu kỳ mới về 0
      expect(
        store.getTokensUsedInCurrentCycle(
          "ai-studio",
          "p1",
          "gemini-4-neon",
          resetAtMs + 24 * 60 * 60 * 1000 + 1,
        ),
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProfileFailoverCoordinator ưu tiên profile ít token nhất từ lần reset gần nhất khi failover", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-least-used-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const threadStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));

      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadStore,
        limitStore,
        () => ({
          activeProfileId: "p1",
          profiles: [
            { id: "p1", name: "P1", authenticated: true, directory: "p1" },
            { id: "p2", name: "P2", authenticated: true, directory: "p2" },
            { id: "p3", name: "P3", authenticated: true, directory: "p3" },
          ],
        }),
        cycleStore,
      );

      const nowMs = Date.UTC(2026, 10, 28, 2, 0, 0);
      // p2 đã tiêu thụ 500k token, p3 chỉ mới tiêu thụ 10k token
      coordinator.recordTurnSuccess({
        providerId: "ai-studio",
        modelId: "ai-studio/gemini-4-neon",
        profileId: "p2",
        tokensUsed: 500_000,
        nowMs,
      });
      coordinator.recordTurnSuccess({
        providerId: "ai-studio",
        modelId: "ai-studio/gemini-4-neon",
        profileId: "p3",
        tokensUsed: 10_000,
        nowMs,
      });

      // Khi p1 hết quota: thay vì round-robin sang p2 (500k), phải ưu tiên sang p3 (10k)
      const failRes = coordinator.handleQuotaFailure({
        providerId: "ai-studio",
        modelId: "ai-studio/gemini-4-neon",
        profileId: "p1",
        threadId: "thread-least-used",
        errorMessage: "Quota exceeded. Resets in 2 hours.",
        pinnedByCaller: false,
        attemptedProfileIds: new Set(["p1"]),
        hasEmittedOutput: false,
        nowMs: nowMs + 1_000,
      });
      expect(failRes.shouldFailover).toBe(true);
      expect(failRes.nextProfileId).toBe("p3");

      // Sau 3 tiếng khi p1 vừa qua mốc reset (2h), cycle của p1 về 0 -> nếu p2/p3 chạm limit, p1 (0 tok) được ưu tiên
      const afterResetMs = nowMs + 3 * 60 * 60 * 1000;
      const failP3 = coordinator.handleQuotaFailure({
        providerId: "ai-studio",
        modelId: "ai-studio/gemini-4-neon",
        profileId: "p3",
        threadId: "thread-least-used-2",
        errorMessage: "Quota exceeded. Resets in 4 hours.",
        pinnedByCaller: false,
        attemptedProfileIds: new Set(["p3"]),
        hasEmittedOutput: false,
        nowMs: afterResetMs,
      });
      expect(failP3.shouldFailover).toBe(true);
      expect(failP3.nextProfileId).toBe("p1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("LimitManagementService và buildOfflineLimitsSnapshot trả về cycleUsage cho cả provider unsupported", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-limits-cycle-snapshot-"));
    try {
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const cycleStore = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));
      cycleStore.recordTurnUsage({
        providerId: "ai-studio",
        profileId: "p2",
        modelSlug: "gemini-4-neon",
        tokensUsed: 42_500,
      });

      const service = new LimitManagementService(
        limitStore,
        ModelRegistry.getInstance(),
        new AdapterRegistry([]),
        () => ({
          provider: "ai-studio",
          providerProfiles: {
            "ai-studio": {
              activeProfileId: "p2",
              profiles: [
                { id: "default", name: "Default", authenticated: true, directory: "default" },
                { id: "p2", name: "huytv8895", authenticated: true, directory: "p2" },
              ],
            },
          },
        } as unknown as LauncherBrowserHostDescriptor),
        cooldownStore,
        cycleStore,
      );

      const snapshot = service.getSnapshot();
      const p2Live = snapshot.entries.find(
        (e) => e.providerId === "ai-studio" && e.profileId === "p2",
      );
      expect(p2Live?.status).toBe("unsupported");
      expect(p2Live?.cycleUsage).toHaveLength(1);
      expect(p2Live?.cycleUsage?.[0]).toMatchObject({
        modelSlug: "gemini-4-neon",
        tokensUsed: 42_500,
        turnsUsed: 1,
      });

      const offlineSnapshot = buildOfflineLimitsSnapshot(
        join(dir, "provider-limits.json"),
        [
          {
            id: "ai-studio",
            activeProfileId: "p2",
            profiles: [
              { id: "default", name: "Default", authenticated: true },
              { id: "p2", name: "huytv8895", authenticated: true },
            ],
          },
        ],
      );
      const p2Offline = offlineSnapshot.entries.find(
        (e) => e.providerId === "ai-studio" && e.profileId === "p2",
      );
      expect(p2Offline?.cycleUsage).toHaveLength(1);
      expect(p2Offline?.cycleUsage?.[0]).toMatchObject({
        modelSlug: "gemini-4-neon",
        tokensUsed: 42_500,
        turnsUsed: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseQuotaResetDelayMs & ProfileCooldownStore hỗ trợ định dạng Gemini 'Resets at 14:36' và 'Limit resets 7 Dec, 14:36'", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-gemini-cooldown-"));
    try {
      const store = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      // 2026-12-07 11:05:00 local time
      const nowMorning = new Date(2026, 11, 7, 11, 5, 0, 0).getTime();
      const targetSameDay = new Date(2026, 11, 7, 14, 36, 0, 0).getTime();
      expect(
        parseQuotaResetDelayMs(
          "[Gemini Web Error] Limit reached. Resets at 14:36",
          6 * 60 * 60_000,
          nowMorning,
        ),
      ).toBe(targetSameDay - nowMorning);

      // Khi đã qua 14:36 -> Resets at 14:36 hiểu là 14:36 ngày hôm sau
      const nowEvening = new Date(2026, 11, 7, 16, 0, 0, 0).getTime();
      const targetNextDay = new Date(2026, 11, 8, 14, 36, 0, 0).getTime();
      expect(
        parseQuotaResetDelayMs(
          "Limit reached · Resets at 2:36 PM",
          6 * 60 * 60_000,
          nowEvening,
        ),
      ).toBe(targetNextDay - nowEvening);

      // Định dạng Mode Picker: "Limit resets 7 Dec, 14:36" và "Limit resets Dec 7, 2:36 PM"
      expect(
        parseQuotaResetDelayMs(
          "Limit reached for Gemini model '4 Hydrogen' (Limit resets 7 Dec, 14:36).",
          6 * 60 * 60_000,
          nowMorning,
        ),
      ).toBe(targetSameDay - nowMorning);
      expect(
        parseQuotaResetDelayMs(
          "Limit resets Dec 7, 2:36 PM",
          6 * 60 * 60_000,
          nowMorning,
        ),
      ).toBe(targetSameDay - nowMorning);

      const entry = store.markExhausted({
        providerId: "gemini",
        profileId: "p3",
        modelSlug: "4-hydrogen",
        message: "[Gemini Web Error] Limit reached. Resets at 14:36",
        nowMs: nowMorning,
      });
      expect(entry.cooldownUntilMs).toBe(targetSameDay);
      expect(store.isCoolingDown("gemini", "p3", "4-hydrogen", targetSameDay - 1_000)).toBe(true);
      expect(store.isCoolingDown("gemini", "p3", "4-hydrogen", targetSameDay + 1_000)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("adapterFailureFromMessage, classifyRuntimeDiagnosticError & WebTurnEngine failover khi Gemini báo Limit reached", async () => {
    const geminiMsg = "[Gemini Web Error] Limit reached. Resets at 14:36";
    const classified = adapterFailureFromMessage(geminiMsg);
    expect(classified.httpStatus).toBe(429);
    expect(classified.error.code).toBe("insufficient_quota");
    expect(classified.error.type).toBe("insufficient_quota");

    const diag = classifyRuntimeDiagnosticError(new Error(geminiMsg));
    expect(diag?.category).toBe("quota");
    expect(diag?.errorCode).toBe("INSUFFICIENT_QUOTA");

    const dir = mkdtempSync(join(tmpdir(), "codex-gemini-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const threadStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadStore,
        limitStore,
        () => ({
          activeProfileId: "p3",
          profiles: [
            { id: "p3", name: "Account 3", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
        cycleStore,
      );

      const usedProfiles: string[] = [];
      const definition: WebProviderDefinition = {
        id: "gemini",
        assistantName: "Gemini",
        logPrefix: "gemini-test",
        abortMessage: "Gemini aborted",
        policies: {
          emitErrorEventOnFailure: true,
          errorMessagePrefix: "[Gemini]",
          rethrowError: false,
        },
        conversation: {
          resolveConversationKey: () => "gemini:test",
          resolveState: ({ leaseConversationId, launcherReused }) => ({
            existingConversationId: leaseConversationId,
            isNewConversation: !launcherReused && !leaseConversationId,
          }),
        },
        browser: {
          launcherProviderId: "gemini",
          connectorIdentity: "gemini",
          executeTurn: async ({ onChunk }) => {
            const current = usedProfiles[usedProfiles.length - 1];
            if (current === "p3") {
              throw new Error(geminiMsg);
            }
            const reply =
              "````markdown\n<webResponse><final_answer>Recovered on Account 2</final_answer></webResponse>\n````";
            onChunk?.(reply);
            return { rawResponse: reply, conversationId: "conv-p2" };
          },
        },
        response: {
          createCallId: () => "call_gemini_1",
        },
      };

      const ops: Partial<WebRuntimeLifecycleOps> = {
        resolveDescriptorPath: () => "/tmp/fake-gemini-descriptor.json",
        startTurn: async ({ activity }) => {
          const pid = activity.profileId || "p3";
          usedProfiles.push(pid);
          return {
            surfaceId: `surface-${pid}`,
            conversationId: undefined,
            connectorBound: false,
            reused: false,
            connection: {
              descriptor: {} as never,
              context: {} as never,
              page: { url: () => "https://gemini.google.com/app" } as never,
              browser: { close: async () => {} } as never,
            },
          };
        },
        heartbeatTurn: async () => {},
        endTurn: async () => {},
        closeTurn: async () => {},
      };

      const engine = new WebTurnEngine(
        definition,
        undefined,
        ops,
        undefined,
        undefined,
        coordinator,
      );

      const events: AdapterEvent[] = [];
      await engine.runTurn(
        createParsedRequest([{ role: "user", content: "hi" }], "thread-gemini-limit"),
        { headers: new Headers() },
        (ev) => events.push(ev),
      );

      expect(usedProfiles).toEqual(["p3", "p2"]);
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(events.some((e) => e.type === "done")).toBe(true);
      expect(cooldownStore.isCoolingDown("gemini", "p3", "gemini-4-hydrogen")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Active LimitStore (exhausted) giúp resolveInitialProfile & pickNextAvailableProfile né profile hết hạn mức, vẫn giữ an toàn passive cooldown & scopeNote", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-active-limit-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const threadStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadStore,
        limitStore,
        () => ({
          activeProfileId: "p3",
          profiles: [
            { id: "p3", name: "Account 3", authenticated: true },
            { id: "p1", name: "Account 1", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
        cycleStore,
      );

      const nowMs = new Date(2026, 11, 7, 11, 5, 0, 0).getTime();
      const resetAtSameDay = new Date(2026, 11, 7, 14, 36, 0, 0).toISOString();

      // 1. Active Usage Check báo p3 đạt 100% exhausted (resetText 'Resets at 14:36') -> né sang p1 ngay đầu lượt
      limitStore.saveCheckResult({
        providerId: "gemini",
        profileId: "p3",
        profileName: "Account 3",
        checkedAt: new Date(nowMs).toISOString(),
        result: {
          status: "exhausted",
          sourceUrl: "https://gemini.google.com/usage",
          sourceKind: "dom",
          buckets: [
            {
              id: "current-usage",
              label: "Current usage",
              percentUsed: 100,
              resetText: "Resets at 14:36",
              severity: "exhausted",
            },
          ],
        },
      });

      const resolved = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        threadId: "thread-active-1",
        nowMs,
      });
      expect(resolved.profileId).toBe("p1");

      // 2. Khi đã qua mốc reset (15:00) -> không còn coi p3 là actively exhausted
      const afterResetMs = new Date(2026, 11, 7, 15, 0, 0, 0).getTime();
      const resolvedAfterReset = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        threadId: "thread-active-2",
        nowMs: afterResetMs,
      });
      expect(resolvedAfterReset.profileId).toBe("p3");

      // 3. Nếu record trong LimitStore chỉ là passive cooldown ('cooldown:4-hydrogen') trên p3,
      //    model khác ('gemini/auto') trên p3 KHÔNG bị chặn nhầm
      limitStore.savePassiveCooldownResult({
        providerId: "gemini",
        profileId: "p3",
        checkedAt: new Date(nowMs).toISOString(),
        rawSummary: "4-hydrogen: limit reached",
        lastError: "Limit reached. Resets at 14:36",
        buckets: [
          {
            id: "cooldown:4-hydrogen",
            label: "4-hydrogen",
            percentUsed: 100,
            resetAt: resetAtSameDay,
            resetText: "Resets in 3h 31m",
            severity: "exhausted",
          },
        ],
      });
      const resolvedOtherModel = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/auto",
        threadId: "thread-other-model",
        nowMs,
      });
      expect(resolvedOtherModel.profileId).toBe("p3");

      // 4. Record ChatGPT WHAM với scopeNote loại trừ web chat KHÔNG chặn chatgpt-web
      const chatGptCoord = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadStore,
        limitStore,
        () => ({
          activeProfileId: "p3",
          profiles: [
            { id: "p3", name: "Account 3", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
        cycleStore,
      );
      limitStore.saveCheckResult({
        providerId: "chatgpt",
        profileId: "p3",
        checkedAt: new Date(nowMs).toISOString(),
        result: {
          status: "exhausted",
          sourceUrl: "https://chatgpt.com/settings/usage?tab=overview",
          sourceKind: "network-json",
          scopeNote: "Plan limits apply across Codex, Work, and Workspace Agents (web chat conversations are not included).",
          buckets: [
            {
              id: "primary_window",
              label: "5-hour limit",
              percentUsed: 100,
              resetAt: resetAtSameDay,
              severity: "exhausted",
            },
          ],
        },
      });
      const chatGptResolved = chatGptCoord.resolveInitialProfile({
        providerId: "chatgpt",
        modelId: "chatgpt/gpt-5",
        threadId: "thread-wham-scope",
        nowMs,
      });
      expect(chatGptResolved.profileId).toBe("p3");

      // 5. Khi p3 fail quota và p1 đang active exhausted trong LimitStore -> pickNextAvailableProfile nhảy thẳng sang p2
      limitStore.saveCheckResult({
        providerId: "gemini",
        profileId: "p1",
        checkedAt: new Date(nowMs).toISOString(),
        result: {
          status: "exhausted",
          sourceUrl: "https://gemini.google.com/usage",
          sourceKind: "dom",
          buckets: [
            {
              id: "current-usage",
              label: "Current usage",
              percentUsed: 100,
              resetAt: resetAtSameDay,
              severity: "exhausted",
            },
          ],
        },
      });
      const failoverResult = coordinator.handleQuotaFailure({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        profileId: "p3",
        threadId: "thread-skip-active-p1",
        errorMessage: "Limit reached. Resets at 14:36",
        pinnedByCaller: false,
        attemptedProfileIds: new Set(["p3"]),
        hasEmittedOutput: false,
        nowMs,
      });
      expect(failoverResult.shouldFailover).toBe(true);
      expect(failoverResult.nextProfileId).toBe("p2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebTurnEngine.runEphemeralSurfaceTask tự failover cho Gemini Image (IMAGE_GENERATE) và khóa failover khi pinned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-ephemeral-image-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const threadStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadStore,
        limitStore,
        () => ({
          activeProfileId: "p3",
          profiles: [
            { id: "p3", name: "Account 3", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
        cycleStore,
      );

      const startCalls: Array<{ profileId?: string; initialUrl?: string }> = [];
      const endCalls: Array<{ status: string; retain: boolean }> = [];
      const taskAttempts: Array<{ profileId?: string; failoverAttempt: number }> = [];

      const definition: WebProviderDefinition = {
        id: "gemini",
        assistantName: "Gemini",
        logPrefix: "gemini-img-test",
        conversation: {
          resolveConversationKey: () => "unused",
        },
        browser: {
          launcherProviderId: "gemini",
          connectorIdentity: "gemini",
          executeTurn: async () => ({ rawResponse: "" }),
        },
      };
      const ops: Partial<WebRuntimeLifecycleOps> = {
        resolveDescriptorPath: () => "/tmp/fake-descriptor.json",
        startTurn: async ({ activity }) => {
          startCalls.push({
            profileId: activity.profileId,
            initialUrl: activity.initialUrl,
          });
          return {
            surfaceId: `surface-${activity.profileId}`,
            conversationId: undefined,
            connectorBound: false,
            reused: false,
            connection: {
              descriptor: {} as never,
              context: {} as never,
              page: { url: () => activity.initialUrl || "https://gemini.google.com/app" } as never,
              browser: { close: async () => {} } as never,
            },
          };
        },
        heartbeatTurn: async () => {},
        endTurn: async ({ activity }) => {
          endCalls.push({ status: activity.status, retain: activity.retain ?? false });
        },
        closeTurn: async () => {},
      };

      const engine = new WebTurnEngine(
        definition,
        undefined,
        ops,
        undefined,
        undefined,
        coordinator,
      );

      const result = await engine.runEphemeralSurfaceTask(
        { headers: new Headers() },
        async ({ profileId, failoverAttempt }) => {
          taskAttempts.push({ profileId, failoverAttempt });
          if (profileId === "p3") {
            throw new Error("[Gemini Web Error] Limit reached. Resets at 14:36");
          }
          return { ok: true, profileId };
        },
        {
          initialUrl: ({ failoverAttempt }) =>
            failoverAttempt > 0
              ? "https://gemini.google.com/app"
              : "https://gemini.google.com/app/old-conv",
          conversationKeySource: ({ profileId }) => `img-thread:${profileId ?? "default"}`,
          retainOnCompleted: false,
          omitConnectorIdentity: true,
          failover: {
            modelId: "gemini/4-hydrogen",
            threadId: "img-thread",
            pinned: false,
          },
        },
      );

      expect(result).toEqual({ ok: true, profileId: "p2" });
      expect(taskAttempts).toEqual([
        { profileId: "p3", failoverAttempt: 0 },
        { profileId: "p2", failoverAttempt: 1 },
      ]);
      expect(startCalls).toEqual([
        { profileId: "p3", initialUrl: "https://gemini.google.com/app/old-conv" },
        { profileId: "p2", initialUrl: "https://gemini.google.com/app" },
      ]);
      expect(endCalls).toEqual([
        { status: "failed", retain: false },
        { status: "completed", retain: false },
      ]);
      expect(cooldownStore.isCoolingDown("gemini", "p3", "4-hydrogen")).toBe(true);

      // Khi pinned=true (sửa ảnh nối tiếp conversation cũ không đính kèm ảnh): không nhảy profile
      cooldownStore.clearProfileCooldowns("gemini", "p3");
      const pinnedAttempts: string[] = [];
      await expect(
        engine.runEphemeralSurfaceTask(
          { headers: new Headers() },
          async ({ profileId }) => {
            pinnedAttempts.push(profileId || "none");
            throw new Error("[Gemini Web Error] Limit reached. Resets at 14:36");
          },
          {
            initialUrl: "https://gemini.google.com/app/existing-conv",
            profileId: "p3",
            failover: {
              modelId: "gemini/4-hydrogen",
              threadId: "img-thread-pinned",
              pinned: true,
            },
          },
        ),
      ).rejects.toThrow(/Limit reached/);
      expect(pinnedAttempts).toEqual(["p3"]);
      expect(cooldownStore.isCoolingDown("gemini", "p3", "4-hydrogen")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebTurnEngine.runEphemeralSurfaceTask tự failover cho AI Studio TTS (SPEECH_TTS) và bỏ qua failover khi không truyền options.failover", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-ephemeral-tts-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const threadStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadStore,
        limitStore,
        () => ({
          activeProfileId: "default",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
        cycleStore,
      );

      const startCalls: Array<{ profileId?: string; conversationKey?: string }> = [];
      const endCalls: Array<{ status: string; retain: boolean }> = [];

      const definition: WebProviderDefinition = {
        id: "ai-studio",
        assistantName: "AI Studio",
        logPrefix: "aistudio-tts-test",
        conversation: {
          resolveConversationKey: () => "unused",
        },
        browser: {
          launcherProviderId: "ai-studio",
          connectorIdentity: "ai-studio",
          executeTurn: async () => ({ rawResponse: "" }),
        },
      };
      const ops: Partial<WebRuntimeLifecycleOps> = {
        resolveDescriptorPath: () => "/tmp/fake-descriptor.json",
        startTurn: async ({ activity }) => {
          startCalls.push({
            profileId: activity.profileId,
            conversationKey: activity.conversationKey,
          });
          return {
            surfaceId: `surface-${activity.profileId}`,
            conversationId: undefined,
            connectorBound: false,
            reused: false,
            connection: {
              descriptor: {} as never,
              context: {} as never,
              page: { url: () => "https://aistudio.google.com/generate-speech" } as never,
              browser: { close: async () => {} } as never,
            },
          };
        },
        heartbeatTurn: async () => {},
        endTurn: async ({ activity }) => {
          endCalls.push({ status: activity.status, retain: activity.retain ?? false });
        },
        closeTurn: async () => {},
      };

      const engine = new WebTurnEngine(
        definition,
        undefined,
        ops,
        undefined,
        undefined,
        coordinator,
      );

      const res = await engine.runEphemeralSurfaceTask(
        { headers: new Headers() },
        async ({ profileId }) => {
          if (profileId === "default") {
            throw new Error(
              "Quota exceeded: you have reached the daily limit of requests for this model (resets in 12 hours).",
            );
          }
          return { mimeType: "audio/wav", audioBase64: "AAAA", profileId };
        },
        {
          initialUrl: "https://aistudio.google.com/generate-speech?model=gemini-2.5-flash-preview-tts",
          conversationKeySource: ({ profileId }) =>
            `speech:${profileId ?? "default"}:gemini-2.5-flash-preview-tts`,
          retainOnCompleted: true,
          omitConnectorIdentity: true,
          failover: {
            modelId: "gemini-2.5-flash-preview-tts",
            threadId: "speech:gemini-2.5-flash-preview-tts",
            pinned: false,
          },
        },
      );

      expect(res.profileId).toBe("p2");
      expect(startCalls.map((c) => c.profileId)).toEqual(["default", "p2"]);
      expect(startCalls[0]!.conversationKey).not.toBe(startCalls[1]!.conversationKey);
      expect(endCalls).toEqual([
        { status: "failed", retain: false },
        { status: "completed", retain: true },
      ]);
      expect(cooldownStore.isCoolingDown("ai-studio", "default", "gemini-2.5-flash-preview-tts")).toBe(true);

      // Lượt kế tiếp không cần chờ fail lại trên default vì sticky + cooldown đã chuyển sang p2
      startCalls.length = 0;
      await engine.runEphemeralSurfaceTask(
        { headers: new Headers() },
        async ({ profileId }) => ({ mimeType: "audio/wav", audioBase64: "BBBB", profileId }),
        {
          initialUrl: "https://aistudio.google.com/generate-speech?model=gemini-2.5-flash-preview-tts",
          conversationKeySource: ({ profileId }) =>
            `speech:${profileId ?? "default"}:gemini-2.5-flash-preview-tts`,
          retainOnCompleted: true,
          omitConnectorIdentity: true,
          failover: {
            modelId: "gemini-2.5-flash-preview-tts",
            threadId: "speech:gemini-2.5-flash-preview-tts",
            pinned: false,
          },
        },
      );
      expect(startCalls.map((c) => c.profileId)).toEqual(["p2"]);

      // Tác vụ quản trị (discoverModels / checkUsageLimit) không truyền options.failover -> không nhảy profile
      const adminCalls: string[] = [];
      await expect(
        engine.runEphemeralSurfaceTask(
          { headers: new Headers() },
          async ({ profileId }) => {
            adminCalls.push(profileId || "none");
            throw new Error("Quota exceeded: you have reached the daily limit.");
          },
          {
            initialUrl: "https://aistudio.google.com/",
            profileId: "default",
            retainOnCompleted: false,
            omitConnectorIdentity: true,
          },
        ),
      ).rejects.toThrow(/Quota exceeded/);
      expect(adminCalls).toEqual(["default"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProfileFailoverSettingsStore hỗ trợ autoSwitchProfileOnAuthError, lọc theo autoSwitchProviders và tương thích ngược file cũ", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-failover-provider-cfg-"));
    try {
      const settingsPath = join(dir, "profile-failover-settings.json");
      const store = new ProfileFailoverSettingsStore(settingsPath);
      expect(store.read()).toEqual({
        version: 1,
        autoSwitchProfileOnQuotaLimit: false,
        autoSwitchProfileOnAuthError: false,
        autoSwitchProviders: [...FAILOVER_CONFIGURABLE_PROVIDERS],
        loadBalanceProfiles: false,
        loadBalanceProviders: [...FAILOVER_CONFIGURABLE_PROVIDERS],
        updatedAt: null,
      });

      // Giả lập file cũ chỉ có autoSwitchProfileOnQuotaLimit: true (thiếu autoSwitchProviders)
      const { writeFileSync } = require("node:fs");
      writeFileSync(
        settingsPath,
        JSON.stringify({ version: 1, autoSwitchProfileOnQuotaLimit: true }),
      );
      store.clearCache();
      expect(store.isAutoSwitchEnabled("ai-studio")).toBe(true);
      expect(store.isAutoSwitchEnabled("gemini")).toBe(true);
      expect(store.isAuthFailoverEnabled("ai-studio")).toBe(false);

      // Bật auth failover và chỉ chọn ai-studio + gemini (bỏ chatgpt)
      store.save({
        autoSwitchProfileOnAuthError: true,
        autoSwitchProviders: ["ai-studio", "gemini"],
      });
      expect(store.isAutoSwitchEnabled("ai-studio")).toBe(true);
      expect(store.isAuthFailoverEnabled("ai-studio")).toBe(true);
      expect(store.isAuthFailoverEnabled("gemini")).toBe(true);
      expect(store.isAuthFailoverEnabled("chatgpt")).toBe(false);
      expect(store.isAutoSwitchEnabled("chatgpt")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProfileFailoverCoordinator.handleAuthFailure ghi signed_out (không cooldown 6h), né signed_out khi resolveInitialProfile và tự xóa khi re-login", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-auth-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({
        autoSwitchProfileOnQuotaLimit: true,
        autoSwitchProfileOnAuthError: true,
        autoSwitchProviders: ["ai-studio", "gemini"],
      });
      const cooldownStore = new ProfileCooldownStore(
        join(dir, "profile-cooldowns.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));

      let descriptorCreatedAt = "2026-12-08T10:00:00.000Z";
      let defaultAuthenticated = true;
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        () => ({
          activeProfileId: "default",
          descriptorCreatedAt,
          profiles: [
            { id: "default", name: "Default", authenticated: defaultAuthenticated },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
      );

      // 1. Pinned bởi caller -> vẫn ghi signed_out nhưng KHÔNG failover
      const pinnedRes = coordinator.handleAuthFailure({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
        profileId: "default",
        errorMessage: "Phiên đăng nhập Google AI Studio đã hết hạn",
        pinnedByCaller: true,
        attemptedProfileIds: new Set(["default"]),
        hasEmittedOutput: false,
        nowMs: Date.parse("2026-12-08T10:05:00.000Z"),
      });
      expect(pinnedRes.shouldFailover).toBe(false);
      expect(
        cooldownStore.isCoolingDown(
          "ai-studio",
          "default",
          "gemini-2.5-pro-preview-tts",
        ),
      ).toBe(false);
      expect(
        limitStore.readFile().entries["ai-studio::default"]?.status,
      ).toBe("signed_out");

      // 2. Unpinned trên provider được chọn -> tự chuyển sang p2
      const unpinnedRes = coordinator.handleAuthFailure({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
        profileId: "default",
        threadId: "speech-thread-1",
        errorMessage: "Phiên đăng nhập Google AI Studio đã hết hạn",
        pinnedByCaller: false,
        attemptedProfileIds: new Set(["default"]),
        hasEmittedOutput: false,
        nowMs: Date.parse("2026-12-08T10:05:00.000Z"),
      });
      expect(unpinnedRes).toEqual({
        shouldFailover: true,
        failedProfileId: "default",
        nextProfileId: "p2",
      });

      // 3. Provider bị bỏ chọn khỏi autoSwitchProviders (chatgpt) -> không failover
      const excludedProviderRes = coordinator.handleAuthFailure({
        providerId: "chatgpt",
        modelId: "chatgpt/gpt-5",
        profileId: "default",
        errorMessage: "ChatGPT session expired",
        pinnedByCaller: false,
        attemptedProfileIds: new Set(["default"]),
        hasEmittedOutput: false,
        nowMs: Date.parse("2026-12-08T10:05:00.000Z"),
      });
      expect(excludedProviderRes.shouldFailover).toBe(false);

      // 4. Khi Launcher chưa cập nhật descriptor mới hơn checkedAt -> resolveInitialProfile vẫn né default
      const resolvedBeforeRelogin = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
      });
      expect(resolvedBeforeRelogin.profileId).toBe("p2");

      // 5. Khi user Sign in with Chrome lại -> descriptorCreatedAt mới hơn checkedAt + authenticated=true -> tự xóa signed_out
      defaultAuthenticated = true;
      descriptorCreatedAt = "2026-12-08T10:10:00.000Z";
      const resolvedAfterRelogin = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
      });
      expect(resolvedAfterRelogin.profileId).toBe("default");
      expect(
        limitStore.readFile().entries["ai-studio::default"],
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WebTurnEngine (runTurn, runRawTurn, Speech TTS) tự failover khi gặp 401 authentication_error và gửi authenticationRequired=true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-engine-auth-failover-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({
        autoSwitchProfileOnQuotaLimit: false,
        autoSwitchProfileOnAuthError: true,
        autoSwitchProviders: ["ai-studio"],
      });
      const cooldownStore = new ProfileCooldownStore(
        join(dir, "profile-cooldowns.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));

      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        () => ({
          activeProfileId: "default",
          descriptorCreatedAt: "2026-12-08T10:00:00.000Z",
          profiles: [
            { id: "default", name: "Default", authenticated: true },
            { id: "p2", name: "Account 2", authenticated: true },
          ],
        }),
      );

      const startCalls: Array<{ profileId?: string }> = [];
      const endCalls: Array<{
        status: string;
        retain: boolean;
        authenticationRequired?: boolean;
      }> = [];
      let currentProfile = "default";

      const ops: Partial<WebRuntimeLifecycleOps> = {
        resolveDescriptorPath: () => "/tmp/fake-launcher.json",
        startTurn: async ({ activity }) => {
          currentProfile = activity.profileId ?? "default";
          startCalls.push({ profileId: activity.profileId });
          return {
            surfaceId: `s_${startCalls.length}`,
            conversationId: undefined,
            reused: false,
            connectorBound: false,
            connection: { page: {} as any } as any,
          };
        },
        endTurn: async ({ activity }) => {
          endCalls.push({
            status: activity.status,
            retain: Boolean(activity.retain),
            ...(activity.authenticationRequired !== undefined
              ? { authenticationRequired: activity.authenticationRequired }
              : {}),
          });
        },
        heartbeatTurn: async () => {},
        closeTurn: async () => {},
      };

      const definition: WebProviderDefinition = {
        id: "ai-studio",
        assistantName: "Gemini",
        logPrefix: "ai-studio-adapter",
        policies: {
          emitErrorEventOnFailure: true,
          rethrowError: false,
        },
        conversation: {
          resolveConversationKey: () => "conv-auth-failover",
        },
        browser: {
          launcherProviderId: "ai-studio",
          executeTurn: async () => {
            if (currentProfile === "default") {
              throw new AiStudioAuthRequiredError();
            }
            return {
              rawResponse:
                "````markdown\n<webResponse>\nXin chào từ p2\n</webResponse>\n````",
              conversationId: "conv-p2-1",
            };
          },
        },
      };

      const engine = new WebTurnEngine(
        definition,
        undefined,
        ops,
        undefined,
        undefined,
        coordinator,
      );

      // 1. runTurn
      const events: AdapterEvent[] = [];
      await engine.runTurn(
        {
          modelId: "ai-studio/gemini-4-hydrogen",
          stream: true,
          options: {},
          context: {
            messages: [
              {
                role: "user",
                content: [{ type: "text", text: "Hello" }],
                timestamp: Date.now(),
              },
            ],
            tools: [],
          },
        },
        { headers: new Headers() },
        (ev) => events.push(ev),
      );
      expect(startCalls.map((c) => c.profileId)).toEqual(["default", "p2"]);
      expect(endCalls).toEqual([
        { status: "failed", retain: false, authenticationRequired: true },
        { status: "completed", retain: true },
      ]);
      expect(events.some((ev) => ev.type === "done")).toBe(true);
      expect(events.some((ev) => ev.type === "error")).toBe(false);

      // 2. Xóa signed_out để kiểm tra runEphemeralSurfaceTask (Speech TTS)
      limitStore.clearSignedOutRecord("ai-studio", "default");
      startCalls.length = 0;
      endCalls.length = 0;

      const speechRes = await engine.runEphemeralSurfaceTask(
        { headers: new Headers() },
        async ({ profileId }) => {
          if (profileId === "default") {
            throw new AiStudioAuthRequiredError();
          }
          return { mimeType: "audio/wav", audioBase64: "T0s=", profileId };
        },
        {
          initialUrl: "https://aistudio.google.com/generate-speech",
          conversationKeySource: ({ profileId }) =>
            `speech:${profileId ?? "default"}:tts`,
          retainOnCompleted: true,
          omitConnectorIdentity: true,
          failover: {
            modelId: "gemini-2.5-pro-preview-tts",
            threadId: "speech:tts-auth",
            pinned: false,
          },
        },
      );
      expect(speechRes.profileId).toBe("p2");
      expect(startCalls.map((c) => c.profileId)).toEqual(["default", "p2"]);
      expect(endCalls).toEqual([
        { status: "failed", retain: false, authenticationRequired: true },
        { status: "completed", retain: true },
      ]);

      // 3. Xóa signed_out để kiểm tra runRawTurn (/v2/responses)
      limitStore.clearSignedOutRecord("ai-studio", "default");
      startCalls.length = 0;
      endCalls.length = 0;

      const rawRes = await engine.runRawTurn(
        {
          modelId: "ai-studio/gemini-4-hydrogen",
          prompt: "Raw test",
        },
        { headers: new Headers() },
      );
      expect(rawRes.outputText).toContain("Xin chào từ p2");
      expect(startCalls.map((c) => c.profileId)).toEqual(["default", "p2"]);
      expect(endCalls).toEqual([
        { status: "failed", retain: false, authenticationRequired: true },
        { status: "completed", retain: true },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recordTurnSuccess với tokensUsed: 0 vẫn tăng turnsUsed cho tác vụ TTS/Image", () => {
    const dir = mkdtempSync(join(tmpdir(), "failover-zero-tokens-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      const cooldownStore = new ProfileCooldownStore(
        join(dir, "profile-cooldowns.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(
        join(dir, "profile-quota-cycles.json"),
      );
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        () => null,
        cycleStore,
      );

      coordinator.recordTurnSuccess({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
        profileId: "p5",
        tokensUsed: 0,
        nowMs: 1_796_790_000_000,
      });
      coordinator.recordTurnSuccess({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
        profileId: "p5",
        tokensUsed: 0,
        nowMs: 1_796_790_010_000,
      });

      const summaries = cycleStore.listUsageForProfile(
        "ai-studio",
        "p5",
        1_796_790_020_000,
      );
      expect(summaries).toEqual([
        {
          providerId: "ai-studio",
          profileId: "p5",
          modelSlug: "gemini-2.5-pro-preview-tts",
          tokensUsed: 0,
          turnsUsed: 2,
          cycleStartedAt: new Date(1_796_790_000_000).toISOString(),
          lastResetAt: null,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProfileFailoverSettingsStore hỗ trợ loadBalanceProfiles và bật/tắt theo từng provider", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-load-balance-cfg-"));
    try {
      const settingsPath = join(dir, "profile-failover-settings.json");
      const store = new ProfileFailoverSettingsStore(settingsPath);
      expect(store.isLoadBalanceEnabled("ai-studio")).toBe(false);
      expect(store.isLoadBalanceEnabled("gemini")).toBe(false);

      store.save({
        loadBalanceProfiles: true,
        loadBalanceProviders: ["ai-studio"],
      });
      expect(store.isLoadBalanceEnabled("ai-studio")).toBe(true);
      expect(store.isLoadBalanceEnabled("gemini")).toBe(false);
      expect(store.isLoadBalanceEnabled("chatgpt")).toBe(false);

      store.save({ loadBalanceProviders: [] });
      expect(store.isLoadBalanceEnabled("ai-studio")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Load Balance cho TTS (tokensUsed === 0) chia tải theo turnsUsed, inFlight và né acc lỗi", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-load-balance-tts-"));
    try {
      const nowMs = 1_796_800_000_000;
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({
        loadBalanceProfiles: true,
        loadBalanceProviders: ["ai-studio"],
      });
      const cooldownStore = new ProfileCooldownStore(
        join(dir, "profile-cooldowns.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(
        join(dir, "profile-quota-cycles.json"),
      );

      // p5 đã gánh 20 turns TTS, p2 mới 1 turn, p3 & p4 = 0 turns, p7 signed_out, p8 cooldown
      for (let i = 0; i < 20; i += 1) {
        cycleStore.recordTurnUsage({
          providerId: "ai-studio",
          profileId: "p5",
          modelSlug: "gemini-2.5-pro-preview-tts",
          tokensUsed: 0,
          nowMs,
        });
      }
      cycleStore.recordTurnUsage({
        providerId: "ai-studio",
        profileId: "p2",
        modelSlug: "gemini-2.5-pro-preview-tts",
        tokensUsed: 0,
        nowMs,
      });
      cooldownStore.markExhausted({
        providerId: "ai-studio",
        profileId: "p8",
        modelSlug: "gemini-2.5-pro-preview-tts",
        message: "Quota limit reached",
        nowMs,
      });
      limitStore.saveFailure({
        providerId: "ai-studio",
        profileId: "p7",
        status: "signed_out",
        message: "Sign in required",
        checkedAt: new Date(nowMs).toISOString(),
      });

      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        () => ({
          activeProfileId: "p5",
          descriptorCreatedAt: new Date(nowMs - 10_000).toISOString(),
          profiles: [
            { id: "p5", name: "p5", authenticated: true },
            { id: "p2", name: "p2", authenticated: true },
            { id: "p3", name: "p3", authenticated: true },
            { id: "p4", name: "p4", authenticated: true },
            { id: "p7", name: "p7", authenticated: false },
            { id: "p8", name: "p8", authenticated: true },
          ],
        }),
        cycleStore,
      );

      // 3 lượt song song đồng thời trước khi lượt nào xong -> phải tách ra 3 profile ít tải nhất (p3, p4, p2)
      const first = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
        threadId: "speech:gemini-2.5-pro-preview-tts",
        allowLoadBalance: true,
        ignoreStickyForLoadBalance: true,
        nowMs,
      });
      const releaseFirst = coordinator.acquireInFlight(
        "ai-studio",
        first.profileId,
        "gemini-2.5-pro-preview-tts",
      );

      const second = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
        threadId: "speech:gemini-2.5-pro-preview-tts",
        allowLoadBalance: true,
        ignoreStickyForLoadBalance: true,
        nowMs,
      });
      const releaseSecond = coordinator.acquireInFlight(
        "ai-studio",
        second.profileId,
        "gemini-2.5-pro-preview-tts",
      );

      const third = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-2.5-pro-preview-tts",
        threadId: "speech:gemini-2.5-pro-preview-tts",
        allowLoadBalance: true,
        ignoreStickyForLoadBalance: true,
        nowMs,
      });
      const releaseThird = coordinator.acquireInFlight(
        "ai-studio",
        third.profileId,
        "gemini-2.5-pro-preview-tts",
      );

      expect([first.profileId, second.profileId, third.profileId]).toEqual([
        "p3",
        "p4",
        "p2",
      ]);
      expect(first.loadBalanced).toBe(true);
      expect(
        coordinator.getInFlightCount("ai-studio", "p3", "gemini-2.5-pro-preview-tts"),
      ).toBe(1);

      // Release idempotent
      releaseFirst();
      releaseFirst();
      expect(
        coordinator.getInFlightCount("ai-studio", "p3", "gemini-2.5-pro-preview-tts"),
      ).toBe(0);
      releaseSecond();
      releaseThird();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Load Balance bảo toàn ngữ cảnh cho thread sticky, explicitProfileId và khi provider tắt option", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-load-balance-safety-"));
    try {
      const nowMs = 1_796_800_000_000;
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({
        loadBalanceProfiles: true,
        loadBalanceProviders: ["ai-studio"],
      });
      const cooldownStore = new ProfileCooldownStore(
        join(dir, "profile-cooldowns.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(
        join(dir, "profile-quota-cycles.json"),
      );

      // p5 đã dùng 10 turns, p3 dùng 0 turns
      for (let i = 0; i < 10; i += 1) {
        cycleStore.recordTurnUsage({
          providerId: "ai-studio",
          profileId: "p5",
          modelSlug: "gemini-4-hydrogen",
          tokensUsed: 1000,
          nowMs,
        });
      }
      threadProfileStore.bind("conv-existing", "ai-studio", "p5", "gemini-4-hydrogen");

      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        (providerId) => ({
          activeProfileId: providerId === "gemini" ? "g1" : "p5",
          profiles:
            providerId === "gemini"
              ? [
                  { id: "g1", name: "g1", authenticated: true },
                  { id: "g2", name: "g2", authenticated: true },
                ]
              : [
                  { id: "p5", name: "p5", authenticated: true },
                  { id: "p3", name: "p3", authenticated: true },
                ],
        }),
        cycleStore,
      );

      // 1. Phiên nối tiếp đã có sticky (conv-existing -> p5) không bị nhảy sang p3
      const stickyRes = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-4-hydrogen",
        threadId: "conv-existing",
        allowLoadBalance: true,
        nowMs,
      });
      expect(stickyRes.profileId).toBe("p5");
      expect(stickyRes.loadBalanced).toBeFalsy();

      // 2. Request có explicitProfileId luôn giữ nguyên
      const pinnedRes = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-4-hydrogen",
        explicitProfileId: "p5",
        allowLoadBalance: true,
        nowMs,
      });
      expect(pinnedRes.profileId).toBe("p5");
      expect(pinnedRes.pinnedByCaller).toBe(true);

      // 3. Phiên mới tinh (conv-new) được load balance sang p3 và bind sticky vào p3
      const newConvRes = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-4-hydrogen",
        threadId: "conv-new",
        allowLoadBalance: true,
        nowMs,
      });
      expect(newConvRes.profileId).toBe("p3");
      expect(newConvRes.loadBalanced).toBe(true);

      // Lượt thứ 2 của conv-new giữ nguyên p3 dù p3 có nhiều turns hơn
      cycleStore.recordTurnUsage({
        providerId: "ai-studio",
        profileId: "p3",
        modelSlug: "gemini-4-hydrogen",
        tokensUsed: 50_000,
        nowMs,
      });
      const convNewTurn2 = coordinator.resolveInitialProfile({
        providerId: "ai-studio",
        modelId: "gemini-4-hydrogen",
        threadId: "conv-new",
        allowLoadBalance: true,
        nowMs,
      });
      expect(convNewTurn2.profileId).toBe("p3");

      // 4. Provider bị tắt trong loadBalanceProviders (gemini) -> giữ nguyên activeProfileId ("g1")
      const geminiRes = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini-2.5-flash",
        allowLoadBalance: true,
        nowMs,
      });
      expect(geminiRes.profileId).toBe("g1");
      expect(geminiRes.loadBalanced).toBeFalsy();

      // 5. peekNextPrewarmProfile dự đoán profile kế tiếp khi bật load balance mà không đổi trạng thái round-robin
      // Khi p3 vượt qua 10 turns của p5, lượt tiếp theo sẽ xoay sang p5
      for (let i = 0; i < 10; i += 1) {
        cycleStore.recordTurnUsage({
          providerId: "ai-studio",
          profileId: "p3",
          modelSlug: "gemini-4-hydrogen",
          tokensUsed: 1000,
          nowMs,
        });
      }
      const nextPrewarmForP3 = coordinator.peekNextPrewarmProfile({
        providerId: "ai-studio",
        modelId: "gemini-4-hydrogen",
        currentProfileId: "p3",
        nowMs,
      });
      expect(nextPrewarmForP3).toBe("p5");
      const nextPrewarmAgain = coordinator.peekNextPrewarmProfile({
        providerId: "ai-studio",
        modelId: "gemini-4-hydrogen",
        currentProfileId: "p3",
        nowMs,
      });
      expect(nextPrewarmAgain).toBe("p5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadBalanceProfiles: ảnh đầu của thread chọn profile ít tải nhất và giữ sticky cho các ảnh sau cùng thread", () => {
    const dir = mkdtempSync(join(tmpdir(), "failover-image-lb-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({
        loadBalanceProfiles: true,
        loadBalanceProviders: ["gemini"],
      });
      const cycleStore = new ProfileQuotaCycleStore(
        join(dir, "profile-quota-cycles.json"),
      );
      const nowMs = Date.now();
      for (let i = 0; i < 5; i += 1) {
        cycleStore.recordTurnUsage({
          providerId: "gemini",
          profileId: "p3",
          modelSlug: "4-hydrogen",
          tokensUsed: 1000,
          nowMs,
        });
      }
      cycleStore.recordTurnUsage({
        providerId: "gemini",
        profileId: "p4",
        modelSlug: "4-hydrogen",
        tokensUsed: 1000,
        nowMs,
      });

      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        new ProfileCooldownStore(join(dir, "profile-cooldowns.json")),
        new ThreadProfileBindingStore({
          filePath: join(dir, "thread-profile-bindings.json"),
        }),
        new LimitStore(join(dir, "provider-limits.json")),
        () => ({
          activeProfileId: "p3",
          profiles: [
            { id: "p3", name: "p3", authenticated: true },
            { id: "p4", name: "p4", authenticated: true },
            { id: "p5", name: "p5", authenticated: true },
          ],
        }),
        cycleStore,
      );

      // Thread 1 - Ảnh 1: p5 ít lượt nhất (0 turns) -> chọn p5 và bind sticky
      const img1 = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        threadId: "image:taoanh-1",
        allowLoadBalance: true,
        nowMs,
      });
      expect(img1.profileId).toBe("p5");
      expect(img1.loadBalanced).toBe(true);
      coordinator.recordTurnSuccess({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        profileId: "p5",
        threadId: "image:taoanh-1",
        tokensUsed: 0,
        nowMs,
      });

      // Thread 1 - Ảnh 2 (kể cả khi allowLoadBalance=true như IMAGE_EDIT): giữ nguyên p5
      const img2 = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        threadId: "image:taoanh-1",
        allowLoadBalance: true,
        nowMs,
      });
      expect(img2.profileId).toBe("p5");
      expect(img2.loadBalanced).toBeFalsy();
      coordinator.recordTurnSuccess({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        profileId: "p5",
        threadId: "image:taoanh-1",
        tokensUsed: 0,
        nowMs,
      });

      // Thread 2 - Ảnh 1: p5 đã có 2 turns > p4 (1 turn) -> xoay sang p4
      const thread2Img1 = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/4-hydrogen",
        threadId: "image:taoanh-2",
        allowLoadBalance: true,
        nowMs,
      });
      expect(thread2Img1.profileId).toBe("p4");
      expect(thread2Img1.loadBalanced).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recordTurnSuccess tự xóa cooldown cũ và passive exhausted của model vừa thành công", () => {
    const dir = mkdtempSync(join(tmpdir(), "failover-clear-cooldown-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      const cooldownStore = new ProfileCooldownStore(
        join(dir, "profile-cooldowns.json"),
      );
      const threadProfileStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(
        join(dir, "profile-quota-cycles.json"),
      );
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadProfileStore,
        limitStore,
        () => ({
          providerId: "claude",
          activeProfileId: "default",
          profiles: [
            {
              id: "default",
              name: "huytvdev26",
              authenticated: true,
            },
          ],
        }),
        cycleStore,
      );

      const exhaustedAtMs = Date.UTC(2026, 11, 18, 8, 24, 0);
      coordinator.handleQuotaFailure({
        providerId: "claude",
        modelId: "claude/sonnet-5.5",
        profileId: "default",
        errorMessage: "[Claude Web Error] You are out of free messages until 4:00 PM",
        pinnedByCaller: false,
        attemptedProfileIds: new Set<string>(),
        hasEmittedOutput: false,
        nowMs: exhaustedAtMs,
      });
      expect(
        cooldownStore.isCoolingDown("claude", "default", "sonnet-5.5", exhaustedAtMs + 60_000),
      ).toBe(true);
      expect(limitStore.readFile().entries["claude::default"]?.status).toBe(
        "exhausted",
      );

      // Khi profile chạy thành công trở lại trước lúc cooldown hết hạn -> tự gỡ cooldown & banner exhausted
      coordinator.recordTurnSuccess({
        providerId: "claude",
        modelId: "claude/sonnet-5.5",
        profileId: "default",
        tokensUsed: 120,
        nowMs: exhaustedAtMs + 120_000,
      });
      expect(
        cooldownStore.isCoolingDown("claude", "default", "sonnet-5.5", exhaustedAtMs + 120_000),
      ).toBe(false);
      expect(limitStore.readFile().entries["claude::default"]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProfileFailoverCoordinator lọc bỏ profile đã quét nhưng không có model (unsupported), giữ unknown chưa quét", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-model-support-filter-"));
    try {
      const settingsStore = new ProfileFailoverSettingsStore(
        join(dir, "profile-failover-settings.json"),
      );
      settingsStore.save({ autoSwitchProfileOnQuotaLimit: true });
      const cooldownStore = new ProfileCooldownStore(join(dir, "profile-cooldowns.json"));
      const threadStore = new ThreadProfileBindingStore({
        filePath: join(dir, "thread-profile-bindings.json"),
        debounceMs: 0,
      });
      const limitStore = new LimitStore(join(dir, "provider-limits.json"));
      const cycleStore = new ProfileQuotaCycleStore(join(dir, "profile-quota-cycles.json"));
      const supportMap: Record<string, "supported" | "unsupported" | "unknown"> = {
        free: "unsupported",
        pro: "supported",
        unscanned: "unknown",
      };
      const coordinator = new ProfileFailoverCoordinator(
        settingsStore,
        cooldownStore,
        threadStore,
        limitStore,
        () => ({
          activeProfileId: "free",
          profiles: [
            { id: "free", name: "Free", authenticated: true },
            { id: "pro", name: "Pro", authenticated: true },
            { id: "unscanned", name: "Unscanned", authenticated: true },
          ],
        }),
        cycleStore,
        (_providerId, _modelId, profileId) => supportMap[profileId] ?? "unknown",
      );

      const resolved = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/neon",
        threadId: "thread-neon-1",
      });
      expect(resolved.eligibleProfileIds).toEqual(["pro", "unscanned"]);
      expect(resolved.profileId).toBe("pro");

      // Nếu tất cả profile đều unsupported -> fallback giữ danh sách gốc để worker báo lỗi rõ ràng
      supportMap.pro = "unsupported";
      supportMap.unscanned = "unsupported";
      const fallback = coordinator.resolveInitialProfile({
        providerId: "gemini",
        modelId: "gemini/neon",
        threadId: "thread-neon-2",
      });
      expect(fallback.eligibleProfileIds).toEqual(["free", "pro", "unscanned"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
