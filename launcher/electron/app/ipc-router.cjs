const { BrowserWindow, dialog, ipcMain, shell } = require("electron");
const languages = require("../languages.json");
const { releaseRetainedConversation } = require("../browser/retained-turn-release.cjs");
const { registerLoggedIpc } = require("../infra/logging.cjs");
const { sanitizeAutoSwitchProviders, validateSidebarState } = require("../infra/state-store.cjs");
const { setAutostart } = require("./autostart.cjs");
const { nativeCopyFor } = require("./tray-controller.cjs");

function validateLanguage(value) {
  if (typeof value !== "string" || !Object.hasOwn(languages, value)) {
    throw new Error(`Language must be one of: ${Object.keys(languages).join(", ")}`);
  }
  return value;
}

function validateBounds(value) {
  if (!value || typeof value !== "object") throw new Error("Browser bounds are required");
  for (const key of ["x", "y", "width", "height"]) {
    if (!Number.isFinite(value[key])) throw new Error(`Browser bounds ${key} must be finite`);
  }
  return value;
}

function smokePassedForCurrentVersion(_state) {
  return true;
}

function windowStateSnapshot(window) {
  return {
    fullScreen: Boolean(window && !window.isDestroyed() && window.isFullScreen()),
    maximized: Boolean(window && !window.isDestroyed() && window.isMaximized()),
  };
}

function syncFreshConversationPreference(stateStore, config, { runtimeHost, browserHost, send } = {}) {
  const useSavedChats = config?.useSavedChats === true;
  const enabled = config?.experimentalFreshConversationPerTurn === true;
  const current = stateStore.read();
  if (!runtimeHost || !browserHost || runtimeHost?.currentOperation()) return current;
  if (current.experimentalFreshConversationPerTurn === enabled && current.useSavedChats === useSavedChats) return current;
  // Runtime restarts leave browser views alive. Retire completed chats when their
  // persistence policy changes, including changes made by the CLI.
  const retainedKeys = new Set([...browserHost.turnTabs.values()]
    .filter(tab => tab.status === "ready" && tab.conversationKey)
    .map(tab => tab.conversationKey));
  for (const key of retainedKeys) releaseRetainedConversation(browserHost, key);
  const state = stateStore.update({ experimentalFreshConversationPerTurn: enabled, useSavedChats });
  send?.("launcher:state-changed", state);
  return state;
}

class IpcRouter {
  constructor(deps) {
    this.deps = deps;
  }

  register() {
    const {
      app,
      logger,
      stateStore,
      personalizationStore,
      skillsStore,
      mcpServersStore,
      usageStore,
      performanceStore,
      responseParseStore,
      modelsStore,
      limitsStore,
      assistantConfigStore,
      codexTelegramMcpStore,
      getAssistantSupervisor,
      syncFailoverSettings,
      syncAudioMute,
      syncLowResourceMode,
      launcherProfile,
      isDevProfile,
      coreHome,
      launcherUserData,
      githubUrl,
      xUrl,
      allowedExternalUrls,
      awaitRuntimeStartup,
      getMainWindow,
      getBrowserHost,
      getRuntimeHost,
      getUpdateController,
      profileBundleService,
      getLastOperation,
      isSmokePassedThisSession,
      markSmokePassedThisSession,
      send,
      openWebUrl,
      updateTrayMenu,
      startCatalogVerificationMonitor,
      stopCatalogVerificationMonitor,
      requestQuit,
    } = this.deps;

    const runtimeChannels = new Set([
      "launcher:setup-core", "launcher:uninstall-integration",
      "launcher:bigger-context", "launcher:skill-attachments", "launcher:fresh-conversation-per-turn",
      "launcher:use-saved-chats",
      "launcher:connector-name", "launcher:doctor", "launcher:open-swagger", "launcher:cancel-turns",
      "launcher:browser-smoke", "launcher:models-refresh", "launcher:limits-refresh",
      "launcher:update-install", "launcher:complete-onboarding",
      "launcher:assistant-start", "launcher:assistant-restart", "launcher:assistant-pair-telegram",
    ]);
    const handle = (channel, handler) => registerLoggedIpc(ipcMain, logger, channel, async (...args) => {
      if (runtimeChannels.has(channel)) await awaitRuntimeStartup();
      return handler(...args);
    });
    const syncPrefs = (config) => syncFreshConversationPreference(stateStore, config, {
      runtimeHost: getRuntimeHost(),
      browserHost: getBrowserHost(),
      send,
    });

    handle("launcher:snapshot", async () => {
      const runtimeHost = getRuntimeHost();
      const browserHost = getBrowserHost();
      const updateController = getUpdateController();
      const state = syncPrefs(runtimeHost?.runtimeConfigSnapshot().config);
      const browser = browserHost?.snapshot() ?? null;
      const providers = browser?.providers ?? browserHost?.listProviders?.() ?? [];
      return {
        profile: launcherProfile.kind,
        profilePaths: {
          coreHome,
          codexHome: launcherProfile.codexHome,
          userData: launcherUserData,
        },
        state,
        browser,
        providers,
        connectorName: runtimeHost ? runtimeHost.browserConnectorName() : "Codex Native2",
        urls: { github: githubUrl, x: xUrl },
        platform: process.platform,
        packaged: app.isPackaged,
        version: app.getVersion(),
        smokePassed: isSmokePassedThisSession() || smokePassedForCurrentVersion(state),
        smokePassedByProvider: state.smokePassedByProvider || {},
        operation: getLastOperation(),
        update: updateController?.getState() ?? { status: "disabled" },
        updaterSettings: updateController?.getSettings?.() ?? null,
      };
    });

    handle("launcher:set-language", (_event, language) => {
      const state = stateStore.update({ language: validateLanguage(language) });
      updateTrayMenu(state.language);
      return state;
    });
    handle("launcher:open-social", async (_event, target) => {
      const url = target === "github" ? githubUrl : target === "x" ? xUrl : null;
      if (!url) throw new Error("Unknown social target");
      await openWebUrl(url);
      const patch = target === "github" ? { githubOpened: true } : { xOpened: true };
      return stateStore.update(patch);
    });
    handle("launcher:complete-onboarding", (_event, language) => {
      const current = stateStore.read();
      if (current.autoStart) setAutostart(app, true);
      const next = stateStore.update({
        language: validateLanguage(language),
        onboardingComplete: true,
      });
      updateTrayMenu(next.language);
      logger.info("launcher.onboarding_completed", {
        language: next.language,
      });
      return next;
    });

    handle("launcher:open-external", async (_event, url) => {
      if (!allowedExternalUrls.has(url)) throw new Error("External URL is not allowlisted");
      await openWebUrl(url);
      return true;
    });

    handle("launcher:browser-bounds", (event, bounds) => {
      getBrowserHost()?.setBounds(validateBounds(bounds), event.sender.getZoomFactor());
      return true;
    });
    handle("launcher:browser-surface-active", (_event, active) => {
      const browserHost = getBrowserHost();
      return browserHost ? browserHost.setSurfaceActive(active === true) : false;
    });
    handle("launcher:browser-show", () => getBrowserHost()?.reveal(true) ?? null);
    handle("launcher:browser-hide", () => {
      const browserHost = getBrowserHost();
      browserHost?.hide();
      return browserHost?.snapshot() ?? null;
    });
    handle("launcher:browser-navigate", (_event, action) => getBrowserHost()?.navigate(action) ?? null);
    handle("launcher:browser-devtools", () => {
      const browserHost = getBrowserHost();
      return browserHost ? browserHost.openDevTools() : false;
    });
    handle("launcher:browser-zoom", (_event, action) => getBrowserHost()?.zoom(action) ?? null);
    handle("launcher:browser-tab-select", (_event, tabId) => getBrowserHost()?.selectTab(tabId) ?? null);
    handle("launcher:browser-tab-close", (_event, tabId) => getBrowserHost()?.closeTab(tabId) ?? null);
    handle("launcher:list-providers", async () => {
      const browserHost = getBrowserHost();
      if (!browserHost) return [];
      await browserHost.syncProfilesAuthFromSessions?.().catch(() => {});
      return browserHost.listProviders?.() ?? [];
    });
    handle("launcher:switch-provider", async (_event, providerId) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      const browserHost = getBrowserHost();
      const nextSnapshot = await browserHost.switchProvider(providerId);
      if (nextSnapshot?.provider) {
        const updated = stateStore.update({ selectedProvider: nextSnapshot.provider });
        send("launcher:state-changed", updated);
      }
      return nextSnapshot;
    });
    handle("launcher:switch-provider-profile", async (_event, providerId, profileId) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().switchProviderProfile(providerId, profileId);
    });
    handle("launcher:create-provider-profile", async (_event, providerId, name) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return getBrowserHost().createProviderProfile(providerId, name);
    });
    handle("launcher:rename-provider-profile", async (_event, providerId, profileId, name) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return getBrowserHost().renameProviderProfile(providerId, profileId, name);
    });
    handle("launcher:set-provider-profile-disabled", async (_event, providerId, profileId, disabled) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().setProviderProfileDisabled(providerId, profileId, Boolean(disabled));
    });
    handle("launcher:delete-provider-profile", async (_event, providerId, profileId) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().deleteProviderProfile(providerId, profileId);
    });
    handle("launcher:storage-report", async () => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return getBrowserHost().getStorageReport();
    });
    handle("launcher:storage-clear-caches", async () => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().clearPartitionCaches();
    });
    handle("launcher:storage-remove-orphans", async () => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return getBrowserHost().removeOrphanPartitions();
    });
    handle("launcher:profiles-export", async (_event, options = {}) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      if (!profileBundleService) throw new Error("Profile bundle service is unavailable");
      const parentWindow = getMainWindow();
      const saveOptions = {
        title: "Export Profiles Bundle",
        defaultPath: `codex-hub-profiles-${new Date().toISOString().slice(0, 10)}.codexprofiles`,
        filters: [{ name: "Codex Hub Profiles", extensions: ["codexprofiles", "json"] }],
      };
      const dialogResult = parentWindow && !parentWindow.isDestroyed()
        ? await dialog.showSaveDialog(parentWindow, saveOptions)
        : await dialog.showSaveDialog(saveOptions);
      if (dialogResult.canceled || !dialogResult.filePath) {
        return { canceled: true };
      }
      const exported = await profileBundleService.exportBundle({
        filePath: dialogResult.filePath,
        browserHost: getBrowserHost(),
        stateStore,
        includeSessions: options?.includeSessions === true,
        includePreferences: options?.includePreferences !== false,
        passphrase: typeof options?.passphrase === "string" ? options.passphrase : "",
        selectedProfiles: Array.isArray(options?.selectedProfiles) ? options.selectedProfiles : null,
      });
      return { canceled: false, ...exported };
    });
    handle("launcher:profiles-import-pick", async () => {
      if (!profileBundleService) throw new Error("Profile bundle service is unavailable");
      const parentWindow = getMainWindow();
      const openOptions = {
        title: "Select Profiles Bundle to Import",
        properties: ["openFile"],
        filters: [{ name: "Codex Hub Profiles", extensions: ["codexprofiles", "json"] }],
      };
      const dialogResult = parentWindow && !parentWindow.isDestroyed()
        ? await dialog.showOpenDialog(parentWindow, openOptions)
        : await dialog.showOpenDialog(openOptions);
      if (dialogResult.canceled || !dialogResult.filePaths?.length) {
        return { canceled: true };
      }
      const inspection = profileBundleService.inspectBundleFile(dialogResult.filePaths[0]);
      return { canceled: false, bundle: inspection };
    });
    handle("launcher:profiles-import", async (_event, options = {}) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      if (!profileBundleService) throw new Error("Profile bundle service is unavailable");
      const outcome = await profileBundleService.importBundle({
        filePath: options?.filePath,
        browserHost: getBrowserHost(),
        stateStore,
        passphrase: typeof options?.passphrase === "string" ? options.passphrase : "",
        mode: options?.mode === "replace" ? "replace" : "merge",
        importSessions: options?.importSessions !== false,
        importPreferences: options?.importPreferences !== false,
      });
      if (outcome.appliedPreferences) {
        send("launcher:state-changed", stateStore.read());
        syncFailoverSettings?.();
      }
      return outcome;
    });
    handle("launcher:browser-login", async (_event, providerId, profileId = null) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().openLogin(providerId, profileId);
    });
    handle("launcher:browser-external-login-start", async (_event, providerId, profileId = null) => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().startExternalLogin(providerId, profileId);
    });
    handle("launcher:browser-external-login-complete", async () => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().completeExternalLogin();
    });
    handle("launcher:browser-external-login-cancel", async () => {
      if (!getBrowserHost()) await awaitRuntimeStartup();
      return await getBrowserHost().cancelExternalLogin();
    });
    handle("launcher:browser-smoke", async (_event, providerId, profileId = null) => {
      const browserHost = getBrowserHost();
      const result = await browserHost.smokeTest(providerId, profileId);
      const targetProvider = providerId || browserHost.provider || stateStore.read().selectedProvider || "m365";
      const current = stateStore.read();
      const updatedState = stateStore.update({
        smokePassedByProvider: {
          ...(current.smokePassedByProvider || {}),
          [targetProvider]: { passed: true, version: app.getVersion() },
        },
        browserSmokePassed: true,
        browserSmokeVersion: app.getVersion(),
      });
      send("launcher:state-changed", updatedState);
      markSmokePassedThisSession();
      return result;
    });

    handle("launcher:doctor", () => isDevProfile ? getRuntimeHost().devDoctor() : getRuntimeHost().doctor());
    handle("launcher:open-swagger", async () => {
      if (isDevProfile) throw new Error("Swagger UI shortcut is unavailable in the isolated DEV profile");
      const runtime = getRuntimeHost().runtimeConfigSnapshot();
      if (!runtime.configured || !runtime.config) {
        throw new Error("Set up the launcher before opening Swagger UI");
      }
      const { host, port } = runtime.config;
      if (host !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error("Runtime configuration has an invalid loopback endpoint");
      }
      const baseUrl = `http://${host}:${port}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_500);
      try {
        const response = await fetch(`${baseUrl}/healthz`, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Local API server is not reachable on ${baseUrl} (${detail})`);
      } finally {
        clearTimeout(timer);
      }
      const swaggerUrl = `${baseUrl}/swagger`;
      await openWebUrl(swaggerUrl);
      return { url: swaggerUrl };
    });
    handle("launcher:cancel-turns", () => {
      if (isDevProfile) throw new Error("DEV chat turns are owned by the repository CLI process");
      return getRuntimeHost().cancelActiveTurns();
    });
    handle("launcher:uninstall-integration", async () => {
      if (isDevProfile) throw new Error("DEV profile has no Codex integration to remove");
      const copy = nativeCopyFor(stateStore.read().language);
      const confirmation = await dialog.showMessageBox(getMainWindow(), {
        type: "warning",
        buttons: [copy.cancel, copy.remove],
        defaultId: 0,
        cancelId: 0,
        title: copy.removeTitle,
        message: copy.removeMessage,
        detail: copy.removeDetail,
        noLink: true,
      });
      if (confirmation.response !== 1) return { cancelled: true };
      const runtimeHost = getRuntimeHost();
      const browserHost = getBrowserHost();
      try {
        await runtimeHost.uninstallIntegration();
      } finally {
        browserHost.writeDescriptor();
      }
      const state = stateStore.update({
        coreSetupComplete: false,
        codexCatalogVerified: false,
        codexRestartRequired: true,
        experimentalBiggerContext: false,
        experimentalSkillAttachments: false,
        experimentalFreshConversationPerTurn: false,
        useSavedChats: false,
      });
      send("launcher:state-changed", state);
      stopCatalogVerificationMonitor();
      return { cancelled: false, state };
    });
    handle("launcher:setup-core", async () => {
      const browserHost = getBrowserHost();
      const runtimeHost = getRuntimeHost();
      const result = isDevProfile ? await runtimeHost.setupDevCore() : await runtimeHost.setupCore();
      stateStore.update({
        coreSetupComplete: true,
        codexCatalogVerified: isDevProfile ? true : false,
        codexRestartRequired: isDevProfile ? false : true,
        experimentalFreshConversationPerTurn: runtimeHost.runtimeConfigSnapshot().config?.experimentalFreshConversationPerTurn === true,
        useSavedChats: runtimeHost.runtimeConfigSnapshot().config?.useSavedChats === true,
      });
      await browserHost.returnToIdle().catch((error) => {
        logger.warn("browser.idle_cleanup_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      });
      if (!isDevProfile) startCatalogVerificationMonitor();
      return { ok: true, stdout: result.stdout, restartRequired: !isDevProfile };
    });
    handle("launcher:connector-name", async (_event, suffix) => {
      const browserHost = getBrowserHost();
      const runtimeHost = getRuntimeHost();
      if (browserHost.activeTraceId || browserHost.currentOperation()) {
        throw new Error("Finish active Web turns before changing the plugin name");
      }
      const result = await runtimeHost.setConnectorNameSuffix(suffix);
      if (!result.changed) return stateStore.read();
      const state = stateStore.read();
      send("launcher:connector-name-changed", runtimeHost.browserConnectorName());
      send("launcher:state-changed", state);
      return state;
    });

    handle("launcher:autostart", (_event, enabled) => {
      if (isDevProfile) throw new Error("The isolated DEV launcher is started explicitly from the repository CLI");
      const desired = enabled === true;
      const autostart = setAutostart(app, desired);
      return {
        state: stateStore.update({ autoStart: desired }),
        ...autostart,
      };
    });
    handle("launcher:bigger-context", async (_event, enabled) => {
      const result = await getRuntimeHost().setBiggerContext(enabled === true);
      const state = stateStore.update({
        experimentalBiggerContext: result.enabled,
        codexCatalogVerified: isDevProfile ? true : false,
        codexRestartRequired: isDevProfile ? false : true,
      });
      send("launcher:state-changed", state);
      if (!isDevProfile) startCatalogVerificationMonitor();
      return state;
    });
    handle("launcher:skill-attachments", async (_event, enabled) => {
      const browserHost = getBrowserHost();
      if (browserHost.activeTraceId || browserHost.currentOperation()) {
        throw new Error("Finish or cancel active ChatGPT turns before changing Skills as files");
      }
      const result = await getRuntimeHost().setSkillAttachments(enabled === true);
      const state = stateStore.update({ experimentalSkillAttachments: result.enabled });
      send("launcher:state-changed", state);
      return state;
    });
    handle("launcher:fresh-conversation-per-turn", async (_event, enabled) => {
      const browserHost = getBrowserHost();
      const runtimeHost = getRuntimeHost();
      if (browserHost.activeTraceId || browserHost.currentOperation()) {
        throw new Error("Finish or cancel active ChatGPT turns before changing browser conversation retention");
      }
      await runtimeHost.setFreshConversationPerTurn(enabled);
      return syncPrefs(runtimeHost.runtimeConfigSnapshot().config);
    });
    handle("launcher:use-saved-chats", async (_event, enabled) => {
      const browserHost = getBrowserHost();
      const runtimeHost = getRuntimeHost();
      if (browserHost.activeTraceId || browserHost.currentOperation()) {
        throw new Error("Finish or cancel active ChatGPT turns before changing saved chats");
      }
      await runtimeHost.setUseSavedChats(enabled);
      return syncPrefs(runtimeHost.runtimeConfigSnapshot().config);
    });
    handle("launcher:set-preference", (_event, key, value) => {
      if (key === "autoSwitchProviders" || key === "loadBalanceProviders") {
        const nextState = stateStore.update({
          [key]: sanitizeAutoSwitchProviders(value),
        });
        syncFailoverSettings?.(nextState);
        return nextState;
      }
      const ordinary =
        key === "keepRunningOnClose" ||
        key === "showBrowserDuringTurns" ||
        key === "muteAllAudio" ||
        key === "lowResourceMode" ||
        key === "autoSwitchProfileOnQuotaLimit" ||
        key === "autoSwitchProfileOnAuthError" ||
        key === "loadBalanceProfiles";
      if (!ordinary) throw new Error("Unknown preference");
      const nextState = stateStore.update({ [key]: value === true });
      if (
        key === "autoSwitchProfileOnQuotaLimit" ||
        key === "autoSwitchProfileOnAuthError" ||
        key === "loadBalanceProfiles"
      ) {
        syncFailoverSettings?.(nextState);
      } else if (key === "muteAllAudio") {
        syncAudioMute?.(nextState.muteAllAudio === true);
      } else if (key === "lowResourceMode") {
        syncLowResourceMode?.(nextState.lowResourceMode === true);
      }
      return nextState;
    });
    handle("launcher:personalization-get", () => {
      if (!personalizationStore) throw new Error("Personalization store is unavailable");
      return personalizationStore.read();
    });
    handle("launcher:personalization-save", (_event, value) => {
      if (!personalizationStore) throw new Error("Personalization store is unavailable");
      const saved = personalizationStore.save(value);
      send("launcher:personalization-changed", saved);
      return saved;
    });
    handle("launcher:skills-get", () => {
      if (!skillsStore) throw new Error("Skills store is unavailable");
      return skillsStore.read();
    });
    handle("launcher:skills-save", (_event, value) => {
      if (!skillsStore) throw new Error("Skills store is unavailable");
      const saved = skillsStore.save(value);
      send("launcher:skills-changed", saved);
      return saved;
    });
    handle("launcher:skills-pick-directory", async () => {
      const parentWindow = getMainWindow?.();
      const options = {
        properties: ["openDirectory", "createDirectory"],
      };
      const result = parentWindow && !parentWindow.isDestroyed()
        ? await dialog.showOpenDialog(parentWindow, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) {
        return { cancelled: true, path: null };
      }
      return { cancelled: false, path: result.filePaths[0] };
    });
    handle("launcher:skills-open-directory", async (_event, targetPath) => {
      if (!skillsStore) throw new Error("Skills store is unavailable");
      if (typeof targetPath !== "string" || !targetPath.trim()) {
        throw new Error("Directory path is required");
      }
      const allowedPath = skillsStore.resolveAllowedDirectory(targetPath);
      if (!allowedPath) {
        throw new Error("Directory is not in configured skill directories or does not exist");
      }
      const errorMessage = await shell.openPath(allowedPath);
      if (errorMessage) {
        throw new Error(errorMessage);
      }
      return { ok: true, path: allowedPath };
    });
    handle("launcher:mcp-get", () => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      return mcpServersStore.read();
    });
    handle("launcher:mcp-save-server", (_event, value) => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      const saved = mcpServersStore.saveServer(value);
      send("launcher:mcp-changed", saved);
      return saved;
    });
    handle("launcher:mcp-toggle-server", (_event, value) => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      const saved = mcpServersStore.toggleServer(value?.id, Boolean(value?.enabled));
      send("launcher:mcp-changed", saved);
      return saved;
    });
    handle("launcher:mcp-delete-server", (_event, value) => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      const saved = mcpServersStore.deleteServer(value?.id);
      send("launcher:mcp-changed", saved);
      return saved;
    });
    handle("launcher:mcp-import-external", (_event, value) => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      const outcome = mcpServersStore.importFromExternal(value?.sourceId, value?.serverNames);
      send("launcher:mcp-changed", outcome.snapshot);
      return outcome;
    });
    handle("launcher:mcp-test-server", async (_event, value) => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      const outcome = await mcpServersStore.testServer(value?.id);
      send("launcher:mcp-changed", outcome.snapshot);
      return outcome;
    });
    handle("launcher:mcp-save-policy", (_event, value) => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      const saved = mcpServersStore.saveBridgePolicy(value);
      send("launcher:mcp-changed", saved);
      return saved;
    });
    handle("launcher:mcp-open-config", async () => {
      if (!mcpServersStore) throw new Error("MCP servers store is unavailable");
      const configPath = mcpServersStore.resolveEditableConfigPath();
      const errorMessage = await shell.openPath(configPath);
      if (errorMessage) {
        throw new Error(errorMessage);
      }
      return { ok: true, path: configPath };
    });
    handle("launcher:performance-get", (_event, sessionId) => {
      if (!performanceStore) throw new Error("Performance store is unavailable");
      return performanceStore.snapshot(typeof sessionId === "string" ? sessionId : null);
    });
    handle("launcher:performance-start", (_event, name) => {
      if (!performanceStore) throw new Error("Performance store is unavailable");
      return performanceStore.start(typeof name === "string" ? name : "");
    });
    handle("launcher:performance-stop", () => {
      if (!performanceStore) throw new Error("Performance store is unavailable");
      return performanceStore.stop();
    });
    handle("launcher:response-parse-list", (_event, filters) => {
      if (!responseParseStore) throw new Error("Response parse store is unavailable");
      return responseParseStore.list(filters && typeof filters === "object" ? filters : {});
    });
    handle("launcher:response-parse-detail", (_event, recordId) => {
      if (!responseParseStore) throw new Error("Response parse store is unavailable");
      if (typeof recordId !== "string" || !recordId.trim()) {
        throw new Error("Record id is required");
      }
      return responseParseStore.detail(recordId.trim());
    });
    handle("launcher:response-parse-clear", () => {
      if (!responseParseStore) throw new Error("Response parse store is unavailable");
      return responseParseStore.clear();
    });
    handle("launcher:response-parse-save-settings", (_event, patch) => {
      if (!responseParseStore) throw new Error("Response parse store is unavailable");
      return responseParseStore.saveSettings(
        patch && typeof patch === "object" ? patch : {},
      );
    });
    handle("launcher:response-parse-open-trace", async (_event, recordId) => {
      if (!responseParseStore) throw new Error("Response parse store is unavailable");
      if (typeof recordId !== "string" || !recordId.trim()) {
        throw new Error("Record id is required");
      }
      const targetPath = responseParseStore.resolveOpenableTurnTracePath(recordId.trim());
      if (!targetPath) {
        throw new Error("Turn Trace file is not available for this record");
      }
      const errorMessage = await shell.openPath(targetPath);
      if (errorMessage) {
        throw new Error(errorMessage);
      }
      return { ok: true, path: targetPath };
    });
    handle("launcher:usage-get", (_event, range) => {
      if (!usageStore) throw new Error("Usage store is unavailable");
      return usageStore.read(typeof range === "string" ? range : "today");
    });
    handle("launcher:usage-save-settings", (_event, value, range) => {
      if (!usageStore) throw new Error("Usage store is unavailable");
      const saved = usageStore.saveSettings(value, typeof range === "string" ? range : "today");
      send("launcher:usage-changed", saved);
      return saved;
    });
    handle("launcher:usage-clear", (_event, range) => {
      if (!usageStore) throw new Error("Usage store is unavailable");
      const cleared = usageStore.clearHistory(typeof range === "string" ? range : "today");
      send("launcher:usage-changed", cleared);
      return cleared;
    });
    handle("launcher:models-get", async () => {
      if (!modelsStore) throw new Error("Models store is unavailable");
      return await modelsStore.getSnapshot();
    });
    handle("launcher:models-update-override", async (_event, slug, patch) => {
      if (!modelsStore) throw new Error("Models store is unavailable");
      if (typeof slug !== "string" || !slug.trim()) throw new Error("Model slug is required");
      const snapshot = await modelsStore.updateOverride(slug.trim(), patch && typeof patch === "object" ? patch : {});
      send("launcher:models-changed", snapshot);
      return snapshot;
    });
    handle("launcher:models-toggle-provider", async (_event, providerId, enabled) => {
      if (!modelsStore) throw new Error("Models store is unavailable");
      if (typeof providerId !== "string" || !providerId.trim()) throw new Error("Provider id is required");
      const snapshot = await modelsStore.toggleProvider(providerId.trim(), enabled === true);
      send("launcher:models-changed", snapshot);
      return snapshot;
    });
    handle("launcher:models-reset", async (_event, slug) => {
      if (!modelsStore) throw new Error("Models store is unavailable");
      const cleanSlug = typeof slug === "string" && slug.trim() ? slug.trim() : undefined;
      const snapshot = await modelsStore.resetModels(cleanSlug);
      send("launcher:models-changed", snapshot);
      return snapshot;
    });
    handle("launcher:models-refresh", async (_event, providerId, profileId) => {
      if (!modelsStore) throw new Error("Models store is unavailable");
      const cleanProvider = typeof providerId === "string" && providerId.trim() ? providerId.trim() : undefined;
      const cleanProfile = typeof profileId === "string" && profileId.trim() ? profileId.trim() : undefined;
      const outcome = await modelsStore.refreshModels(cleanProvider, cleanProfile);
      if (outcome?.snapshot) {
        send("launcher:models-changed", outcome.snapshot);
      }
      return outcome;
    });
    handle("launcher:models-open-config", async () => {
      if (!modelsStore) throw new Error("Models store is unavailable");
      const configPath = modelsStore.ensureConfigFileExists();
      const errorMessage = await shell.openPath(configPath);
      if (errorMessage) {
        throw new Error(errorMessage);
      }
      return { ok: true, path: configPath };
    });
    handle("launcher:limits-get", async () => {
      if (!limitsStore) throw new Error("Limits store is unavailable");
      return await limitsStore.getSnapshot();
    });
    handle("launcher:limits-refresh", async (_event, providerId, profileId) => {
      if (!limitsStore) throw new Error("Limits store is unavailable");
      const cleanProvider = typeof providerId === "string" && providerId.trim() ? providerId.trim() : undefined;
      const cleanProfile = typeof profileId === "string" && profileId.trim() ? profileId.trim() : undefined;
      const outcome = await limitsStore.refreshLimits({
        providerId: cleanProvider,
        profileId: cleanProfile,
      });
      if (outcome?.snapshot) {
        send("launcher:limits-changed", outcome.snapshot);
      }
      return outcome;
    });
    handle("launcher:sidebar-state", (_event, value) => stateStore.update(validateSidebarState(value)));
    handle("launcher:update-check", async (_event, options = {}) => {
      const updateController = getUpdateController();
      if (!updateController) return { status: "disabled" };
      return updateController.checkForUpdates({ manual: options?.manual !== false });
    });
    handle("launcher:update-download", async () => {
      const updateController = getUpdateController();
      if (!updateController) throw new Error("Launcher updates are unavailable");
      return updateController.downloadUpdate();
    });
    handle("launcher:update-cancel-download", () => {
      const updateController = getUpdateController();
      if (!updateController) return { cancelled: false };
      return updateController.cancelDownload();
    });
    handle("launcher:update-open-folder", () => {
      const updateController = getUpdateController();
      if (!updateController) return { opened: false, filePath: null };
      return updateController.openDownloadedFolder();
    });
    handle("launcher:update-ignore", () => {
      const updateController = getUpdateController();
      if (!updateController) return { status: "disabled" };
      return updateController.ignoreCurrentUpdate();
    });
    handle("launcher:update-get-settings", () => {
      const updateController = getUpdateController();
      return updateController?.getSettings?.() ?? null;
    });
    handle("launcher:update-save-settings", (_event, patch = {}) => {
      const updateController = getUpdateController();
      if (!updateController) throw new Error("Launcher updates are unavailable");
      return updateController.saveSettings(patch && typeof patch === "object" ? patch : {});
    });
    handle("launcher:update-install", async () => {
      const updateController = getUpdateController();
      if (!updateController) throw new Error("Launcher updates are unavailable");
      const launch = await updateController.beginInstall();
      if (launch && launch.installed === false) {
        return launch;
      }
      const result = await requestQuit();
      if (!result.ok) {
        updateController.cancelInstall(launch);
        throw new Error(result.message);
      }
      return { installed: true, version: launch?.version ?? null };
    });
    handle("launcher:window-state", (event) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      return windowStateSnapshot(window);
    });
    ipcMain.on("launcher:window-control", (event, action) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed()) return;
      if (action === "close") window.close();
      else if (action === "minimize") window.minimize();
      else if (action === "zoom") window.isMaximized() ? window.unmaximize() : window.maximize();
    });

    handle("launcher:assistant-get-state", async () => {
      const supervisor = getAssistantSupervisor?.();
      if (supervisor) return supervisor.getState();
      if (!assistantConfigStore) return null;
      const publicSettings = assistantConfigStore.readPublicSettings();
      const internal = assistantConfigStore.readInternalSettings();
      const models = assistantConfigStore.readCatalogModels(internal.gateway.allowM365Copilot);
      return {
        status: "stopped",
        pid: null,
        startedAt: null,
        lastError: null,
        isDevProfile,
        paths: assistantConfigStore.paths,
        settings: publicSettings,
        codexBinary: assistantConfigStore.inspectCodexBinary(internal.codex.binaryPath),
        daemon: {
          pid: null,
          uptimeSec: 0,
          workspaceDir: assistantConfigStore.paths.workspaceDir,
          assistantSkillsDir: assistantConfigStore.paths.assistantSkillsDir,
          codexHomeDir: assistantConfigStore.paths.codexHomeDir,
        },
        telegram: { state: "stopped", botUsername: publicSettings.telegram.botUsername || null, lastError: null, offset: 0 },
        codex: { running: false, initialized: false, pid: null, lastError: null, commandPath: null },
        activeTurns: [],
        pendingApprovals: 0,
        gateway: { checkedAt: null, online: false, version: null, activeHttpTurns: 0, activeBrowserTurns: 0, error: null, profileIssues: [], limitWarnings: [] },
        models,
        effectiveModel: assistantConfigStore.resolveEffectiveModel(internal, models),
        hardDenylist: assistantConfigStore.getHardDenylistSummary(),
        codexMcp: codexTelegramMcpStore
          ? codexTelegramMcpStore.inspect({ publicSettings })
          : null,
      };
    });
    handle("launcher:assistant-start", async () => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) throw new Error("Telegram Assistant supervisor is not ready");
      return supervisor.start();
    });
    handle("launcher:assistant-stop", async () => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) throw new Error("Telegram Assistant supervisor is not ready");
      return supervisor.stop();
    });
    handle("launcher:assistant-restart", async () => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) throw new Error("Telegram Assistant supervisor is not ready");
      return supervisor.restart();
    });
    handle("launcher:assistant-save-settings", async (_event, patch = {}) => {
      const supervisor = getAssistantSupervisor?.();
      if (supervisor) return supervisor.saveSettings(patch && typeof patch === "object" ? patch : {});
      if (!assistantConfigStore) throw new Error("Assistant config store is unavailable");
      return assistantConfigStore.updateSettings(patch && typeof patch === "object" ? patch : {});
    });
    handle("launcher:assistant-set-codex-mcp", async (_event, enabled = false) => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) throw new Error("Telegram Assistant supervisor is not ready");
      const result = await supervisor.setCodexMcpEnabled(Boolean(enabled));
      if (mcpServersStore) {
        send("launcher:mcp-changed", mcpServersStore.read());
      }
      return result;
    });
    handle("launcher:assistant-pair-telegram", async (_event, botToken = "") => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) throw new Error("Telegram Assistant supervisor is not ready");
      return supervisor.pairTelegram(typeof botToken === "string" ? botToken : "");
    });
    handle("launcher:assistant-refresh-gateway", async () => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) return { ok: false, gateway: null };
      return supervisor.refreshGateway();
    });
    handle("launcher:assistant-get-skills", async () => {
      if (!assistantConfigStore) throw new Error("Assistant config store is unavailable");
      return { ok: true, ...assistantConfigStore.listSkillsSnapshot() };
    });
    handle("launcher:assistant-get-memory", async () => {
      if (!assistantConfigStore) throw new Error("Assistant config store is unavailable");
      return { ok: true, memory: assistantConfigStore.readMemories() };
    });
    handle("launcher:assistant-save-memory", async (_event, payload = {}) => {
      if (!assistantConfigStore) throw new Error("Assistant config store is unavailable");
      const target = payload?.target;
      const content = typeof payload?.content === "string" ? payload.content : "";
      const memory = assistantConfigStore.writeMemory(target, content);
      return { ok: true, memory };
    });
    handle("launcher:assistant-get-threads", async () => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) return { ok: true, threads: [] };
      const threads = await supervisor.listThreads();
      return { ok: true, threads };
    });
    handle("launcher:assistant-get-audit", async (_event, limit = 120) => {
      const supervisor = getAssistantSupervisor?.();
      if (!supervisor) return { ok: true, logs: [] };
      const logs = await supervisor.listAuditLogs(limit);
      return { ok: true, logs };
    });
    handle("launcher:assistant-pick-directory", async (event) => {
      const parentWindow = BrowserWindow.fromWebContents(event.sender) || getMainWindow?.();
      const result = await dialog.showOpenDialog(parentWindow || undefined, {
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
        return { canceled: true, path: null };
      }
      return { canceled: false, path: result.filePaths[0] };
    });
    handle("launcher:assistant-pick-codex-binary", async (event) => {
      const parentWindow = BrowserWindow.fromWebContents(event.sender) || getMainWindow?.();
      const result = await dialog.showOpenDialog(parentWindow || undefined, {
        properties: ["openFile"],
      });
      if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
        return { canceled: true, path: null };
      }
      return { canceled: false, path: result.filePaths[0] };
    });
    handle("launcher:assistant-open-path", async (_event, targetPath) => {
      if (!assistantConfigStore || typeof targetPath !== "string" || !targetPath.trim()) {
        throw new Error("Invalid assistant path");
      }
      const path = require("node:path");
      const fs = require("node:fs");
      const resolved = path.resolve(targetPath.trim());
      const allowedBases = [
        assistantConfigStore.paths.workspaceDir,
        assistantConfigStore.paths.dataDir,
        assistantConfigStore.paths.hostCodexSkillsDir,
      ].map((base) => path.resolve(base));
      const allowed = allowedBases.some((base) => {
        const rel = path.relative(base, resolved);
        return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
      });
      if (!allowed) {
        throw new Error("Refusing to open path outside assistant workspace or skills directory");
      }
      fs.mkdirSync(resolved, { recursive: true });
      const errMsg = await shell.openPath(resolved);
      if (errMsg) throw new Error(errMsg);
      return { ok: true, path: resolved };
    });
  }
}

module.exports = {
  IpcRouter,
  smokePassedForCurrentVersion,
  syncFreshConversationPreference,
  validateBounds,
  validateLanguage,
  windowStateSnapshot,
};

