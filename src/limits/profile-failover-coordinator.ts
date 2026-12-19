import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfigDir } from "../config";
import {
  readLauncherBrowserHostDescriptor,
  type LauncherDescriptorProviderProfiles,
} from "../launcher-browser-host";
import { ModelConfigStore } from "../models/model-config-store";
import { LimitStore } from "./limit-store";
import {
  buildProfileCooldownKey,
  formatResetRemainingText,
  parseQuotaResetDelayMs,
  ProfileCooldownStore,
} from "./profile-cooldown-store";
import { ProfileQuotaCycleStore } from "./profile-quota-cycle-store";
import { ProfileFailoverSettingsStore } from "./profile-failover-settings-store";
import { ThreadProfileBindingStore } from "./thread-profile-binding-store";
import {
  buildLimitEntryKey,
  toLauncherProviderId,
  toRuntimeProviderId,
  type ProviderLimitBucket,
  type StoredProfileLimitRecord,
} from "./types";

const DEFAULT_ACTIVE_LIMIT_STALE_MS = 6 * 60 * 60 * 1000;

export interface InitialProfileResolution {
  profileId: string | undefined;
  pinnedByCaller: boolean;
  switchedFromStickyOrActive: boolean;
  loadBalanced?: boolean;
  eligibleProfileIds: string[];
}

export interface QuotaFailureHandlingResult {
  shouldFailover: boolean;
  failedProfileId: string;
  nextProfileId?: string;
}

export interface AuthFailureHandlingResult {
  shouldFailover: boolean;
  failedProfileId: string;
  nextProfileId?: string;
}

export type ResolvedDescriptorProfiles = LauncherDescriptorProviderProfiles & {
  descriptorCreatedAt?: string;
};

export function normalizeFailoverModelSlug(
  providerId: string,
  modelId?: string,
): string {
  const cleanProvider = providerId.trim().toLowerCase();
  const cleanModel = (modelId ?? "").trim().toLowerCase();
  if (!cleanModel) return "default";
  if (cleanProvider && cleanModel.startsWith(`${cleanProvider}/`)) {
    return cleanModel.slice(cleanProvider.length + 1).trim() || "default";
  }
  const slashIdx = cleanModel.indexOf("/");
  if (slashIdx >= 0) {
    return cleanModel.slice(slashIdx + 1).trim() || "default";
  }
  return cleanModel;
}

function defaultResolveDescriptorProfiles(
  providerId: string,
  explicitDescriptorPath?: string,
): ResolvedDescriptorProfiles | null {
  const candidates = [
    ...(explicitDescriptorPath ? [explicitDescriptorPath] : []),
    join(getConfigDir(), "runtime", "launcher-browser.json"),
    join(homedir(), ".codex-m365-copilot", "runtime", "launcher-browser.json"),
    join(homedir(), ".codex-chatgpt-web", "runtime", "launcher-browser.json"),
  ];
  const descriptorPath = candidates.find((candidate) => existsSync(candidate));
  if (!descriptorPath) return null;
  try {
    const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
    const launcherId = toLauncherProviderId(providerId);
    const group =
      descriptor.providerProfiles?.[launcherId] ??
      descriptor.providerProfiles?.[providerId];
    return group
      ? {
          ...group,
          descriptorCreatedAt: descriptor.createdAt,
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * Điều phối lựa chọn profile đầu lượt, ghi nhận cooldown bị động khi gặp
 * lỗi hết hạn mức (`insufficient_quota`) hoặc trạng thái `signed_out` khi
 * mất phiên đăng nhập (`authentication_error`), và tự động failover sang
 * profile khác đã đăng nhập chưa bị limit/signed-out khi cờ cấu hình được bật.
 */
export class ProfileFailoverCoordinator {
  private static readonly defaultInstance = new ProfileFailoverCoordinator();
  private readonly inFlightCounts = new Map<string, number>();
  private readonly lastLoadBalancedProfileByModel = new Map<string, string>();

  constructor(
    private readonly settingsStore: ProfileFailoverSettingsStore = ProfileFailoverSettingsStore.getInstance(),
    private readonly cooldownStore: ProfileCooldownStore = ProfileCooldownStore.getInstance(),
    private readonly threadProfileStore: ThreadProfileBindingStore = new ThreadProfileBindingStore(),
    private readonly limitStore: LimitStore = LimitStore.getInstance(),
    private readonly profilesResolver: (
      providerId: string,
      explicitDescriptorPath?: string,
    ) => ResolvedDescriptorProfiles | null = defaultResolveDescriptorProfiles,
    private readonly cycleStore: ProfileQuotaCycleStore = ProfileQuotaCycleStore.getInstance(),
    private readonly modelSupportChecker: (
      providerId: string,
      modelId: string,
      profileId: string,
    ) => "supported" | "unsupported" | "unknown" = (providerId, modelId, profileId) =>
      ModelConfigStore.getInstance().getProfileSupportForModel(
        providerId,
        modelId,
        profileId,
      ),
  ) {}

  private filterProfilesSupportingModel(
    providerId: string,
    modelId: string,
    profileIds: string[],
  ): string[] {
    if (profileIds.length === 0) return profileIds;
    const supported = profileIds.filter(
      (profileId) =>
        this.modelSupportChecker(providerId, modelId, profileId) !== "unsupported",
    );
    return supported.length > 0 ? supported : profileIds;
  }

  public static getInstance(): ProfileFailoverCoordinator {
    return ProfileFailoverCoordinator.defaultInstance;
  }

  public isAutoSwitchEnabled(providerId?: string): boolean {
    return this.settingsStore.isAutoSwitchEnabled(providerId);
  }

  public isAuthFailoverEnabled(providerId?: string): boolean {
    return this.settingsStore.isAuthFailoverEnabled(providerId);
  }

  public isLoadBalanceEnabled(providerId?: string): boolean {
    return this.settingsStore.isLoadBalanceEnabled(providerId);
  }

  public acquireInFlight(
    providerId: string,
    profileId: string | undefined,
    modelId: string,
  ): () => void {
    const cleanProfile = profileId?.trim().toLowerCase();
    if (!cleanProfile) return () => {};
    const modelSlug = normalizeFailoverModelSlug(providerId, modelId);
    const key = buildProfileCooldownKey(providerId, cleanProfile, modelSlug);
    this.inFlightCounts.set(key, (this.inFlightCounts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.inFlightCounts.get(key) ?? 0) - 1;
      if (next <= 0) {
        this.inFlightCounts.delete(key);
      } else {
        this.inFlightCounts.set(key, next);
      }
    };
  }

  public getInFlightCount(
    providerId: string,
    profileId: string,
    modelId: string,
  ): number {
    const cleanProfile = profileId.trim().toLowerCase();
    if (!cleanProfile) return 0;
    const modelSlug = normalizeFailoverModelSlug(providerId, modelId);
    const key = buildProfileCooldownKey(providerId, cleanProfile, modelSlug);
    return this.inFlightCounts.get(key) ?? 0;
  }

  public resolveInitialProfile(params: {
    providerId: string;
    modelId: string;
    threadId?: string;
    explicitProfileId?: string;
    descriptorPath?: string;
    allowLoadBalance?: boolean;
    ignoreStickyForLoadBalance?: boolean;
    nowMs?: number;
  }): InitialProfileResolution {
    const cleanExplicit = params.explicitProfileId?.trim().toLowerCase();
    if (cleanExplicit) {
      return {
        profileId: cleanExplicit,
        pinnedByCaller: true,
        switchedFromStickyOrActive: false,
        eligibleProfileIds: [cleanExplicit],
      };
    }

    const nowMs = params.nowMs ?? Date.now();
    const modelSlug = normalizeFailoverModelSlug(
      params.providerId,
      params.modelId,
    );
    const group = this.profilesResolver(
      params.providerId,
      params.descriptorPath,
    );
    if (!group || !Array.isArray(group.profiles) || group.profiles.length === 0) {
      const sticky = this.threadProfileStore.get(
        params.threadId,
        params.providerId,
      );
      return {
        profileId: sticky?.profileId,
        pinnedByCaller: false,
        switchedFromStickyOrActive: false,
        eligibleProfileIds: sticky ? [sticky.profileId] : [],
      };
    }

    const quotaSwitchEnabled = this.settingsStore.isAutoSwitchEnabled(
      params.providerId,
    );
    const authSwitchEnabled = this.settingsStore.isAuthFailoverEnabled(
      params.providerId,
    );
    const profileAuthById = new Map<string, boolean>();
    for (const entry of group.profiles) {
      profileAuthById.set(entry.id, entry.authenticated === true && entry.disabled !== true);
    }

    const authenticatedProfiles = group.profiles.filter(
      (entry) => entry.authenticated === true && entry.disabled !== true,
    );
    const authenticatedProfileIds = authenticatedProfiles.map((entry) => entry.id);
    const eligibleProfileIds = this.filterProfilesSupportingModel(
      params.providerId,
      params.modelId,
      authenticatedProfileIds,
    );
    if (eligibleProfileIds.length === 0) {
      return {
        profileId: group.activeProfileId || undefined,
        pinnedByCaller: false,
        switchedFromStickyOrActive: false,
        eligibleProfileIds: [],
      };
    }

    const sticky = this.threadProfileStore.get(
      params.threadId,
      params.providerId,
    );
    const stickyValid =
      sticky && eligibleProfileIds.includes(sticky.profileId)
        ? sticky.profileId
        : undefined;
    const activeIsAuthenticated = authenticatedProfileIds.includes(
      group.activeProfileId,
    );
    const activeSupportsModel = eligibleProfileIds.includes(
      group.activeProfileId,
    );

    if (!stickyValid && !activeIsAuthenticated && !authSwitchEnabled) {
      return {
        profileId: group.activeProfileId || undefined,
        pinnedByCaller: false,
        switchedFromStickyOrActive: false,
        eligibleProfileIds,
      };
    }

    const activeValid = activeSupportsModel
      ? group.activeProfileId
      : eligibleProfileIds[0];
    const candidateProfileId = stickyValid ?? activeValid;

    const loadBalanceEnabled =
      params.allowLoadBalance === true &&
      this.settingsStore.isLoadBalanceEnabled(params.providerId);
    const canLoadBalance =
      loadBalanceEnabled &&
      (!stickyValid || params.ignoreStickyForLoadBalance === true);

    if (canLoadBalance) {
      const rrKey = `${params.providerId.trim().toLowerCase()}:${modelSlug}`;
      const anchorProfileId =
        this.lastLoadBalancedProfileByModel.get(rrKey) ??
        group.activeProfileId ??
        eligibleProfileIds[0];
      const bestProfileId = this.pickNextAvailableProfile(
        params.providerId,
        modelSlug,
        eligibleProfileIds,
        new Set(),
        anchorProfileId,
        nowMs,
        {
          checkQuota: true,
          checkAuth: true,
          descriptorCreatedAt: group.descriptorCreatedAt,
          profileAuthById,
        },
      );
      if (bestProfileId) {
        this.lastLoadBalancedProfileByModel.set(rrKey, bestProfileId);
        if (params.threadId && !params.ignoreStickyForLoadBalance) {
          this.threadProfileStore.bind(
            params.threadId,
            params.providerId,
            bestProfileId,
            modelSlug,
          );
        }
        return {
          profileId: bestProfileId,
          pinnedByCaller: false,
          switchedFromStickyOrActive: false,
          loadBalanced: true,
          eligibleProfileIds,
        };
      }
    }

    const candidateQuotaUnavailable =
      quotaSwitchEnabled &&
      this.isProfileQuotaUnavailable(
        params.providerId,
        candidateProfileId,
        modelSlug,
        nowMs,
      );
    const candidateAuthUnavailable =
      authSwitchEnabled &&
      this.isProfileActivelySignedOut(
        params.providerId,
        candidateProfileId,
        group.descriptorCreatedAt,
        profileAuthById.get(candidateProfileId),
      );

    if (candidateQuotaUnavailable || candidateAuthUnavailable) {
      const nextProfileId = this.pickNextAvailableProfile(
        params.providerId,
        modelSlug,
        eligibleProfileIds,
        new Set([candidateProfileId]),
        candidateProfileId,
        nowMs,
        {
          checkQuota: quotaSwitchEnabled,
          checkAuth: authSwitchEnabled,
          descriptorCreatedAt: group.descriptorCreatedAt,
          profileAuthById,
        },
      );
      if (nextProfileId) {
        this.threadProfileStore.bind(
          params.threadId,
          params.providerId,
          nextProfileId,
          modelSlug,
        );
        return {
          profileId: nextProfileId,
          pinnedByCaller: false,
          switchedFromStickyOrActive: Boolean(stickyValid),
          eligibleProfileIds,
        };
      }
    }

    return {
      profileId: candidateProfileId,
      pinnedByCaller: false,
      switchedFromStickyOrActive: false,
      eligibleProfileIds,
    };
  }

  public handleQuotaFailure(params: {
    providerId: string;
    modelId: string;
    profileId?: string;
    threadId?: string;
    errorMessage: string;
    pinnedByCaller: boolean;
    attemptedProfileIds: ReadonlySet<string>;
    hasEmittedOutput: boolean;
    descriptorPath?: string;
    nowMs?: number;
  }): QuotaFailureHandlingResult {
    const nowMs = params.nowMs ?? Date.now();
    const modelSlug = normalizeFailoverModelSlug(
      params.providerId,
      params.modelId,
    );
    const group = this.profilesResolver(
      params.providerId,
      params.descriptorPath,
    );
    const failedProfileId =
      params.profileId?.trim().toLowerCase() ||
      group?.activeProfileId?.trim().toLowerCase() ||
      "default";

    const cooldownEntry = this.cooldownStore.markExhausted({
      providerId: params.providerId,
      profileId: failedProfileId,
      modelSlug,
      message: params.errorMessage,
      nowMs,
    });
    this.cycleStore.markExhaustedWindow({
      providerId: params.providerId,
      profileId: failedProfileId,
      modelSlug,
      resetAtMs: cooldownEntry.cooldownUntilMs,
      nowMs,
    });

    const failedProfileMeta = group?.profiles.find(
      (item) => item.id === failedProfileId,
    );
    this.syncPassiveCooldownToLimitStore(
      params.providerId,
      failedProfileId,
      failedProfileMeta?.name,
      params.errorMessage,
      nowMs,
    );

    if (
      params.pinnedByCaller ||
      params.hasEmittedOutput ||
      !this.settingsStore.isAutoSwitchEnabled(params.providerId)
    ) {
      return {
        shouldFailover: false,
        failedProfileId,
      };
    }

    const profileAuthById = new Map<string, boolean>();
    for (const item of group?.profiles ?? []) {
      profileAuthById.set(item.id, item.authenticated === true && item.disabled !== true);
    }
    const eligibleProfileIds = this.filterProfilesSupportingModel(
      params.providerId,
      params.modelId,
      (group?.profiles ?? [])
        .filter((item) => item.authenticated === true && item.disabled !== true)
        .map((item) => item.id),
    );
    const attempted = new Set(params.attemptedProfileIds);
    attempted.add(failedProfileId);

    const nextProfileId = this.pickNextAvailableProfile(
      params.providerId,
      modelSlug,
      eligibleProfileIds,
      attempted,
      failedProfileId,
      nowMs,
      {
        checkQuota: true,
        checkAuth: true,
        descriptorCreatedAt: group?.descriptorCreatedAt,
        profileAuthById,
      },
    );
    if (!nextProfileId) {
      return {
        shouldFailover: false,
        failedProfileId,
      };
    }

    this.threadProfileStore.bind(
      params.threadId,
      params.providerId,
      nextProfileId,
      modelSlug,
    );
    return {
      shouldFailover: true,
      failedProfileId,
      nextProfileId,
    };
  }

  public handleAuthFailure(params: {
    providerId: string;
    modelId: string;
    profileId?: string;
    threadId?: string;
    errorMessage: string;
    pinnedByCaller: boolean;
    attemptedProfileIds: ReadonlySet<string>;
    hasEmittedOutput: boolean;
    descriptorPath?: string;
    nowMs?: number;
  }): AuthFailureHandlingResult {
    const nowMs = params.nowMs ?? Date.now();
    const modelSlug = normalizeFailoverModelSlug(
      params.providerId,
      params.modelId,
    );
    const group = this.profilesResolver(
      params.providerId,
      params.descriptorPath,
    );
    const failedProfileId =
      params.profileId?.trim().toLowerCase() ||
      group?.activeProfileId?.trim().toLowerCase() ||
      "default";
    const failedProfileMeta = group?.profiles.find(
      (item) => item.id === failedProfileId,
    );

    // Không ghi cooldown 6h cho lỗi đăng nhập để user Sign in with Chrome lại là dùng được ngay.
    this.limitStore.saveFailure({
      providerId: params.providerId,
      profileId: failedProfileId,
      profileName: failedProfileMeta?.name,
      status: "signed_out",
      message: params.errorMessage.trim().slice(0, 500),
      checkedAt: new Date(nowMs).toISOString(),
    });

    if (
      params.pinnedByCaller ||
      params.hasEmittedOutput ||
      !this.settingsStore.isAuthFailoverEnabled(params.providerId)
    ) {
      return {
        shouldFailover: false,
        failedProfileId,
      };
    }

    const profileAuthById = new Map<string, boolean>();
    for (const item of group?.profiles ?? []) {
      profileAuthById.set(item.id, item.authenticated === true && item.disabled !== true);
    }
    const eligibleProfileIds = this.filterProfilesSupportingModel(
      params.providerId,
      params.modelId,
      (group?.profiles ?? [])
        .filter((item) => item.authenticated === true && item.disabled !== true)
        .map((item) => item.id),
    );
    const attempted = new Set(params.attemptedProfileIds);
    attempted.add(failedProfileId);

    const nextProfileId = this.pickNextAvailableProfile(
      params.providerId,
      modelSlug,
      eligibleProfileIds,
      attempted,
      failedProfileId,
      nowMs,
      {
        checkQuota: true,
        checkAuth: true,
        descriptorCreatedAt: group?.descriptorCreatedAt,
        profileAuthById,
      },
    );
    if (!nextProfileId) {
      return {
        shouldFailover: false,
        failedProfileId,
      };
    }

    this.threadProfileStore.bind(
      params.threadId,
      params.providerId,
      nextProfileId,
      modelSlug,
    );
    return {
      shouldFailover: true,
      failedProfileId,
      nextProfileId,
    };
  }

  public peekNextPrewarmProfile(params: {
    providerId: string;
    modelId: string;
    currentProfileId?: string;
    descriptorPath?: string;
    nowMs?: number;
  }): string | undefined {
    const cleanCurrent = params.currentProfileId?.trim().toLowerCase() || undefined;
    if (!this.settingsStore.isLoadBalanceEnabled(params.providerId)) {
      return cleanCurrent;
    }
    const group = this.profilesResolver(
      params.providerId,
      params.descriptorPath,
    );
    if (!group || !Array.isArray(group.profiles) || group.profiles.length === 0) {
      return cleanCurrent;
    }
    const profileAuthById = new Map<string, boolean>();
    for (const entry of group.profiles) {
      profileAuthById.set(entry.id, entry.authenticated === true && entry.disabled !== true);
    }
    const eligibleProfileIds = this.filterProfilesSupportingModel(
      params.providerId,
      params.modelId,
      group.profiles
        .filter((entry) => entry.authenticated === true && entry.disabled !== true)
        .map((entry) => entry.id),
    );
    if (eligibleProfileIds.length <= 1) {
      return cleanCurrent ?? eligibleProfileIds[0];
    }

    const nowMs = params.nowMs ?? Date.now();
    const modelSlug = normalizeFailoverModelSlug(
      params.providerId,
      params.modelId,
    );
    const rrKey = `${params.providerId.trim().toLowerCase()}:${modelSlug}`;
    const anchorProfileId =
      cleanCurrent ??
      this.lastLoadBalancedProfileByModel.get(rrKey) ??
      group.activeProfileId ??
      eligibleProfileIds[0];
    const nextProfileId = this.pickNextAvailableProfile(
      params.providerId,
      modelSlug,
      eligibleProfileIds,
      new Set(),
      anchorProfileId,
      nowMs,
      {
        checkQuota: true,
        checkAuth: true,
        descriptorCreatedAt: group.descriptorCreatedAt,
        profileAuthById,
        decrementInFlightForProfile: cleanCurrent,
      },
    );
    return nextProfileId ?? cleanCurrent;
  }

  public recordTurnSuccess(params: {
    providerId: string;
    modelId: string;
    profileId?: string;
    threadId?: string;
    tokensUsed?: number;
    nowMs?: number;
  }): void {
    const cleanProfile = params.profileId?.trim().toLowerCase();
    if (!cleanProfile) return;
    const modelSlug = normalizeFailoverModelSlug(
      params.providerId,
      params.modelId,
    );
    if (params.threadId) {
      this.threadProfileStore.bind(
        params.threadId,
        params.providerId,
        cleanProfile,
        modelSlug,
      );
    }
    const nowMs = params.nowMs ?? Date.now();
    if (typeof params.tokensUsed === "number" && Number.isFinite(params.tokensUsed)) {
      this.cycleStore.recordTurnUsage({
        providerId: params.providerId,
        profileId: cleanProfile,
        modelSlug,
        tokensUsed: params.tokensUsed,
        nowMs,
      });
    }
    this.cooldownStore.clearModelCooldown(
      params.providerId,
      cleanProfile,
      modelSlug,
    );
    const activeCooldowns = this.cooldownStore.listActiveCooldownsForProfile(
      params.providerId,
      cleanProfile,
      nowMs,
    );
    if (activeCooldowns.length === 0) {
      this.limitStore.clearPassiveExhaustedIfExpired(
        params.providerId,
        cleanProfile,
      );
    }
    this.limitStore.clearSignedOutRecord(params.providerId, cleanProfile);
  }

  private findActiveLimitRecord(
    providerId: string,
    profileId: string,
  ): StoredProfileLimitRecord | undefined {
    const file = this.limitStore.readFile();
    const cleanProfile = profileId.trim().toLowerCase() || "default";
    const candidateProviders = [
      providerId.trim().toLowerCase(),
      toRuntimeProviderId(providerId),
      toLauncherProviderId(providerId),
    ];
    for (const candidateProvider of candidateProviders) {
      if (!candidateProvider) continue;
      const record = file.entries[buildLimitEntryKey(candidateProvider, cleanProfile)];
      if (record) return record;
    }
    return undefined;
  }

  private isProfileActivelyExhausted(
    providerId: string,
    profileId: string,
    nowMs: number,
  ): boolean {
    const record = this.findActiveLimitRecord(providerId, profileId);
    if (!record || record.status !== "exhausted") return false;

    const activeBuckets = record.buckets.filter((b) => !b.id.startsWith("cooldown:"));
    if (record.buckets.length > 0 && activeBuckets.length === 0) {
      return false;
    }
    if (record.buckets.length === 0 && record.sourceKind === "dom-fallback") {
      return false;
    }
    if (record.scopeNote?.toLowerCase().includes("web chat conversations are not included")) {
      return false;
    }

    const checkedAtMs = record.checkedAt ? Date.parse(record.checkedAt) : Number.NaN;
    const exhaustedBuckets = activeBuckets.filter(
      (b) =>
        b.severity === "exhausted" ||
        (typeof b.percentUsed === "number" && b.percentUsed >= 100),
    );
    if (exhaustedBuckets.length > 0) {
      for (const bucket of exhaustedBuckets) {
        let resetAtMs = Number.NaN;
        if (bucket.resetAt) {
          const parsedResetAt = Date.parse(bucket.resetAt);
          if (Number.isFinite(parsedResetAt)) {
            resetAtMs = parsedResetAt;
          }
        }
        if (!Number.isFinite(resetAtMs) && bucket.resetText && Number.isFinite(checkedAtMs)) {
          const delay = parseQuotaResetDelayMs(bucket.resetText, -1, checkedAtMs);
          if (delay > 0) {
            resetAtMs = checkedAtMs + delay;
          }
        }
        if (!Number.isFinite(resetAtMs) && Number.isFinite(checkedAtMs)) {
          resetAtMs = checkedAtMs + DEFAULT_ACTIVE_LIMIT_STALE_MS;
        }
        if (Number.isFinite(resetAtMs) && resetAtMs > nowMs) {
          return true;
        }
      }
      return false;
    }

    return (
      Number.isFinite(checkedAtMs) &&
      checkedAtMs + DEFAULT_ACTIVE_LIMIT_STALE_MS > nowMs
    );
  }

  private isProfileActivelySignedOut(
    providerId: string,
    profileId: string,
    descriptorCreatedAt?: string,
    profileAuthenticated?: boolean,
  ): boolean {
    const record = this.findActiveLimitRecord(providerId, profileId);
    if (!record || record.status !== "signed_out") return false;
    const descriptorTs = descriptorCreatedAt ? Date.parse(descriptorCreatedAt) : Number.NaN;
    const checkedTs = record.checkedAt ? Date.parse(record.checkedAt) : Number.NaN;
    if (
      profileAuthenticated === true &&
      Number.isFinite(descriptorTs) &&
      Number.isFinite(checkedTs) &&
      descriptorTs > checkedTs
    ) {
      this.limitStore.clearSignedOutRecord(providerId, profileId);
      return false;
    }
    return true;
  }

  private isProfileQuotaUnavailable(
    providerId: string,
    profileId: string,
    modelSlug: string,
    nowMs: number,
  ): boolean {
    return (
      this.cooldownStore.isCoolingDown(providerId, profileId, modelSlug, nowMs) ||
      this.isProfileActivelyExhausted(providerId, profileId, nowMs)
    );
  }

  private isProfileUnavailable(
    providerId: string,
    profileId: string,
    modelSlug: string,
    nowMs: number,
    options?: {
      checkQuota?: boolean;
      checkAuth?: boolean;
      descriptorCreatedAt?: string;
      profileAuthenticated?: boolean;
    },
  ): boolean {
    const checkQuota = options?.checkQuota ?? true;
    const checkAuth = options?.checkAuth ?? true;
    if (
      checkQuota &&
      this.isProfileQuotaUnavailable(providerId, profileId, modelSlug, nowMs)
    ) {
      return true;
    }
    if (
      checkAuth &&
      this.isProfileActivelySignedOut(
        providerId,
        profileId,
        options?.descriptorCreatedAt,
        options?.profileAuthenticated,
      )
    ) {
      return true;
    }
    return false;
  }

  private pickNextAvailableProfile(
    providerId: string,
    modelSlug: string,
    eligibleProfileIds: readonly string[],
    excluded: ReadonlySet<string>,
    anchorProfileId: string,
    nowMs: number,
    options?: {
      checkQuota?: boolean;
      checkAuth?: boolean;
      descriptorCreatedAt?: string;
      profileAuthById?: ReadonlyMap<string, boolean>;
      decrementInFlightForProfile?: string;
    },
  ): string | undefined {
    if (eligibleProfileIds.length === 0) return undefined;
    const startIdx = Math.max(0, eligibleProfileIds.indexOf(anchorProfileId));
    let bestCandidate: string | undefined;
    let bestInFlight = Number.POSITIVE_INFINITY;
    let bestTurns = Number.POSITIVE_INFINITY;
    let bestTokens = Number.POSITIVE_INFINITY;
    for (let offset = 1; offset <= eligibleProfileIds.length; offset += 1) {
      const candidate =
        eligibleProfileIds[(startIdx + offset) % eligibleProfileIds.length];
      if (!candidate || excluded.has(candidate)) continue;
      if (
        this.isProfileUnavailable(providerId, candidate, modelSlug, nowMs, {
          checkQuota: options?.checkQuota,
          checkAuth: options?.checkAuth,
          descriptorCreatedAt: options?.descriptorCreatedAt,
          profileAuthenticated: options?.profileAuthById?.get(candidate),
        })
      ) {
        continue;
      }
      const rawInFlight = this.getInFlightCount(providerId, candidate, modelSlug);
      const inFlight =
        options?.decrementInFlightForProfile && candidate === options.decrementInFlightForProfile
          ? Math.max(0, rawInFlight - 1)
          : rawInFlight;
      const usage = this.cycleStore.getUsageInCurrentCycle(
        providerId,
        candidate,
        modelSlug,
        nowMs,
      );
      const isBetter =
        inFlight < bestInFlight ||
        (inFlight === bestInFlight &&
          (usage.turnsUsed < bestTurns ||
            (usage.turnsUsed === bestTurns && usage.tokensUsed < bestTokens)));
      if (isBetter) {
        bestInFlight = inFlight;
        bestTurns = usage.turnsUsed;
        bestTokens = usage.tokensUsed;
        bestCandidate = candidate;
      }
    }
    return bestCandidate;
  }

  private syncPassiveCooldownToLimitStore(
    providerId: string,
    profileId: string,
    profileName: string | undefined,
    errorMessage: string,
    nowMs: number,
  ): void {
    const activeCooldowns = this.cooldownStore.listActiveCooldownsForProfile(
      providerId,
      profileId,
      nowMs,
    );
    if (activeCooldowns.length === 0) return;
    const buckets: ProviderLimitBucket[] = activeCooldowns.map((entry) => ({
      id: `cooldown:${entry.modelSlug}`,
      label: entry.modelSlug,
      percentUsed: 100,
      remainingText: "0 remaining",
      resetAt: entry.resetAt,
      resetText: `Resets in ${formatResetRemainingText(entry.cooldownUntilMs, nowMs)}`,
      severity: "exhausted",
    }));
    const rawSummary = activeCooldowns
      .map(
        (entry) =>
          `${entry.modelSlug}: limit reached (resets in ${formatResetRemainingText(entry.cooldownUntilMs, nowMs)})`,
      )
      .join(" | ");
    this.limitStore.savePassiveCooldownResult({
      providerId,
      profileId,
      profileName,
      buckets,
      rawSummary,
      lastError: errorMessage.trim().slice(0, 500),
      checkedAt: new Date(nowMs).toISOString(),
    });
  }
}

export const profileFailoverCoordinator =
  ProfileFailoverCoordinator.getInstance();
