import type { Locator, Page } from "playwright-core";
import { HumanInteractionDriver } from "../web/browser/human-interaction-driver";

/**
 * Driver tương tác người dùng chế độ tinh gọn (lean) dùng riêng cho Google AI Studio:
 * giữ đủ tín hiệu chuột Bézier, jitter tọa độ và nhịp gõ tự nhiên cho BotGuard/WAA
 * nhưng loại bỏ các khoảng nghỉ dài dư thừa trên từng turn.
 */
export const aiStudioHumanDriver = new HumanInteractionDriver({
  delayScale: 1,
  mouseCurveSteps: [3, 5],
  mouseStepDelayMs: [5, 10],
  preClickPauseMs: [45, 95],
  typingCharDelayMs: [10, 22],
  punctuationPauseMs: [15, 35],
  shortTypeThreshold: 24,
});

/**
 * Nghỉ ngẫu nhiên theo phân phối tam giác trong khoảng `[minMs, maxMs]`, hỗ trợ hủy tức thì qua `AbortSignal`.
 */
export async function humanPause(
  page: Page,
  minMs: number,
  maxMs: number,
  signal?: AbortSignal,
): Promise<void> {
  await aiStudioHumanDriver.pause(page, minMs, maxMs, signal);
}

/**
 * Di chuyển chuột theo đường cong Bézier về điểm có jitter trong phần tử và trả lại `position` tương đối.
 */
export async function moveMouseToLocatorWithPosition(
  page: Page,
  locator: Locator,
  signal?: AbortSignal,
): Promise<{ position?: { x: number; y: number } }> {
  return await aiStudioHumanDriver.moveMouseToLocator(page, locator, { signal });
}

/**
 * Di chuyển chuột mượt theo nhiều bước về phần tử mục tiêu để tạo quỹ đạo pointer tự nhiên cho BotGuard.
 */
export async function moveMouseToLocator(
  page: Page,
  locator: Locator,
  signal?: AbortSignal,
): Promise<void> {
  await aiStudioHumanDriver.moveMouseToLocator(page, locator, { signal });
}

/**
 * Rê chuột tự nhiên (`scrollIntoViewIfNeeded` -> đường chuột Bézier -> `hover` tại cùng tọa độ -> nghỉ ngắn)
 * rồi mới click, kèm fallback `force` hoặc DOM click khi overlay Angular che khuất.
 */
export async function clickResilient(
  locator: Locator,
  timeoutMs = 3_000,
  options?: {
    readonly signal?: AbortSignal;
    readonly allowDomClickFallback?: boolean;
  },
): Promise<void> {
  const page = locator.page();
  await aiStudioHumanDriver.click(page, locator, {
    timeoutMs,
    signal: options?.signal,
    allowForceFallback: true,
    allowDomClickFallback: options?.allowDomClickFallback ?? true,
  });
}

/**
 * Điền nội dung vào input/textarea theo nhịp tự nhiên: cuộn -> chuột Bézier -> hover -> click focus -> điền `.fill()` nguyên tử -> nghỉ.
 */
export async function fillFieldNatural(
  page: Page,
  selector: string,
  value: string,
  optional = false,
  signal?: AbortSignal,
): Promise<boolean> {
  const loc = page.locator(selector).first();
  const visible = await loc.isVisible().catch(() => false);
  if (!visible) {
    if (optional) return false;
    throw new Error(`Input not found: ${selector}`);
  }
  await aiStudioHumanDriver
    .click(page, loc, {
      timeoutMs: 2_000,
      signal,
      allowForceFallback: true,
      allowDomClickFallback: false,
    })
    .catch(() => {});
  await humanPause(page, 200, 380, signal);
  await loc.fill(value);
  await humanPause(page, 320, 560, signal);
  return true;
}

/**
 * Nhập văn bản tự nhiên qua sự kiện bàn phím thật (`keyboard.type` có jitter / `keyboard.insertText`)
 * để kích hoạt đầy đủ chuỗi `keydown`/`keyup`/`input` thay vì `locator.fill()` tức thì `0ms`.
 * Trả về `false` nếu `Page` mock không hỗ trợ `keyboard` để caller rơi về `fill()` an toàn.
 */
export async function typeHumanPrompt(
  page: Page,
  locator: Locator,
  promptText: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return await aiStudioHumanDriver.inputText(page, locator, promptText, {
    signal,
    clearStrategy: "shortcut",
  });
}

export const AI_STUDIO_WELCOME_DIALOG_SELECTOR =
  "#g1-welcome-dialog, ms-g1-welcome-dialog, mat-dialog-container:has(ms-g1-welcome-dialog), mat-dialog-container:has(ms-tos-disclaimer)";

export const AI_STUDIO_WELCOME_DIALOG_ACTION_SELECTOR = [
  "#g1-welcome-dialog [mat-dialog-actions] button.ms-button-primary",
  "#g1-welcome-dialog button.ms-button-primary",
  "#g1-welcome-dialog [mat-dialog-actions] button",
  "ms-g1-welcome-dialog [mat-dialog-actions] button.ms-button-primary",
  "ms-g1-welcome-dialog button.ms-button-primary",
  "ms-g1-welcome-dialog [mat-dialog-actions] button",
  "mat-dialog-container:has(ms-tos-disclaimer) [mat-dialog-actions] button.ms-button-primary",
  "mat-dialog-container:has(ms-tos-disclaimer) [mat-dialog-actions] button",
].join(", ");

/**
 * Tự động phát hiện và bấm nút `Continue` trên hộp thoại chào mừng/điều khoản
 * Google AI Studio (`#g1-welcome-dialog` / `ms-g1-welcome-dialog` / `ms-tos-disclaimer`)
 * để gỡ lớp backdrop chặn mọi thao tác chọn model, nhập prompt hoặc bấm Run.
 * Trả về `true` nếu đã đóng ít nhất một hộp thoại, `false` nếu không xuất hiện (chi phí gần như 0ms).
 */
export async function dismissAiStudioWelcomeDialogs(
  page: Page,
): Promise<boolean> {
  if (typeof (page as { locator?: unknown }).locator !== "function") {
    return false;
  }

  let dismissedAny = false;
  const dialog = page.locator(AI_STUDIO_WELCOME_DIALOG_SELECTOR).first();
  const actionBtn = page.locator(AI_STUDIO_WELCOME_DIALOG_ACTION_SELECTOR).first();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const dialogVisible = await dialog.isVisible().catch(() => false);
    if (!dialogVisible) break;

    let clicked = false;
    const btnVisible = await actionBtn.isVisible().catch(() => false);
    if (btnVisible) {
      const ariaDisabled = await actionBtn
        .getAttribute?.("aria-disabled")
        .catch(() => null);
      if (ariaDisabled !== "true") {
        await clickResilient(actionBtn, 2_000).catch(async () => {
          await actionBtn.click({ force: true, timeout: 1_500 }).catch(() => {});
        });
        clicked = true;
      }
    }

    if (!clicked && typeof page.evaluate === "function") {
      clicked = await page
        .evaluate(() => {
          const container =
            document.querySelector<HTMLElement>("#g1-welcome-dialog") ||
            document.querySelector<HTMLElement>("ms-g1-welcome-dialog") ||
            document
              .querySelector<HTMLElement>("ms-tos-disclaimer")
              ?.closest<HTMLElement>("mat-dialog-container");
          if (!container) return false;
          const btn =
            container.querySelector<HTMLButtonElement>(
              "[mat-dialog-actions] button.ms-button-primary:not([disabled]):not([aria-disabled='true'])",
            ) ||
            container.querySelector<HTMLButtonElement>(
              "button.ms-button-primary:not([disabled]):not([aria-disabled='true'])",
            ) ||
            container.querySelector<HTMLButtonElement>(
              "[mat-dialog-actions] button:not([disabled]):not([aria-disabled='true'])",
            ) ||
            container.querySelector<HTMLButtonElement>(
              'button[aria-label="Close dialog"]:not([disabled]):not([aria-disabled="true"])',
            );
          if (!btn) return false;
          btn.click();
          return true;
        })
        .catch(() => false);
    }

    if (!clicked) break;
    dismissedAny = true;

    await dialog
      .waitFor?.({ state: "hidden", timeout: 2_500 })
      .catch(() => {});
    await humanPause(page, 180, 320);

    const stillVisible = await dialog.isVisible().catch(() => false);
    if (stillVisible) {
      // Nếu modal chưa tắt ngay sau lần click đầu, đợi ngắn trước khi thử lại vòng tiếp theo
      await page.waitForTimeout(200);
    }
  }

  return dismissedAny;
}

/**
 * Chờ script BotGuard (`waa-pa.clients6.google.com` & `www.google.com/js/bg/...` hoặc `/js/th`) nạp xong
 * và trang đạt độ tuổi tối thiểu trước khi gửi `GenerateContent`.
 */
export async function waitForBotGuardReady(
  page: Page,
  minPageAgeMs: number,
  maxWaitMs: number,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    const probe = await page
      .evaluate(() => {
        const resources = performance.getEntriesByType("resource") || [];
        let waaDone = false;
        let bgScriptDone = false;
        for (const entry of resources) {
          const name = String(entry?.name || "");
          const responseEnd = (entry as PerformanceResourceTiming)?.responseEnd;
          const loaded = !Number.isFinite(responseEnd) || responseEnd > 0;
          if (!loaded) continue;
          if (/waa-pa\.clients6\.google\.com/i.test(name)) {
            waaDone = true;
          }
          if (/www\.google\.com\/js\/(?:bg|th)\/|google\.com\/js\/th/i.test(name)) {
            bgScriptDone = true;
          }
        }
        return {
          waaReady: waaDone,
          bgScriptDone,
          pageAgeMs: performance.now(),
        };
      })
      .catch(() => ({ waaReady: false, bgScriptDone: false, pageAgeMs: 0 }));

    if (probe.pageAgeMs >= 4_000 && (probe.waaReady || probe.bgScriptDone || probe.pageAgeMs >= 6_000)) {
      return;
    }
    if (probe.waaReady && probe.pageAgeMs >= minPageAgeMs) {
      return;
    }
    await page.waitForTimeout(150);
  }
}
