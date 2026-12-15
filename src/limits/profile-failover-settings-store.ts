import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir } from "../config";
import { toRuntimeProviderId } from "./types";

const SETTINGS_FILE_NAME = "profile-failover-settings.json";

export const FAILOVER_CONFIGURABLE_PROVIDERS = [
  "ai-studio",
  "gemini",
  "chatgpt",
  "claude",
] as const;

export type FailoverConfigurableProviderId =
  (typeof FAILOVER_CONFIGURABLE_PROVIDERS)[number];

const FAILOVER_CONFIGURABLE_PROVIDER_SET = new Set<string>(
  FAILOVER_CONFIGURABLE_PROVIDERS,
);

export interface ProfileFailoverSettings {
  version: 1;
  autoSwitchProfileOnQuotaLimit: boolean;
  autoSwitchProfileOnAuthError: boolean;
  autoSwitchProviders: FailoverConfigurableProviderId[];
  loadBalanceProfiles: boolean;
  loadBalanceProviders: FailoverConfigurableProviderId[];
  updatedAt: string | null;
}

interface CachedFailoverSettings {
  filePath: string;
  mtimeMs: number;
  size: number;
  data: ProfileFailoverSettings;
}

export function sanitizeAutoSwitchProviders(
  raw: unknown,
): FailoverConfigurableProviderId[] {
  if (raw === undefined) {
    return [...FAILOVER_CONFIGURABLE_PROVIDERS];
  }
  if (!Array.isArray(raw)) {
    return [...FAILOVER_CONFIGURABLE_PROVIDERS];
  }
  const seen = new Set<FailoverConfigurableProviderId>();
  const result: FailoverConfigurableProviderId[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = toRuntimeProviderId(item);
    if (!FAILOVER_CONFIGURABLE_PROVIDER_SET.has(normalized)) continue;
    const typed = normalized as FailoverConfigurableProviderId;
    if (seen.has(typed)) continue;
    seen.add(typed);
    result.push(typed);
  }
  return result;
}

function createDefaultSettings(): ProfileFailoverSettings {
  return {
    version: 1,
    autoSwitchProfileOnQuotaLimit: false,
    autoSwitchProfileOnAuthError: false,
    autoSwitchProviders: [...FAILOVER_CONFIGURABLE_PROVIDERS],
    loadBalanceProfiles: false,
    loadBalanceProviders: [...FAILOVER_CONFIGURABLE_PROVIDERS],
    updatedAt: null,
  };
}

export function sanitizeProfileFailoverSettings(
  raw: unknown,
): ProfileFailoverSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createDefaultSettings();
  }
  const record = raw as Record<string, unknown>;
  const autoSwitchProfileOnQuotaLimit =
    record.autoSwitchProfileOnQuotaLimit === true;
  const autoSwitchProfileOnAuthError =
    record.autoSwitchProfileOnAuthError === true;
  const autoSwitchProviders = sanitizeAutoSwitchProviders(
    record.autoSwitchProviders,
  );
  const loadBalanceProfiles = record.loadBalanceProfiles === true;
  const loadBalanceProviders = sanitizeAutoSwitchProviders(
    record.loadBalanceProviders,
  );
  const updatedAt =
    typeof record.updatedAt === "string" &&
    Number.isFinite(Date.parse(record.updatedAt))
      ? record.updatedAt
      : null;
  return {
    version: 1,
    autoSwitchProfileOnQuotaLimit,
    autoSwitchProfileOnAuthError,
    autoSwitchProviders,
    loadBalanceProfiles,
    loadBalanceProviders,
    updatedAt,
  };
}

/**
 * Kho đọc và hot-reload cấu hình tự động chuyển profile khi hết hạn mức
 * hoặc mất phiên đăng nhập từ `<configDir>/profile-failover-settings.json`.
 */
export class ProfileFailoverSettingsStore {
  private static readonly defaultInstance = new ProfileFailoverSettingsStore();
  private cache: CachedFailoverSettings | null = null;

  constructor(private readonly customFilePath?: string) {}

  public static getInstance(): ProfileFailoverSettingsStore {
    return ProfileFailoverSettingsStore.defaultInstance;
  }

  public resolveFilePath(): string {
    return this.customFilePath ?? join(getConfigDir(), SETTINGS_FILE_NAME);
  }

  public read(): ProfileFailoverSettings {
    const filePath = this.resolveFilePath();
    if (!existsSync(filePath)) {
      this.cache = null;
      return createDefaultSettings();
    }
    try {
      const stats = statSync(filePath);
      if (
        this.cache &&
        this.cache.filePath === filePath &&
        this.cache.mtimeMs === stats.mtimeMs &&
        this.cache.size === stats.size
      ) {
        return this.cache.data;
      }
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      const data = sanitizeProfileFailoverSettings(parsed);
      this.cache = {
        filePath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        data,
      };
      return data;
    } catch {
      this.cache = null;
      return createDefaultSettings();
    }
  }

  public isProviderEnabled(providerId?: string): boolean {
    if (!providerId) return true;
    const normalized = toRuntimeProviderId(providerId);
    if (!FAILOVER_CONFIGURABLE_PROVIDER_SET.has(normalized)) {
      return false;
    }
    return this.read().autoSwitchProviders.includes(
      normalized as FailoverConfigurableProviderId,
    );
  }

  public isAutoSwitchEnabled(providerId?: string): boolean {
    return (
      this.read().autoSwitchProfileOnQuotaLimit === true &&
      this.isProviderEnabled(providerId)
    );
  }

  public isAuthFailoverEnabled(providerId?: string): boolean {
    return (
      this.read().autoSwitchProfileOnAuthError === true &&
      this.isProviderEnabled(providerId)
    );
  }

  public isProviderEligibleForLoadBalance(providerId?: string): boolean {
    if (!providerId) return true;
    const normalized = toRuntimeProviderId(providerId);
    if (!FAILOVER_CONFIGURABLE_PROVIDER_SET.has(normalized)) {
      return false;
    }
    return this.read().loadBalanceProviders.includes(
      normalized as FailoverConfigurableProviderId,
    );
  }

  public isLoadBalanceEnabled(providerId?: string): boolean {
    return (
      this.read().loadBalanceProfiles === true &&
      this.isProviderEligibleForLoadBalance(providerId)
    );
  }

  public save(
    patch: Partial<
      Pick<
        ProfileFailoverSettings,
        | "autoSwitchProfileOnQuotaLimit"
        | "autoSwitchProfileOnAuthError"
        | "autoSwitchProviders"
        | "loadBalanceProfiles"
        | "loadBalanceProviders"
      >
    >,
  ): ProfileFailoverSettings {
    const current = this.read();
    const next: ProfileFailoverSettings = sanitizeProfileFailoverSettings({
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
    const filePath = this.resolveFilePath();
    atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`);
    try {
      const stats = statSync(filePath);
      this.cache = {
        filePath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        data: next,
      };
    } catch {
      this.cache = null;
    }
    return next;
  }

  public clearCache(): void {
    this.cache = null;
  }
}

export const profileFailoverSettingsStore =
  ProfileFailoverSettingsStore.getInstance();
