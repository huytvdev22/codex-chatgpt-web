import type { Locator, Page } from "playwright-core";
import {
  clickWithVerifiedCdpFallback,
  type VerifiedCdpClickOptions,
} from "./verified-cdp-click";

export type HumanInteractionProfileName = "strict" | "balanced" | "instant";

const DEFAULT_MAX_KEYBOARD_INSERT_CHARS = 2_000;
const DEFAULT_MAX_KEYBOARD_INSERT_LINES = 40;
const DEFAULT_SHORT_TYPE_MAX_NEWLINES = 3;

export interface HumanInteractionProfileConfig {
  readonly delayScale: number;
  readonly mouseCurveSteps: readonly [number, number];
  readonly mouseStepDelayMs: readonly [number, number];
  readonly preClickPauseMs: readonly [number, number];
  readonly typingCharDelayMs: readonly [number, number];
  readonly punctuationPauseMs: readonly [number, number];
  readonly shortTypeThreshold: number;
  readonly maxKeyboardInsertChars: number;
  readonly maxKeyboardInsertLines: number;
  readonly allowUntrustedDomClickFallback: boolean;
}

export const HUMAN_INTERACTION_PROFILES: Record<
  HumanInteractionProfileName,
  HumanInteractionProfileConfig
> = {
  strict: {
    delayScale: 1,
    mouseCurveSteps: [7, 12],
    mouseStepDelayMs: [10, 22],
    preClickPauseMs: [120, 260],
    typingCharDelayMs: [28, 72],
    punctuationPauseMs: [45, 110],
    shortTypeThreshold: 120,
    maxKeyboardInsertChars: DEFAULT_MAX_KEYBOARD_INSERT_CHARS,
    maxKeyboardInsertLines: DEFAULT_MAX_KEYBOARD_INSERT_LINES,
    allowUntrustedDomClickFallback: false,
  },
  balanced: {
    delayScale: 0.75,
    mouseCurveSteps: [5, 8],
    mouseStepDelayMs: [8, 16],
    preClickPauseMs: [70, 140],
    typingCharDelayMs: [18, 45],
    punctuationPauseMs: [25, 65],
    shortTypeThreshold: 60,
    maxKeyboardInsertChars: DEFAULT_MAX_KEYBOARD_INSERT_CHARS,
    maxKeyboardInsertLines: DEFAULT_MAX_KEYBOARD_INSERT_LINES,
    allowUntrustedDomClickFallback: false,
  },
  instant: {
    delayScale: 0,
    mouseCurveSteps: [0, 0],
    mouseStepDelayMs: [0, 0],
    preClickPauseMs: [0, 0],
    typingCharDelayMs: [0, 0],
    punctuationPauseMs: [0, 0],
    shortTypeThreshold: 0,
    maxKeyboardInsertChars: DEFAULT_MAX_KEYBOARD_INSERT_CHARS,
    maxKeyboardInsertLines: DEFAULT_MAX_KEYBOARD_INSERT_LINES,
    allowUntrustedDomClickFallback: false,
  },
};

export interface HumanClickOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly allowForceFallback?: boolean;
  readonly allowDomClickFallback?: boolean;
  readonly skipScroll?: boolean;
  readonly skipHover?: boolean;
  readonly verifiedCdp?: Omit<
    VerifiedCdpClickOptions,
    "timeoutMs" | "signal" | "clickPosition"
  >;
}

export interface HumanInputTextOptions {
  readonly signal?: AbortSignal;
  readonly clearStrategy?: "shortcut" | "none";
  readonly mode?: "auto" | "type-only" | "paste-hybrid";
  readonly maxChars?: number;
  readonly maxLines?: number;
}

function countNewlinesUpTo(text: string, limit: number): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      count += 1;
      if (count >= limit) return count;
    }
  }
  return count;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Browser interaction aborted", "AbortError");
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Lấy mẫu độ trễ theo phân phối tam giác tập trung quanh trung vị để tạo nhịp nghỉ tự nhiên hơn uniform phẳng.
 */
export function sampleTriangularDelay(
  minMs: number,
  maxMs: number,
  rng: () => number = Math.random,
): number {
  const low = Math.max(0, Math.round(minMs));
  const high = Math.max(low, Math.round(maxMs));
  if (low === high) return low;
  const u = clamp((rng() + rng()) / 2, 0, 1);
  return Math.round(low + u * (high - low));
}

/**
 * Tính tọa độ đích có độ lệch tự nhiên quanh tâm bounding box, kẹp chặt trong vùng an toàn `[20%, 80%]`.
 */
export function computeJitteredTargetOffset(
  width: number,
  height: number,
  rng: () => number = Math.random,
): { x: number; y: number } {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const maxJitterX = Math.min(12, safeW * 0.22);
  const maxJitterY = Math.min(8, safeH * 0.22);
  const rawX = safeW / 2 + (rng() * 2 - 1) * maxJitterX;
  const rawY = safeH / 2 + (rng() * 2 - 1) * maxJitterY;
  return {
    x: clamp(rawX, safeW * 0.2, safeW * 0.8),
    y: clamp(rawY, safeH * 0.2, safeH * 0.8),
  };
}

/**
 * Sinh quỹ đạo chuột theo đường cong Bézier bậc hai kết hợp hàm giảm tốc cuối hành trình (`ease-out`),
 * đảm bảo điểm cuối trùng khít tọa độ đích.
 */
export function computeQuadraticBezierPoints(
  start: { readonly x: number; readonly y: number },
  end: { readonly x: number; readonly y: number },
  steps: number,
  rng: () => number = Math.random,
): Array<{ x: number; y: number }> {
  const count = Math.max(1, Math.round(steps));
  if (count === 1) {
    return [{ x: end.x, y: end.y }];
  }

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);

  const midX = (start.x + end.x) / 2;
  const midY = (start.y + end.y) / 2;

  let ctrlX = midX;
  let ctrlY = midY;
  if (dist > 1) {
    const perpX = -dy / dist;
    const perpY = dx / dist;
    const sign = rng() >= 0.5 ? 1 : -1;
    const curveScale = 0.08 + rng() * 0.12;
    const offset = sign * Math.min(45, dist * curveScale);
    ctrlX = Math.max(0, midX + perpX * offset);
    ctrlY = Math.max(0, midY + perpY * offset);
  }

  const points: Array<{ x: number; y: number }> = [];
  for (let i = 1; i <= count; i += 1) {
    if (i === count) {
      points.push({ x: end.x, y: end.y });
      continue;
    }
    const linearT = i / count;
    const t = 1 - (1 - linearT) * (1 - linearT);
    const inv = 1 - t;
    const x = inv * inv * start.x + 2 * inv * t * ctrlX + t * t * end.x;
    const y = inv * inv * start.y + 2 * inv * t * ctrlY + t * t * end.y;
    points.push({
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
    });
  }
  return points;
}

/**
 * Driver điều khiển tương tác trình duyệt mô phỏng thao tác người dùng (quỹ đạo chuột cong,
 * tọa độ click có jitter, phân phối nghỉ tam giác, nhập liệu có nhịp và đánh thức tab nền).
 */
export class HumanInteractionDriver {
  public readonly profile: HumanInteractionProfileConfig;
  private readonly lastCursorByPage = new WeakMap<Page, { x: number; y: number }>();
  private readonly lastActiveAtByPage = new WeakMap<Page, number>();

  constructor(
    profile:
      | HumanInteractionProfileName
      | Partial<HumanInteractionProfileConfig> = "balanced",
    private readonly rng: () => number = Math.random,
  ) {
    if (typeof profile === "string") {
      this.profile = HUMAN_INTERACTION_PROFILES[profile];
    } else {
      this.profile = {
        ...HUMAN_INTERACTION_PROFILES.balanced,
        ...profile,
      };
    }
  }

  private async waitRaw(
    page: Page,
    minMs: number,
    maxMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    assertNotAborted(signal);
    if (this.profile.delayScale <= 0) return;

    const duration = sampleTriangularDelay(minMs, maxMs, this.rng);
    if (duration <= 0) return;

    const waitPromise =
      typeof page.waitForTimeout === "function"
        ? page.waitForTimeout(duration)
        : new Promise<void>((resolve) => setTimeout(resolve, duration));

    if (!signal) {
      await waitPromise;
      return;
    }

    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        waitPromise,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(new DOMException("Browser interaction aborted", "AbortError"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
    assertNotAborted(signal);
  }

  public async pause(
    page: Page,
    minMs: number,
    maxMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    assertNotAborted(signal);
    const scale = this.profile.delayScale;
    if (scale <= 0) return;

    const scaledMin = Math.max(0, Math.round(minMs * scale));
    const scaledMax = Math.max(scaledMin, Math.round(maxMs * scale));
    await this.waitRaw(page, scaledMin, scaledMax, signal);
  }

  public async moveMouseToLocator(
    page: Page,
    locator: Locator,
    options?: { signal?: AbortSignal },
  ): Promise<{ position?: { x: number; y: number } }> {
    assertNotAborted(options?.signal);
    if (
      this.profile.mouseCurveSteps[1] <= 0 ||
      typeof page.mouse?.move !== "function" ||
      typeof locator.boundingBox !== "function"
    ) {
      return {};
    }

    try {
      const box = await locator.boundingBox({ timeout: 1_000 });
      if (!box || box.width <= 0 || box.height <= 0) return {};

      const offset = computeJitteredTargetOffset(box.width, box.height, this.rng);
      const target = {
        x: box.x + offset.x,
        y: box.y + offset.y,
      };

      const prevCursor = this.lastCursorByPage.get(page);
      const start = prevCursor ?? {
        x: Math.max(2, target.x + (this.rng() >= 0.5 ? 1 : -1) * (40 + this.rng() * 90)),
        y: Math.max(2, target.y + (this.rng() >= 0.5 ? 1 : -1) * (40 + this.rng() * 90)),
      };

      const steps = sampleTriangularDelay(
        this.profile.mouseCurveSteps[0],
        this.profile.mouseCurveSteps[1],
        this.rng,
      );
      const points = computeQuadraticBezierPoints(start, target, steps, this.rng);
      const [minStepDelay, maxStepDelay] = this.profile.mouseStepDelayMs;
      for (let i = 0; i < points.length; i += 1) {
        const pt = points[i]!;
        assertNotAborted(options?.signal);
        await page.mouse.move(pt.x, pt.y);
        if (i < points.length - 1 && maxStepDelay > 0) {
          await this.waitRaw(page, minStepDelay, maxStepDelay, options?.signal);
        }
      }

      this.lastCursorByPage.set(page, target);
      return { position: offset };
    } catch (error) {
      if (isAbortError(error)) throw error;
      return {};
    }
  }

  public async click(
    page: Page,
    locator: Locator,
    options?: HumanClickOptions,
  ): Promise<void> {
    assertNotAborted(options?.signal);
    const timeoutMs = options?.timeoutMs ?? 3_000;

    if (!options?.skipScroll && typeof locator.scrollIntoViewIfNeeded === "function") {
      await locator.scrollIntoViewIfNeeded({ timeout: 1_500 }).catch(() => {});
    }

    const { position } = await this.moveMouseToLocator(page, locator, {
      signal: options?.signal,
    });

    if (!options?.skipHover && typeof locator.hover === "function") {
      await locator
        .hover({
          ...(position ? { position } : {}),
          timeout: 1_000,
        })
        .catch(() => {});
    }

    if (this.profile.preClickPauseMs[1] > 0) {
      await this.waitRaw(
        page,
        this.profile.preClickPauseMs[0],
        this.profile.preClickPauseMs[1],
        options?.signal,
      );
    }

    assertNotAborted(options?.signal);

    if (options?.verifiedCdp) {
      await clickWithVerifiedCdpFallback(page, locator, {
        timeoutMs,
        signal: options.signal,
        ...(position ? { clickPosition: position } : {}),
        ...options.verifiedCdp,
      });
      return;
    }

    try {
      await locator.click({
        ...(position ? { position } : {}),
        timeout: timeoutMs,
      });
    } catch (firstError) {
      if (isAbortError(firstError) || options?.signal?.aborted) {
        throw firstError;
      }

      let lastError: unknown = firstError;
      if (options?.allowForceFallback !== false) {
        try {
          await locator.click({
            force: true,
            ...(position ? { position } : {}),
            timeout: Math.min(timeoutMs, 1_500),
          });
          return;
        } catch (forceError) {
          if (isAbortError(forceError) || options?.signal?.aborted) {
            throw forceError;
          }
          lastError = forceError;
        }
      }

      const allowDomFallback =
        options?.allowDomClickFallback ?? this.profile.allowUntrustedDomClickFallback;
      if (allowDomFallback && typeof locator.evaluate === "function") {
        const clicked = await locator
          .evaluate((el) => {
            const node = el as HTMLElement;
            node.scrollIntoView?.({ block: "center", inline: "center" });
            node.click();
            return true;
          })
          .catch(() => false);
        if (clicked) return;
      }

      throw lastError;
    }
  }

  private async typeChunkedWithJitter(
    page: Page,
    text: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!text) return;
    const chars = Array.from(text);
    const [minCharDelay, maxCharDelay] = this.profile.typingCharDelayMs;
    const [minPunctDelay, maxPunctDelay] = this.profile.punctuationPauseMs;

    let idx = 0;
    while (idx < chars.length) {
      assertNotAborted(signal);
      const chunkLen = idx + 1 < chars.length && this.rng() < 0.35 ? 2 : 1;
      const piece = chars.slice(idx, idx + chunkLen).join("");
      idx += chunkLen;

      await page.keyboard.type(piece, { delay: 0 });
      if (idx < chars.length) {
        const endsWithPunct = /[.,!?:;\n]$/.test(piece);
        if (endsWithPunct && maxPunctDelay > 0) {
          await this.waitRaw(
            page,
            minCharDelay + minPunctDelay,
            maxCharDelay + maxPunctDelay,
            signal,
          );
        } else if (maxCharDelay > 0) {
          await this.waitRaw(page, minCharDelay, maxCharDelay, signal);
        }
      }
    }
  }

  public async inputText(
    page: Page,
    locator: Locator,
    text: string,
    options?: HumanInputTextOptions,
  ): Promise<boolean> {
    assertNotAborted(options?.signal);
    if (
      typeof page.keyboard?.type !== "function" ||
      typeof page.keyboard?.insertText !== "function"
    ) {
      return false;
    }

    const mode = options?.mode ?? "auto";
    const maxChars = options?.maxChars ?? this.profile.maxKeyboardInsertChars;
    const maxLines = options?.maxLines ?? this.profile.maxKeyboardInsertLines;
    if (
      mode !== "type-only" &&
      ((maxChars > 0 && text.length > maxChars) ||
        (maxLines > 0 && countNewlinesUpTo(text, maxLines) >= maxLines))
    ) {
      return false;
    }

    if ((options?.clearStrategy ?? "shortcut") === "shortcut") {
      const existingValue =
        typeof locator.inputValue === "function"
          ? await locator.inputValue().catch(() => "")
          : "";
      if (existingValue.length > 0 && typeof page.keyboard.press === "function") {
        const selectAllShortcut =
          process.platform === "darwin" ? "Meta+a" : "Control+a";
        await page.keyboard.press(selectAllShortcut).catch(() => {});
        await page.keyboard.press("Backspace").catch(() => {});
        await this.pause(page, 70, 140, options?.signal);
      }
    }

    if (text.length === 0) {
      return true;
    }

    if (
      mode === "type-only" ||
      (mode !== "paste-hybrid" &&
        text.length <= this.profile.shortTypeThreshold &&
        countNewlinesUpTo(text, DEFAULT_SHORT_TYPE_MAX_NEWLINES + 1) <=
          DEFAULT_SHORT_TYPE_MAX_NEWLINES)
    ) {
      await this.typeChunkedWithJitter(page, text, options?.signal);
      return true;
    }

    const codePoints = Array.from(text);
    const head = codePoints.slice(0, 6).join("");
    const middle = codePoints.length > 10 ? codePoints.slice(6, -4).join("") : "";
    const tail =
      codePoints.length > 6 ? codePoints.slice(Math.max(6, codePoints.length - 4)).join("") : "";

    await this.typeChunkedWithJitter(page, head, options?.signal);
    if (middle.length > 0) {
      await this.pause(page, 60, 140, options?.signal);
      assertNotAborted(options?.signal);
      await page.keyboard.insertText(middle);
      await this.pause(page, 50, 120, options?.signal);
    }
    if (tail.length > 0) {
      await this.typeChunkedWithJitter(page, tail, options?.signal);
    }
    return true;
  }

  public markPageActive(page: Page): void {
    this.lastActiveAtByPage.set(page, Date.now());
  }

  public resetPageActivity(page: Page): void {
    this.lastActiveAtByPage.delete(page);
  }

  /**
   * Đánh thức vòng paint sau khi tab nằm nền lâu bị trình duyệt throttle.
   * Chỉ thực hiện khi trang đã được đánh dấu active trước đó và quá ngưỡng `idleThresholdMs`.
   */
  public async wakeUpBackgroundPage(
    page: Page,
    idleThresholdMs = 15_000,
    signal?: AbortSignal,
  ): Promise<boolean> {
    assertNotAborted(signal);
    const lastAt = this.lastActiveAtByPage.get(page);
    const now = Date.now();
    if (lastAt === undefined || now - lastAt < idleThresholdMs) {
      this.lastActiveAtByPage.set(page, now);
      return false;
    }

    if (typeof page.evaluate === "function") {
      await page
        .evaluate(
          () =>
            new Promise<void>((resolve) => {
              if (typeof requestAnimationFrame === "function") {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              } else {
                setTimeout(resolve, 32);
              }
            }),
        )
        .catch(() => {});
    }
    this.lastActiveAtByPage.set(page, Date.now());
    return true;
  }
}
