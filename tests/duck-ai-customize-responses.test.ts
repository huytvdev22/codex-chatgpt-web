import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  buildDuckAiCustomizationSyncPlan,
  DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS,
  DUCK_AI_BASE_INSTRUCTIONS_BACKUP_KEY,
  DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS,
  DUCK_AI_CUSTOMIZATION_ACTIVE_KEY,
  DUCK_AI_CUSTOMIZATION_STORAGE_KEY,
  DuckAiCustomizeResponsesHelper,
} from "../src/adapters/duck-ai/customize-responses-helper";

function createFakeDuckAiPage(initialStorage: Record<string, string> = {}) {
  const storage = new Map<string, string>(Object.entries(initialStorage));
  const dispatchedEvents: Array<{ key: string | null; newValue: string | null }> = [];
  let reloadCount = 0;

  const fakeWindow = {
    location: { href: "https://duck.ai/" },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    dispatchEvent: (evt: { key?: string | null; newValue?: string | null }) => {
      dispatchedEvents.push({
        key: evt?.key ?? null,
        newValue: evt?.newValue ?? null,
      });
      return true;
    },
  };

  const page = {
    async evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T> {
      const prevWindow = (globalThis as Record<string, unknown>).window;
      const prevStorageEvent = (globalThis as Record<string, unknown>).StorageEvent;
      (globalThis as Record<string, unknown>).window = fakeWindow;
      (globalThis as Record<string, unknown>).StorageEvent = class FakeStorageEvent {
        key: string | null;
        newValue: string | null;
        oldValue: string | null;
        constructor(_type: string, init: { key?: string | null; newValue?: string | null; oldValue?: string | null }) {
          this.key = init.key ?? null;
          this.newValue = init.newValue ?? null;
          this.oldValue = init.oldValue ?? null;
        }
      };
      try {
        return fn(arg);
      } finally {
        (globalThis as Record<string, unknown>).window = prevWindow;
        (globalThis as Record<string, unknown>).StorageEvent = prevStorageEvent;
      }
    },
    async reload() {
      reloadCount += 1;
    },
  } as unknown as Page;

  return {
    page,
    storage,
    dispatchedEvents,
    getReloadCount: () => reloadCount,
  };
}

describe("DuckAiCustomizeResponsesHelper", () => {
  test("cài preset Codex cho profile Duck.ai mới và idempotent ở các lượt tiếp theo", async () => {
    const { page, storage, dispatchedEvents, getReloadCount } = createFakeDuckAiPage();
    const helper = new DuckAiCustomizeResponsesHelper();

    const first = await helper.ensureForTurnMode(page, "codex");
    expect(first).toEqual({ mode: "codex", changed: true, reloaded: true });
    expect(getReloadCount()).toBe(1);
    expect(dispatchedEvents).toHaveLength(1);
    expect(dispatchedEvents[0]?.key).toBe(DUCK_AI_CUSTOMIZATION_STORAGE_KEY);

    const parsed = JSON.parse(storage.get(DUCK_AI_CUSTOMIZATION_STORAGE_KEY) || "{}");
    expect(parsed.version).toBe("1");
    expect(parsed.data.shouldSeekClarity).toBe(false);
    expect(parsed.data.additionalInstructions).toBe(DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS);

    // Lượt 2 cùng mode codex -> không ghi lại localStorage, không bắn StorageEvent, không reload thêm
    const second = await helper.ensureForTurnMode(page, "codex");
    expect(second).toEqual({ mode: "codex", changed: false, reloaded: false });
    expect(getReloadCount()).toBe(1);
    expect(dispatchedEvents).toHaveLength(1);
  });

  test("chuyển mode codex -> assistant -> raw (/v2/responses) -> structured_json không xung đột và không làm mất ghi chú cá nhân", async () => {
    const initialUserRecord = JSON.stringify({
      version: "1",
      data: {
        userName: "Huy",
        tone: "concise",
        shouldSeekClarity: false,
        additionalInstructions: "Ưu tiên ví dụ Java 21.",
      },
    });

    const { page, storage, dispatchedEvents } = createFakeDuckAiPage({
      [DUCK_AI_CUSTOMIZATION_STORAGE_KEY]: initialUserRecord,
      [DUCK_AI_CUSTOMIZATION_ACTIVE_KEY]: "true",
    });
    const helper = new DuckAiCustomizeResponsesHelper();

    // 1. Codex mode: giữ nguyên userName/tone/ghi chú riêng + nối preset Codex
    await helper.ensureForTurnMode(page, "codex");
    const codexRec = JSON.parse(storage.get(DUCK_AI_CUSTOMIZATION_STORAGE_KEY) || "{}");
    expect(codexRec.data.userName).toBe("Huy");
    expect(codexRec.data.tone).toBe("concise");
    expect(codexRec.data.additionalInstructions).toContain("Ưu tiên ví dụ Java 21.");
    expect(codexRec.data.additionalInstructions).toContain(DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS);
    expect(storage.get(DUCK_AI_BASE_INSTRUCTIONS_BACKUP_KEY)).toBe("Ưu tiên ví dụ Java 21.");

    // 2. Assistant mode: chuyển sang preset Markdown tự nhiên cho Final Answer + <webResponse> chỉ khi gọi tool
    await helper.ensureForTurnMode(page, "assistant");
    const assistantRec = JSON.parse(storage.get(DUCK_AI_CUSTOMIZATION_STORAGE_KEY) || "{}");
    expect(assistantRec.data.additionalInstructions).toContain("Ưu tiên ví dụ Java 21.");
    expect(assistantRec.data.additionalInstructions).toContain(DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS);
    expect(assistantRec.data.additionalInstructions).not.toContain(DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS);

    // 3. Raw mode (/v2/responses): gỡ hoàn toàn preset bridge, chỉ còn đúng ghi chú cá nhân
    await helper.ensureForTurnMode(page, "raw");
    const rawRec = JSON.parse(storage.get(DUCK_AI_CUSTOMIZATION_STORAGE_KEY) || "{}");
    expect(rawRec.data.additionalInstructions).toBe("Ưu tiên ví dụ Java 21.");
    expect(rawRec.data.additionalInstructions).not.toContain("<webResponse>");

    // 4. Structured JSON mode: vẫn giữ sạch không dính <webResponse>
    const structuredRes = await helper.ensureForTurnMode(page, "structured_json");
    expect(structuredRes.changed).toBe(false);
    expect(dispatchedEvents).toHaveLength(3);
  });

  test("raw mode xóa sạch additionalInstructions nếu trước đó chỉ có preset bridge", () => {
    const codexRaw = JSON.stringify({
      version: "1",
      data: {
        shouldSeekClarity: false,
        additionalInstructions: DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS,
      },
    });
    const plan = buildDuckAiCustomizationSyncPlan({
      mode: "raw",
      currentCustomizationRaw: codexRaw,
      currentActiveRaw: "true",
    });
    expect(plan.changed).toBe(true);
    expect(plan.needsReload).toBe(true);
    const next = JSON.parse(plan.nextCustomizationRaw);
    expect(next.data.additionalInstructions).toBeUndefined();
  });

  test("bật lại duckaiCustomizationActive và reload đúng 1 lần nếu người dùng từng tắt toggle Customize Responses", async () => {
    const { page, storage, getReloadCount } = createFakeDuckAiPage({
      [DUCK_AI_CUSTOMIZATION_ACTIVE_KEY]: "false",
    });
    const helper = new DuckAiCustomizeResponsesHelper();

    const res = await helper.ensureForTurnMode(page, "codex");
    expect(res).toEqual({ mode: "codex", changed: true, reloaded: true });
    expect(storage.get(DUCK_AI_CUSTOMIZATION_ACTIVE_KEY)).toBe("true");
    expect(getReloadCount()).toBe(1);

    // Gọi lại lần 2 không reload nữa
    const second = await helper.ensureForTurnMode(page, "codex");
    expect(second).toEqual({ mode: "codex", changed: false, reloaded: false });
    expect(getReloadCount()).toBe(1);
  });

  test("tôn trọng biến môi trường CODEX_WEB_GPT_DUCK_AI_AUTO_CUSTOMIZE=0", async () => {
    const prev = process.env.CODEX_WEB_GPT_DUCK_AI_AUTO_CUSTOMIZE;
    process.env.CODEX_WEB_GPT_DUCK_AI_AUTO_CUSTOMIZE = "0";
    try {
      const { page, storage } = createFakeDuckAiPage();
      const helper = new DuckAiCustomizeResponsesHelper();
      const res = await helper.ensureForTurnMode(page, "codex");
      expect(res).toEqual({ mode: "codex", changed: false, reloaded: false, skipped: true });
      expect(storage.size).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.CODEX_WEB_GPT_DUCK_AI_AUTO_CUSTOMIZE;
      else process.env.CODEX_WEB_GPT_DUCK_AI_AUTO_CUSTOMIZE = prev;
    }
  });

  test("giữ preset và tổng additionalInstructions luôn <= 500 ký tự kể cả khi user có ghi chú dài", () => {
    expect(DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS.length).toBeLessThanOrEqual(350);
    expect(DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS.length).toBeLessThanOrEqual(350);

    const longUserNote = "A".repeat(400);
    const plan = buildDuckAiCustomizationSyncPlan({
      mode: "codex",
      currentCustomizationRaw: JSON.stringify({
        version: "1",
        data: { additionalInstructions: longUserNote },
      }),
      currentActiveRaw: "true",
    });

    const next = JSON.parse(plan.nextCustomizationRaw);
    expect(next.data.additionalInstructions.length).toBeLessThanOrEqual(500);
    expect(next.data.additionalInstructions).toContain(DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS);
    expect(plan.nextBaseBackupRaw).toBe(longUserNote);

    const restoredRawPlan = buildDuckAiCustomizationSyncPlan({
      mode: "raw",
      currentCustomizationRaw: plan.nextCustomizationRaw,
      currentActiveRaw: "true",
      currentBaseBackupRaw: plan.nextBaseBackupRaw,
    });
    const restored = JSON.parse(restoredRawPlan.nextCustomizationRaw);
    expect(restored.data.additionalInstructions).toBe(longUserNote);
  });
});
