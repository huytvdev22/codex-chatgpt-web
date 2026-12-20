"use strict";

const DEFAULT_PROACTIVE_REFRESH_PROVIDERS = ["ai-studio", "gemini"];
const DEFAULT_PROACTIVE_INTERVAL_MS = 45 * 60 * 1000;
const DEFAULT_PROACTIVE_STALE_AFTER_MS = 45 * 60 * 1000;
const DEFAULT_STARTUP_DELAY_MS = 15_000;
const DEFAULT_RESUME_DELAY_MS = 8_000;
const DEFAULT_PER_PROFILE_GAP_MS = 2_000;

/**
 * Lịch nền chủ động làm mới ngầm phiên đăng nhập Google (`ai-studio`, `gemini`)
 * bằng Chrome profile gốc trước khi cookie ngắn hạn DBSC (`1PSIDTS`/`3PSIDTS`) hết hạn.
 */
class ExternalAuthRefreshScheduler {
  constructor({
    host,
    logger = null,
    powerMonitor = null,
    providerIds = DEFAULT_PROACTIVE_REFRESH_PROVIDERS,
    intervalMs = DEFAULT_PROACTIVE_INTERVAL_MS,
    staleAfterMs = DEFAULT_PROACTIVE_STALE_AFTER_MS,
    startupDelayMs = DEFAULT_STARTUP_DELAY_MS,
    resumeDelayMs = DEFAULT_RESUME_DELAY_MS,
    perProfileGapMs = DEFAULT_PER_PROFILE_GAP_MS,
    nowFn = () => Date.now(),
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = {}) {
    if (!host) {
      throw new Error("ExternalAuthRefreshScheduler requires a host");
    }
    this.host = host;
    this.logger = logger;
    this.powerMonitor = powerMonitor;
    this.providerIds = Array.isArray(providerIds) && providerIds.length > 0
      ? providerIds.map((id) => String(id).trim().toLowerCase()).filter(Boolean)
      : [...DEFAULT_PROACTIVE_REFRESH_PROVIDERS];
    this.intervalMs = Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : DEFAULT_PROACTIVE_INTERVAL_MS;
    this.staleAfterMs = Number.isFinite(staleAfterMs) && staleAfterMs > 0
      ? staleAfterMs
      : DEFAULT_PROACTIVE_STALE_AFTER_MS;
    this.startupDelayMs = Number.isFinite(startupDelayMs) && startupDelayMs >= 0
      ? startupDelayMs
      : DEFAULT_STARTUP_DELAY_MS;
    this.resumeDelayMs = Number.isFinite(resumeDelayMs) && resumeDelayMs >= 0
      ? resumeDelayMs
      : DEFAULT_RESUME_DELAY_MS;
    this.perProfileGapMs = Number.isFinite(perProfileGapMs) && perProfileGapMs >= 0
      ? perProfileGapMs
      : DEFAULT_PER_PROFILE_GAP_MS;
    this.nowFn = nowFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;

    this.started = false;
    this.stopped = false;
    this.intervalTimer = null;
    this.pendingTimer = null;
    this.inFlightSweep = null;
    this._onPowerResume = () => {
      if (this.stopped || this.host?.destroyed) return;
      this._scheduleDelayedSweep(this.resumeDelayMs, "power-resume");
    };
  }

  _scheduleDelayedSweep(delayMs, trigger) {
    if (this.stopped || this.host?.destroyed) return;
    if (this.pendingTimer) {
      this.clearTimeoutFn(this.pendingTimer);
      this.pendingTimer = null;
    }
    const timer = this.setTimeoutFn(() => {
      if (this.pendingTimer === timer) {
        this.pendingTimer = null;
      }
      if (!this.stopped && !this.host?.destroyed) {
        void this.runSweep(trigger);
      }
    }, delayMs);
    timer?.unref?.();
    this.pendingTimer = timer;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    const intervalTimer = this.setIntervalFn(() => {
      if (!this.stopped && !this.host?.destroyed) {
        void this.runSweep("interval");
      }
    }, this.intervalMs);
    intervalTimer?.unref?.();
    this.intervalTimer = intervalTimer;

    if (typeof this.powerMonitor?.on === "function") {
      this.powerMonitor.on("resume", this._onPowerResume);
    }

    this._scheduleDelayedSweep(this.startupDelayMs, "startup");
  }

  stop() {
    this.stopped = true;
    this.started = false;
    if (this.intervalTimer) {
      this.clearIntervalFn(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.pendingTimer) {
      this.clearTimeoutFn(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (typeof this.powerMonitor?.off === "function") {
      this.powerMonitor.off("resume", this._onPowerResume);
    } else if (typeof this.powerMonitor?.removeListener === "function") {
      this.powerMonitor.removeListener("resume", this._onPowerResume);
    }
  }

  isProfileBusy(providerId, profileId = "default") {
    if (this.host?.loginOperation || this.host?.manualOperation) {
      return true;
    }
    if (this.host?.externalChromeLogin?.getState?.()?.active) {
      return true;
    }
    const normalizedProvider = String(providerId || "").trim().toLowerCase();
    const normalizedProfile = String(profileId || "default").trim().toLowerCase() || "default";
    const tabs = this.host?.turnTabs;
    if (tabs && typeof tabs.values === "function") {
      for (const tab of tabs.values()) {
        if (!tab) continue;
        const tabProvider = String(tab.provider || "").trim().toLowerCase();
        const tabProfile = String(tab.profileId || "default").trim().toLowerCase() || "default";
        if (tabProvider === normalizedProvider && tabProfile === normalizedProfile && tab.status === "running") {
          return true;
        }
      }
    }
    return false;
  }

  collectEligibleTargets(now = this.nowFn(), { force = false } = {}) {
    const targets = [];
    const registry = this.host?.providerRegistry;
    if (!registry || typeof registry.get !== "function") {
      return targets;
    }
    for (const providerId of this.providerIds) {
      const providerObj = registry.has?.(providerId)
        ? registry.get(providerId)
        : null;
      if (!providerObj || !providerObj.supportsExternalChromeLogin?.()) {
        continue;
      }
      const profiles = providerObj.isProfileSupported?.()
        ? (providerObj.getProfiles?.() || [])
        : [{
            id: "default",
            authenticated: Boolean(this.host?.authenticatedByProvider?.[providerId]),
          }];
      for (const profile of profiles) {
        if (!profile) continue;
        const cleanProfileId = String(profile.id || "default").trim().toLowerCase() || "default";
        const key = `${providerId}::${cleanProfileId}`;
        if (profile.authenticated !== true || profile.signedOut === true || profile.disabled === true) {
          continue;
        }
        if (this.host?.explicitlySignedOutProfiles?.has?.(key)) {
          continue;
        }
        if (this.host?.externalChromeLogin?.hasPersistentProfile?.(providerId, cleanProfileId) !== true) {
          continue;
        }
        const lastRefreshedAt = this.host?.externalProfileLastRefreshedAt?.get?.(key) || 0;
        if (!force && now - lastRefreshedAt < this.staleAfterMs) {
          continue;
        }
        targets.push({ providerId, profileId: cleanProfileId });
      }
    }
    return targets;
  }

  async runSweep(trigger = "interval", options = {}) {
    if (this.stopped || this.host?.destroyed) {
      return { skipped: true, reason: "stopped" };
    }
    if (this.host?.lowResourceMode === true && options?.force !== true) {
      this.logger?.info?.("browser.proactive_auth_refresh_skipped", {
        trigger,
        reason: "low_resource_mode",
      });
      return { skipped: true, reason: "low_resource_mode" };
    }
    if (this.inFlightSweep) {
      return { skipped: true, reason: "in_flight" };
    }

    const sweepOperation = (async () => {
      const targets = this.collectEligibleTargets(this.nowFn(), options);
      let attempted = 0;
      let refreshed = 0;
      let skipped = 0;
      let failed = 0;

      for (let index = 0; index < targets.length; index += 1) {
        if (this.stopped || this.host?.destroyed || (this.host?.lowResourceMode === true && options?.force !== true)) {
          skipped += targets.length - index;
          break;
        }
        const target = targets[index];
        if (this.isProfileBusy(target.providerId, target.profileId)) {
          skipped += 1;
          this.logger?.info?.("browser.proactive_auth_refresh_skipped_busy", {
            trigger,
            providerId: target.providerId,
            profileId: target.profileId,
          });
          continue;
        }
        attempted += 1;
        try {
          const result = await this.host.trySilentRefreshExternalProfile(
            target.providerId,
            target.profileId,
            {
              proactive: true,
              preserveExistingStorage: true,
              cooldownMs: 0,
            },
          );
          if (result?.refreshed) {
            refreshed += 1;
          } else {
            failed += 1;
          }
        } catch (error) {
          failed += 1;
          this.logger?.warn?.("browser.proactive_auth_refresh_target_failed", {
            trigger,
            providerId: target.providerId,
            profileId: target.profileId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        if (
          index < targets.length - 1
          && this.perProfileGapMs > 0
          && !this.stopped
          && !this.host?.destroyed
        ) {
          await new Promise((resolve) => {
            const gapTimer = this.setTimeoutFn(resolve, this.perProfileGapMs);
            gapTimer?.unref?.();
          });
        }
      }

      this.logger?.info?.("browser.proactive_auth_refresh_sweep_completed", {
        trigger,
        targets: targets.length,
        attempted,
        refreshed,
        skipped,
        failed,
      });
      return {
        skipped: false,
        trigger,
        targets: targets.length,
        attempted,
        refreshed,
        skippedCount: skipped,
        failed,
      };
    })();

    const tracked = sweepOperation.finally(() => {
      if (this.inFlightSweep === tracked) {
        this.inFlightSweep = null;
      }
    });
    this.inFlightSweep = tracked;
    return await tracked;
  }
}

module.exports = {
  DEFAULT_PER_PROFILE_GAP_MS,
  DEFAULT_PROACTIVE_INTERVAL_MS,
  DEFAULT_PROACTIVE_REFRESH_PROVIDERS,
  DEFAULT_PROACTIVE_STALE_AFTER_MS,
  DEFAULT_RESUME_DELAY_MS,
  DEFAULT_STARTUP_DELAY_MS,
  ExternalAuthRefreshScheduler,
};
