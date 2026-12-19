import type { Page } from "playwright-core";
import type { HumanInteractionDriver } from "../web/browser/human-interaction-driver";
import type {
  NormalizedDocumentAttachment,
  NormalizedImageAttachment,
} from "../web/normalization/canonical-types";
import { geminiHumanDriver } from "./composer-input";
import { GEMINI_SELECTORS } from "./selectors";

export interface GeminiAttachmentPayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export interface GeminiAttachmentOptions {
  settlementTimeoutMs?: number;
}

interface GeminiUploadSettlementSnapshot {
  settled: boolean;
  hasPreview: boolean;
  stillLoading: boolean;
  sendDisabled: boolean;
  fatalError?: string;
}

const DEFAULT_UPLOAD_SETTLEMENT_TIMEOUT_MS = 60_000;
const UPLOAD_ERROR_TEXT_REGEX =
  /error|fail|unable|unsupported|too large|limit|exceed|lỗi|thất bại|không thể|quá lớn|vượt quá/i;

export function geminiImageFilePayloads(
  images: readonly NormalizedImageAttachment[],
): GeminiAttachmentPayload[] {
  return images.slice(0, 3).map((image) => ({
    name: image.name,
    mimeType: image.mimeType,
    buffer: image.buffer,
  }));
}

export function geminiDocumentFilePayloads(
  documents: readonly NormalizedDocumentAttachment[],
): GeminiAttachmentPayload[] {
  return documents.slice(0, 2).map((doc) => ({
    name: doc.name,
    mimeType: doc.mimeType,
    buffer: doc.buffer,
  }));
}

/**
 * Đính kèm hình ảnh vào composer Gemini Web (`gemini.google.com`), tối đa 3 ảnh/lượt.
 * Gemini mount `<input type="file">` ẩn sau khi mở menu `Upload & tools`.
 */
export class GeminiAttachments {
  public async attachImages(
    page: Page,
    images: readonly NormalizedImageAttachment[],
    signal?: AbortSignal,
    driver: HumanInteractionDriver = geminiHumanDriver,
    options?: GeminiAttachmentOptions,
  ): Promise<boolean> {
    if (!images || images.length === 0) return false;
    if (signal?.aborted) {
      throw new DOMException("Gemini image attachment aborted", "AbortError");
    }

    const payloads = geminiImageFilePayloads(images);
    const menuOverlay = page.locator(
      '.cdk-overlay-pane gem-menu, .cdk-overlay-pane [role="menu"], [role="menu"][data-open]',
    );
    const isMenuOpen = (await menuOverlay.count().catch(() => 0)) > 0;
    if (!isMenuOpen) {
      const uploadBtn = page.locator(GEMINI_SELECTORS.uploadAndToolsButton).first();
      await uploadBtn.waitFor({ state: "visible", timeout: 4_000 }).catch(() => {});
      if (!(await uploadBtn.isVisible().catch(() => false))) {
        throw new Error(
          "[gemini-attachments] Không tìm thấy nút Upload & tools trên Gemini.",
        );
      }
      await driver.click(page, uploadBtn, {
        timeoutMs: 3_000,
        signal,
        allowForceFallback: false,
        allowDomClickFallback: false,
      });
    }

    const imageInput = page.locator(GEMINI_SELECTORS.imageFileInput).first();
    await imageInput
      .waitFor({ state: "attached", timeout: 3_000 })
      .catch(() => {});

    if ((await imageInput.count().catch(() => 0)) > 0) {
      const isMultiple =
        payloads.length <= 1 ||
        typeof (imageInput as { evaluate?: unknown }).evaluate !== "function"
          ? true
          : await imageInput
              .evaluate((el) => (el as HTMLInputElement).multiple)
              .catch(() => true);
      if (isMultiple) {
        await imageInput.setInputFiles(payloads);
      } else {
        const multiInput = page.locator('input[type="file"][multiple]').first();
        if ((await multiInput.count().catch(() => 0)) > 0) {
          await multiInput.setInputFiles(payloads);
        } else {
          for (const singlePayload of payloads) {
            await imageInput.setInputFiles([singlePayload]);
            await driver.pause(page, 180, 300, signal);
          }
        }
      }
      await driver.pause(page, 220, 380, signal);
      if ((await menuOverlay.count().catch(() => 0)) > 0) {
        await page.keyboard.press("Escape").catch(() => {});
      }
      await this.waitForUploadSettlement(page, payloads, signal, driver, options);
      return true;
    }

    const uploadFilesItem = page
      .locator('[role="menuitem"]')
      .filter({ hasText: /upload files|upload image|tải tệp/i })
      .first();
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 8_000 }),
      driver.click(page, uploadFilesItem, {
        timeoutMs: 3_000,
        signal,
        allowForceFallback: false,
        allowDomClickFallback: false,
      }),
    ]);
    await fileChooser.setFiles(payloads);
    await driver.pause(page, 220, 380, signal);
    if ((await menuOverlay.count().catch(() => 0)) > 0) {
      await page.keyboard.press("Escape").catch(() => {});
    }
    await this.waitForUploadSettlement(page, payloads, signal, driver, options);
    return true;
  }

  /**
   * Đính kèm tệp văn bản (vd: `conversation-history.txt`) vào composer Gemini Web.
   * Ưu tiên `<input type="file">` không giới hạn `accept="image"`, nếu không có thì đi qua menu `Upload files`.
   */
  public async attachDocuments(
    page: Page,
    documents: readonly NormalizedDocumentAttachment[],
    signal?: AbortSignal,
    driver: HumanInteractionDriver = geminiHumanDriver,
    options?: GeminiAttachmentOptions,
  ): Promise<boolean> {
    if (!documents || documents.length === 0) return false;
    if (signal?.aborted) {
      throw new DOMException("Gemini document attachment aborted", "AbortError");
    }

    const payloads = geminiDocumentFilePayloads(documents);
    const menuOverlay = page.locator(
      '.cdk-overlay-pane gem-menu, .cdk-overlay-pane [role="menu"], [role="menu"][data-open]',
    );
    const isMenuOpen = (await menuOverlay.count().catch(() => 0)) > 0;
    if (!isMenuOpen) {
      const uploadBtn = page.locator(GEMINI_SELECTORS.uploadAndToolsButton).first();
      await uploadBtn.waitFor({ state: "visible", timeout: 4_000 }).catch(() => {});
      if (!(await uploadBtn.isVisible().catch(() => false))) {
        throw new Error(
          "[gemini-attachments] Không tìm thấy nút Upload & tools trên Gemini để đính kèm tệp.",
        );
      }
      await driver.click(page, uploadBtn, {
        timeoutMs: 3_000,
        signal,
        allowForceFallback: false,
        allowDomClickFallback: false,
      });
    }

    const docInput = page.locator(GEMINI_SELECTORS.documentFileInput).first();
    await docInput
      .waitFor({ state: "attached", timeout: 2_500 })
      .catch(() => {});

    if ((await docInput.count().catch(() => 0)) > 0) {
      await docInput.setInputFiles(payloads);
      await driver.pause(page, 220, 380, signal);
      if ((await menuOverlay.count().catch(() => 0)) > 0) {
        await page.keyboard.press("Escape").catch(() => {});
      }
      await this.waitForUploadSettlement(
        page,
        payloads,
        signal,
        driver,
        options,
        "tệp đính kèm",
      );
      return true;
    }

    const uploadFilesItem = page
      .locator('[role="menuitem"]')
      .filter({ hasText: /upload files|upload file|tải tệp|tệp từ máy/i })
      .first();
    await uploadFilesItem.waitFor({ state: "visible", timeout: 3_000 }).catch(() => {});
    if (!(await uploadFilesItem.isVisible().catch(() => false))) {
      throw new Error(
        "[gemini-attachments] Không tìm thấy mục Upload files trên Gemini để đính kèm tệp văn bản.",
      );
    }

    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 8_000 }),
      driver.click(page, uploadFilesItem, {
        timeoutMs: 3_000,
        signal,
        allowForceFallback: false,
        allowDomClickFallback: false,
      }),
    ]);
    await fileChooser.setFiles(payloads);
    await driver.pause(page, 220, 380, signal);
    if ((await menuOverlay.count().catch(() => 0)) > 0) {
      await page.keyboard.press("Escape").catch(() => {});
    }
    await this.waitForUploadSettlement(
      page,
      payloads,
      signal,
      driver,
      options,
      "tệp đính kèm",
    );
    return true;
  }

  private async waitForUploadSettlement(
    page: Page,
    payloads: readonly GeminiAttachmentPayload[],
    signal?: AbortSignal,
    driver: HumanInteractionDriver = geminiHumanDriver,
    options?: GeminiAttachmentOptions,
    kindLabel: string = "ảnh",
  ): Promise<void> {
    await driver.pause(page, 240, 420, signal);
    const timeoutMs =
      options?.settlementTimeoutMs ?? DEFAULT_UPLOAD_SETTLEMENT_TIMEOUT_MS;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let lastState: GeminiUploadSettlementSnapshot = {
      settled: false,
      hasPreview: false,
      stillLoading: false,
      sendDisabled: false,
    };

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new DOMException("Gemini upload aborted", "AbortError");
      }
      const rawSnapshot = await page
        .evaluate(
          ({ previewSel, loadingSel, sendSel, errSel, errRegexSource }) => {
            const errRegex = new RegExp(errRegexSource, "i");
            const errorNodes = Array.from(
              document.querySelectorAll<HTMLElement>(errSel),
            );
            for (const node of errorNodes) {
              const rect = node.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              const text = (node.innerText || node.textContent || "").trim();
              if (text && errRegex.test(text)) {
                return {
                  settled: false,
                  hasPreview: Boolean(document.querySelector(previewSel)),
                  stillLoading: Boolean(document.querySelector(loadingSel)),
                  sendDisabled: false,
                  fatalError: text.replace(/\s+/g, " ").slice(0, 240),
                };
              }
            }

            const hasPreview = Boolean(document.querySelector(previewSel));
            const stillLoading = Boolean(document.querySelector(loadingSel));
            const sendBtn = document.querySelector<HTMLButtonElement>(sendSel);
            const sendDisabled = Boolean(sendBtn && sendBtn.disabled);
            return {
              settled: hasPreview && !stillLoading && !sendDisabled,
              hasPreview,
              stillLoading,
              sendDisabled,
            };
          },
          {
            previewSel: GEMINI_SELECTORS.attachmentPreview,
            loadingSel: GEMINI_SELECTORS.attachmentLoading,
            sendSel: GEMINI_SELECTORS.sendButton,
            errSel: GEMINI_SELECTORS.errorBanner,
            errRegexSource: UPLOAD_ERROR_TEXT_REGEX.source,
          },
        )
        .catch(
          (): GeminiUploadSettlementSnapshot => ({
            settled: false,
            hasPreview: false,
            stillLoading: false,
            sendDisabled: false,
          }),
        );

      const snapshot: GeminiUploadSettlementSnapshot =
        typeof rawSnapshot === "boolean"
          ? {
              settled: rawSnapshot,
              hasPreview: rawSnapshot,
              stillLoading: !rawSnapshot,
              sendDisabled: false,
            }
          : rawSnapshot;

      lastState = snapshot;
      if (snapshot.fatalError) {
        throw new Error(
          `[gemini-attachments] Gemini báo lỗi khi tải ${kindLabel} lên: ${snapshot.fatalError}`,
        );
      }
      if (snapshot.settled) return;
      await page.waitForTimeout(250);
    }

    const totalMb = (
      payloads.reduce((sum, item) => sum + item.buffer.length, 0) /
      (1024 * 1024)
    ).toFixed(2);
    const timeoutSec = Math.round(timeoutMs / 1000);
    throw new Error(
      `[gemini-attachments] Không thấy preview ${kindLabel} đính kèm hoàn tất sau ${timeoutSec} giây (${payloads.length} ${kindLabel}, tổng ${totalMb} MB; trạng thái cuối: hasPreview=${lastState.hasPreview}, stillLoading=${lastState.stillLoading}, sendDisabled=${lastState.sendDisabled}).`,
    );
  }
}
