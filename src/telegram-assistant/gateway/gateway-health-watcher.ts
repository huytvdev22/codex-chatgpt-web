import type { SettingsStore } from "../config/settings-store.js";
import type { AuditStore } from "../db/audit-store.js";

export interface GatewayLimitCredits {
  hasCredits?: boolean;
  unlimited?: boolean;
  balance?: string | number | null;
  remaining?: string | number | null;
  unit?: string | null;
}

export interface GatewayLimitWindow {
  id?: string;
  usedPercent?: number;
  remainingPercent?: number;
  percentUsed?: number | null;
  label?: string;
  usedText?: string | null;
  remainingText?: string | null;
  resetAt?: string | number | null;
  resetText?: string | null;
  severity?: string | null;
}

export interface GatewayLimitEntry {
  providerId: string;
  profileId: string;
  profileName: string;
  status: string;
  isActive?: boolean;
  support?: string;
  planName?: string | null;
  rawSummary?: string | null;
  credits?: GatewayLimitCredits | string | number | null;
  maxUsedPercent: number;
  windows: GatewayLimitWindow[];
}

function isFinitePercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function resolveRawUsedPercent(raw: {
  usedPercent?: number | null;
  percentUsed?: number | null;
  remainingPercent?: number | null;
  percentRemaining?: number | null;
}): number | null {
  if (isFinitePercent(raw.usedPercent)) return raw.usedPercent;
  if (isFinitePercent(raw.percentUsed)) return raw.percentUsed;
  const remaining = isFinitePercent(raw.remainingPercent)
    ? raw.remainingPercent
    : isFinitePercent(raw.percentRemaining)
      ? raw.percentRemaining
      : null;
  if (remaining !== null) return 100 - remaining;
  return null;
}

function normalizeLimitWindow(raw: {
  id?: string;
  usedPercent?: number | null;
  remainingPercent?: number | null;
  percentRemaining?: number | null;
  percentUsed?: number | null;
  label?: string;
  usedText?: string | null;
  remainingText?: string | null;
  resetAt?: string | number | null;
  resetText?: string | null;
  severity?: string | null;
}): GatewayLimitWindow {
  const resolvedUsed = resolveRawUsedPercent(raw);
  const remaining = isFinitePercent(raw.remainingPercent)
    ? raw.remainingPercent
    : isFinitePercent(raw.percentRemaining)
      ? raw.percentRemaining
      : undefined;

  return {
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    ...(raw.label !== undefined ? { label: raw.label } : {}),
    percentUsed: resolvedUsed,
    ...(resolvedUsed !== null ? { usedPercent: resolvedUsed } : {}),
    ...(remaining !== undefined ? { remainingPercent: remaining } : {}),
    ...(raw.usedText !== undefined ? { usedText: raw.usedText } : {}),
    ...(raw.remainingText !== undefined ? { remainingText: raw.remainingText } : {}),
    ...(raw.resetAt !== undefined ? { resetAt: raw.resetAt } : {}),
    ...(raw.resetText !== undefined ? { resetText: raw.resetText } : {}),
    ...(raw.severity !== undefined ? { severity: raw.severity } : {}),
  };
}

export interface GatewayLimitsResult {
  ok: boolean;
  entries: GatewayLimitEntry[];
  error?: string;
}

export interface GatewayHealthSnapshot {
  checkedAt: string | null;
  online: boolean;
  version: string | null;
  activeHttpTurns: number;
  activeBrowserTurns: number;
  error: string | null;
  profileIssues: Array<{
    providerId: string;
    profileId: string;
    profileName: string;
    status: string;
  }>;
  limitWarnings: Array<{
    providerId: string;
    profileName: string;
    usedPercent: number;
  }>;
}

export class GatewayHealthWatcher {
  private timer: NodeJS.Timeout | null = null;
  private alertedKeys = new Set<string>();
  private snapshot: GatewayHealthSnapshot = {
    checkedAt: null,
    online: false,
    version: null,
    activeHttpTurns: 0,
    activeBrowserTurns: 0,
    error: null,
    profileIssues: [],
    limitWarnings: [],
  };

  constructor(
    private readonly settingsStore: SettingsStore,
    private readonly auditStore: AuditStore,
    private readonly onAlert: (title: string, body: string) => Promise<void> | void,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  ) {}

  getSnapshot(): GatewayHealthSnapshot {
    return structuredClone(this.snapshot);
  }

  start(): void {
    this.stop();
    const pollSec = this.settingsStore.getInternal().gateway.healthPollIntervalSec;
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, pollSec * 1000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async fetchLimits(): Promise<GatewayLimitsResult> {
    const baseUrl = this.settingsStore.getInternal().gateway.baseUrl;
    try {
      const limitsRes = await this.fetchImpl(`${baseUrl}/v1/limits`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!limitsRes.ok) {
        return { ok: false, entries: [], error: `HTTP ${limitsRes.status}` };
      }
      type RawLimitWindow = {
        id?: string;
        usedPercent?: number | null;
        remainingPercent?: number | null;
        percentRemaining?: number | null;
        percentUsed?: number | null;
        label?: string;
        usedText?: string | null;
        remainingText?: string | null;
        resetAt?: string | number | null;
        resetText?: string | null;
        severity?: string | null;
      };
      type RawLimitItem = {
        providerId?: string;
        profileId?: string;
        profileName?: string;
        status?: string;
        isActive?: boolean;
        support?: string;
        planName?: string | null;
        rawSummary?: string | null;
        credits?: GatewayLimitCredits | string | number | null;
        windows?: RawLimitWindow[];
        buckets?: RawLimitWindow[];
      };
      const limitsData = (await limitsRes.json()) as {
        data?: RawLimitItem[];
        entries?: RawLimitItem[];
      };
      const rawItems = Array.isArray(limitsData.data)
        ? limitsData.data
        : Array.isArray(limitsData.entries)
          ? limitsData.entries
          : [];
      const entries: GatewayLimitEntry[] = rawItems.map((entry) => {
        const providerId = String(entry.providerId || "");
        const profileId = String(entry.profileId || "default");
        const profileName = String(entry.profileName || profileId);
        const status = String(entry.status || "");
        const rawWindows = Array.isArray(entry.buckets)
          ? entry.buckets
          : Array.isArray(entry.windows)
            ? entry.windows
            : [];
        const windows: GatewayLimitWindow[] = rawWindows.map((w) => normalizeLimitWindow(w));
        const maxUsedPercent =
          entry.support === "unsupported"
            ? 0
            : Math.max(
                0,
                ...windows.map((w) =>
                  w.id?.toLowerCase() === "credits" || w.label?.trim().toLowerCase() === "credits"
                    ? 0
                    : typeof w.usedPercent === "number"
                      ? w.usedPercent
                      : 0,
                ),
              );
        return {
          providerId,
          profileId,
          profileName,
          status,
          ...(typeof entry.isActive === "boolean" ? { isActive: entry.isActive } : {}),
          ...(typeof entry.support === "string" ? { support: entry.support } : {}),
          ...(entry.planName !== undefined ? { planName: entry.planName } : {}),
          ...(entry.rawSummary !== undefined ? { rawSummary: entry.rawSummary } : {}),
          ...(entry.credits !== undefined ? { credits: entry.credits } : {}),
          maxUsedPercent,
          windows,
        };
      });
      return { ok: true, entries };
    } catch (err) {
      return {
        ok: false,
        entries: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async pollOnce(): Promise<GatewayHealthSnapshot> {
    const settings = this.settingsStore.getInternal();
    const baseUrl = settings.gateway.baseUrl;
    const threshold = settings.gateway.limitWarnThresholdPercent;
    const checkedAt = new Date().toISOString();

    try {
      const healthRes = await this.fetchImpl(`${baseUrl}/healthz`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!healthRes.ok) {
        throw new Error(`HTTP ${healthRes.status}`);
      }
      const health = (await healthRes.json()) as {
        version?: string;
        active_http_turns?: number;
        active_browser_turns?: number;
      };

      const wasOffline = this.alertedKeys.has("gateway:offline");
      if (wasOffline) {
        this.alertedKeys.delete("gateway:offline");
        await this.emitAlert(
          "codex-chatgpt-web đã trực tuyến trở lại",
          `Gateway (${baseUrl}) đã kết nối lại bình thường.`,
        );
      }

      const profileIssues: GatewayHealthSnapshot["profileIssues"] = [];
      const limitWarnings: GatewayHealthSnapshot["limitWarnings"] = [];

      const limitsResult = await this.fetchLimits();
      if (limitsResult.ok) {
        const currentIssueKeys = new Set<string>();
        for (const entry of limitsResult.entries) {
          const { providerId, profileId, profileName, status: st, maxUsedPercent: maxUsed } = entry;

          if (st === "signed_out" || st === "challenge" || st === "error") {
            profileIssues.push({ providerId, profileId, profileName, status: st });
            const alertKey = `issue:${providerId}:${profileId}:${st}`;
            currentIssueKeys.add(alertKey);
            if (!this.alertedKeys.has(alertKey)) {
              this.alertedKeys.add(alertKey);
              await this.emitAlert(
                `Cảnh báo phiên Web AI (${providerId})`,
                `Profile "${profileName}" đang ở trạng thái: ${st}. Hãy mở codex-chatgpt-web để đăng nhập/xác minh lại.`,
              );
            }
          }

          if (maxUsed >= threshold) {
            limitWarnings.push({ providerId, profileName, usedPercent: Math.round(maxUsed) });
            const warnKey = `limit:${providerId}:${profileId}`;
            currentIssueKeys.add(warnKey);
            if (!this.alertedKeys.has(warnKey)) {
              this.alertedKeys.add(warnKey);
              await this.emitAlert(
                `Sắp chạm hạn mức ${providerId}`,
                `Profile "${profileName}" đã dùng ${Math.round(maxUsed)}% quota (ngưỡng cảnh báo ${threshold}%).`,
              );
            }
          }
        }

        for (const oldKey of Array.from(this.alertedKeys)) {
          if ((oldKey.startsWith("issue:") || oldKey.startsWith("limit:")) && !currentIssueKeys.has(oldKey)) {
            this.alertedKeys.delete(oldKey);
          }
        }
      }

      this.snapshot = {
        checkedAt,
        online: true,
        version: health.version ?? null,
        activeHttpTurns: Number(health.active_http_turns || 0),
        activeBrowserTurns: Number(health.active_browser_turns || 0),
        error: null,
        profileIssues,
        limitWarnings,
      };
      return this.getSnapshot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.snapshot = {
        checkedAt,
        online: false,
        version: null,
        activeHttpTurns: 0,
        activeBrowserTurns: 0,
        error: msg,
        profileIssues: [],
        limitWarnings: [],
      };

      if (!this.alertedKeys.has("gateway:offline")) {
        this.alertedKeys.add("gateway:offline");
        await this.emitAlert(
          "codex-chatgpt-web đang Offline",
          `Không thể kết nối tới ${baseUrl}/healthz (${msg}). Hãy kiểm tra Electron Launcher.`,
        );
      }
      return this.getSnapshot();
    }
  }

  private async emitAlert(title: string, body: string): Promise<void> {
    this.auditStore.log({
      kind: "gateway.alert",
      actor: "gateway-watcher",
      summary: `${title}: ${body}`,
    });
    try {
      await this.onAlert(title, body);
    } catch {
      // Bỏ qua lỗi gửi thông báo để không ngắt vòng lặp watcher.
    }
  }
}
