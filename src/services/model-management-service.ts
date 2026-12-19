import { AdapterRegistry } from "../adapters/adapter-registry";
import { activeWebTurnRegistry, ProviderBusyError } from "../adapters/web";
import { resolveLauncherDescriptorPath } from "../adapters/web/launcher-runtime";
import type { AppConfig } from "../config";
import {
  readLauncherBrowserHostDescriptor,
  type LauncherBrowserHostDescriptor,
} from "../launcher-browser-host";
import { toLauncherProviderId } from "../limits";
import { ModelCatalog } from "../models/model-catalog";
import {
  ModelConfigError,
  sanitizeDiscoveryErrorMessage,
  type ModelOverridePatch,
} from "../models/model-config-store";
import { ModelRegistry } from "../models/model-registry";
import type {
  ManagedModelsSnapshot,
  ProviderProfileRefreshResult,
  ProviderRefreshResult,
} from "../models/types";

export interface RefreshModelsOutcome {
  readonly snapshot: ManagedModelsSnapshot;
  readonly results: readonly ProviderRefreshResult[];
}

/**
 * Tầng nghiệp vụ điều phối quản lý danh mục model, đồng bộ nóng `catalog.json`
 * và chạy Auto-Discovery (`adapter.discoverModels`) theo từng provider & profile.
 */
export class ModelManagementService {
  constructor(
    private readonly modelRegistry: ModelRegistry = ModelRegistry.getInstance(),
    private readonly modelCatalog: ModelCatalog = ModelCatalog.getInstance(),
    private readonly adapterRegistry: AdapterRegistry = AdapterRegistry.getInstance(),
    private readonly descriptorResolver: () => LauncherBrowserHostDescriptor | null = () => {
      const descriptorPath = resolveLauncherDescriptorPath();
      if (!descriptorPath) return null;
      try {
        return readLauncherBrowserHostDescriptor(descriptorPath);
      } catch {
        return null;
      }
    },
  ) {}

  private listAuthenticatedProfileIds(providerId: string): string[] {
    const descriptor = this.descriptorResolver();
    if (!descriptor?.providerProfiles) return [];
    const launcherId = toLauncherProviderId(providerId);
    const group =
      descriptor.providerProfiles[launcherId] ??
      descriptor.providerProfiles[providerId];
    if (!group || !Array.isArray(group.profiles)) return [];
    return group.profiles
      .filter(
        (profile) =>
          profile.authenticated === true &&
          profile.disabled !== true &&
          typeof profile.id === "string" &&
          profile.id.trim(),
      )
      .map((profile) => profile.id.trim().toLowerCase());
  }

  public getSnapshot(): ManagedModelsSnapshot {
    return this.modelRegistry.getManagedSnapshot();
  }

  public updateOverride(
    slug: string,
    patch: ModelOverridePatch,
    config: AppConfig,
  ): ManagedModelsSnapshot {
    const snapshot = this.modelRegistry
      .getConfigStore()
      .updateOverride(this.modelRegistry.listProviders(), slug, patch);
    this.modelCatalog.buildAndSyncCatalog(config);
    return snapshot;
  }

  public toggleProvider(
    providerId: string,
    enabled: boolean,
    config: AppConfig,
  ): ManagedModelsSnapshot {
    const snapshot = this.modelRegistry
      .getConfigStore()
      .setProviderEnabled(this.modelRegistry.listProviders(), providerId, enabled);
    this.modelCatalog.buildAndSyncCatalog(config);
    return snapshot;
  }

  public resetModel(slug: string, config: AppConfig): ManagedModelsSnapshot {
    const snapshot = this.modelRegistry
      .getConfigStore()
      .resetModel(this.modelRegistry.listProviders(), slug);
    this.modelCatalog.buildAndSyncCatalog(config);
    return snapshot;
  }

  public resetAll(config: AppConfig): ManagedModelsSnapshot {
    const snapshot = this.modelRegistry
      .getConfigStore()
      .resetAll(this.modelRegistry.listProviders());
    this.modelCatalog.buildAndSyncCatalog(config);
    return snapshot;
  }

  public async refreshModels(
    providerId: string | undefined,
    config: AppConfig,
    abortSignal?: AbortSignal,
    profileId?: string,
  ): Promise<RefreshModelsOutcome> {
    const providers = this.modelRegistry.listProviders();
    const store = this.modelRegistry.getConfigStore();
    const cleanProfileId = profileId?.trim().toLowerCase() || undefined;

    if (providerId) {
      const target = this.modelRegistry.getProvider(providerId);
      if (!target) {
        throw new ModelConfigError(
          "PROVIDER_NOT_FOUND",
          `Unknown provider '${providerId}'.`,
          404,
        );
      }
      const busy = cleanProfileId
        ? activeWebTurnRegistry.hasActiveTurnForProfile(target.id, cleanProfileId)
        : activeWebTurnRegistry.hasActiveTurnForProvider(target.id);
      if (busy) {
        throw new ProviderBusyError(
          cleanProfileId ? `${target.id}:${cleanProfileId}` : target.id,
        );
      }
    }

    const targets = providerId
      ? providers.filter(provider => provider.id === providerId)
      : providers;
    const isSingleTarget = Boolean(providerId);
    const results: ProviderRefreshResult[] = [];
    let anySucceeded = false;

    for (const provider of targets) {
      const targetProfileIds = cleanProfileId
        ? [cleanProfileId]
        : this.listAuthenticatedProfileIds(provider.id);

      // Nhánh 1: Không truyền profileId và cũng không có danh sách profile từ descriptor -> giữ hành vi cũ (quét active profile).
      if (targetProfileIds.length === 0) {
        if (activeWebTurnRegistry.hasActiveTurnForProvider(provider.id)) {
          const busyError = new ProviderBusyError(provider.id);
          if (isSingleTarget) throw busyError;
          results.push({
            providerId: provider.id,
            status: "busy",
            addedCount: 0,
            updatedCount: 0,
            unavailableCount: 0,
            discoveredCount: 0,
            message: busyError.message,
          });
          continue;
        }

        try {
          const adapter = this.adapterRegistry.createAdapter(provider.id);
          if (typeof adapter.discoverModels !== "function") {
            throw new Error(
              `Provider '${provider.id}' does not support live model discovery.`,
            );
          }
          const discovered = await adapter.discoverModels({
            headers: new Headers(),
            abortSignal,
          });
          const merged = store.applyDiscoveryResult(providers, provider.id, discovered);
          anySucceeded = true;
          results.push({
            providerId: provider.id,
            status: "ok",
            addedCount: merged.addedCount,
            updatedCount: merged.updatedCount,
            unavailableCount: merged.unavailableCount,
            discoveredCount: merged.discoveredCount,
            ...(merged.autoEnabledSlug ? { autoEnabledSlug: merged.autoEnabledSlug } : {}),
          });
        } catch (error) {
          if (error instanceof ProviderBusyError && isSingleTarget) {
            throw error;
          }
          const rawMessage = error instanceof Error ? error.message : String(error);
          const message = sanitizeDiscoveryErrorMessage(rawMessage) || "Model discovery failed";
          if (error instanceof ProviderBusyError) {
            results.push({
              providerId: provider.id,
              status: "busy",
              addedCount: 0,
              updatedCount: 0,
              unavailableCount: 0,
              discoveredCount: 0,
              message,
            });
            continue;
          }
          store.recordDiscoveryError(providers, provider.id, message);
          results.push({
            providerId: provider.id,
            status: "error",
            addedCount: 0,
            updatedCount: 0,
            unavailableCount: 0,
            discoveredCount: 0,
            message,
          });
        }
        continue;
      }

      // Nhánh 2: Quét theo từng profileId (hoặc toàn bộ profile đã authenticated).
      const adapter = this.adapterRegistry.createAdapter(provider.id);
      if (typeof adapter.discoverModels !== "function") {
        const message = `Provider '${provider.id}' does not support live model discovery.`;
        store.recordDiscoveryError(providers, provider.id, message);
        results.push({
          providerId: provider.id,
          ...(cleanProfileId ? { profileId: cleanProfileId } : {}),
          status: "error",
          addedCount: 0,
          updatedCount: 0,
          unavailableCount: 0,
          discoveredCount: 0,
          message,
        });
        continue;
      }

      const profileResults: ProviderProfileRefreshResult[] = [];
      let totalAdded = 0;
      let totalUpdated = 0;
      let totalUnavailable = 0;
      let totalDiscovered = 0;
      let providerOkCount = 0;
      let providerBusyCount = 0;
      let lastAutoEnabledSlug: string | undefined;
      let lastErrorMessage: string | undefined;

      for (const pid of targetProfileIds) {
        if (activeWebTurnRegistry.hasActiveTurnForProfile(provider.id, pid)) {
          const busyError = new ProviderBusyError(`${provider.id}:${pid}`);
          if (isSingleTarget && cleanProfileId) throw busyError;
          providerBusyCount += 1;
          profileResults.push({
            profileId: pid,
            status: "busy",
            discoveredCount: 0,
            message: busyError.message,
          });
          continue;
        }
        try {
          const discovered = await adapter.discoverModels({
            headers: new Headers({ "x-gateway-profile-id": pid }),
            abortSignal,
          });
          const merged = store.applyProfileDiscoveryResult(
            providers,
            provider.id,
            pid,
            discovered,
          );
          anySucceeded = true;
          providerOkCount += 1;
          totalAdded += merged.addedCount;
          totalUpdated += merged.updatedCount;
          totalUnavailable = merged.unavailableCount;
          totalDiscovered += merged.discoveredCount;
          if (merged.autoEnabledSlug) lastAutoEnabledSlug = merged.autoEnabledSlug;
          profileResults.push({
            profileId: pid,
            status: "ok",
            discoveredCount: merged.discoveredCount,
          });
        } catch (error) {
          if (error instanceof ProviderBusyError && isSingleTarget && cleanProfileId) {
            throw error;
          }
          const rawMessage = error instanceof Error ? error.message : String(error);
          const message = sanitizeDiscoveryErrorMessage(rawMessage) || "Model discovery failed";
          if (error instanceof ProviderBusyError) {
            providerBusyCount += 1;
            profileResults.push({
              profileId: pid,
              status: "busy",
              discoveredCount: 0,
              message,
            });
            continue;
          }
          lastErrorMessage = message;
          store.recordProfileDiscoveryError(providers, provider.id, pid, message);
          profileResults.push({
            profileId: pid,
            status: "error",
            discoveredCount: 0,
            message,
          });
        }
      }

      const overallStatus: ProviderRefreshResult["status"] =
        providerOkCount > 0
          ? "ok"
          : providerBusyCount > 0 && !lastErrorMessage
            ? "busy"
            : "error";
      results.push({
        providerId: provider.id,
        ...(cleanProfileId ? { profileId: cleanProfileId } : {}),
        status: overallStatus,
        addedCount: totalAdded,
        updatedCount: totalUpdated,
        unavailableCount: totalUnavailable,
        discoveredCount: totalDiscovered,
        ...(lastAutoEnabledSlug ? { autoEnabledSlug: lastAutoEnabledSlug } : {}),
        ...(overallStatus !== "ok" && lastErrorMessage ? { message: lastErrorMessage } : {}),
        profileResults,
      });
    }

    if (anySucceeded) {
      this.modelCatalog.buildAndSyncCatalog(config);
    }

    return {
      snapshot: this.getSnapshot(),
      results,
    };
  }
}
