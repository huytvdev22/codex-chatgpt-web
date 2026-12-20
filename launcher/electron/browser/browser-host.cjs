const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const { WebContentsView, session, shell } = require("electron");
const { writePrivateFileAtomic } = require("../infra/atomic-file.cjs");
const { PrimaryViewManager } = require("./primary-view-manager.cjs");
const {
  BackgroundWorkerHost,
  DEFAULT_WORKER_VIEWPORT,
  LOW_RESOURCE_WORKER_VIEWPORT,
} = require("./background-worker-host.cjs");
const { BrowserProviderRegistry } = require("./providers/browser-provider-registry.cjs");
const {
  M365_ORIGIN,
  M365_PARTITION,
  M365BrowserProvider,
  allowedM365AuthUrl,
} = require("./providers/m365/m365-browser-provider.cjs");
const {
  AiStudioBrowserProvider,
} = require("./providers/ai-studio/ai-studio-browser-provider.cjs");
const {
  GeminiBrowserProvider,
} = require("./providers/gemini/gemini-browser-provider.cjs");
const {
  ChatGptBrowserProvider,
} = require("./providers/chatgpt/chatgpt-browser-provider.cjs");
const {
  DuckAiBrowserProvider,
} = require("./providers/duck-ai/duck-ai-browser-provider.cjs");
const {
  ClaudeBrowserProvider,
} = require("./providers/claude/claude-browser-provider.cjs");
const {
  BrowserTurnCancelledError,
  IDLE_BROWSER_URL,
  MAX_BROWSER_TABS,
  TurnTabManager,
  hasProviderOnHost,
  loadCommittedBrowserSurface,
  resolveProviderFromHost,
} = require("./turn-tab-manager.cjs");
const {
  browserViewVisible,
  constrainBrowserBounds,
  navigateBrowser,
  readBrowserNavigationState,
  scaleBrowserBounds,
  shellZoomActionForInput,
} = require("./browser-state.cjs");

const MAX_BROWSER_VIEW_DIMENSION = 16_384;
const BROWSER_NAVIGATION_TIMEOUT_MS = 60_000;
const WINDOW_VISIBILITY_EVENTS = ["show", "hide", "minimize", "restore"];
const ZOOM_FACTORS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const SHELL_ZOOM_LEVEL_STEP = 0.5;
const SHELL_ZOOM_LEVEL_LIMIT = 5;
const EXTERNAL_SILENT_REFRESH_COOLDOWN_MS = 60_000;
const LOW_RESOURCE_SILENT_REFRESH_COOLDOWN_MS = 5 * 60_000;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function normalizeBounds(bounds) {
  const read = (value) => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  return {
    x: Math.min(MAX_BROWSER_VIEW_DIMENSION, read(bounds?.x)),
    y: Math.min(MAX_BROWSER_VIEW_DIMENSION, read(bounds?.y)),
    width: Math.min(MAX_BROWSER_VIEW_DIMENSION, Math.max(1, read(bounds?.width))),
    height: Math.min(MAX_BROWSER_VIEW_DIMENSION, Math.max(1, read(bounds?.height))),
  };
}

function navigationOriginForLog(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.origin
      : parsed.protocol;
  } catch {
    return "invalid-url";
  }
}

function navigationErrorForLog(error) {
  if (!error || typeof error !== "object") return { errorType: typeof error };
  const detail = {
    errorType: typeof error.name === "string" && error.name ? error.name : "Error",
  };
  if (typeof error.code === "string" || typeof error.code === "number") {
    detail.errorCode = error.code;
  }
  return detail;
}

function createDefaultProviderRegistry({ descriptorPath = null, profile = "production" } = {}) {
  const registry = new BrowserProviderRegistry();
  registry.register(new M365BrowserProvider({
    descriptorPath,
    partition: profile === "development" ? "persist:codex-web-gpt-dev-m365" : undefined,
  }));
  registry.register(new AiStudioBrowserProvider({
    descriptorPath,
    partition: profile === "development" ? "persist:codex-web-gpt-dev-ai-studio" : undefined,
  }));
  registry.register(new GeminiBrowserProvider({
    descriptorPath,
    partition: profile === "development" ? "persist:codex-web-gpt-dev-gemini" : undefined,
  }));
  registry.register(new ChatGptBrowserProvider({
    descriptorPath,
    partition: profile === "development" ? "persist:codex-web-gpt-dev-chatgpt" : undefined,
  }));
  registry.register(new DuckAiBrowserProvider({
    descriptorPath,
    partition: profile === "development" ? "persist:codex-web-gpt-dev-duck-ai" : undefined,
  }));
  registry.register(new ClaudeBrowserProvider({
    descriptorPath,
    partition: profile === "development" ? "persist:codex-web-gpt-dev-claude" : undefined,
  }));
  return registry;
}

function turnManagerFor(host) {
  return host.turnTabManager || new TurnTabManager(host, { standalone: true });
}

function surfaceIdForHost(host, providerId) {
  const id = providerId || host.provider || "m365";
  if (!host.surfaceIds) return host.surfaceId;
  if (!host.surfaceIds.has(id)) {
    host.surfaceIds.set(id, randomBytes(24).toString("base64url"));
  }
  return host.surfaceIds.get(id);
}

function usesExternalChromeLogin(host, providerObj) {
  return Boolean(host?.externalChromeLogin && providerObj?.supportsExternalChromeLogin?.());
}

function isProfileExplicitlySignedOut(host, providerObj, profileId) {
  const cleanProfileId = typeof profileId === "string" && profileId.trim()
    ? profileId.trim().toLowerCase()
    : (providerObj?.getActiveProfileId?.() || "default");
  const key = (providerObj?.id || "") + "::" + cleanProfileId;
  if (host?.explicitlySignedOutProfiles?.has(key)) {
    return true;
  }
  return providerObj?.isProfileSignedOut?.(cleanProfileId) === true;
}

function resolveProfileProviderForHost(host, providerId) {
  if (!hasProviderOnHost(host, providerId)) {
    throw new Error(`Unknown browser provider: ${providerId}`);
  }
  const providerObj = resolveProviderFromHost(host, providerId);
  if (!providerObj.isProfileSupported?.()) {
    throw new Error(`${providerObj.displayName} does not support multiple profiles`);
  }
  return providerObj;
}

function isProfileTurnRunningOnHost(host, providerId, profileId = null) {
  const cleanProfile = typeof profileId === "string" && profileId.trim()
    ? profileId.trim().toLowerCase()
    : null;
  const tabs = host?.turnTabs instanceof Map ? [...host.turnTabs.values()] : [];
  const tabRunning = tabs.some((tab) => {
    if (!tab || tab.status !== "running") return false;
    const tabProvider = tab.provider || host?.provider || "m365";
    if (providerId && tabProvider !== providerId) return false;
    if (!cleanProfile) return true;
    return (tab.profileId || "default") === cleanProfile;
  });
  if (tabRunning) return true;
  return Boolean(host?.turnTabManager?.hasPendingAllocation?.(providerId || null, cleanProfile));
}

function hasAnyRunningTurnOnHost(host) {
  if (host?.activeTraceId) return true;
  if (host?.turnTabManager?.hasPendingAllocation?.()) return true;
  const tabs = host?.turnTabs instanceof Map ? [...host.turnTabs.values()] : [];
  return tabs.some((tab) => tab && tab.status === "running");
}

function collectRunningTargetsForHost(host) {
  const targets = [];
  const seen = new Set();
  const pushTarget = (providerId, profileId, traceId = null) => {
    const cleanProvider = typeof providerId === "string" && providerId.trim()
      ? providerId.trim()
      : (host?.provider || "m365");
    const cleanProfile = typeof profileId === "string" && profileId.trim()
      ? profileId.trim().toLowerCase()
      : "default";
    const key = `${cleanProvider}::${cleanProfile}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({
      providerId: cleanProvider,
      profileId: cleanProfile,
      traceId: traceId || null,
    });
  };
  const tabs = host?.turnTabs instanceof Map ? [...host.turnTabs.values()] : [];
  for (const tab of tabs) {
    if (!tab || tab.status !== "running") continue;
    pushTarget(tab.provider || host?.provider, tab.profileId, tab.traceId);
  }
  const pending = host?.turnTabManager?.pendingAllocations instanceof Map
    ? [...host.turnTabManager.pendingAllocations.values()]
    : [];
  for (const reservation of pending) {
    if (!reservation) continue;
    pushTarget(reservation.provider || host?.provider, reservation.profileId, reservation.traceId);
  }
  return targets;
}

async function importExternalCookiesIntoSession(
  browserSession,
  cookies,
  logger = null,
  options = {},
) {
  const preserveExistingStorage = options?.preserveExistingStorage === true;
  if (!preserveExistingStorage) {
    const storages = options?.clearLocalStorage === false
      ? ["cookies"]
      : ["cookies", "localstorage"];
    await browserSession.clearStorageData({ storages });
  }
  let importedCount = 0;
  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    try {
      await browserSession.cookies.set(cookie);
      importedCount += 1;
    } catch (cookieError) {
      logger?.warn?.("browser.external_login_cookie_rejected", {
        name: cookie?.name,
        message: cookieError instanceof Error ? cookieError.message : String(cookieError),
      });
    }
  }
  browserSession.flushStorageData?.();
  await browserSession.cookies?.flushStore?.();
  return importedCount;
}

async function trySilentRefreshExternalProfileForHost(host, providerId, profileId = null, options = {}) {
  const providerObj = host?.providerRegistry?.has?.(providerId)
    ? host.providerRegistry.get(providerId)
    : resolveProviderFromHost(host, providerId);
  if (!providerObj || !usesExternalChromeLogin(host, providerObj)) {
    return { refreshed: false, reason: "unsupported_provider" };
  }
  if (typeof host.externalChromeLogin?.silentRefresh !== "function") {
    return { refreshed: false, reason: "silent_refresh_unavailable" };
  }
  if (host.externalChromeLogin.getState?.()?.active) {
    return { refreshed: false, reason: "interactive_login_active" };
  }
  const cleanProfileId = typeof profileId === "string" && profileId.trim()
    ? profileId.trim().toLowerCase()
    : (providerObj.getActiveProfileId?.() || "default");
  if (typeof host.externalChromeLogin.hasPersistentProfile === "function"
    && !host.externalChromeLogin.hasPersistentProfile(providerObj.id, cleanProfileId)) {
    return { refreshed: false, reason: "no_persistent_profile" };
  }

  host.silentRefreshLastAttemptAt ||= new Map();
  const key = providerObj.id + "::" + cleanProfileId;
  const defaultCooldownMs = host.lowResourceMode === true
    ? LOW_RESOURCE_SILENT_REFRESH_COOLDOWN_MS
    : EXTERNAL_SILENT_REFRESH_COOLDOWN_MS;
  const cooldownMs = Number.isFinite(options.cooldownMs)
    ? options.cooldownMs
    : defaultCooldownMs;
  const lastAttempt = host.silentRefreshLastAttemptAt.get(key) || 0;
  if (options.force !== true && cooldownMs > 0 && Date.now() - lastAttempt < cooldownMs) {
    return { refreshed: false, reason: "cooldown" };
  }
  host.silentRefreshLastAttemptAt.set(key, Date.now());

  const activeProfile = providerObj.getProfiles?.().find((item) => item.id === cleanProfileId);
  const refreshResult = await host.externalChromeLogin.silentRefresh({
    providerId: providerObj.id,
    providerDisplayName: providerObj.displayName,
    profileId: cleanProfileId,
    profileName: activeProfile?.name || providerObj.displayName,
    targetUrl: providerObj.homeUrl,
    validateCookies: typeof providerObj.hasExternalAuthSessionCookies === "function"
      ? (cookies) => providerObj.hasExternalAuthSessionCookies(cookies)
      : undefined,
    ...(Number.isFinite(options.refreshWaitMs) ? { refreshWaitMs: options.refreshWaitMs } : {}),
  });
  if (!refreshResult?.ok || !refreshResult.session) {
    return { refreshed: false, reason: refreshResult?.reason || "refresh_failed" };
  }

  const activeProfileId = providerObj.getActiveProfileId?.() || "default";
  const isActivePrimary = host.provider === providerObj.id
    && activeProfileId === cleanProfileId
    && host.view?.webContents
    && !host.view.webContents.isDestroyed?.();
  let browserSession = options.targetSession || null;
  if (!browserSession && isActivePrimary) {
    browserSession = host.view.webContents.session;
  }
  if (!browserSession && session && typeof session.fromPartition === "function") {
    const partition = providerObj.isProfileSupported?.()
      ? providerObj.partitionForProfile(cleanProfileId)
      : providerObj.partition;
    browserSession = session.fromPartition(partition);
  }
  if (!browserSession?.cookies || typeof browserSession.cookies.set !== "function") {
    return { refreshed: false, reason: "session_unavailable" };
  }

  const importedCount = await importExternalCookiesIntoSession(
    browserSession,
    refreshResult.session.cookies,
    host.logger,
    {
      preserveExistingStorage: options.preserveExistingStorage === true,
      clearLocalStorage: false,
    },
  );
  if (importedCount === 0) {
    return { refreshed: false, reason: "no_cookies_imported" };
  }

  host.externalProfileLastRefreshedAt ||= new Map();
  host.externalProfileLastRefreshedAt.set(key, Date.now());
  host.explicitlySignedOutProfiles?.delete(key);
  providerObj.updateProfileAuthentication?.(cleanProfileId, true);
  host.turnTabManager?.freshSurfacePool?.invalidate(
    (identity) => identity.providerId === providerObj.id && identity.profileId === cleanProfileId,
    "external-silent-refresh",
  );
  host.turnTabManager?.freshPrewarmPolicy?.reset(
    (identity) => identity.providerId === providerObj.id && identity.profileId === cleanProfileId,
  );
  host.authenticatedByProvider ||= {};
  if (!providerObj.isProfileSupported?.() || activeProfileId === cleanProfileId) {
    host.authenticatedByProvider[providerObj.id] = true;
    if (host.provider === providerObj.id && !host.activeTraceId && !host.loginOperation) {
      host.setState?.({
        authenticated: true,
        status: "ready",
        message: providerObj.displayName + " is ready",
      });
    }
  }
  host._persistProviderProfiles?.(providerObj);
  host.onProfileAuthenticated?.(providerObj.id, cleanProfileId);
  if (host.provider === providerObj.id
    && (!providerObj.isProfileSupported?.() || activeProfileId === cleanProfileId)) {
    host.turnTabManager?.scheduleActiveProviderPrewarm?.(providerObj.id, cleanProfileId, 2_000);
  }
  host.writeDescriptor?.();
  host.publishState?.(host.snapshot?.());
  return {
    refreshed: true,
    cookieCount: importedCount,
    session: refreshResult.session,
  };
}

function shouldMaskPrimaryViewForExternalLogin(host) {
  const providerObj = host?.providerRegistry?.has?.(host.provider)
    ? host.providerRegistry.get(host.provider)
    : null;
  return Boolean(
    host?.externalChromeLogin
    && providerObj?.supportsExternalChromeLogin?.()
    && !host.authenticatedByProvider?.[host.provider]
    && host.manualOperation !== "session refresh"
    && !host.loginOperation,
  );
}

async function syncPrimaryViewAfterSwitch(host, providerObj, cachedAuth, logEventName, extraMeta = {}) {
  let effectiveAuth = Boolean(cachedAuth);
  const activeProfileId = providerObj.getActiveProfileId?.() || "default";
  const explicitlySignedOut = isProfileExplicitlySignedOut(host, providerObj, activeProfileId);
  if (!effectiveAuth && !explicitlySignedOut && typeof providerObj.hasAuthCookies === "function") {
    const hasCookies = await providerObj.hasAuthCookies(host.view?.webContents?.session);
    if (hasCookies === true) {
      effectiveAuth = true;
      host.authenticatedByProvider ||= {};
      host.authenticatedByProvider[providerObj.id] = true;
      providerObj.updateProfileAuthentication?.(activeProfileId, true);
      host._persistProviderProfiles?.(providerObj);
      host.onProfileAuthenticated?.(providerObj.id, activeProfileId);
      host.setState({
        authenticated: true,
        status: host.activeTraceId ? "running" : "ready",
        message: `${providerObj.displayName} is ready`,
      });
    }
  }

  if (usesExternalChromeLogin(host, providerObj) && !effectiveAuth) {
    const currentUrl = host.view.webContents.getURL() || "";
    if (!currentUrl || (currentUrl !== IDLE_BROWSER_URL && currentUrl !== "about:blank")) {
      await host.view.webContents.loadURL(IDLE_BROWSER_URL).catch(() => {});
    }
    host.setState({
      status: "signed-out",
      message: `Sign in to ${providerObj.displayName} with Chrome`,
      authenticated: false,
      url: IDLE_BROWSER_URL,
      title: providerObj.getFallbackTitle(),
      loading: false,
    });
    host.syncViewVisibility?.();
    return;
  }

  const currentUrl = host.view.webContents.getURL() || "";
  if (!providerObj.isAuthOrAppUrl(currentUrl)) {
    try {
      await host.view.webContents.loadURL(providerObj.homeUrl);
    } catch (err) {
      host.logger?.error?.(logEventName, {
        provider: providerObj.id,
        ...extraMeta,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  host.syncViewVisibility?.();
  await host.probeAuthentication();
}

/**
 * Facade điều phối cửa sổ trình duyệt nhúng: gắn kết PrimaryViewManager,
 * TurnTabManager và BrowserProviderRegistry thông qua giao diện đa hình.
 */
class BrowserHost {
  constructor({
    window,
    descriptorPath,
    cdpPort,
    control,
    cancelTurn,
    getConnectorName,
    helper,
    logger,
    partition = M365_PARTITION,
    profile = "production",
    publishState,
    showWindow = () => {},
    getUseSavedChats = () => false,
    provider = null,
    providerRegistry = null,
    providerProfiles = null,
    onProviderProfilesChanged = null,
    onProfileAuthenticated = null,
    externalChromeLogin = null,
    partitionStorage = null,
    backgroundWorkerHost = null,
    performanceStore = null,
    readProcessMetrics = null,
    lowResourceMode = false,
  }) {
    this.window = window;
    this.descriptorPath = descriptorPath;
    this.cdpPort = cdpPort;
    this.control = control;
    this.cancelTurn = cancelTurn;
    this.getConnectorName = getConnectorName;
    this.helper = helper;
    this.logger = logger;
    this.performanceStore = performanceStore;
    this.readProcessMetrics = typeof readProcessMetrics === "function" ? readProcessMetrics : null;
    this.onProviderProfilesChanged = onProviderProfilesChanged;
    this.onProfileAuthenticated = typeof onProfileAuthenticated === "function" ? onProfileAuthenticated : null;
    this.explicitlySignedOutProfiles = new Set();
    this.silentRefreshLastAttemptAt = new Map();
    this.externalProfileLastRefreshedAt = new Map();
    this.externalChromeLogin = externalChromeLogin;
    this.partitionStorage = partitionStorage;
    if (profile !== "production" && profile !== "development") {
      throw new Error("Browser host profile is invalid");
    }
    this.providerRegistry = providerRegistry || createDefaultProviderRegistry({ descriptorPath, profile });
    if (providerProfiles && typeof providerProfiles === "object") {
      for (const registeredProvider of this.providerRegistry.list()) {
        if (registeredProvider.isProfileSupported?.() && providerProfiles[registeredProvider.id]) {
          registeredProvider.configureProfiles(providerProfiles[registeredProvider.id]);
        }
      }
    }
    for (const registeredProvider of this.providerRegistry.list()) {
      if (!registeredProvider.isProfileSupported?.()) continue;
      for (const item of registeredProvider.getProfiles?.() || []) {
        if (item?.signedOut === true) {
          this.explicitlySignedOutProfiles.add(registeredProvider.id + "::" + item.id);
        }
      }
    }
    const requestedProvider = provider || this.providerRegistry.defaultId();
    const activeProvider = resolveProviderFromHost(this, requestedProvider);

    const allowedPartitions = new Set([
      "persist:codex-web-m365",
      activeProvider.partition,
    ]);
    if (!allowedPartitions.has(partition)) {
      this.logger?.warn?.("browser.unexpected_partition", { partition });
    }
    this.provider = activeProvider.id;
    this.partition = activeProvider.partition;
    this.profile = profile;
    this.publishState = publishState;
    this.showWindow = showWindow;
    this.getUseSavedChats = getUseSavedChats;

    this.surfaceIds = new Map();
    const initialSurfaceId = randomBytes(24).toString("base64url");
    this.surfaceIds.set(this.provider, initialSurfaceId);
    this.surfaceId = initialSurfaceId;
    this.authenticatedByProvider = {};
    for (const registeredProvider of this.providerRegistry.list()) {
      const activeProfile = registeredProvider.isProfileSupported?.()
        ? registeredProvider.getProfiles?.().find((p) => p.id === registeredProvider.getActiveProfileId?.())
        : null;
      this.authenticatedByProvider[registeredProvider.id] = Boolean(activeProfile?.authenticated);
    }
    this.providerViews = new Map();

    this.visible = false;
    this.surfaceActive = true;
    this.turnTabs = new Map();
    this.closedTurnOwners = new Map();
    this.userCancelledTurnOwners = new Map();
    this.selectedTabId = "home";
    this.homeSurfaceOpen = false;
    this.manualOperation = null;
    this.loginOperation = null;
    this.sessionRefreshOperation = null;
    this.authenticationRevision = 0;
    this.reauthenticationRequired = false;
    this.primaryRendererReady = false;
    this.primaryDeviceEmulationViewport = null;
    this.primaryDeviceEmulationDirty = true;
    this.shellZoomShortcutBindings = new Map();
    this.authView = null;
    this.authNavigationError = null;
    this.homeNavigationTimeout = null;
    this.lastTurnSweepAt = Date.now();
    this.powerSaveBlockerId = null;
    this.boundsReady = false;
    this.surfaceReadyWaiters = new Set();
    this.bounds = { x: 0, y: 0, width: 1, height: 1 };
    this.state = {
      status: "idle",
      message: "No active task",
      url: "about:blank",
      title: activeProvider.getFallbackTitle(),
      authenticated: false,
      visible: false,
      surfaceActive: true,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      provider: this.provider,
    };

    this.lowResourceMode = lowResourceMode === true;
    this.backgroundWorkerHost = backgroundWorkerHost || new BackgroundWorkerHost({
      logger: this.logger,
      viewport: this.lowResourceMode ? LOW_RESOURCE_WORKER_VIEWPORT : DEFAULT_WORKER_VIEWPORT,
    });
    this.turnTabManager = new TurnTabManager(this, {
      lowResourceMode: this.lowResourceMode,
    });
    this.primaryViewManager = new PrimaryViewManager({
      window,
      logger: this.logger,
      createView: (providerId) => {
        const providerObj = resolveProviderFromHost(this, providerId);
        return new WebContentsView({
          webPreferences: {
            partition: providerObj.partition,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            backgroundThrottling: true,
          },
        });
      },
      onCreate: (providerName, view) => {
        this.providerViews?.set(providerName, view);
        const providerObj = resolveProviderFromHost(this, providerName);
        if (view?.webContents?.session) {
          providerObj.onPrimarySessionCreated(view.webContents.session, this);
        }
      },
    });

    this.view = this.primaryViewManager.ensure(this.provider);

    this.windowVisibilityListener = () => this.syncViewVisibility();
    for (const event of WINDOW_VISIBILITY_EVENTS) {
      this.window.on(event, this.windowVisibilityListener);
    }
    this.view.webContents.setZoomFactor(this.state.zoomFactor);
    this.bindShellZoomShortcuts(this.window.webContents);
    this.bindShellZoomShortcuts(this.view.webContents);
    this.bindAuthenticationChanges();
    this.bindWebContents();
    this.initializationReady = this.initializePrimaryView().catch((error) => {
      this.logger.error("browser.initialization_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      this.setState({ status: "error", message: "Embedded browser failed to initialize" });
      throw error;
    });
  }

  _hasProvider(providerId) {
    return hasProviderOnHost(this, providerId);
  }

  _resolveProvider(providerId = this.provider || "m365") {
    return resolveProviderFromHost(this, providerId);
  }

  _turns() {
    return this.turnTabManager || new TurnTabManager(this, { standalone: true });
  }

  _surfaceIdFor(providerId) {
    return surfaceIdForHost(this, providerId);
  }

  getHomeUrl() {
    return resolveProviderFromHost(this).homeUrl;
  }

  listProviders() {
    const list = this.providerRegistry ? this.providerRegistry.list() : [];
    return list.map((providerObj) => ({
      id: providerObj.id,
      displayName: providerObj.displayName,
      homeUrl: providerObj.homeUrl,
      partition: providerObj.partition,
      active: providerObj.id === this.provider,
      authenticated: Boolean(this.authenticatedByProvider?.[providerObj.id]),
      supportsProfiles: Boolean(providerObj.isProfileSupported?.()),
      usesExternalChromeLogin: Boolean(providerObj.supportsExternalChromeLogin?.()),
      activeProfileId: providerObj.getActiveProfileId?.() || "default",
      profiles: providerObj.getProfiles?.() || [],
    }));
  }

  _persistProviderProfiles(providerObj) {
    if (!providerObj?.isProfileSupported?.()) return;
    this.onProviderProfilesChanged?.(providerObj.id, {
      activeProfileId: providerObj.getActiveProfileId(),
      profiles: providerObj.getProfiles(),
    });
  }

  _assertProfileMutationAllowed(providerId) {
    const providerObj = resolveProfileProviderForHost(this, providerId);
    if (isProfileTurnRunningOnHost(this, providerObj.id)) {
      throw new Error(`Cannot switch or modify profiles for ${providerObj.displayName} while a Codex turn is running`);
    }
    if (this.manualOperation || this.loginOperation) {
      throw new Error(`Browser is busy with ${this.currentOperation()}`);
    }
    if (this.externalChromeLogin?.getState?.()?.active) {
      throw new Error("Finish or cancel the active Chrome sign-in session first");
    }
    return providerObj;
  }

  _destroyManagedPrimaryView(providerId) {
    const view = this.primaryViewManager?.get?.(providerId) || this.providerViews?.get?.(providerId) || null;
    const contents = view?.webContents;
    if (contents && this.shellZoomShortcutBindings) {
      const binding = this.shellZoomShortcutBindings.get(contents);
      if (binding && !contents.isDestroyed?.()) {
        contents.off?.("before-input-event", binding);
      }
      this.shellZoomShortcutBindings.delete(contents);
    }
    if (contents && this.authenticationCookieBindings) {
      const sessionCookies = contents.session?.cookies;
      const cookieListener = sessionCookies ? this.authenticationCookieBindings.get(sessionCookies) : null;
      if (sessionCookies && cookieListener) {
        sessionCookies.off?.("changed", cookieListener);
        this.authenticationCookieBindings.delete(sessionCookies);
      }
    }
    this.primaryViewManager?.destroy?.(providerId);
    this.providerViews?.delete?.(providerId);
  }

  releaseInactivePrimaryViews(activeProvider) {
    if (!this.primaryViewManager) return;
    const candidates = new Set([
      ...(this.providerRegistry ? this.providerRegistry.listIds() : []),
      ...(this.providerViews ? this.providerViews.keys() : []),
    ]);
    for (const providerId of candidates) {
      if (providerId === activeProvider) continue;
      const hasManagedView = typeof this.primaryViewManager.has === "function"
        ? this.primaryViewManager.has(providerId)
        : Boolean(this.providerViews?.has(providerId));
      if (!hasManagedView) continue;
      const view = typeof this.primaryViewManager.get === "function"
        ? this.primaryViewManager.get(providerId)
        : (this.providerViews?.get(providerId) || null);
      const contents = view?.webContents;
      if (contents && this.shellZoomShortcutBindings) {
        const binding = this.shellZoomShortcutBindings.get(contents);
        if (binding && !contents.isDestroyed()) {
          contents.off("before-input-event", binding);
        }
        this.shellZoomShortcutBindings.delete(contents);
      }
      this.primaryViewManager.destroy(providerId);
      this.providerViews?.delete(providerId);
    }
  }

  async switchProvider(providerId) {
    if (!hasProviderOnHost(this, providerId)) return this.snapshot();
    if (this.externalChromeLogin?.getState?.()?.active) {
      throw new Error("Finish or cancel the active Chrome sign-in session first");
    }
    const providerObj = resolveProviderFromHost(this, providerId);
    this.provider = providerObj.id;
    const viewExisted = this.primaryViewManager.has(providerObj.id);
    this.view = this.primaryViewManager.ensure(providerObj.id);
    if (!viewExisted) {
      this.view.webContents.setZoomFactor(this.state.zoomFactor);
      this.bindShellZoomShortcuts(this.view.webContents);
      this.bindWebContents(this.view, providerObj.id);
      this.bindAuthenticationChanges();
    }
    this.surfaceId = surfaceIdForHost(this, providerObj.id);
    this.partition = providerObj.partition;
    const cachedAuth = Boolean(this.authenticatedByProvider?.[providerObj.id]);
    this.setState({
      provider: providerObj.id,
      title: providerObj.getFallbackTitle(),
      authenticated: cachedAuth,
    });

    this.releaseInactivePrimaryViews(providerObj.id);
    this.primaryViewManager.activate(
      providerObj.id,
      this.boundsReady ? this.bounds : this.hiddenTurnBounds(),
    );

    await syncPrimaryViewAfterSwitch(this, providerObj, cachedAuth, "browser.switch_provider_load_failed");
    if (this.authenticatedByProvider?.[providerObj.id] === true || providerObj.requiresAuthentication?.() === false) {
      this.turnTabManager?.scheduleActiveProviderPrewarm?.(
        providerObj.id,
        providerObj.getActiveProfileId?.() || "default",
        2_000,
      );
    }
    this.writeDescriptor();
    const snap = this.snapshot();
    this.publishState?.(snap);
    return snap;
  }

  async switchProviderProfile(providerId, profileId) {
    const providerObj = this._assertProfileMutationAllowed(providerId);
    const prevProfileId = providerObj.getActiveProfileId();
    const nextProfileId = providerObj.setActiveProfile(profileId);

    const activeProfile = providerObj.getProfiles().find((item) => item.id === nextProfileId);
    const cachedAuth = Boolean(activeProfile?.authenticated);
    this.authenticatedByProvider ||= {};
    this.authenticatedByProvider[providerObj.id] = cachedAuth;

    if (prevProfileId !== nextProfileId) {
      this.turnTabManager?.freshSurfacePool?.invalidate(
        identity => identity.providerId === providerObj.id,
        "profile-switched",
      );
      this.turnTabManager?.freshPrewarmPolicy?.reset(
        identity => identity.providerId === providerObj.id,
      );
      this._destroyManagedPrimaryView(providerObj.id);
    }

    if (this.provider === providerObj.id) {
      const viewExisted = this.primaryViewManager.has(providerObj.id);
      this.view = this.primaryViewManager.ensure(providerObj.id);
      if (!viewExisted) {
        this.primaryRendererReady = false;
        this.primaryDeviceEmulationDirty = true;
        this.primaryDeviceEmulationViewport = null;
        this.view.webContents.setZoomFactor(this.state.zoomFactor);
        this.bindShellZoomShortcuts(this.view.webContents);
        this.bindWebContents(this.view, providerObj.id);
        this.bindAuthenticationChanges();
      }
      this.surfaceId = surfaceIdForHost(this, providerObj.id);
      this.partition = providerObj.partition;
      this.setState({
        provider: providerObj.id,
        title: providerObj.getFallbackTitle(),
        authenticated: cachedAuth,
      });

      this.releaseInactivePrimaryViews(providerObj.id);
      this.primaryViewManager.activate(
        providerObj.id,
        this.boundsReady ? this.bounds : this.hiddenTurnBounds(),
      );

      await syncPrimaryViewAfterSwitch(
        this,
        providerObj,
        cachedAuth,
        "browser.switch_profile_load_failed",
        { profileId: nextProfileId },
      );
      if (!this.homeSurfaceOpen) {
        this.parkIdlePrimaryView();
      }
      this.syncViewVisibility();
    }

    this._persistProviderProfiles(providerObj);
    if (this.provider === providerObj.id
      && (cachedAuth || providerObj.requiresAuthentication?.() === false)) {
      this.turnTabManager?.scheduleActiveProviderPrewarm?.(providerObj.id, nextProfileId, 2_000);
    }
    this.writeDescriptor();
    const snap = this.snapshot();
    this.publishState?.(snap);
    return snap;
  }

  createProviderProfile(providerId, name = "") {
    const providerObj = resolveProfileProviderForHost(this, providerId);
    const profile = providerObj.createProfile(name);
    this._persistProviderProfiles(providerObj);
    this.writeDescriptor();
    const snap = this.snapshot();
    this.publishState?.(snap);
    return { snapshot: snap, profile };
  }

  renameProviderProfile(providerId, profileId, name) {
    if (!hasProviderOnHost(this, providerId)) {
      throw new Error(`Unknown browser provider: ${providerId}`);
    }
    const providerObj = resolveProviderFromHost(this, providerId);
    const profile = providerObj.renameProfile(profileId, name);
    this._persistProviderProfiles(providerObj);
    this.writeDescriptor();
    const snap = this.snapshot();
    this.publishState?.(snap);
    return { snapshot: snap, profile };
  }

  async setProviderProfileDisabled(providerId, profileId, disabled) {
    const providerObj = resolveProfileProviderForHost(this, providerId);
    const normalizedId = typeof profileId === "string" ? profileId.trim().toLowerCase() : "";
    const shouldDisable = disabled === true;
    if (shouldDisable) {
      if (isProfileTurnRunningOnHost(this, providerObj.id, normalizedId)) {
        throw new Error(
          `Cannot pause profile "${normalizedId}" for ${providerObj.displayName} while a Codex turn is running on it`,
        );
      }
      const activeExternal = this.externalChromeLogin?.getState?.();
      if (activeExternal?.active
        && activeExternal.providerId === providerObj.id
        && (activeExternal.profileId || "default") === normalizedId) {
        throw new Error("Finish or cancel the active Chrome sign-in session for this profile first");
      }
    }
    const profile = providerObj.setProfileDisabled(normalizedId, shouldDisable);
    if (shouldDisable) {
      this.turnTabManager?.freshSurfacePool?.invalidate(
        identity => identity.providerId === providerObj.id
          && (identity.profileId || "default") === normalizedId,
        "profile-paused",
      );
      this.turnTabManager?.freshPrewarmPolicy?.reset(
        identity => identity.providerId === providerObj.id
          && (identity.profileId || "default") === normalizedId,
      );
      // Nếu tạm tắt đúng profile đang active và provider không có turn chạy thì chuyển sang profile enabled đầu tiên còn lại.
      if (normalizedId === providerObj.getActiveProfileId()
        && !isProfileTurnRunningOnHost(this, providerObj.id)) {
        const nextEnabled = (providerObj.getProfiles?.() || []).find(
          entry => entry.id !== normalizedId && entry.disabled !== true,
        );
        if (nextEnabled) {
          await this.switchProviderProfile(providerObj.id, nextEnabled.id);
        }
      }
    } else if (profile.authenticated === true) {
      this.onProfileAuthenticated?.(providerObj.id, normalizedId);
    }
    this._persistProviderProfiles(providerObj);
    this.writeDescriptor();
    const snap = this.snapshot();
    this.publishState?.(snap);
    return { snapshot: snap, profile };
  }

  async deleteProviderProfile(providerId, profileId) {
    const providerObj = resolveProfileProviderForHost(this, providerId);
    const normalizedId = typeof profileId === "string" ? profileId.trim().toLowerCase() : "";
    if (this.manualOperation || this.loginOperation) {
      throw new Error(`Browser is busy with ${this.currentOperation()}`);
    }
    const activeExternal = this.externalChromeLogin?.getState?.();
    if (activeExternal?.active
      && activeExternal.providerId === providerObj.id
      && (activeExternal.profileId || "default") === normalizedId) {
      throw new Error("Finish or cancel the active Chrome sign-in session for this profile first");
    }
    if (isProfileTurnRunningOnHost(this, providerObj.id, normalizedId)) {
      throw new Error(`Cannot delete profile "${normalizedId}" for ${providerObj.displayName} while a Codex turn is running on it`);
    }
    if (normalizedId === providerObj.getActiveProfileId()
      && normalizedId !== "default"
      && isProfileTurnRunningOnHost(this, providerObj.id)) {
      throw new Error(`Cannot delete the active profile for ${providerObj.displayName} while a Codex turn is running`);
    }
    this.turnTabManager?.freshSurfacePool?.invalidate(
      identity => identity.providerId === providerObj.id && identity.profileId === normalizedId,
      "profile-deleted",
    );
    this.turnTabManager?.freshPrewarmPolicy?.reset(
      identity => identity.providerId === providerObj.id && identity.profileId === normalizedId,
    );
    if (normalizedId === providerObj.getActiveProfileId() && normalizedId !== "default") {
      await this.switchProviderProfile(providerObj.id, "default");
    }
    for (const tab of [...this.turnTabs.values()]) {
      if ((tab.provider || this.provider) === providerObj.id
        && (tab.profileId || "default") === normalizedId
        && tab.status !== "running") {
        this.removeTurnTab(tab, false);
      }
    }
    const removed = providerObj.deleteProfile(normalizedId);
    if (removed.storePath) {
      try { fs.rmSync(removed.storePath, { force: true }); } catch {}
    }
    if (removed.partition) {
      const removedSession = session && typeof session.fromPartition === "function"
        ? session.fromPartition(removed.partition)
        : null;
      if (this.partitionStorage?.purgeDeletedPartition) {
        await this.partitionStorage.purgeDeletedPartition(removed.partition, removedSession);
      } else if (removedSession) {
        await removedSession.clearStorageData?.().catch(() => {});
        await removedSession.clearCache?.().catch(() => {});
        await removedSession.clearCodeCaches?.({}).catch(() => {});
      }
    }
    await this.externalChromeLogin?.deleteProfile?.(providerObj.id, normalizedId);
    this._persistProviderProfiles(providerObj);
    this.writeDescriptor();
    const snap = this.snapshot();
    this.publishState?.(snap);
    return snap;
  }

  isProfileTurnRunning(providerId, profileId = null) {
    return isProfileTurnRunningOnHost(this, providerId, profileId);
  }

  listAllActivePartitions() {
    const partitions = new Set();
    const providers = this.providerRegistry?.list?.() || [];
    for (const providerObj of providers) {
      if (providerObj.isProfileSupported?.()) {
        for (const profile of providerObj.getProfiles?.() || []) {
          const part = providerObj.partitionForProfile?.(profile.id);
          if (part) partitions.add(part);
        }
      } else {
        const part = providerObj.partition || providerObj.basePartition;
        if (part) partitions.add(part);
      }
    }
    if (this.partition) partitions.add(this.partition);
    return [...partitions];
  }

  _resolvePartitionSession(partition) {
    if (!partition) return null;
    if (typeof this._resolveSessionForPartition === "function") {
      return this._resolveSessionForPartition(partition);
    }
    if (session && typeof session.fromPartition === "function") {
      return session.fromPartition(partition);
    }
    return null;
  }

  getStorageReport() {
    if (!this.partitionStorage) {
      throw new Error("Partition storage service is unavailable");
    }
    return this.partitionStorage.getStorageReport(this.listAllActivePartitions());
  }

  async clearPartitionCaches() {
    if (!this.partitionStorage) {
      throw new Error("Partition storage service is unavailable");
    }
    if (hasAnyRunningTurnOnHost(this)) {
      throw new Error("Cannot clear browser caches while a Codex turn is running");
    }
    return await this.partitionStorage.clearCaches(
      this.listAllActivePartitions(),
      (partition) => this._resolvePartitionSession(partition),
    );
  }

  removeOrphanPartitions() {
    if (!this.partitionStorage) {
      throw new Error("Partition storage service is unavailable");
    }
    return this.partitionStorage.removeOrphanPartitions(this.listAllActivePartitions());
  }

  async exportProfileSessionData(providerId, profileId = "default") {
    const providerObj = resolveProviderFromHost(this, providerId);
    const cleanProfileId = typeof profileId === "string" && profileId.trim()
      ? profileId.trim().toLowerCase()
      : "default";
    const partition = providerObj.isProfileSupported?.()
      ? providerObj.partitionForProfile(cleanProfileId)
      : providerObj.partition;
    const browserSession = this._resolvePartitionSession(partition);
    let cookies = [];
    if (browserSession?.cookies && typeof browserSession.cookies.get === "function") {
      try {
        cookies = await browserSession.cookies.get({});
      } catch (error) {
        this.logger?.warn?.("browser.profile_export_cookies_failed", {
          providerId: providerObj.id,
          profileId: cleanProfileId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let localStorage = [];
    const activeProfileId = providerObj.isProfileSupported?.()
      ? (providerObj.getActiveProfileId?.() || "default")
      : "default";
    const contents = this.view?.webContents;
    if (this.provider === providerObj.id
      && activeProfileId === cleanProfileId
      && contents
      && !contents.isDestroyed()
      && typeof contents.executeJavaScript === "function") {
      try {
        const currentUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
        if (currentUrl && providerObj.origin && new URL(currentUrl).origin === providerObj.origin) {
          const entries = await contents.executeJavaScript(`(() => {
            const items = [];
            for (let i = 0; i < localStorage.length; i += 1) {
              const name = localStorage.key(i);
              if (typeof name === "string") {
                const value = localStorage.getItem(name);
                if (typeof value === "string") items.push({ name, value });
              }
            }
            return items;
          })()`, true);
          if (Array.isArray(entries)) localStorage = entries;
        }
      } catch {}
    }

    return {
      origin: providerObj.origin || null,
      cookies: Array.isArray(cookies) ? cookies : [],
      localStorage,
    };
  }

  async applyImportedProfile({
    providerId,
    profileId = "default",
    name = "",
    disabled = false,
    cookies = null,
    localStorage = null,
    origin = null,
  }) {
    const providerObj = resolveProviderFromHost(this, providerId);
    const supportsProfiles = Boolean(providerObj.isProfileSupported?.());
    const cleanProfileId = supportsProfiles
      ? (typeof profileId === "string" && profileId.trim() ? profileId.trim().toLowerCase() : "default")
      : "default";

    if (isProfileTurnRunningOnHost(this, providerObj.id, cleanProfileId)) {
      throw new Error(
        `Cannot import profile "${cleanProfileId}" for ${providerObj.displayName} while a Codex turn is running on it`,
      );
    }

    let action = "updated";
    if (supportsProfiles) {
      const existingList = providerObj.getProfiles?.() || [];
      const existing = existingList.find(item => item.id === cleanProfileId);
      if (!existing) {
        const nextProfiles = [
          ...existingList,
          {
            id: cleanProfileId,
            name: (typeof name === "string" && name.trim() ? name.trim().slice(0, 40) : cleanProfileId),
            authenticated: false,
            ...(disabled === true ? { disabled: true } : {}),
          },
        ];
        providerObj.configureProfiles({
          activeProfileId: providerObj.getActiveProfileId?.() || "default",
          profiles: nextProfiles,
        });
        action = "created";
      } else {
        if (cleanProfileId !== "default" && typeof name === "string" && name.trim() && existing.name !== name.trim().slice(0, 40)) {
          providerObj.renameProfile?.(cleanProfileId, name.trim().slice(0, 40));
        }
        providerObj.setProfileDisabled?.(cleanProfileId, disabled === true);
      }
      this._persistProviderProfiles?.(providerObj);
    }

    let cookiesImported = 0;
    let hasAuth = false;
    if (Array.isArray(cookies) && cookies.length > 0) {
      const partition = supportsProfiles
        ? providerObj.partitionForProfile(cleanProfileId)
        : providerObj.partition;
      const targetSession = this._resolvePartitionSession(partition);
      if (!targetSession?.cookies || typeof targetSession.cookies.set !== "function") {
        throw new Error(`Embedded browser session is unavailable for ${providerObj.displayName} (${cleanProfileId})`);
      }
      cookiesImported = await importExternalCookiesIntoSession(
        targetSession,
        cookies,
        this.logger,
        { clearLocalStorage: false },
      );
      const checkedAuth = typeof providerObj.hasAuthCookies === "function"
        ? await providerObj.hasAuthCookies(targetSession)
        : null;
      if (checkedAuth === null || checkedAuth === undefined) {
        hasAuth = typeof providerObj.hasExternalAuthSessionCookies === "function"
          ? providerObj.hasExternalAuthSessionCookies(cookies)
          : cookiesImported > 0;
      } else {
        hasAuth = checkedAuth === true;
      }

      if (hasAuth && cookiesImported > 0) {
        const profileKey = `${providerObj.id}::${cleanProfileId}`;
        this.explicitlySignedOutProfiles?.delete(profileKey);
        this.externalProfileLastRefreshedAt ||= new Map();
        this.externalProfileLastRefreshedAt.set(profileKey, Date.now());
        if (supportsProfiles) {
          providerObj.updateProfileAuthentication?.(cleanProfileId, true);
        }
        this.turnTabManager?.freshSurfacePool?.invalidate(
          identity => identity.providerId === providerObj.id
            && (identity.profileId || "default") === cleanProfileId,
          "profile-bundle-import",
        );
        this.turnTabManager?.freshPrewarmPolicy?.reset(
          identity => identity.providerId === providerObj.id
            && (identity.profileId || "default") === cleanProfileId,
        );
        this.authenticatedByProvider ||= {};
        const activeProfileId = supportsProfiles ? (providerObj.getActiveProfileId?.() || "default") : "default";
        if (!supportsProfiles || activeProfileId === cleanProfileId) {
          this.authenticatedByProvider[providerObj.id] = true;
        }
        this._persistProviderProfiles?.(providerObj);
        this.onProfileAuthenticated?.(providerObj.id, cleanProfileId);
      }

      if (Array.isArray(localStorage) && localStorage.length > 0) {
        const activeProfileId = supportsProfiles ? (providerObj.getActiveProfileId?.() || "default") : "default";
        const contents = this.view?.webContents;
        const targetOrigin = origin || providerObj.origin;
        if (this.provider === providerObj.id
          && activeProfileId === cleanProfileId
          && targetOrigin
          && contents
          && !contents.isDestroyed()
          && typeof contents.executeJavaScript === "function") {
          try {
            const currentUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
            if (currentUrl && new URL(currentUrl).origin === targetOrigin) {
              await contents.executeJavaScript(`(() => {
                if (location.origin !== ${JSON.stringify(targetOrigin)}) return false;
                for (const entry of ${JSON.stringify(localStorage)}) {
                  if (entry && typeof entry.name === "string" && typeof entry.value === "string") {
                    localStorage.setItem(entry.name, entry.value);
                  }
                }
                return true;
              })()`, true).catch(() => {});
            }
          } catch {}
        }
      }
    }

    this.writeDescriptor?.();
    const snap = this.snapshot?.();
    if (snap) this.publishState?.(snap);
    return { action, cookiesImported, hasAuth };
  }

  async ready() {
    await this.initializationReady;
  }

  async markOwnedSurfaceFor(contents, surfaceId) {
    if (!contents || contents.isDestroyed()) return;
    const sid = JSON.stringify(surfaceId);
    await contents.executeJavaScript(`(() => {
      Object.defineProperty(globalThis, "__CODEX_WEB_GPT_SURFACE_ID__", {
        value: ${sid},
        configurable: true,
        enumerable: false,
        writable: false,
      });
      document.documentElement.dataset.codexWebGptSurface = ${sid};
    })()`, true).catch(() => {});
  }

  async syncProfilesAuthFromSessions() {
    if (!session || typeof session.fromPartition !== "function") return false;
    const providers = this.providerRegistry ? this.providerRegistry.list() : [];
    let anyChanged = false;
    for (const providerObj of providers) {
      if (!providerObj?.isProfileSupported?.() || typeof providerObj.hasAuthCookies !== "function") continue;
      let providerChanged = false;
      for (const profile of providerObj.getProfiles()) {
        if (isProfileExplicitlySignedOut(this, providerObj, profile.id)) {
          continue;
        }
        const partition = providerObj.partitionForProfile(profile.id);
        const profileSession = session.fromPartition(partition);
        const hasCookies = await providerObj.hasAuthCookies(profileSession);
        if (typeof hasCookies === "boolean" && Boolean(profile.authenticated) !== hasCookies) {
          providerObj.updateProfileAuthentication(profile.id, hasCookies);
          providerChanged = true;
          anyChanged = true;
        }
      }
      if (providerChanged) {
        const activeId = providerObj.getActiveProfileId?.();
        const activeProfile = providerObj.getProfiles().find((p) => p.id === activeId);
        this.authenticatedByProvider ||= {};
        this.authenticatedByProvider[providerObj.id] = Boolean(activeProfile?.authenticated);
        this._persistProviderProfiles?.(providerObj);
      }
    }
    if (anyChanged) {
      const activeAuth = Boolean(this.authenticatedByProvider?.[this.provider]);
      if (this.state && Boolean(this.state.authenticated) !== activeAuth) {
        this.state = {
          ...this.state,
          authenticated: activeAuth,
          status: activeAuth ? (this.activeTraceId ? "running" : "ready") : this.state.status,
        };
      }
      this.publishState?.(this.snapshot());
      this.writeDescriptor();
    }
    return anyChanged;
  }

  async initializePrimaryView() {
    await this.syncProfilesAuthFromSessions().catch(() => false);
    if (this.backgroundWorkerHost && typeof this.backgroundWorkerHost.ensureReady === "function") {
      await this.backgroundWorkerHost.ensureReady();
    }
    if (this.view) {
      this.view.setBounds(this.hiddenTurnBounds());
      this.view.setVisible(true);
      await loadCommittedBrowserSurface(this.view.webContents, IDLE_BROWSER_URL);
      await this.markOwnedSurface();
    }
    this.syncViewVisibility();
    this.writeDescriptor();
    this.logger.info("browser.initialized", { url: this.view?.webContents?.getURL?.() });
  }

  currentOperation() {
    const providerName = resolveProviderFromHost(this).displayName;
    return this.manualOperation || (this.loginOperation ? `${providerName} login` : null);
  }

  get activeTraceId() {
    return [...this.turnTabs.values()].find((tab) => tab.status === "running")?.traceId || null;
  }

  tabSnapshot(tab) {
    return turnManagerFor(this).tabSnapshot(tab);
  }

  selectedTurnTab() {
    return turnManagerFor(this).selectedTurnTab();
  }

  async createTurnTab(traceId, helperPid, conversationKey, connectorIdentity, signal, provider = "m365", initialUrl = null, profileId = null) {
    return turnManagerFor(this).createTurnTab(traceId, helperPid, conversationKey, connectorIdentity, signal, provider, initialUrl, profileId);
  }

  async initializeTurnTab(tab, signal) {
    return turnManagerFor(this).initializeTurnTab(tab, signal);
  }

  setLowResourceMode(enabled) {
    this.lowResourceMode = enabled === true;
    this.backgroundWorkerHost?.setViewport?.(
      this.lowResourceMode ? LOW_RESOURCE_WORKER_VIEWPORT : DEFAULT_WORKER_VIEWPORT,
    );
    return turnManagerFor(this).setLowResourceMode(this.lowResourceMode);
  }

  evictOldestRetainedTurnTab() {
    return turnManagerFor(this).evictOldestRetainedTurnTab();
  }

  evictOldestReclaimableTurnTab() {
    return turnManagerFor(this).evictOldestReclaimableTurnTab();
  }

  zoomShell(action) {
    const contents = this.window.webContents;
    if (!contents || contents.isDestroyed()) throw new Error("Launcher shell is unavailable for zoom");
    const current = contents.getZoomLevel();
    if (!Number.isFinite(current)) throw new Error("Launcher shell zoom state is invalid");
    const next = action === "reset"
      ? 0
      : action === "in"
        ? Math.min(SHELL_ZOOM_LEVEL_LIMIT, current + SHELL_ZOOM_LEVEL_STEP)
        : Math.max(-SHELL_ZOOM_LEVEL_LIMIT, current - SHELL_ZOOM_LEVEL_STEP);
    contents.setZoomLevel(next);
  }

  bindShellZoomShortcuts(contents) {
    if (!contents || contents.isDestroyed() || this.shellZoomShortcutBindings.has(contents)) return;
    const handler = (event, input) => {
      const action = shellZoomActionForInput(input);
      if (!action) return;
      event.preventDefault();
      try {
        this.zoomShell(action);
      } catch (error) {
        this.logger.error("launcher.shell_zoom_shortcut_failed", {
          action,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };
    this.shellZoomShortcutBindings.set(contents, handler);
    contents.on("before-input-event", handler);
    contents.once("destroyed", () => this.shellZoomShortcutBindings.delete(contents));
  }

  bindWebContents(singleView = null, singleProvider = null) {
    const bindFor = (targetView, providerName) => {
      if (!targetView?.webContents) return;
      const contents = targetView.webContents;
      const providerObj = resolveProviderFromHost(this, providerName);
      const isTargetActive = () => this.provider === providerName && this.view === targetView;
      const surfaceId = surfaceIdForHost(this, providerName);
      providerObj.onPrimaryContentsBound(contents, this);

      contents.setWindowOpenHandler(({ url }) => {
        if (providerObj.allowedAuthUrl(url)) {
          return {
            action: "allow",
            createWindow: (options) => this.createAuthView(options, url),
          };
        }
        let parsed;
        try { parsed = new URL(url); } catch { return { action: "deny" }; }
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          void shell.openExternal(parsed.toString()).catch((error) => {
            const message = `Could not open the external link: ${error instanceof Error ? error.message : String(error)}`;
            this.logger.error("browser.external_url_open_failed", { url: parsed.toString(), message });
            if (isTargetActive()) this.setState({ status: "error", message, loading: false });
          });
        } else {
          this.logger.warn("browser.external_url_rejected", { protocol: parsed.protocol });
        }
        return { action: "deny" };
      });
      contents.on("did-start-navigation", (_event, url, inPlace, mainFrame) => {
        if (!mainFrame || !isTargetActive()) return;
        if (inPlace) {
          this.setState({ url });
          return;
        }
        if (url === IDLE_BROWSER_URL || url === "about:blank") {
          this.clearHomeNavigationTimeout();
          this.setState({ url, loading: false });
          return;
        }
        this.primaryRendererReady = false;
        this.primaryDeviceEmulationDirty = true;
        this.armHomeNavigationTimeout(contents, url);
        this.setState(this.activeTraceId || this.manualOperation
          ? { url, loading: true }
          : { status: "loading", message: `Opening ${providerObj.displayName}`, url, loading: true });
      });
      contents.on("did-finish-load", () => {
        this.clearHomeNavigationTimeout();
        const isActive = isTargetActive();
        if (isActive) {
          this.primaryRendererReady = true;
          this.syncViewVisibility();
        }
        const url = contents.getURL();
        if (isActive) {
          if (this.state?.status === "loading" && !this.activeTraceId && !this.manualOperation) {
            const isAuth = Boolean(this.authenticatedByProvider?.[providerName]);
            this.setState({
              status: isAuth ? "ready" : "signed-out",
              message: isAuth ? `${providerObj.displayName} is ready` : `Sign in to ${providerObj.displayName}`,
              url,
              loading: false,
            });
          } else {
            this.setState({ url, loading: false });
          }
        }
        void this.markOwnedSurfaceFor(contents, surfaceId)
          .then(() => {
            if (this.provider === providerName) {
              return this.probeAuthentication();
            }
          })
          .catch((error) => {
            this.logger.error("browser.surface_mark_failed", {
              message: error instanceof Error ? error.message : String(error),
            });
            if (isActive) {
              this.setState({ status: "error", message: "Embedded browser ownership could not be established" });
            }
          });
      });
      contents.on("did-start-loading", () => {
        if (isTargetActive()) this.setState({ loading: true });
      });
      contents.on("did-stop-loading", () => {
        this.clearHomeNavigationTimeout();
        if (isTargetActive()) this.setState({ loading: false });
      });
      contents.on("page-title-updated", (_event, title) => {
        if (!isTargetActive()) return;
        this.setState({ title: typeof title === "string" && title.trim() ? title.trim() : providerObj.getFallbackTitle() });
      });
      contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
        if (mainFrame) {
          if (isTargetActive()) this.setState({ url });
          void this.refreshAuthenticationFromSession();
        }
      });
      contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
        if (!mainFrame || errorCode === -3) return;
        this.clearHomeNavigationTimeout();
        this.logger.error("browser.navigation_failed", {
          errorCode,
          errorDescription,
          origin: navigationOriginForLog(url),
        });
        if (isTargetActive()) {
          this.setState({ status: "error", message: errorDescription, url, loading: false });
        }
      });
      contents.on("render-process-gone", (_event, details) => {
        this.clearHomeNavigationTimeout();
        this.logger.error("browser.renderer_gone", { reason: details.reason, exitCode: details.exitCode });
        if (isTargetActive()) {
          this.setState({ status: "error", message: `Browser renderer stopped: ${details.reason}`, loading: false });
        }
      });
    };

    if (singleView && singleProvider) {
      bindFor(singleView, singleProvider);
    } else if (this.view) {
      bindFor(this.view, this.provider || "m365");
    }
  }

  armHomeNavigationTimeout(contents, url) {
    this.clearHomeNavigationTimeout();
    const providerLabel = resolveProviderFromHost(this).displayName;
    this.homeNavigationTimeout = setTimeout(() => {
      this.homeNavigationTimeout = null;
      if (contents.isDestroyed() || !contents.isLoadingMainFrame()) return;
      contents.stop();
      const message = `${providerLabel} did not finish loading within 60 seconds. Check your connection and retry.`;
      this.logger.error("browser.navigation_timeout", { origin: navigationOriginForLog(url) });
      this.setState({ status: "error", message, url, loading: false });
    }, BROWSER_NAVIGATION_TIMEOUT_MS);
    this.homeNavigationTimeout.unref?.();
  }

  clearHomeNavigationTimeout() {
    if (!this.homeNavigationTimeout) return;
    clearTimeout(this.homeNavigationTimeout);
    this.homeNavigationTimeout = null;
  }

  bindAuthenticationChanges() {
    this.authenticationCookieBindings ||= new Map();
    const listener = (sessionCookies) => (_event, cookie, cause, removed) => {
      if (removed && (cause === "overwrite" || cause === "expired-overwrite")) return;
      if (!removed && this.authenticationRefresh) return;
      if (this.view?.webContents?.session?.cookies && sessionCookies !== this.view.webContents.session.cookies) {
        return;
      }
      const providers = this.providerRegistry
        ? this.providerRegistry.list()
        : [resolveProviderFromHost(this, "m365")];
      const isTargetDomain = providers.some(provider => provider.isAuthCookieDomain(cookie.domain));
      if (cookie.httpOnly && isTargetDomain) {
        void this.refreshAuthenticationFromSession();
      }
    };
    const sessions = new Set();
    if (this.view?.webContents?.session?.cookies) sessions.add(this.view.webContents.session.cookies);
    if (this.providerViews) {
      for (const view of this.providerViews.values()) {
        if (view?.webContents?.session?.cookies) sessions.add(view.webContents.session.cookies);
      }
    }
    for (const sessionCookies of sessions) {
      if (this.authenticationCookieBindings.has(sessionCookies)) continue;
      const boundListener = listener(sessionCookies);
      sessionCookies.on("changed", boundListener);
      this.authenticationCookieBindings.set(sessionCookies, boundListener);
    }
    this.authenticationCookieListener = this.view?.webContents?.session?.cookies
      ? this.authenticationCookieBindings.get(this.view.webContents.session.cookies)
      : null;
  }

  refreshAuthenticationFromSession() {
    if (this.destroyed || this.reauthenticationRequired) return Promise.resolve();
    this.authenticationRevision = (this.authenticationRevision ?? 0) + 1;
    if (this.authenticationRefresh) return this.authenticationRefresh;
    const providerLabel = resolveProviderFromHost(this).displayName;
    const operation = (async () => {
      let revision;
      do {
        revision = this.authenticationRevision;
        const contents = this.view?.webContents;
        if (!contents || contents.isDestroyed()) return;
        if (this.authenticationProbe) await this.authenticationProbe;
        if (this.destroyed || this.reauthenticationRequired) return;
        if (revision !== this.authenticationRevision) continue;
        await this.probeAuthentication();
      } while (revision !== this.authenticationRevision);
    })();
    const tracked = operation.catch(() => {
      if (!this.destroyed && !this.reauthenticationRequired) {
        this.logger.warn("browser.session_refresh_failed");
        this.setState({
          authenticated: false,
          ...(this.activeTraceId || this.manualOperation
            ? {}
            : { status: "error", message: `Could not check the ${providerLabel} session. Retry the session check.` }),
        });
      }
    }).finally(() => {
      if (this.authenticationRefresh === tracked) this.authenticationRefresh = null;
    });
    this.authenticationRefresh = tracked;
    return tracked;
  }

  snapshot() {
    const contents = this.activeView()?.webContents;
    const selected = this.selectedTurnTab();
    const providerObj = resolveProviderFromHost(this);
    const defaultTitle = providerObj.getFallbackTitle();
    const homeTab = {
      id: "home",
      traceId: null,
      title: this.state.title || defaultTitle,
      status: this.state.status,
      loading: this.state.loading === true,
      active: this.selectedTabId === "home",
      closable: Boolean(this.primaryViewManager),
    };
    const includeHomeTab = this.primaryViewManager
      ? Boolean(
          this.homeSurfaceOpen
          || this.authView
          || this.loginOperation
          || (this.manualOperation && this.manualOperation !== "session refresh")
        )
      : (this.turnTabs.size === 0
          || this.selectedTabId === "home"
          || Boolean(this.authView || this.loginOperation || this.manualOperation || this.reauthenticationRequired));
    const effectiveVisible = this.primaryViewManager
      ? (this.visible && (this.turnTabs.size > 0 || includeHomeTab))
      : this.visible;
    const state = selected
      ? {
          ...this.state,
          status: selected.authenticationRequired ? "signed-out" : selected.status,
          message: selected.message,
          url: selected.url,
          title: selected.pageTitle,
          loading: selected.loading,
        }
      : this.state;
    return {
      ...readBrowserNavigationState(contents, {
        ...state,
        visible: effectiveVisible,
        surfaceActive: this.surfaceActive,
      }),
      activeTabId: this.selectedTabId,
      provider: this.provider,
      providers: typeof this.listProviders === "function" ? this.listProviders() : [],
      authenticatedByProvider: { ...(this.authenticatedByProvider || {}) },
      externalLogin: this.externalChromeLogin?.getState?.() ?? null,
      runningTargets: collectRunningTargetsForHost(this),
      manualOperation: this.manualOperation || null,
      tabs: includeHomeTab
        ? (this.turnTabs.size > 0
            ? [
                homeTab,
                ...[...this.turnTabs.values()].map((tab) => this.tabSnapshot(tab)),
              ]
            : [homeTab])
        : [...this.turnTabs.values()].map((tab) => this.tabSnapshot(tab)),
      maxTabs: this.turnTabManager?.effectiveMaxBrowserTabs?.() ?? MAX_BROWSER_TABS,
    };
  }

  setState(patch) {
    this.state = {
      ...this.state,
      ...patch,
      visible: this.visible,
      surfaceActive: this.surfaceActive,
    };
    this.publishState?.(this.snapshot());
  }

  heartbeatTurn(traceId, helperPid, refreshViewport = false) {
    return turnManagerFor(this).heartbeatTurn(traceId, helperPid, refreshViewport);
  }

  refreshTurnLeases(reason, now = Date.now()) {
    return turnManagerFor(this).refreshTurnLeases(reason, now);
  }

  syncPowerSaveBlocker() {
    return turnManagerFor(this).syncPowerSaveBlocker();
  }

  reapExpiredTurnTabs(now = Date.now()) {
    return turnManagerFor(this).reapExpiredTurnTabs(now);
  }

  setBounds(bounds, rendererZoomFactor = 1) {
    const [width, height] = this.window.getContentSize();
    this.bounds = constrainBrowserBounds(
      normalizeBounds(scaleBrowserBounds(bounds, rendererZoomFactor)),
      { width, height },
    );
    this.boundsReady = true;
    this._notifySurfaceReady?.();
    this.authView?.setBounds(this.bounds);
    this.syncViewVisibility();
    void this.view?.webContents?.executeJavaScript("window.dispatchEvent(new Event('resize'))", true).catch(() => {});
    if (this.authView && !this.authView.webContents.isDestroyed()) {
      void this.authView.webContents.executeJavaScript("window.dispatchEvent(new Event('resize'))", true).catch(() => {});
    }
  }

  activeView() {
    return this.authView || this.selectedTurnTab()?.view || this.view;
  }

  hiddenTurnBounds() {
    const [contentWidth, contentHeight] = this.window.getContentSize();
    const width = Math.max(1024, Math.round(contentWidth || 0));
    const height = Math.max(720, Math.round(contentHeight || 0));
    return {
      x: Math.max(width, Math.round(contentWidth || 0)) + 1,
      y: Math.max(height, Math.round(contentHeight || 0)) + 1,
      width,
      height,
    };
  }

  enableHiddenTurnViewport(contents, { width, height }) {
    contents.enableDeviceEmulation({
      screenPosition: "desktop",
      screenSize: { width, height },
      viewPosition: { x: 0, y: 0 },
      deviceScaleFactor: 0,
      viewSize: { width, height },
      scale: 1,
    });
  }

  presentTurnView(tab, visible) {
    return turnManagerFor(this).presentTurnView(tab, visible);
  }

  parkIdlePrimaryView() {
    if (this.homeSurfaceOpen
      || (this.manualOperation && this.manualOperation !== "session refresh")
      || this.loginOperation
      || this.authView) {
      return;
    }
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed?.()) return;
    contents.setBackgroundThrottling?.(true);
    const currentUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
    if (currentUrl && currentUrl !== IDLE_BROWSER_URL && currentUrl !== "about:blank") {
      void contents.loadURL?.(IDLE_BROWSER_URL)?.catch?.(() => {});
    }
  }

  presentPrimaryView(visible) {
    const bounds = visible ? this.bounds : this.hiddenTurnBounds();
    if (this.primaryViewManager) {
      this.primaryViewManager.attach(this.provider);
    }
    if (this.primaryViewManager
      && !this.homeSurfaceOpen
      && (!this.manualOperation || this.manualOperation === "session refresh")
      && !this.loginOperation
      && !this.authView) {
      if (this.primaryRendererReady && this.primaryDeviceEmulationViewport) {
        this.view.webContents?.disableDeviceEmulation?.();
        this.primaryDeviceEmulationViewport = null;
        this.primaryDeviceEmulationDirty = true;
      }
      this.view.setBounds(this.hiddenTurnBounds());
      this.view.setVisible(false);
      return;
    }
    if (visible) {
      this.view.setBounds(bounds);
      if (this.primaryRendererReady && this.primaryDeviceEmulationViewport) {
        this.view.webContents.disableDeviceEmulation();
        this.primaryDeviceEmulationViewport = null;
      }
      if (this.primaryRendererReady) this.primaryDeviceEmulationDirty = false;
    } else {
      if (this.primaryRendererReady
        && (this.primaryDeviceEmulationDirty
          || this.primaryDeviceEmulationViewport?.width !== bounds.width
          || this.primaryDeviceEmulationViewport?.height !== bounds.height)) {
        this.enableHiddenTurnViewport(this.view.webContents, bounds);
        this.primaryDeviceEmulationViewport = { width: bounds.width, height: bounds.height };
        this.primaryDeviceEmulationDirty = false;
      }
      this.view.setBounds(bounds);
    }
    this.view.setVisible(true);
  }

  activateHomeSurface() {
    this.selectedTabId = "home";
    this.syncViewVisibility();
    if (this.visible && this.surfaceActive) this.activeView().webContents.focus();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
  }

  syncViewVisibility() {
    const windowVisible = this.window.isVisible() && !this.window.isMinimized();
    const visible = windowVisible
      && browserViewVisible(this.visible, this.surfaceActive, this.boundsReady);
    const selected = this.selectedTurnTab();
    const maskForExternalLogin = shouldMaskPrimaryViewForExternalLogin(this);
    this.presentPrimaryView(visible && !this.authView && !selected && !maskForExternalLogin);
    if (maskForExternalLogin && this.view && !this.view.webContents?.isDestroyed?.()) {
      this.view.setVisible?.(false);
    }
    for (const tab of this.turnTabs.values()) {
      const tabVisible = visible && !this.authView && selected?.id === tab.id;
      this.presentTurnView(tab, tabVisible);
    }
    this.authView?.setVisible(visible);
  }

  selectTab(tabId) {
    if (tabId !== "home" && !this.turnTabs.has(tabId)) throw new Error("Browser tab does not exist");
    if (this.authView) this.closeAuthView(this.authView, true);
    this.selectedTabId = tabId;
    this.syncViewVisibility();
    if (this.visible && this.surfaceActive) this.activeView().webContents.focus();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
    return this.snapshot();
  }

  removeTurnTab(tab, abortRunning) {
    return turnManagerFor(this).removeTurnTab(tab, abortRunning);
  }

  rememberUserCancelledTurn(traceId, helperPid) {
    return turnManagerFor(this).rememberUserCancelledTurn(traceId, helperPid);
  }

  async closeTab(tabId) {
    return turnManagerFor(this).closeTab(tabId);
  }

  createAuthView(options = {}, requestedUrl = "") {
    this.closeAuthView(this.authView, true);
    const providerObj = resolveProviderFromHost(this);
    const authView = new WebContentsView({ webContents: options.webContents });
    this.authView = authView;
    this.authNavigationError = null;
    this.window.contentView.addChildView(authView);
    authView.setBounds(this.bounds);
    authView.setVisible(false);
    authView.webContents.setZoomFactor(this.state.zoomFactor);
    this.bindShellZoomShortcuts(authView.webContents);
    const contents = authView.webContents;
    const clearNavigationTimeout = () => {
      if (!authView.navigationTimeout) return;
      clearTimeout(authView.navigationTimeout);
      authView.navigationTimeout = null;
    };
    const armNavigationTimeout = (url) => {
      clearNavigationTimeout();
      authView.navigationTimeout = setTimeout(() => {
        authView.navigationTimeout = null;
        if (this.authView !== authView || contents.isDestroyed()) return;
        contents.stop();
        const message = "The sign-in page did not finish loading within 60 seconds. Check your connection and try again.";
        this.authNavigationError = new Error(message);
        this.logger.error("browser.auth_navigation_timeout", {
          surface: "popup",
          origin: navigationOriginForLog(url),
        });
        this.closeAuthView(authView, true, false);
        this.setState({ status: "error", message, url, loading: false });
      }, BROWSER_NAVIGATION_TIMEOUT_MS);
      authView.navigationTimeout.unref?.();
    };
    armNavigationTimeout(requestedUrl);
    this.setState({
      status: "loading",
      message: "Opening sign-in",
      url: requestedUrl || contents.getURL(),
      loading: true,
    });
    contents.on("did-start-navigation", (_event, url, _inPlace, mainFrame) => {
      if (!mainFrame) return;
      armNavigationTimeout(url);
      this.logger.info("browser.auth_navigation_started", {
        surface: "popup",
        origin: navigationOriginForLog(url),
      });
    });
    contents.on("did-start-loading", () => this.setState({ loading: true }));
    contents.on("did-stop-loading", () => {
      clearNavigationTimeout();
      this.setState({ loading: false });
    });
    contents.on("did-finish-load", () => {
      clearNavigationTimeout();
      this.logger.info("browser.auth_navigation_completed", {
        surface: "popup",
        origin: navigationOriginForLog(contents.getURL()),
      });
      this.setState({ url: contents.getURL(), loading: false });
      void this.probeAuthentication();
    });
    contents.on("page-title-updated", (_event, title) => {
      this.setState({ title: typeof title === "string" && title.trim() ? title.trim() : providerObj.getFallbackTitle() });
    });
    contents.on("close", () => this.closeAuthView(authView, true));
    contents.on("destroyed", () => this.closeAuthView(authView, false));
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3) return;
      clearNavigationTimeout();
      const message = `Sign-in page failed to load: ${errorDescription}`;
      this.authNavigationError = new Error(message);
      this.logger.error("browser.auth_navigation_failed", {
        surface: "popup",
        errorCode,
        errorDescription,
        origin: navigationOriginForLog(url),
      });
      this.closeAuthView(authView, true, false);
      this.setState({ status: "error", message, url, loading: false });
    });
    contents.on("render-process-gone", (_event, details) => {
      clearNavigationTimeout();
      const message = `Sign-in renderer stopped: ${details.reason}`;
      this.authNavigationError = new Error(message);
      this.logger.error("browser.auth_renderer_gone", { reason: details.reason, exitCode: details.exitCode });
      this.closeAuthView(authView, false);
      this.setState({ status: "error", message, loading: false });
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (providerObj.allowedAuthUrl(url)) {
        armNavigationTimeout(url);
        void contents.loadURL(url).catch((error) => {
          if (error && typeof error === "object" && error.code === "ERR_ABORTED") return;
          if (this.authView !== authView || contents.isDestroyed()) return;
          clearNavigationTimeout();
          const message = `Sign-in page failed to open: ${error instanceof Error ? error.message : String(error)}`;
          this.authNavigationError = new Error(message);
          this.logger.error("browser.auth_window_open_failed", {
            surface: "popup",
            origin: navigationOriginForLog(url),
            ...navigationErrorForLog(error),
          });
          this.closeAuthView(authView, true, false);
          this.setState({ status: "error", message, url, loading: false });
        });
      } else {
        let parsed;
        try { parsed = new URL(url); } catch { return { action: "deny" }; }
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          void shell.openExternal(parsed.toString()).catch((error) => {
            const message = `Could not open the external link: ${error instanceof Error ? error.message : String(error)}`;
            this.logger.error("browser.external_url_open_failed", { url: parsed.toString(), message });
            this.setState({ status: "error", message, loading: false });
          });
        }
      }
      return { action: "deny" };
    });
    this.syncViewVisibility();
    this.logger.info("browser.auth_surface_opened");
    return contents;
  }

  closeAuthView(authView, closeContents) {
    if (!authView || this.authView !== authView) return;
    if (authView.navigationTimeout) {
      clearTimeout(authView.navigationTimeout);
      authView.navigationTimeout = null;
    }
    this.authView = null;
    try { this.window.contentView.removeChildView(authView); } catch {}
    if (closeContents && !authView.webContents.isDestroyed()) authView.webContents.close();
    this.syncViewVisibility();
    this.logger.info("browser.auth_surface_closed");
  }

  async markOwnedSurface() {
    await this.markOwnedSurfaceFor(this.view.webContents, this.surfaceId);
  }

  show() {
    this.visible = true;
    if (!this.homeSurfaceOpen && this.selectedTabId === "home" && this.turnTabs.size > 0) {
      this.selectedTabId = [...this.turnTabs.keys()].at(-1) || "home";
    }
    this.syncViewVisibility();
    this.setState({ visible: true });
    if (this.surfaceActive && this.boundsReady) this.activeView().webContents.focus();
  }

  async reveal(inspectSession = true) {
    const providerObj = resolveProviderFromHost(this);
    if (!this.selectedTurnTab()) {
      this.homeSurfaceOpen = true;
    }
    this.show();
    const currentUrl = this.view.webContents.getURL() || "";
    const shouldSkipUnauthedExternalLoad = usesExternalChromeLogin(this, providerObj)
      && !this.authenticatedByProvider?.[providerObj.id];
    if (!this.selectedTurnTab() && !shouldSkipUnauthedExternalLoad) {
      if (!providerObj.isAuthOrAppUrl(currentUrl) || currentUrl === IDLE_BROWSER_URL || currentUrl === "about:blank") {
        await this.view.webContents.loadURL(providerObj.homeUrl);
        if (inspectSession) await this.probeAuthentication();
      }
    }
    return this.snapshot();
  }

  hide() {
    this.homeSurfaceOpen = false;
    this.visible = false;
    this.syncViewVisibility();
    this.setState({ visible: false });
  }

  setSurfaceActive(active) {
    this.surfaceActive = active === true;
    this._notifySurfaceReady?.();
    this.syncViewVisibility();
    this.setState({ surfaceActive: this.surfaceActive });
    return this.snapshot();
  }

  _notifySurfaceReady() {
    if (!this.surfaceReadyWaiters || this.surfaceReadyWaiters.size === 0) return;
    if (!this.surfaceActive || !this.boundsReady) return;
    for (const wake of [...this.surfaceReadyWaiters]) {
      this.surfaceReadyWaiters.delete(wake);
      wake();
    }
  }

  async waitForSurfaceReady(timeoutMs = 15_000, pollMs = 50) {
    if (this.surfaceActive && this.boundsReady) return;
    if (this.surfaceReadyWaiters instanceof Set) {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          this.surfaceReadyWaiters.delete(wake);
        };
        const wake = () => {
          cleanup();
          resolve();
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(
            "Embedded browser surface did not receive measured bounds before the operation",
          ));
        }, timeoutMs);
        timer.unref?.();
        this.surfaceReadyWaiters.add(wake);
      });
      return;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.surfaceActive && this.boundsReady) return;
      await sleep(pollMs);
    }
    throw new Error(
      "Embedded browser surface did not receive measured bounds before the operation",
    );
  }

  navigate(action) {
    const providerLabel = resolveProviderFromHost(this).displayName;
    if (this.activeTraceId) {
      throw new Error(`Browser navigation is locked while ${providerLabel} is running a Codex turn`);
    }
    if (this.manualOperation) {
      throw new Error(`Browser navigation is locked during ${this.manualOperation}`);
    }
    const contents = this.activeView().webContents;
    navigateBrowser(contents, action);
    return this.snapshot();
  }

  openDevTools() {
    const contents = this.activeView()?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("The active browser surface is unavailable for DevTools");
    }
    contents.openDevTools({ mode: "detach", activate: true });
    return true;
  }

  zoom(action) {
    if (action !== "in" && action !== "out" && action !== "reset") {
      throw new Error(`Unknown browser zoom action: ${action}`);
    }
    const current = this.state.zoomFactor;
    const currentIndex = ZOOM_FACTORS.indexOf(current);
    if (currentIndex < 0) throw new Error(`Browser zoom state is invalid: ${current}`);
    const next = action === "reset"
      ? 1
      : action === "in"
        ? ZOOM_FACTORS[Math.min(currentIndex + 1, ZOOM_FACTORS.length - 1)]
        : ZOOM_FACTORS[Math.max(currentIndex - 1, 0)];
    const contents = [this.view, ...[...this.turnTabs.values()].map((tab) => tab.view)]
      .map((view) => view?.webContents)
      .filter((candidate) => candidate && !candidate.isDestroyed());
    if (contents.length === 0) throw new Error("Browser is unavailable for zoom");
    for (const candidate of contents) candidate.setZoomFactor(next);
    this.setState({ zoomFactor: next });
    return this.snapshot();
  }

  async beginTurn(
    traceId,
    reveal,
    helperPid,
    conversationKey,
    connectorIdentity,
    requireRetainedConversation = false,
    providerOrSignal = this.provider || "m365",
    acquisitionSignal,
    initialUrl,
    profileId,
    conversationIntent,
  ) {
    const args = [
      traceId,
      reveal,
      helperPid,
      conversationKey,
      connectorIdentity,
      requireRetainedConversation,
      providerOrSignal,
      acquisitionSignal,
    ];
    if (conversationIntent !== undefined) {
      args.push(initialUrl ?? null, profileId ?? null, conversationIntent);
    } else if (profileId !== undefined && profileId !== null) {
      args.push(initialUrl ?? null, profileId);
    } else if (initialUrl !== undefined) {
      args.push(initialUrl);
    }
    return turnManagerFor(this).beginTurn(...args);
  }

  markProfileSignedOut(providerId, profileId = "default") {
    const providerObj = this.providerRegistry?.has?.(providerId)
      ? this.providerRegistry.get(providerId)
      : resolveProviderFromHost(this, providerId);
    if (!providerObj) return false;
    const cleanProfileId = typeof profileId === "string" && profileId.trim()
      ? profileId.trim().toLowerCase()
      : "default";
    this.explicitlySignedOutProfiles ||= new Set();
    this.explicitlySignedOutProfiles.add(`${providerObj.id}::${cleanProfileId}`);
    if (providerObj.isProfileSupported?.()) {
      providerObj.updateProfileAuthentication?.(cleanProfileId, false, { signedOut: true });
    }
    this.turnTabManager?.freshSurfacePool?.invalidate(
      (identity) => identity.providerId === providerObj.id && identity.profileId === cleanProfileId,
      "authentication-lost",
    );
    this.turnTabManager?.freshPrewarmPolicy?.reset(
      (identity) => identity.providerId === providerObj.id && identity.profileId === cleanProfileId,
    );
    this.authenticatedByProvider ||= {};
    const activeProfileId = providerObj.getActiveProfileId?.() || "default";
    if (!providerObj.isProfileSupported?.() || activeProfileId === cleanProfileId) {
      this.authenticatedByProvider[providerObj.id] = false;
      if (this.provider === providerObj.id && !this.activeTraceId && !this.loginOperation) {
        this.setState({
          authenticated: false,
          status: "signed-out",
          message: usesExternalChromeLogin(this, providerObj)
            ? `Sign in to ${providerObj.displayName} with Chrome`
            : `Sign in to ${providerObj.displayName}`,
          loading: false,
        });
      }
    }
    this._persistProviderProfiles?.(providerObj);
    this.writeDescriptor();
    this.publishState?.(this.snapshot());
    return true;
  }

  async trySilentRefreshExternalProfile(providerId, profileId = null, options = {}) {
    return await trySilentRefreshExternalProfileForHost(this, providerId, profileId, options);
  }

  async endTurn(
    traceId,
    helperPid,
    status,
    hideAfterTurn,
    message,
    retain = false,
    connectorBound = false,
    conversationId,
    options,
  ) {
    return turnManagerFor(this).endTurn(
      traceId,
      helperPid,
      status,
      hideAfterTurn,
      message,
      retain,
      connectorBound,
      conversationId,
      options,
    );
  }

  async returnToIdle() {
    const providerLabel = resolveProviderFromHost(this).displayName;
    this.hide();
    this.view.webContents.setBackgroundThrottling(true);
    if (this.view.webContents.getURL() !== IDLE_BROWSER_URL) {
      await this.view.webContents.loadURL(IDLE_BROWSER_URL);
    }
    this.setState({
      status: this.state.authenticated ? "ready" : "signed-out",
      message: this.state.authenticated ? "No active task" : `Sign in to ${providerLabel}`,
    });
  }

  async openLogin(providerId, profileId = null) {
    const requestedProviderId = providerId || this.provider;
    const requestedProviderObj = resolveProviderFromHost(this, requestedProviderId);
    const requestedProfileId = typeof profileId === "string" && profileId.trim()
      ? profileId.trim().toLowerCase()
      : (requestedProviderObj.getActiveProfileId?.() || "default");

    if (usesExternalChromeLogin(this, requestedProviderObj) && hasAnyRunningTurnOnHost(this)) {
      const targetProfile = requestedProviderObj.isProfileSupported?.()
        ? requestedProviderObj.getProfiles?.().find((item) => item.id === requestedProfileId)
        : null;
      let targetAuthed = Boolean(
        targetProfile ? targetProfile.authenticated : this.authenticatedByProvider?.[requestedProviderObj.id],
      );
      const explicitlySignedOut = isProfileExplicitlySignedOut(this, requestedProviderObj, requestedProfileId);
      if (!targetAuthed && !explicitlySignedOut && typeof requestedProviderObj.hasAuthCookies === "function") {
        const targetPartition = requestedProviderObj.isProfileSupported?.()
          ? requestedProviderObj.partitionForProfile(requestedProfileId)
          : requestedProviderObj.partition;
        const targetSession = session && typeof session.fromPartition === "function"
          ? session.fromPartition(targetPartition)
          : null;
        if (targetSession) {
          const hasCookies = await requestedProviderObj.hasAuthCookies(targetSession);
          if (hasCookies === true) {
            targetAuthed = true;
            requestedProviderObj.updateProfileAuthentication?.(requestedProfileId, true);
            if (!requestedProviderObj.isProfileSupported?.()
              || requestedProviderObj.getActiveProfileId?.() === requestedProfileId) {
              this.authenticatedByProvider ||= {};
              this.authenticatedByProvider[requestedProviderObj.id] = true;
            }
            this._persistProviderProfiles?.(requestedProviderObj);
            this.onProfileAuthenticated?.(requestedProviderObj.id, requestedProfileId);
          }
        }
      }
      if (!targetAuthed) {
        const silentResult = await trySilentRefreshExternalProfileForHost(
          this,
          requestedProviderObj.id,
          requestedProfileId,
        );
        if (silentResult?.refreshed) {
          targetAuthed = true;
        }
      }
      if (!targetAuthed) {
        return await this.startExternalLogin(requestedProviderObj.id, requestedProfileId);
      }
    }

    if (providerId && providerId !== this.provider && typeof this.switchProvider === "function") {
      await this.switchProvider(providerId);
    }
    const providerObj = resolveProviderFromHost(this);
    if (profileId
      && providerObj.isProfileSupported?.()
      && profileId !== providerObj.getActiveProfileId()
      && typeof this.switchProviderProfile === "function") {
      await this.switchProviderProfile(providerObj.id, profileId);
    }

    const activeProfileId = providerObj.getActiveProfileId?.() || "default";
    const activeProfile = providerObj.isProfileSupported?.()
      ? providerObj.getProfiles?.().find((item) => item.id === activeProfileId)
      : null;
    let isAlreadyAuthenticated = Boolean(
      activeProfile ? activeProfile.authenticated : this.authenticatedByProvider?.[providerObj.id],
    );
    const explicitlySignedOut = isProfileExplicitlySignedOut(this, providerObj, activeProfileId);
    if (!isAlreadyAuthenticated && !explicitlySignedOut && typeof providerObj.hasAuthCookies === "function") {
      const hasCookies = await providerObj.hasAuthCookies(this.view?.webContents?.session);
      if (hasCookies === true) {
        isAlreadyAuthenticated = true;
        this.authenticatedByProvider ||= {};
        this.authenticatedByProvider[providerObj.id] = true;
        providerObj.updateProfileAuthentication?.(activeProfileId, true);
        this._persistProviderProfiles?.(providerObj);
        this.onProfileAuthenticated?.(providerObj.id, activeProfileId);
      }
    }

    if (usesExternalChromeLogin(this, providerObj) && !isAlreadyAuthenticated) {
      const silentResult = await trySilentRefreshExternalProfileForHost(this, providerObj.id, activeProfileId, {
        targetSession: this.view?.webContents?.session,
      });
      if (silentResult?.refreshed) {
        isAlreadyAuthenticated = true;
      }
    }

    if (usesExternalChromeLogin(this, providerObj) && !isAlreadyAuthenticated) {
      return await this.startExternalLogin(providerObj.id, activeProfileId);
    }

    this.homeSurfaceOpen = true;
    this.activateHomeSurface();
    this.show();
    const current = this.view.webContents.getURL();
    if (!providerObj.isAuthOrAppUrl(current) || current === IDLE_BROWSER_URL || current === "about:blank") {
      void this.view.webContents.loadURL(providerObj.homeUrl);
    }
    return this.snapshot();
  }

  async startExternalLogin(providerId = this.provider, profileId = null) {
    if (!this.externalChromeLogin) {
      throw new Error("External Chrome sign-in is unavailable");
    }
    if (this.externalChromeLogin.getState()?.active) {
      return this.snapshot();
    }
    const targetProviderObj = resolveProviderFromHost(this, providerId || this.provider);
    const targetProfileId = typeof profileId === "string" && profileId.trim()
      ? profileId.trim().toLowerCase()
      : (targetProviderObj.getActiveProfileId?.() || "default");
    const targetProfile = targetProviderObj.getProfiles?.().find((item) => item.id === targetProfileId);
    const targetProfileName = targetProfile?.name || targetProviderObj.displayName;

    if (isProfileTurnRunningOnHost(this, targetProviderObj.id, targetProfileId)) {
      throw new Error(
        `Cannot start Chrome sign-in for ${targetProviderObj.displayName} (${targetProfileName}) while a Codex turn is running on this profile`,
      );
    }

    const hasRunningTurn = hasAnyRunningTurnOnHost(this);
    if (hasRunningTurn) {
      this.externalLoginBackgroundMode = true;
      this.turnTabManager?.freshSurfacePool?.invalidate(
        identity => identity.providerId === targetProviderObj.id
          && (identity.profileId || "default") === targetProfileId,
        "external-login",
      );
      this.externalChromeLogin.start({
        providerId: targetProviderObj.id,
        providerDisplayName: targetProviderObj.displayName,
        profileId: targetProfileId,
        profileName: targetProfileName,
        targetUrl: targetProviderObj.homeUrl,
        validateCookies: typeof targetProviderObj.hasExternalAuthSessionCookies === "function"
          ? (cookies) => targetProviderObj.hasExternalAuthSessionCookies(cookies)
          : undefined,
      });
      const snap = this.snapshot();
      this.publishState?.(snap);
      return snap;
    }

    this.externalLoginBackgroundMode = false;

    if (providerId && providerId !== this.provider && typeof this.switchProvider === "function") {
      await this.switchProvider(providerId);
    }
    const providerObj = resolveProviderFromHost(this);
    if (profileId
      && providerObj.isProfileSupported?.()
      && profileId !== providerObj.getActiveProfileId()
      && typeof this.switchProviderProfile === "function") {
      await this.switchProviderProfile(providerObj.id, profileId);
    }
    const activeProfileId = providerObj.getActiveProfileId?.() || "default";
    const activeProfile = providerObj.getProfiles?.().find((item) => item.id === activeProfileId);
    const profileName = activeProfile?.name || providerObj.displayName;

    this.turnTabManager?.freshSurfacePool?.invalidate(
      identity => identity.providerId === providerObj.id,
      "external-login",
    );
    this.externalChromeLogin.start({
      providerId: providerObj.id,
      providerDisplayName: providerObj.displayName,
      profileId: activeProfileId,
      profileName,
      targetUrl: providerObj.homeUrl,
      validateCookies: typeof providerObj.hasExternalAuthSessionCookies === "function"
        ? (cookies) => providerObj.hasExternalAuthSessionCookies(cookies)
        : undefined,
    });
    this.homeSurfaceOpen = true;
    this.activateHomeSurface();
    this.show();
    return this.snapshot();
  }

  async completeExternalLogin() {
    if (!this.externalChromeLogin) {
      throw new Error("External Chrome sign-in is unavailable");
    }
    if (this.externalLoginCompletion) {
      return await this.externalLoginCompletion;
    }
    const operation = (async () => {
      const startedInBackground = this.externalLoginBackgroundMode === true;
      this.externalLoginBackgroundMode = false;
      const sessionData = await this.externalChromeLogin.complete();
      const targetProviderId = sessionData.providerId || this.provider;
      const targetProviderObj = resolveProviderFromHost(this, targetProviderId);
      const importedProfileId = typeof sessionData.profileId === "string" && sessionData.profileId.trim()
        ? sessionData.profileId.trim().toLowerCase()
        : (targetProviderObj.getActiveProfileId?.() || "default");

      if (startedInBackground || hasAnyRunningTurnOnHost(this)) {
        if (isProfileTurnRunningOnHost(this, targetProviderObj.id, importedProfileId)) {
          throw new Error(
            `Cannot import Chrome session for ${targetProviderObj.displayName} (${importedProfileId}) while a Codex turn is running on this profile`,
          );
        }
        const partition = targetProviderObj.isProfileSupported?.()
          ? targetProviderObj.partitionForProfile(importedProfileId)
          : targetProviderObj.partition;
        const targetSession = typeof this._resolveSessionForPartition === "function"
          ? this._resolveSessionForPartition(partition)
          : (session && typeof session.fromPartition === "function"
            ? session.fromPartition(partition)
            : null);
        if (!targetSession?.cookies || typeof targetSession.cookies.set !== "function") {
          throw new Error("Embedded browser session is unavailable for background import");
        }
        const importedCount = await importExternalCookiesIntoSession(
          targetSession,
          sessionData.cookies,
          this.logger,
        );
        const hasAuth = typeof targetProviderObj.hasAuthCookies === "function"
          ? await targetProviderObj.hasAuthCookies(targetSession)
          : (typeof targetProviderObj.hasExternalAuthSessionCookies === "function"
            ? targetProviderObj.hasExternalAuthSessionCookies(sessionData.cookies)
            : importedCount > 0);
        if (!hasAuth || importedCount === 0) {
          throw new Error(
            `${targetProviderObj.displayName} did not recognize a signed-in session after importing Chrome cookies. Please complete sign-in in Chrome and try again.`,
          );
        }
        const profileKey = `${targetProviderObj.id}::${importedProfileId}`;
        this.externalProfileLastRefreshedAt ||= new Map();
        this.externalProfileLastRefreshedAt.set(profileKey, Date.now());
        this.explicitlySignedOutProfiles?.delete(profileKey);
        targetProviderObj.updateProfileAuthentication?.(importedProfileId, true);
        this.turnTabManager?.freshSurfacePool?.invalidate(
          identity => identity.providerId === targetProviderObj.id
            && (identity.profileId || "default") === importedProfileId,
          "external-login",
        );
        this.turnTabManager?.freshPrewarmPolicy?.reset(
          identity => identity.providerId === targetProviderObj.id
            && (identity.profileId || "default") === importedProfileId,
        );
        this.authenticatedByProvider ||= {};
        const activeProfileId = targetProviderObj.getActiveProfileId?.() || "default";
        if (!targetProviderObj.isProfileSupported?.() || activeProfileId === importedProfileId) {
          this.authenticatedByProvider[targetProviderObj.id] = true;
        }
        this._persistProviderProfiles?.(targetProviderObj);
        this.onProfileAuthenticated?.(targetProviderObj.id, importedProfileId);
        this.writeDescriptor?.();
        const snap = this.snapshot();
        this.publishState?.(snap);
        return snap;
      }

      // Switch provider/profile BEFORE entering withManualOperation so
      // switchProviderProfile -> _assertProfileMutationAllowed never collides
      // with this.manualOperation ("Browser is busy with <Provider> Chrome sign-in").
      if (this.provider !== targetProviderId && typeof this.switchProvider === "function") {
        await this.switchProvider(targetProviderId);
      }
      const targetActiveProviderObj = resolveProviderFromHost(this);
      if (sessionData.profileId
        && targetActiveProviderObj.isProfileSupported?.()
        && sessionData.profileId !== targetActiveProviderObj.getActiveProfileId()
        && typeof this.switchProviderProfile === "function") {
        await this.switchProviderProfile(targetActiveProviderObj.id, sessionData.profileId);
      }

      return await this.withManualOperation(`${targetProviderObj.displayName} Chrome sign-in`, async () => {
        const providerObj = resolveProviderFromHost(this);
        if (this.authView) this.closeAuthView(this.authView, true, false);
        const contents = this.view?.webContents;
        if (!contents || contents.isDestroyed()) {
          throw new Error("Embedded browser session is unavailable");
        }
        const browserSession = contents.session;
        this.homeSurfaceOpen = true;
        await contents.loadURL(IDLE_BROWSER_URL);
        await importExternalCookiesIntoSession(browserSession, sessionData.cookies, this.logger);
        this.externalProfileLastRefreshedAt ||= new Map();
        this.externalProfileLastRefreshedAt.set(
          `${providerObj.id}::${importedProfileId}`,
          Date.now(),
        );
        await contents.loadURL(providerObj.homeUrl);

        if (Array.isArray(sessionData.localStorage) && sessionData.localStorage.length > 0) {
          const applied = await contents.executeJavaScript(`(() => {
            if (location.origin !== ${JSON.stringify(sessionData.origin)}) return false;
            for (const entry of ${JSON.stringify(sessionData.localStorage)}) {
              if (entry && typeof entry.name === "string" && typeof entry.value === "string") {
                localStorage.setItem(entry.name, entry.value);
              }
            }
            return true;
          })()`, true).catch(() => false);
          if (applied) {
            await contents.loadURL(providerObj.homeUrl);
          }
        }

        for (let attempt = 0; attempt < 15; attempt += 1) {
          if (contents.isDestroyed()) break;
          const probe = await providerObj.probeAuthentication(contents).catch(() => null);
          if (probe?.authenticated) break;
          await new Promise((resolve) => setTimeout(resolve, 400));
        }

        await this.probeAuthentication();
        if (!this.authenticatedByProvider?.[providerObj.id]) {
          throw new Error(
            `${providerObj.displayName} did not recognize a signed-in session after importing Chrome cookies. Please complete sign-in in Chrome and try again.`,
          );
        }
        await this.persistSession();
        this.activateHomeSurface();
        this.show();
        return this.snapshot();
      });
    })();

    const tracked = operation.finally(() => {
      if (this.externalLoginCompletion === tracked) {
        this.externalLoginCompletion = null;
      }
    });
    this.externalLoginCompletion = tracked;
    return await tracked;
  }

  async cancelExternalLogin() {
    this.externalLoginBackgroundMode = false;
    if (!this.externalChromeLogin) return this.snapshot();
    await this.externalChromeLogin.cancel();
    const snap = this.snapshot();
    this.publishState?.(snap);
    return snap;
  }

  async logout() {
    const providerObj = resolveProviderFromHost(this);
    return await this.withManualOperation(`${providerObj.displayName} logout`, async () => {
      if (this.authView) this.closeAuthView(this.authView, true, false);
      const contents = this.view.webContents;
      await contents.session.clearStorageData();
      const activeProfileId = providerObj.getActiveProfileId?.() || "default";
      this.explicitlySignedOutProfiles ||= new Set();
      this.explicitlySignedOutProfiles.add(providerObj.id + "::" + activeProfileId);
      this.authenticatedByProvider ||= {};
      this.authenticatedByProvider[providerObj.id] = false;
      providerObj.updateProfileAuthentication?.(activeProfileId, false, { signedOut: true });
      this._persistProviderProfiles?.(providerObj);
      this.setState({
        authenticated: false,
        loading: !usesExternalChromeLogin(this, providerObj),
        message: usesExternalChromeLogin(this, providerObj)
          ? `Sign in to ${providerObj.displayName} with Chrome`
          : `Signing out of ${providerObj.displayName}`,
        status: usesExternalChromeLogin(this, providerObj) ? "signed-out" : "loading",
      });
      if (usesExternalChromeLogin(this, providerObj)) {
        await this.externalChromeLogin?.deleteProfile?.(
          providerObj.id,
          providerObj.getActiveProfileId?.() || "default",
        );
        await contents.loadURL(IDLE_BROWSER_URL);
      } else {
        await contents.loadURL(providerObj.homeUrl);
        await this.probeAuthentication();
      }
      this.activateHomeSurface();
      this.show();
      this.logger.info("browser.logout_completed");
      return this.snapshot();
    });
  }

  refreshAuthentication() {
    const providerObj = resolveProviderFromHost(this);
    const targetView = this.primaryViewManager?.get?.(providerObj.id)
      || this.providerViews?.get?.(providerObj.id)
      || this.view;
    const contents = targetView?.webContents;
    const currentUrl = contents?.getURL?.() || "";
    const loadPromise = !providerObj.isAuthOrAppUrl(currentUrl)
      ? Promise.resolve(contents?.loadURL?.(providerObj.homeUrl)).catch(() => {})
      : Promise.resolve();
    return loadPromise
      .then(() => providerObj.waitForAuthenticationSettle?.(contents))
      .then(() => this.probeAuthentication())
      .finally(() => {
        if (this.primaryViewManager) {
          this.parkIdlePrimaryView?.();
          this.syncViewVisibility?.();
        }
      });
  }

  async probeAuthentication() {
    if (this.authenticationProbe) return this.authenticationProbe;
    const revision = this.authenticationRevision;
    const providerObj = resolveProviderFromHost(this);
    const operation = (async () => {
      if (!this.view || this.view.webContents.isDestroyed()) return this.snapshot();
      const url = this.view.webContents.getURL();
      if (!url || url === IDLE_BROWSER_URL || url === "about:blank") {
        this.setState({
          status: this.state.authenticated ? "ready" : "signed-out",
          message: this.state.authenticated
            ? `${providerObj.displayName} is ready`
            : `Sign in to ${providerObj.displayName}`,
          url,
          title: providerObj.getFallbackTitle(),
        });
        return this.snapshot();
      }
      const result = await providerObj.probeAuthentication(this.view.webContents);
      if (revision !== this.authenticationRevision) return this.snapshot();
      this.authenticatedByProvider ||= {};
      if (result.authenticated) {
        const activeProfileId = providerObj.getActiveProfileId?.() || "default";
        this.explicitlySignedOutProfiles?.delete(`${providerObj.id}::${activeProfileId}`);
        this.reauthenticationRequired = false;
        this.authenticatedByProvider[providerObj.id] = true;
        providerObj.updateProfileAuthentication?.(activeProfileId, true);
        this._persistProviderProfiles?.(providerObj);
        this.onProfileAuthenticated?.(providerObj.id, activeProfileId);
        if (this.authView && !this.authView.webContents.isDestroyed()) {
          this.closeAuthView(this.authView, true, false);
        }
        this.setState({
          status: this.activeTraceId ? "running" : "ready",
          message: this.activeTraceId
            ? `${providerObj.displayName} is working`
            : `${providerObj.displayName} is ready`,
          authenticated: true,
          url: result.url,
          title: providerObj.getFallbackTitle(),
          loading: false,
        });
      } else {
        const resultUrl = String(result.url || url || "").toLowerCase();
        let shouldMarkSignedOut = true;
        let explicitlyLoginScreen = false;
        if (typeof providerObj.hasAuthCookies === "function") {
          const hasCookies = await providerObj.hasAuthCookies(this.view.webContents.session);
          explicitlyLoginScreen = result.readyState === "complete"
            && (
              providerObj.isInteractiveAuthUrl?.(result.url || url) === true
              || resultUrl.includes("accounts.google.com")
              || result.signInButton === true
            );
          shouldMarkSignedOut = explicitlyLoginScreen || hasCookies === false;
        }
        if (shouldMarkSignedOut && explicitlyLoginScreen && usesExternalChromeLogin(this, providerObj)) {
          const activeProfileId = providerObj.getActiveProfileId?.() || "default";
          const silentResult = await trySilentRefreshExternalProfileForHost(this, providerObj.id, activeProfileId, {
            targetSession: this.view.webContents.session,
          });
          if (silentResult?.refreshed && !this.view.webContents.isDestroyed()) {
            await this.view.webContents.loadURL(providerObj.homeUrl).catch(() => {});
            const retryProbe = await providerObj.probeAuthentication(this.view.webContents).catch(() => null);
            if (retryProbe?.authenticated) {
              this.explicitlySignedOutProfiles?.delete(providerObj.id + "::" + activeProfileId);
              this.reauthenticationRequired = false;
              this.authenticatedByProvider[providerObj.id] = true;
              providerObj.updateProfileAuthentication?.(activeProfileId, true);
              this._persistProviderProfiles?.(providerObj);
              this.onProfileAuthenticated?.(providerObj.id, activeProfileId);
              this.setState({
                status: this.activeTraceId ? "running" : "ready",
                message: this.activeTraceId
                  ? providerObj.displayName + " is working"
                  : providerObj.displayName + " is ready",
                authenticated: true,
                url: retryProbe.url || providerObj.homeUrl,
                title: providerObj.getFallbackTitle(),
                loading: false,
              });
              this.syncViewVisibility?.();
              return this.snapshot();
            }
          }
        }
        if (shouldMarkSignedOut) {
          const activeProfileId = providerObj.getActiveProfileId?.() || "default";
          if (explicitlyLoginScreen) {
            this.explicitlySignedOutProfiles ||= new Set();
            this.explicitlySignedOutProfiles.add(providerObj.id + "::" + activeProfileId);
          }
          this.turnTabManager?.freshSurfacePool?.invalidate(
            identity => identity.providerId === providerObj.id
              && identity.profileId === activeProfileId,
            "authentication-lost",
          );
          this.turnTabManager?.freshPrewarmPolicy?.reset(
            identity => identity.providerId === providerObj.id
              && identity.profileId === activeProfileId,
          );
          this.authenticatedByProvider[providerObj.id] = false;
          providerObj.updateProfileAuthentication?.(
            activeProfileId,
            false,
            explicitlyLoginScreen ? { signedOut: true } : undefined,
          );
          this._persistProviderProfiles?.(providerObj);
        }
        const loaded = result.readyState === "complete";
        const effectiveAuth = shouldMarkSignedOut ? false : Boolean(this.authenticatedByProvider[providerObj.id]);
        this.setState({
          status: loaded ? (effectiveAuth ? "ready" : "signed-out") : "loading",
          message: loaded
            ? (effectiveAuth ? `${providerObj.displayName} is ready` : `Sign in to ${providerObj.displayName}`)
            : `Waiting for ${providerObj.displayName}`,
          authenticated: effectiveAuth,
          url: result.url || url,
          title: providerObj.getFallbackTitle(),
          loading: !loaded,
        });
      }
      if (usesExternalChromeLogin(this, providerObj)) {
        this.syncViewVisibility?.();
      }
      return this.snapshot();
    })();
    const tracked = operation.finally(() => {
      if (this.authenticationProbe === tracked) this.authenticationProbe = null;
    });
    this.authenticationProbe = tracked;
    return tracked;
  }

  async smokeTest(providerId, profileId = null) {
    if (providerId && providerId !== this.provider && typeof this.switchProvider === "function") {
      await this.switchProvider(providerId);
    }
    const providerObj = resolveProviderFromHost(this);
    if (profileId
      && providerObj.isProfileSupported?.()
      && profileId !== providerObj.getActiveProfileId()
      && typeof this.switchProviderProfile === "function") {
      await this.switchProviderProfile(providerObj.id, profileId);
    }
    return await this.withManualOperation("browser smoke test", () => this.runSmokeTest());
  }

  async runSmokeTest() {
    this.homeSurfaceOpen = true;
    const providerObj = resolveProviderFromHost(this);
    return await providerObj.runSmokeTest({
      view: this.view,
      show: () => this.show(),
      activateHomeSurface: () => this.activateHomeSurface(),
      waitForSurfaceReady: () => this.waitForSurfaceReady(),
      setState: (patch) => this.setState(patch),
      logger: this.logger,
      idleBrowserUrl: IDLE_BROWSER_URL,
    });
  }

  async inspectSession() {
    return await this.withManualOperation("session inspection", () => this.runSessionInspection());
  }

  async runSessionInspection() {
    const liveUrl = (this.view && !this.view.webContents.isDestroyed()) ? this.view.webContents.getURL() : "";
    const snapshot = await this.probeAuthentication();
    return {
      authenticated: Boolean(snapshot?.authenticated),
      url: snapshot?.url || liveUrl,
      provider: this.provider,
    };
  }

  async withManualOperation(name, action) {
    await this.ready();
    if (this.turnTabManager?.hasPendingAllocation?.()) {
      throw new Error("Browser is allocating a Codex turn");
    }
    if (this.activeTraceId) {
      throw new Error(`Browser is running Codex turn ${this.activeTraceId}`);
    }
    if (this.manualOperation) {
      throw new Error(`Browser is already busy with ${this.manualOperation}`);
    }
    this.activateHomeSurface();
    this.manualOperation = name;
    this.turnTabManager?.freshSurfacePool?.invalidate(
      () => true,
      "manual-operation",
    );
    const contents = this.view?.webContents;
    if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(false);
    const providerLabel = resolveProviderFromHost(this).displayName;
    try {
      return await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setState({ status: "error", message, loading: false });
      throw error;
    } finally {
      if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
      this.manualOperation = null;
      if (!this.activeTraceId && this.state) {
        const isAuth = Boolean(this.authenticatedByProvider?.[this.provider]);
        const currentStatus = this.state?.status;
        if (currentStatus === "loading" || currentStatus === "testing") {
          this.setState({
            status: isAuth ? "ready" : "signed-out",
            message: isAuth ? `${providerLabel} is ready` : `Sign in to ${providerLabel}`,
            loading: false,
          });
        }
      }
      this.publishState?.(this.snapshot());
    }
  }

  writeDescriptor() {
    const surfaceTargets = {};
    const providerSurfaceIds = {};
    if (this.surfaceIds) {
      for (const [providerId, surfaceId] of this.surfaceIds.entries()) {
        if (surfaceId) providerSurfaceIds[providerId] = surfaceId;
      }
    }
    const providerPrimarySurfaces = [];
    if (this.surfaceIds) {
      for (const [providerId, surfaceId] of this.surfaceIds.entries()) {
        const view = this.primaryViewManager?.get?.(providerId) || this.providerViews?.get?.(providerId);
        if (surfaceId && view) {
          providerPrimarySurfaces.push([surfaceId, view.webContents]);
        }
      }
    }
    const surfaces = [
      ...providerPrimarySurfaces,
      ...(this.surfaceId && this.view ? [[this.surfaceId, this.view?.webContents]] : []),
      ...[...this.turnTabs.values()].map(tab => [tab.surfaceId, tab.view?.webContents || tab.view]),
    ];
    for (const [surfaceId, contents] of surfaces) {
      if (!surfaceId || !contents || (typeof contents.isDestroyed === "function" && contents.isDestroyed())) continue;
      if (Object.hasOwn(surfaceTargets, surfaceId)) continue;
      surfaceTargets[surfaceId] = contents.getOrCreateDevToolsTargetId();
    }
    const providerProfiles = {};
    if (this.providerRegistry && typeof this.providerRegistry.list === "function") {
      for (const providerObj of this.providerRegistry.list()) {
        if (!providerObj) continue;
        providerProfiles[providerObj.id] = {
          activeProfileId: providerObj.getActiveProfileId?.() || "default",
          profiles: providerObj.isProfileSupported?.()
            ? (providerObj.getProfiles?.() || [])
            : [{
                id: "default",
                name: "Default",
                authenticated: Boolean(this.authenticatedByProvider?.[providerObj.id]),
              }],
        };
      }
    }
    const descriptor = {
      version: 3,
      kind: "codex-web-gpt-launcher",
      profile: this.profile,
      pid: process.pid,
      endpoint: `http://127.0.0.1:${this.cdpPort}`,
      control: this.control,
      helper: this.helper,
      partition: this.partition,
      idleUrl: IDLE_BROWSER_URL,
      surfaceId: this.surfaceId,
      activeSurfaceId: this.surfaceId,
      providerSurfaceIds,
      providerProfiles,
      surfaceTargets,
      provider: this.provider || this.providerRegistry?.defaultId?.() || "m365",
      createdAt: new Date().toISOString(),
    };
    writePrivateFileAtomic(this.descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
  }

  async persistSession() {
    const sessions = new Set();
    const candidates = [
      this.view?.webContents,
      ...(this.providerViews ? [...this.providerViews.values()].map(view => view?.webContents) : []),
      ...(this.turnTabs ? [...this.turnTabs.values()].map(tab => tab?.view?.webContents) : []),
    ];
    for (const contents of candidates) {
      if (!contents || contents.isDestroyed?.() || !contents.session) continue;
      sessions.add(contents.session);
    }
    await Promise.allSettled([...sessions].map(async (browserSession) => {
      browserSession.flushStorageData?.();
      await browserSession.cookies?.flushStore?.();
    }));
  }

  destroy() {
    this.destroyed = true;
    if (this.authenticationCookieBindings) {
      for (const [sessionCookies, listener] of this.authenticationCookieBindings) {
        sessionCookies.off("changed", listener);
      }
      this.authenticationCookieBindings.clear();
    } else if (this.authenticationCookieListener && this.view?.webContents?.session?.cookies) {
      this.view.webContents.session.cookies.off("changed", this.authenticationCookieListener);
    }
    try {
      const current = JSON.parse(fs.readFileSync(this.descriptorPath, "utf8"));
      if (current.pid === process.pid) fs.rmSync(this.descriptorPath, { force: true });
    } catch {}
    for (const [contents, handler] of this.shellZoomShortcutBindings) {
      if (!contents.isDestroyed()) contents.off("before-input-event", handler);
    }
    this.shellZoomShortcutBindings.clear();
    for (const event of WINDOW_VISIBILITY_EVENTS) {
      this.window.off(event, this.windowVisibilityListener);
    }
    this.closeAuthView(this.authView, true);
    this.clearHomeNavigationTimeout();
    this.turnTabManager?.destroy();
    this.backgroundWorkerHost?.destroy?.();
    this.primaryViewManager?.destroyAll();
    this.providerViews?.clear();
    this.externalChromeLogin?.destroy?.();
    this.view = null;
  }
}

module.exports = {
  allowedAuthUrl: allowedM365AuthUrl,
  BrowserHost,
  BrowserTurnCancelledError,
  createDefaultProviderRegistry,
  IDLE_BROWSER_URL,
  loadCommittedBrowserSurface,
  M365_ORIGIN,
  M365_PARTITION,
  navigationErrorForLog,
  navigationOriginForLog,
};
