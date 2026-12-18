import fs from "node:fs";
import path from "node:path";
import type { AssistantPaths } from "../config/paths.js";
import type { TelegramApiClient } from "./telegram-api-client.js";

export interface DownloadedInboxItem {
  filePath: string;
  kind: "image" | "document";
  originalName: string;
  sizeBytes: number;
}

function sanitizeFileName(raw: string, fallback: string): string {
  const base = path.basename(String(raw || "").trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

function formatDateFolder(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export class InboxDownloader {
  constructor(
    private readonly paths: AssistantPaths,
    private readonly apiClient: TelegramApiClient,
  ) {}

  async downloadMessageAttachments(
    botToken: string,
    message: Record<string, unknown>,
  ): Promise<DownloadedInboxItem[]> {
    const results: DownloadedInboxItem[] = [];
    const targetDir = path.join(this.paths.inboxDir, formatDateFolder());
    fs.mkdirSync(targetDir, { recursive: true });

    const photos = Array.isArray(message.photo)
      ? (message.photo as Array<{ file_id?: string; file_size?: number }>)
      : [];
    if (photos.length > 0) {
      const largest = photos[photos.length - 1];
      if (largest?.file_id) {
        const downloaded = await this.downloadByFileId(
          botToken,
          largest.file_id,
          targetDir,
          `photo_${Date.now()}.jpg`,
          "image",
        );
        if (downloaded) results.push(downloaded);
      }
    }

    const doc = message.document as { file_id?: string; file_name?: string; mime_type?: string } | undefined;
    if (doc?.file_id) {
      const isImg = String(doc.mime_type || "").startsWith("image/");
      const fallbackName = isImg ? `image_${Date.now()}.png` : `file_${Date.now()}.bin`;
      const downloaded = await this.downloadByFileId(
        botToken,
        doc.file_id,
        targetDir,
        sanitizeFileName(doc.file_name || "", fallbackName),
        isImg ? "image" : "document",
      );
      if (downloaded) results.push(downloaded);
    }

    return results;
  }

  private async downloadByFileId(
    botToken: string,
    fileId: string,
    targetDir: string,
    originalName: string,
    kind: "image" | "document",
  ): Promise<DownloadedInboxItem | null> {
    const meta = await this.apiClient.getFile(botToken, fileId);
    const remotePath = meta.result?.file_path;
    if (!meta.ok || !remotePath) {
      throw new Error(meta.error || "Không lấy được đường dẫn tệp từ Telegram.");
    }

    const buf = await this.apiClient.downloadFile(botToken, remotePath);
    const ext = path.extname(originalName) || path.extname(remotePath) || "";
    const stem = path.basename(originalName, ext);
    const uniqueName = `${Date.now()}_${sanitizeFileName(stem, "item")}${ext}`;
    const destPath = path.join(targetDir, uniqueName);
    fs.writeFileSync(destPath, buf);

    return {
      filePath: destPath,
      kind,
      originalName,
      sizeBytes: buf.length,
    };
  }
}
