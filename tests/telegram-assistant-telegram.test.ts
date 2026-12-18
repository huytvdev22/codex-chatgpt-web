import { describe, expect, test } from "bun:test";
import {
  buildLimitsReplyMarkup,
  formatLimitsDashboard,
  parseLimitsFilter,
} from "../src/telegram-assistant/telegram/limits-formatter";
import { TelegramApiClient } from "../src/telegram-assistant/telegram/telegram-api-client";
import {
  buildCommandActivityDescriptor,
  formatDurationShort,
  sanitizeActivityText,
} from "../src/telegram-assistant/codex/turn-activity";
import {
  buildTurnReplyMarkup,
  formatLiveProgressHtml,
  formatTurnFooterHtml,
  renderTurnLogCardHtml,
} from "../src/telegram-assistant/telegram/turn-activity-presenter";

describe("telegram-assistant Telegram client & presenters", () => {
  test("TelegramApiClient gửi đúng payload setMyCommands và che token khi lỗi", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const token = "99999:super-secret-bot-token";
    let mode: "ok" | "ok_false" | "invalid_json" | "reject" = "ok";

    const client = new TelegramApiClient({
      apiBaseUrl: "https://api.telegram.test",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (mode === "ok") {
          requests.push({
            url: String(url),
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
        }
        if (mode === "ok_false") {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: `Bad Request at /bot${token}/setMyCommands`,
            }),
            { status: 400 },
          );
        }
        if (mode === "invalid_json") {
          return new Response("<html>gateway error</html>", { status: 200 });
        }
        throw new Error(`network failure calling https://api.telegram.test/bot${token}/setMyCommands`);
      }) as unknown as typeof globalThis.fetch,
    });

    const commands = [{ command: "approval", description: "Chế độ duyệt" }];
    await client.setMyCommands("123:secret-token", commands);
    await client.setMyCommands("123:secret-token", commands, { type: "all_group_chats" });
    expect(requests.length).toBe(2);
    expect(requests[0].url).toBe("https://api.telegram.test/bot123:secret-token/setMyCommands");
    expect(requests[1].body).toEqual({ commands, scope: { type: "all_group_chats" } });

    mode = "ok_false";
    const r1 = await client.setMyCommands(token, commands);
    expect(r1.ok).toBe(false);
    expect(r1.error?.includes(token)).toBe(false);
    expect(r1.error).toMatch(/\*\*\*/);

    mode = "invalid_json";
    const r2 = await client.setMyCommands(token, commands);
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/Phản hồi Telegram API không hợp lệ \(HTTP 200\)/);

    mode = "reject";
    const r3 = await client.setMyCommands(token, commands);
    expect(r3.ok).toBe(false);
    expect(r3.error?.includes(token)).toBe(false);
  });

  test("limits-formatter chuẩn hóa filter, dashboard và callback markup", () => {
    expect(parseLimitsFilter("warn")).toBe("warnings");
    expect(parseLimitsFilter("all")).toBe("all");
    const dashboard = formatLimitsDashboard(
      [
        {
          providerId: "gemini",
          profileId: "default",
          profileName: "Default",
          status: "ok",
          maxUsedPercent: 42,
          windows: [{ label: "Daily", usedPercent: 42 }],
        },
      ],
      85,
      { filter: "all" },
    );
    expect(dashboard.textHtml).toContain("Gemini");
    const markup = buildLimitsReplyMarkup({ filter: "all", page: 0, totalPages: 1 });
    expect(markup.inline_keyboard.length).toBeGreaterThan(0);
  });

  test("turn-activity & presenter rút gọn path và ẩn bí mật", () => {
    const clean = sanitizeActivityText(
      "Calling https://api.telegram.org/bot123456:ABCDEF1234567890abcdef123/getMe",
    );
    expect(clean).not.toContain("ABCDEF1234567890abcdef123");

    const desc = buildCommandActivityDescriptor({
      command: "/bin/zsh -lc 'cat package.json'",
      commandActions: [{ type: "read", command: "cat package.json", name: "cat", path: "package.json" }],
    });
    expect(desc.kind).toBe("read");
    expect(formatDurationShort(1500)).toBe("1.5s");

    const activities = [{ id: "1", kind: "read" as const, status: "running" as const, label: "Đọc file" }];
    const progress = formatLiveProgressHtml(
      {
        type: "status",
        model: "gemini/auto",
        reasoningEffort: "medium",
        startedAtMs: Date.now() - 2500,
        approvalWaitMs: 0,
        activities,
      },
      4000,
    );
    expect(progress).toContain("Đọc file");

    const footer = formatTurnFooterHtml({
      model: "gemini/auto",
      reasoningEffort: "medium",
      workedMs: 3200,
      approvalWaitMs: 0,
    });
    expect(footer).toContain("3.2s");

    const card = renderTurnLogCardHtml({
      id: 1,
      turnId: "t1",
      threadKey: "1:dm",
      model: "gemini/auto",
      reasoningEffort: "medium",
      status: "completed",
      workedMs: 3200,
      approvalWaitMs: 0,
      activities: [{ id: "1", kind: "read", status: "completed", label: "Đọc file" }],
      createdAt: new Date().toISOString(),
    });
    expect(card.textHtml).toContain("Đọc file");
    expect(buildTurnReplyMarkup(1, activities)?.inline_keyboard.length).toBe(1);
  });
});
