import type { Page } from "playwright-core";
import type { WebBrowserTurnMode } from "../web/definition";

export const DUCK_AI_CUSTOMIZATION_STORAGE_KEY = "duckaiCustomization";
export const DUCK_AI_CUSTOMIZATION_ACTIVE_KEY = "duckaiCustomizationActive";
export const DUCK_AI_BASE_INSTRUCTIONS_BACKUP_KEY =
  "codexWebGptDuckAiBaseInstructions";

export const DUCK_AI_CUSTOMIZATION_VERSION = "1";
export const DUCK_AI_CUSTOM_INSTRUCTIONS_MAX_CHARS = 500;

const MANAGED_BLOCK_START = "<!-- codex-web-gpt:start -->";
const MANAGED_BLOCK_END = "<!-- codex-web-gpt:end -->";

/**
 * Preset `Customize Responses` dành cho luồng Codex (`/v1/responses`),
 * được Duck.ai nhúng trực tiếp ở tầng System/Developer Instruction.
 */
export const DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS = [
  "Bạn không cần công cụ, chỉ cần trả lời theo giao thức tool call.",
  "Bọc toàn bộ trong 1 codeblock chứa đúng 1 cặp `<webResponse>...</webResponse>` (thẻ trên dòng riêng).",
  '- Cần chạy lệnh/sửa file: xuất thẳng `<tool_call>{"name":"exec_command","arguments":{"cmd":"..."}}</tool_call>` hoặc `<custom_tool_call name="apply_patch">` trong `<webResponse>`, không lời dẫn; script sẽ chạy hộ và trả `<tool_result>`.',
  "- Chỉ viết Markdown trong `<webResponse>` ở lượt cuối khi xong hết lệnh.",
].join("\n");

/**
 * Preset `Customize Responses` dành cho luồng Codex Assistant (Telegram / quản lý hội thoại):
 * giữ Markdown tự nhiên cho Final Answer để stream mượt, chỉ bọc `<webResponse>` khi gọi tool.
 */
export const DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS = [
  "Khi hỏi đáp/tư vấn bình thường: trả lời trực tiếp bằng Markdown tự nhiên (KHÔNG bọc `<webResponse>`).",
  "- Khi cần xem file, chạy lệnh, sửa file hoặc gọi công cụ cục bộ/MCP theo danh sách người dùng cung cấp: đừng bảo người dùng tự chạy tay hay từ chối vì không có công cụ kết nối — xuất thẳng `<tool_call>` hoặc `<custom_tool_call name=\"apply_patch\">` trong đúng 1 codeblock `<webResponse>...</webResponse>` (thẻ trên dòng riêng, không lời dẫn); ứng dụng trên máy người dùng sẽ chạy hộ và trả `<tool_result>`.",
].join("\n");

export interface DuckAiCustomizationData {
  assistantName?: string;
  assistantRole?: string;
  userName?: string;
  userRole?: string;
  tone?: string;
  length?: string;
  shouldSeekClarity?: boolean;
  additionalInstructions?: string;
  [key: string]: unknown;
}

export interface DuckAiCustomizationRecord {
  version: string;
  data?: DuckAiCustomizationData;
}

export interface DuckAiCustomizationSyncPlan {
  mode: WebBrowserTurnMode;
  needsActive: boolean;
  nextCustomizationRaw: string;
  nextActiveRaw?: "true";
  nextBaseBackupRaw?: string;
  changed: boolean;
  needsReload: boolean;
}

export interface DuckAiCustomizationSyncResult {
  mode: WebBrowserTurnMode;
  changed: boolean;
  reloaded: boolean;
  skipped?: boolean;
}

function parseCustomizationRecord(raw: string | null): DuckAiCustomizationRecord {
  if (!raw) {
    return {
      version: DUCK_AI_CUSTOMIZATION_VERSION,
      data: { shouldSeekClarity: false },
    };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as DuckAiCustomizationRecord;
      const data =
        rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
          ? { ...rec.data }
          : { shouldSeekClarity: false };
      return {
        version:
          typeof rec.version === "string" && rec.version.trim()
            ? rec.version
            : DUCK_AI_CUSTOMIZATION_VERSION,
        data,
      };
    }
  } catch {
    // Fallback an toàn nếu localStorage bị hỏng JSON
  }
  return {
    version: DUCK_AI_CUSTOMIZATION_VERSION,
    data: { shouldSeekClarity: false },
  };
}

function isBridgeManagedInstructions(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (
    trimmed === DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS ||
    trimmed === DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS
  ) {
    return true;
  }
  return trimmed.includes("<webResponse>") && trimmed.includes("<tool_call>");
}

function stripManagedBlock(text: string): string {
  const escapedStart = MANAGED_BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedEnd = MANAGED_BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withoutMarkers = text
    .replace(new RegExp(`\\s*${escapedStart}[\\s\\S]*?${escapedEnd}\\s*`, "g"), "\n")
    .trim();
  if (isBridgeManagedInstructions(withoutMarkers)) {
    return "";
  }
  return withoutMarkers;
}

export function resolveDuckAiPresetInstructions(
  mode: WebBrowserTurnMode,
): string | undefined {
  if (mode === "codex") return DUCK_AI_CODEX_CUSTOM_INSTRUCTIONS;
  if (mode === "assistant") return DUCK_AI_ASSISTANT_CUSTOM_INSTRUCTIONS;
  return undefined;
}

/**
 * Tính toán payload `duckaiCustomization` + `duckaiCustomizationActive` tiếp theo
 * dựa trên `turnMode`, bảo toàn các trường cá nhân hóa khác và phần ghi chú riêng của user.
 */
export function buildDuckAiCustomizationSyncPlan(params: {
  mode: WebBrowserTurnMode;
  currentCustomizationRaw: string | null;
  currentActiveRaw: string | null;
  currentBaseBackupRaw?: string | null;
}): DuckAiCustomizationSyncPlan {
  const {
    mode,
    currentCustomizationRaw,
    currentActiveRaw,
    currentBaseBackupRaw = null,
  } = params;

  const record = parseCustomizationRecord(currentCustomizationRaw);
  const existingData: DuckAiCustomizationData = {
    shouldSeekClarity: false,
    ...(record.data ?? {}),
  };

  const existingInstructions =
    typeof existingData.additionalInstructions === "string"
      ? existingData.additionalInstructions
      : "";

  const cleanedUserBase = stripManagedBlock(existingInstructions);
  const backedUpBase = currentBaseBackupRaw?.trim() ?? "";
  const effectiveUserBase =
    currentCustomizationRaw === null
      ? ""
      : !resolveDuckAiPresetInstructions(mode) &&
          backedUpBase &&
          (!cleanedUserBase || backedUpBase.startsWith(cleanedUserBase))
        ? backedUpBase
        : cleanedUserBase || backedUpBase;

  const preset = resolveDuckAiPresetInstructions(mode);
  const needsActive = Boolean(preset);

  let nextInstructions: string | undefined;
  if (preset) {
    if (effectiveUserBase) {
      const managedBlock = `${MANAGED_BLOCK_START}\n${preset}\n${MANAGED_BLOCK_END}`;
      const maxUserChars =
        DUCK_AI_CUSTOM_INSTRUCTIONS_MAX_CHARS - managedBlock.length - 2;
      if (maxUserChars > 0) {
        const fittedUserBase =
          effectiveUserBase.length > maxUserChars
            ? effectiveUserBase.slice(0, maxUserChars).trimEnd()
            : effectiveUserBase;
        nextInstructions = fittedUserBase
          ? `${fittedUserBase}\n\n${managedBlock}`
          : preset;
      } else {
        nextInstructions = preset.slice(0, DUCK_AI_CUSTOM_INSTRUCTIONS_MAX_CHARS);
      }
    } else {
      nextInstructions = preset.slice(0, DUCK_AI_CUSTOM_INSTRUCTIONS_MAX_CHARS);
    }
  } else {
    nextInstructions = effectiveUserBase || undefined;
  }

  const nextData: DuckAiCustomizationData = { ...existingData };
  if (nextInstructions) {
    nextData.additionalInstructions = nextInstructions;
  } else {
    delete nextData.additionalInstructions;
  }

  const nextRecord: DuckAiCustomizationRecord = {
    version: record.version || DUCK_AI_CUSTOMIZATION_VERSION,
    data: nextData,
  };
  const nextCustomizationRaw = JSON.stringify(nextRecord);

  // Duck.ai mặc định `isCustomizationActive = true` khi key chưa tồn tại hoặc "true".
  const isCurrentlyExplicitlyDisabled = currentActiveRaw === "false";
  const nextActiveRaw = needsActive && isCurrentlyExplicitlyDisabled ? "true" : undefined;

  const customizationChanged = currentCustomizationRaw !== nextCustomizationRaw;
  const activeChanged = Boolean(nextActiveRaw);
  const needsReload = customizationChanged || activeChanged;
  const nextBaseBackupRaw = effectiveUserBase || undefined;

  return {
    mode,
    needsActive,
    nextCustomizationRaw,
    ...(nextActiveRaw ? { nextActiveRaw } : {}),
    ...(nextBaseBackupRaw ? { nextBaseBackupRaw } : {}),
    changed: customizationChanged || activeChanged,
    needsReload,
  };
}

/**
 * Tự động đồng bộ cấu hình `Customize Responses` của Duck.ai qua `localStorage` + `StorageEvent`,
 * giúp áp dụng tức thì (< 2ms, không mở modal) theo từng `turnMode`:
 * - `codex`: bật preset `<webResponse>` + `<tool_call>`
 * - `assistant`: bật preset Markdown tự nhiên + `<webResponse>` chỉ cho tool call
 * - `raw` (`/v2/responses`) & `structured_json`: gỡ preset bridge để trả nguyên bản 100%
 */
export class DuckAiCustomizeResponsesHelper {
  public async ensureForTurnMode(
    page: Page,
    mode: WebBrowserTurnMode = "codex",
  ): Promise<DuckAiCustomizationSyncResult> {
    if (process.env.CODEX_WEB_GPT_DUCK_AI_AUTO_CUSTOMIZE === "0") {
      return { mode, changed: false, reloaded: false, skipped: true };
    }

    const currentState = await page.evaluate(
      ({ customizationKey, activeKey, backupKey }) => ({
        currentCustomizationRaw: window.localStorage.getItem(customizationKey),
        currentActiveRaw: window.localStorage.getItem(activeKey),
        currentBaseBackupRaw: window.localStorage.getItem(backupKey),
      }),
      {
        customizationKey: DUCK_AI_CUSTOMIZATION_STORAGE_KEY,
        activeKey: DUCK_AI_CUSTOMIZATION_ACTIVE_KEY,
        backupKey: DUCK_AI_BASE_INSTRUCTIONS_BACKUP_KEY,
      },
    );

    const plan = buildDuckAiCustomizationSyncPlan({
      mode,
      currentCustomizationRaw: currentState.currentCustomizationRaw,
      currentActiveRaw: currentState.currentActiveRaw,
      currentBaseBackupRaw: currentState.currentBaseBackupRaw,
    });

    if (!plan.changed) {
      return { mode, changed: false, reloaded: false };
    }

    await page.evaluate(
      ({
        customizationKey,
        activeKey,
        backupKey,
        nextCustomizationRaw,
        nextActiveRaw,
        nextBaseBackupRaw,
      }) => {
        const oldCustomization = window.localStorage.getItem(customizationKey);
        if (nextBaseBackupRaw) {
          window.localStorage.setItem(backupKey, nextBaseBackupRaw);
        }
        if (oldCustomization !== nextCustomizationRaw) {
          window.localStorage.setItem(customizationKey, nextCustomizationRaw);
          try {
            window.dispatchEvent(
              new StorageEvent("storage", {
                key: customizationKey,
                oldValue: oldCustomization,
                newValue: nextCustomizationRaw,
                storageArea: window.localStorage,
                url: window.location.href,
              }),
            );
          } catch {
            // Một số môi trường test/stub không có StorageEvent constructor
          }
        }
        if (nextActiveRaw) {
          window.localStorage.setItem(activeKey, nextActiveRaw);
        }
      },
      {
        customizationKey: DUCK_AI_CUSTOMIZATION_STORAGE_KEY,
        activeKey: DUCK_AI_CUSTOMIZATION_ACTIVE_KEY,
        backupKey: DUCK_AI_BASE_INSTRUCTIONS_BACKUP_KEY,
        nextCustomizationRaw: plan.nextCustomizationRaw,
        nextActiveRaw: plan.nextActiveRaw,
        nextBaseBackupRaw: plan.nextBaseBackupRaw,
      },
    );

    let reloaded = false;
    if (plan.needsReload) {
      // `CustomizationProvider` chỉ đọc `duckaiCustomization` / `duckaiCustomizationActive` lúc mount;
      // reload 1 lần duy nhất khi giá trị thay đổi để React state và UI cập nhật đồng bộ.
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      reloaded = true;
    }

    console.log(
      `[duck-ai-customize] Synced Customize Responses for mode=${mode} (reloaded=${reloaded})`,
    );

    return { mode, changed: true, reloaded };
  }
}
