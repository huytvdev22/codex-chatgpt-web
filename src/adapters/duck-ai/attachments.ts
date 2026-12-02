import type { Page } from "playwright-core";
import type { NormalizedImageAttachment } from "../web/normalization/canonical-types";
import { DUCK_AI_SELECTORS } from "./selectors";

export interface DuckAiAttachmentPayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export function duckAiImageFilePayloads(
  images: readonly NormalizedImageAttachment[],
): DuckAiAttachmentPayload[] {
  return images.slice(0, 3).map((image) => ({
    name: image.name,
    mimeType: image.mimeType,
    buffer: image.buffer,
  }));
}

/**
 * Đính kèm hình ảnh vào composer Duck.ai (`https://duck.ai/`), tối đa 3 ảnh/lượt.
 */
export class DuckAiAttachments {
  public async attachImages(
    page: Page,
    images: readonly NormalizedImageAttachment[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!images || images.length === 0) return false;
    if (signal?.aborted) {
      throw new DOMException("Duck.ai image attachment aborted", "AbortError");
    }

    const payloads = duckAiImageFilePayloads(images);
    const fileInput = page.locator(DUCK_AI_SELECTORS.fileInput).first();
    if ((await fileInput.count().catch(() => 0)) > 0) {
      await fileInput.setInputFiles(payloads);
      await page.waitForTimeout(350);
      return true;
    }

    const attachBtn = page.locator(DUCK_AI_SELECTORS.attachButton).first();
    if (!(await attachBtn.isVisible().catch(() => false))) {
      throw new Error(
        "[duck-ai-attachments] Không tìm thấy nút đính kèm ảnh hoặc thẻ input[type=file] trên Duck.ai.",
      );
    }

    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 8_000 }),
      attachBtn.click({ timeout: 3_000 }),
    ]);
    await fileChooser.setFiles(payloads);
    await page.waitForTimeout(350);
    return true;
  }
}
