import type { Locator, Page } from "playwright-core";
import { BrowserComposerBusyError } from "../web/browser/base-browser-worker";
import {
  HUMAN_INTERACTION_PROFILES,
  HumanInteractionDriver,
} from "../web/browser/human-interaction-driver";
import { GEMINI_SELECTORS } from "./selectors";

/**
 * Driver tương tác cân bằng (`balanced`) cho Gemini Chat nhằm giữ tốc độ chạy song song nền
 * nhưng vẫn có đường chuột cong, tọa độ jitter và nhịp nghỉ tự nhiên.
 */
export const geminiHumanDriver = new HumanInteractionDriver("balanced");

/**
 * Driver tương tác tự nhiên hơn cho luồng tạo/sửa ảnh Gemini (do mỗi lượt sinh ảnh mất 15–30s
 * nên thêm ~1–2s thao tác chuẩn bị giúp cử chỉ chuột và nhịp bấm tự nhiên hơn rõ rệt).
 */
export const geminiImageHumanDriver = new HumanInteractionDriver({
  ...HUMAN_INTERACTION_PROFILES.balanced,
  delayScale: 1,
  mouseCurveSteps: [7, 11],
  mouseStepDelayMs: [12, 24],
  preClickPauseMs: [140, 280],
  typingCharDelayMs: [24, 58],
  punctuationPauseMs: [40, 95],
  shortTypeThreshold: 120,
});

export async function findVisibleGeminiLocator(
  page: Page,
  selector: string,
): Promise<Locator | undefined> {
  const locators = page.locator(selector);
  const count = await locators.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const candidate = locators.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      return candidate;
    }
  }
  return undefined;
}

export async function waitForVisibleGeminiComposer(
  page: Page,
  timeoutMs: number,
  logPrefix: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new DOMException("Gemini turn aborted", "AbortError");
    }
    const visible = await findVisibleGeminiLocator(
      page,
      GEMINI_SELECTORS.composer,
    );
    if (visible) return;
    await page.waitForTimeout(100);
  }
  throw new Error(
    `[${logPrefix}] Không tìm thấy ô nhập liệu Gemini hiển thị sau ${timeoutMs}ms.`,
  );
}

export async function waitForGeminiComposerIdle(page: Page): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const stopBtn = await findVisibleGeminiLocator(
      page,
      GEMINI_SELECTORS.stopButton,
    );
    if (!stopBtn) return;
    await page.waitForTimeout(250);
  }
}

const DISCOVERY_DISMISS_TEXT_PATTERN =
  /^(not now|no thanks|dismiss|skip|close|cancel|maybe later|để sau|không phải bây giờ|bỏ qua|đóng)$/i;

/**
 * Tự động đóng hộp thoại quảng bá / discovery card (`<discovery-card-dialog>`,
 * ví dụ popup "Get quick info from your email, calendar and photos" với nút "Not now" / "Try it")
 * nếu đang hiển thị che giao diện Gemini Web.
 * Trả về `true` nếu đã đóng (chi phí ~0ms khi không có dialog).
 */
export async function dismissGeminiDiscoveryDialogIfVisible(
  page: Page,
  signal?: AbortSignal,
  driver: HumanInteractionDriver = geminiHumanDriver,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (typeof (page as { locator?: unknown }).locator !== "function") {
    return false;
  }

  const dialog = page.locator(GEMINI_SELECTORS.discoveryCardDialog).first();
  const dialogVisible = await dialog.isVisible().catch(() => false);
  if (!dialogVisible) return false;

  console.log(
    "[gemini] Phát hiện hộp thoại discovery-card-dialog trên Gemini Web — tự động bấm nút từ chối.",
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) return false;
    const stillVisible = await dialog.isVisible().catch(() => false);
    if (!stillVisible) return true;

    const dismissBtn = await findVisibleGeminiLocator(
      page,
      GEMINI_SELECTORS.discoveryCardDismissButton,
    );
    if (dismissBtn) {
      const ariaDisabled = await dismissBtn
        .getAttribute?.("aria-disabled")
        .catch(() => null);
      if (ariaDisabled !== "true") {
        await driver
          .click(page, dismissBtn, {
            timeoutMs: 1_500,
            allowForceFallback: true,
            allowDomClickFallback: true,
            signal,
          })
          .catch(() => {});
      }
    }

    const hiddenAfterClick = await dialog
      .waitFor?.({ state: "hidden", timeout: 1_500 })
      .then(() => true)
      .catch(() => false);
    if (hiddenAfterClick) return true;

    const visibleAfterClick = await dialog.isVisible().catch(() => false);
    if (!visibleAfterClick) return true;

    if (typeof (page as { evaluate?: unknown }).evaluate === "function") {
      await page
        .evaluate((textPatternSource) => {
          const host = document.querySelector("discovery-card-dialog");
          if (!host) return false;
          const pattern = new RegExp(textPatternSource, "i");
          const buttons = Array.from(
            host.querySelectorAll<HTMLButtonElement>(
              "mat-dialog-actions button",
            ),
          );
          const candidate =
            buttons.find((btn) => {
              if (btn.disabled || btn.getAttribute("aria-disabled") === "true") {
                return false;
              }
              const gemButton = btn.closest("gem-button");
              if (
                gemButton?.getAttribute("type") === "accent" ||
                gemButton?.classList.contains("gem-button-type-accent")
              ) {
                return false;
              }
              const label = (btn.textContent || "").trim();
              return pattern.test(label);
            }) ||
            host.querySelector<HTMLButtonElement>(
              'mat-dialog-actions gem-button[type="onSurface"] button:not([disabled]):not([aria-disabled="true"]), mat-dialog-actions gem-button.gem-button-type-on-surface button:not([disabled]):not([aria-disabled="true"])',
            );
          if (!candidate) return false;
          candidate.click();
          return true;
        }, DISCOVERY_DISMISS_TEXT_PATTERN.source)
        .catch(() => false);
    }

    const visibleAfterDom = await dialog.isVisible().catch(() => false);
    if (!visibleAfterDom) return true;

    await page.keyboard?.press?.("Escape").catch(() => {});
    await driver.pause(page, 120, 220, signal).catch(() => {});
  }

  return !(await dialog.isVisible().catch(() => false));
}

/**
 * Click và focus vào ô nhập liệu Gemini, tự thoát overlay/tooltip `.cdk-overlay-container`
 * nếu đang che pointer events thay vì fail timeout sau 3s.
 */
export async function focusGeminiComposer(
  page: Page,
  composerLocator: Locator,
  signal?: AbortSignal,
  driver: HumanInteractionDriver = geminiHumanDriver,
): Promise<void> {
  const { position } = await driver.moveMouseToLocator(
    page,
    composerLocator,
    { signal },
  );
  if (position) {
    await driver.pause(page, 60, 140, signal);
  }

  try {
    await composerLocator.click({
      ...(position ? { position } : {}),
      timeout: 3_000,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    await dismissGeminiDiscoveryDialogIfVisible(page, signal, driver).catch(
      () => false,
    );
    await page.keyboard.press("Escape").catch(() => {});
    await driver.pause(page, 90, 160, signal);
    try {
      await composerLocator.click({
        ...(position ? { position } : {}),
        timeout: 1_500,
      });
    } catch {
      if (signal?.aborted) throw error;
      await composerLocator
        .click({
          force: true,
          ...(position ? { position } : {}),
          timeout: 1_500,
        })
        .catch(() => {});
    }
  }
  await composerLocator.focus({ timeout: 2_000 }).catch(() => {});
}

/**
 * Chèn prompt vào Quill `.ql-editor` của Gemini Web:
 * - Xóa nội dung cũ trực tiếp trong DOM (không `bringToFront` / `Meta+a` OS-level).
 * - Prompt ngắn 1 dòng ưu tiên gõ phím thật có jitter; prompt `<= 1500` fallback `.fill()`;
 *   prompt dài `> 1500` dựng `DocumentFragment` `<p>` + `replaceChildren` để tránh treo Quill.
 */
export async function insertGeminiPrompt(
  page: Page,
  promptText: string,
  options: {
    readonly logPrefix: string;
    readonly signal?: AbortSignal;
    readonly driver?: HumanInteractionDriver;
    readonly postInsertPauseMs?: readonly [number, number];
  },
): Promise<void> {
  const driver = options.driver ?? geminiHumanDriver;
  if (options.signal?.aborted) {
    throw new DOMException("Gemini turn aborted", "AbortError");
  }
  let composerLocator = await findVisibleGeminiLocator(
    page,
    GEMINI_SELECTORS.composer,
  );
  if (!composerLocator) {
    await waitForVisibleGeminiComposer(
      page,
      15_000,
      options.logPrefix,
      options.signal,
    );
    composerLocator = await findVisibleGeminiLocator(
      page,
      GEMINI_SELECTORS.composer,
    );
  }
  if (!composerLocator) {
    throw new Error(
      `[${options.logPrefix}] Không tìm thấy ô nhập liệu đang hiển thị để chèn prompt.`,
    );
  }

  await focusGeminiComposer(page, composerLocator, options.signal, driver);

  const detectedEditorKind = await page
    .evaluate((selector) => {
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>(selector),
      );
      const editor =
        candidates.find((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }) ?? candidates[0];
      if (!editor) return "quill";
      return editor.classList.contains("ql-editor") ||
        Boolean(editor.closest("rich-textarea"))
        ? "quill"
        : "lexical";
    }, GEMINI_SELECTORS.composer)
    .catch(() => "quill");
  const isQuillEditor = detectedEditorKind !== "lexical";

  if (isQuillEditor) {
    await page
      .evaluate((selector) => {
        const candidates = Array.from(
          document.querySelectorAll<HTMLElement>(selector),
        );
        const editor =
          candidates.find((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }) ?? candidates[0];
        if (!editor) return;
        editor.focus();
        editor.replaceChildren();
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }, GEMINI_SELECTORS.composer)
      .catch(() => {});
  } else {
    await composerLocator.fill("", { timeout: 1_500 }).catch(() => {});
  }
  await driver.pause(page, 30, 60, options.signal);

  let fillSuccess = false;
  if (!isQuillEditor || promptText.length <= 1_500) {
    if (
      promptText.length <= driver.profile.shortTypeThreshold &&
      !promptText.includes("\n")
    ) {
      const typed = await driver
        .inputText(page, composerLocator, promptText, {
          signal: options.signal,
          clearStrategy: "none",
          mode: "type-only",
        })
        .catch(() => false);
      if (typed) {
        fillSuccess = true;
      }
    }
    if (!fillSuccess) {
      try {
        await composerLocator.fill(promptText, { timeout: 2_500 });
        fillSuccess = true;
      } catch {
        fillSuccess = false;
      }
    }
  }

  const expectedCompactLen = promptText.replace(/\r?\n/g, "").trim().length;
  const actualLength = fillSuccess
    ? ((await composerLocator.textContent({ timeout: 2_000 }).catch(() => "")) ?? "")
        .trim()
        .length
    : 0;
  if (!fillSuccess || actualLength < expectedCompactLen * 0.9) {
    await page.evaluate(
      ({ selector, text, useQuillFragment }) => {
        const candidates = Array.from(
          document.querySelectorAll<HTMLElement>(selector),
        );
        const editor =
          candidates.find((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }) ?? candidates[0];
        if (!editor) return;
        editor.focus();
        if (useQuillFragment) {
          const fragment = document.createDocumentFragment();
          for (const line of text.split(/\r?\n/)) {
            const p = document.createElement("p");
            if (line.length > 0) {
              p.textContent = line;
            } else {
              p.appendChild(document.createElement("br"));
            }
            fragment.appendChild(p);
          }
          editor.replaceChildren(fragment);
        } else {
          // Lexical/React editor reverts raw replaceChildren mutations; use execCommand insertText instead.
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(editor);
          selection?.removeAllRanges();
          selection?.addRange(range);
          document.execCommand("delete", false, undefined);
          document.execCommand("insertText", false, text);
        }
        editor.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertText",
          }),
        );
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        editor.dispatchEvent(new Event("change", { bubbles: true }));
      },
      {
        selector: GEMINI_SELECTORS.composer,
        text: promptText,
        useQuillFragment: isQuillEditor,
      },
    );
    await driver.pause(page, 80, 140, options.signal);
  }

  const sendLocator = await findVisibleGeminiLocator(
    page,
    GEMINI_SELECTORS.sendButton,
  );
  const isSendEnabled = sendLocator
    ? await sendLocator.isEnabled({ timeout: 400 }).catch(() => false)
    : false;
  if (!isSendEnabled) {
    await composerLocator.focus({ timeout: 1_500 }).catch(() => {});
    await page.keyboard.press("Space").catch(() => {});
    await driver.pause(page, 30, 60, options.signal);
    await page.keyboard.press("Backspace").catch(() => {});
    await driver.pause(page, 60, 120, options.signal);
  }

  const [postMin, postMax] = options.postInsertPauseMs ?? [50, 100];
  await driver.pause(page, postMin, postMax, options.signal);
}

/**
 * Gửi prompt trên Gemini Web với cơ chế chống gửi đúp:
 * kiểm tra `click({ trial: true })`, chỉ dispatch click Send tối đa 1 lần (`clickAttempted = true`)
 * rồi quan sát postcondition (`stopButton` hiển thị hoặc composer trống).
 */
export async function submitGeminiPrompt(
  page: Page,
  options: {
    readonly logPrefix: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly driver?: HumanInteractionDriver;
    readonly onBeforeSubmit?: () => void;
    readonly isNetworkSubmitted?: () => boolean;
  },
): Promise<void> {
  const driver = options.driver ?? geminiHumanDriver;
  const composerLocator = await findVisibleGeminiLocator(
    page,
    GEMINI_SELECTORS.composer,
  );
  if (!composerLocator) {
    throw new Error(
      `[${options.logPrefix}] Không tìm thấy composer đang hiển thị để gửi prompt.`,
    );
  }

  const submitTimeoutMs = options.timeoutMs ?? 15_000;
  const submitDeadline = Date.now() + submitTimeoutMs;
  let attempt = 0;
  let clickAttempted = false;
  let clickOutcome: "none" | "acknowledged" | "timeout" | "error" = "none";
  let trialFailures = 0;
  let lastComposerLength: number | null = null;
  let lastStopVisible = false;

  while (Date.now() < submitDeadline) {
    if (options.signal?.aborted) {
      throw new DOMException("Gemini turn aborted during submit", "AbortError");
    }
    attempt += 1;

    const stopVisible = Boolean(
      await findVisibleGeminiLocator(page, GEMINI_SELECTORS.stopButton),
    );
    lastStopVisible = stopVisible;
    const composerText = (
      (await composerLocator.textContent({ timeout: 1_500 }).catch(() => "")) ?? ""
    ).trim();
    lastComposerLength = composerText.length;

    if (
      clickAttempted &&
      (stopVisible ||
        composerText.length === 0 ||
        options.isNetworkSubmitted?.() === true)
    ) {
      return;
    }

    if (!clickAttempted && composerText.length === 0) {
      throw new Error(
        `[${options.logPrefix}] Composer trống trước khi bấm nút Send.`,
      );
    }

    // Nếu chưa bấm Send mà nút Stop vẫn đang hiển thị (từ lượt cũ chưa dọn xong),
    // tuyệt đối không coi là đã gửi prompt mới.
    if (!clickAttempted && stopVisible) {
      await page.waitForTimeout(250);
      continue;
    }

    // Một khi đã dispatch click Send, chỉ quan sát postcondition (tránh gửi lặp khi click timeout).
    if (clickAttempted) {
      await page.waitForTimeout(100);
      continue;
    }

    const sendLocator = await findVisibleGeminiLocator(
      page,
      GEMINI_SELECTORS.sendButton,
    );
    const canClickSend = sendLocator
      ? await sendLocator.isEnabled({ timeout: 300 }).catch(() => false)
      : false;

    if (sendLocator && canClickSend) {
      const { position } = await driver.moveMouseToLocator(
        page,
        sendLocator,
        { signal: options.signal },
      );
      if (position) {
        await driver.pause(page, 60, 120, options.signal);
      }
      try {
        await sendLocator.click({
          trial: true,
          ...(position ? { position } : {}),
          timeout: Math.max(1, Math.min(2_000, submitDeadline - Date.now())),
        });
      } catch {
        trialFailures += 1;
        await page.waitForTimeout(120);
        continue;
      }

      if (Date.now() >= submitDeadline) break;
      options.onBeforeSubmit?.();
      clickAttempted = true;
      try {
        await sendLocator.click({
          ...(position ? { position } : {}),
          timeout: Math.max(1, Math.min(4_000, submitDeadline - Date.now())),
        });
        clickOutcome = "acknowledged";
        if (options.isNetworkSubmitted?.() === true) {
          return;
        }
      } catch (error) {
        clickOutcome =
          error instanceof Error && error.name === "TimeoutError"
            ? "timeout"
            : "error";
      }
    } else if (attempt >= 2 && attempt % 2 === 0) {
      await composerLocator.focus({ timeout: 1_500 }).catch(() => {});
      await page.keyboard.press("Space").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
    }

    await page.waitForTimeout(clickAttempted ? 100 : 200);
  }

  const errorMessage = `[${options.logPrefix}] Không thể xác nhận prompt đã được gửi trong ${Math.round(submitTimeoutMs / 1000)} giây (clickAttempted=${clickAttempted}, clickOutcome=${clickOutcome}, trialFailures=${trialFailures}, stopVisible=${lastStopVisible}, composerLength=${lastComposerLength ?? "unreadable"}).`;
  if (!clickAttempted && lastStopVisible) {
    throw new BrowserComposerBusyError(errorMessage);
  }
  throw new Error(errorMessage);
}
