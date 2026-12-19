import type { Page } from "playwright-core";
import type {
  NormalizedDocumentAttachment,
  NormalizedImageAttachment,
} from "../web/normalization/canonical-types";
import { CLAUDE_SELECTORS } from "./selectors";

export interface ClaudeAttachmentPayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export interface ClaudeAttachmentOptions {
  settlementTimeoutMs?: number;
  pollIntervalMs?: number;
}

export function claudeImageFilePayloads(
  images: readonly NormalizedImageAttachment[],
): ClaudeAttachmentPayload[] {
  return images.slice(0, 3).map((image) => ({
    name: image.name,
    mimeType: image.mimeType,
    buffer: image.buffer,
  }));
}

export function claudeDocumentFilePayloads(
  documents: readonly NormalizedDocumentAttachment[],
): ClaudeAttachmentPayload[] {
  return documents.slice(0, 2).map((doc) => ({
    name: doc.name,
    mimeType: doc.mimeType,
    buffer: doc.buffer,
  }));
}

/**
 * Đính kèm hình ảnh vào composer Claude Web (`claude.ai`) tối đa 3 ảnh mỗi lượt,
 * ưu tiên nạp trực tiếp qua `<input type="file" data-testid="file-upload">` và chờ upload hoàn tất.
 */
export class ClaudeAttachments {
  public async attachImages(
    page: Page,
    images: readonly NormalizedImageAttachment[],
    signal?: AbortSignal,
    options?: ClaudeAttachmentOptions,
  ): Promise<boolean> {
    if (!images || images.length === 0) return false;
    if (signal?.aborted) {
      throw new DOMException("Claude image attachment aborted", "AbortError");
    }

    const payloads = claudeImageFilePayloads(images);
    const directInput = page.locator(CLAUDE_SELECTORS.fileInput).first();
    if ((await directInput.count().catch(() => 0)) > 0) {
      signal?.throwIfAborted();
      await directInput.setInputFiles(payloads, { timeout: 8_000 });
      await this.waitForUploadSettlement(page, signal, options);
      return true;
    }

    const addButton = page.locator(CLAUDE_SELECTORS.attachButton).first();
    if (!(await addButton.isVisible().catch(() => false))) {
      throw new Error(
        "[claude-attachments] Không tìm thấy input upload hoặc nút đính kèm trên Claude Web.",
      );
    }

    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 8_000 }),
      addButton.click({ timeout: 3_000 }),
    ]);
    signal?.throwIfAborted();
    if (payloads.length > 1 && !fileChooser.isMultiple()) {
      throw new Error(
        "[claude-attachments] File chooser không hỗ trợ đính kèm nhiều ảnh cùng lúc.",
      );
    }
    await fileChooser.setFiles(payloads, { timeout: 8_000 });
    await page.keyboard?.press("Escape").catch(() => {});
    await this.waitForUploadSettlement(page, signal, options);
    return true;
  }

  /**
   * Đính kèm tệp văn bản (vd: `conversation-history.txt`) vào composer Claude Web.
   */
  public async attachDocuments(
    page: Page,
    documents: readonly NormalizedDocumentAttachment[],
    signal?: AbortSignal,
    options?: ClaudeAttachmentOptions,
  ): Promise<boolean> {
    if (!documents || documents.length === 0) return false;
    if (signal?.aborted) {
      throw new DOMException("Claude document attachment aborted", "AbortError");
    }

    const payloads = claudeDocumentFilePayloads(documents);
    const directInput = page.locator(CLAUDE_SELECTORS.fileInput).first();
    if ((await directInput.count().catch(() => 0)) > 0) {
      signal?.throwIfAborted();
      await directInput.setInputFiles(payloads, { timeout: 8_000 });
      await this.waitForUploadSettlement(page, signal, options);
      return true;
    }

    const addButton = page.locator(CLAUDE_SELECTORS.attachButton).first();
    if (!(await addButton.isVisible().catch(() => false))) {
      throw new Error(
        "[claude-attachments] Không tìm thấy input upload hoặc nút đính kèm trên Claude Web.",
      );
    }

    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 8_000 }),
      addButton.click({ timeout: 3_000 }),
    ]);
    signal?.throwIfAborted();
    await fileChooser.setFiles(payloads, { timeout: 8_000 });
    await page.keyboard?.press("Escape").catch(() => {});
    await this.waitForUploadSettlement(page, signal, options);
    return true;
  }

  private async waitForUploadSettlement(
    page: Page,
    signal?: AbortSignal,
    options?: ClaudeAttachmentOptions,
  ): Promise<void> {
    const timeoutMs = options?.settlementTimeoutMs ?? 15_000;
    const pollIntervalMs = options?.pollIntervalMs ?? 250;
    const initialDelayMs = Math.min(400, Math.max(0, Math.floor(timeoutMs / 3)));
    if (initialDelayMs > 0 && typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(initialDelayMs);
    }

    const deadline = Date.now() + Math.max(0, timeoutMs);
    let instantPolls = 0;

    while (true) {
      if (signal?.aborted) {
        throw new DOMException("Claude upload aborted", "AbortError");
      }
      if (typeof page.isClosed === "function" && page.isClosed()) {
        throw new Error("[claude-attachments] Trang Claude đã đóng trước khi upload ảnh xong.");
      }

      const status = await page
        .evaluate(
          ({ noticesSelector }) => {
            for (const notice of document.querySelectorAll<HTMLElement>(noticesSelector)) {
              const rect = notice.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              const text = (notice.innerText || notice.textContent || "").trim();
              if (text && /failed|error|unsupported|too large|limit/i.test(text)) {
                return { error: text };
              }
            }
            const progress = document.querySelector('[role="progressbar"], [aria-busy="true"]');
            return { uploading: Boolean(progress) };
          },
          { noticesSelector: CLAUDE_SELECTORS.notices },
        )
        .catch(() => ({ uploading: false }));

      if ("error" in status && status.error) {
        throw new Error(`[claude-attachments] Lỗi tải ảnh lên Claude: ${status.error}`);
      }
      if (!status.uploading) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(`[claude-attachments] Quá thời gian chờ tải ảnh lên Claude (${timeoutMs}ms).`);
      }

      const t0 = Date.now();
      await page.waitForTimeout(pollIntervalMs);
      if (Date.now() - t0 < 10) {
        instantPolls += 1;
        if (instantPolls >= 5) return;
      }
    }
  }
}
