import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { Copy } from "../i18n";
import { Icon } from "../icons";
import type {
  BrowserProviderInfo,
  BrowserState,
  LauncherApi,
  ManagedModelsSnapshot,
  ManagedModelView,
  ManagedProviderGroupView,
  ModelInputModality,
  ModelReasoningEffort,
  ProviderRefreshResult,
} from "../types";

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function providerDisplayName(providerId: string): string {
  if (providerId === "m365-copilot") return "M365 Copilot";
  if (providerId === "ai-studio") return "Google AI Studio";
  if (providerId === "gemini") return "Gemini Web";
  if (providerId === "chatgpt") return "ChatGPT Web";
  if (providerId === "duck-ai") return "Duck.ai";
  if (providerId === "claude") return "Claude Web";
  return providerId;
}

function providerShortName(providerId: string): string {
  if (providerId === "m365-copilot") return "M365";
  if (providerId === "ai-studio") return "AI Studio";
  if (providerId === "gemini") return "Gemini";
  if (providerId === "chatgpt") return "ChatGPT";
  if (providerId === "duck-ai") return "Duck.ai";
  if (providerId === "claude") return "Claude";
  return providerId;
}

type ModelsStatusFilter = "all" | "enabled" | "signed-in" | "customized";

function launcherProviderKey(providerId: string): string {
  if (providerId === "m365-copilot") return "m365";
  return providerId;
}

function formatContextCompact(tokens: number): string {
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${Number.isInteger(val) ? val : val.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

function formatReasoningLabel(effort: ModelReasoningEffort): string {
  if (effort === "low") return "Low";
  if (effort === "medium") return "Medium";
  return "High";
}

function formatTimeShort(iso: string | null): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export function ModelsSurface({
  api,
  browser,
  copy,
  providers,
  setError,
}: {
  api: LauncherApi;
  browser: BrowserState | null;
  copy: Copy;
  providers: BrowserProviderInfo[];
  setError: (error: string | null) => void;
}) {
  const [snapshot, setSnapshot] = useState<ManagedModelsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshingTarget, setRefreshingTarget] = useState<string | null>(null);
  const [refreshResults, setRefreshResults] = useState<Record<string, ProviderRefreshResult>>({});
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [editingModel, setEditingModel] = useState<ManagedModelView | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ModelsStatusFilter>("all");
  const [selectedProvider, setSelectedProvider] = useState<string>("all");
  const [collapsedProviders, setCollapsedProviders] = useState<Record<string, boolean>>({});
  const [expandedDisabledProviders, setExpandedDisabledProviders] = useState<Record<string, boolean>>({});
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const [draftDisplayName, setDraftDisplayName] = useState("");
  const [draftContextWindow, setDraftContextWindow] = useState("");
  const [draftReasoning, setDraftReasoning] = useState<ModelReasoningEffort>("medium");
  const [draftSupportsImage, setDraftSupportsImage] = useState(true);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const didInitCollapseRef = useRef(false);
  const dialogTitleId = useId();

  const loadModels = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.getModels();
      setSnapshot(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, [api, setError]);

  useEffect(() => {
    void loadModels();
    const unsubscribe = api.onModelsChanged((next) => {
      setSnapshot(next);
    });
    return () => {
      unsubscribe();
    };
  }, [api, loadModels]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (editingModel) {
      setDraftDisplayName(editingModel.displayName);
      setDraftContextWindow(String(editingModel.contextWindow));
      setDraftReasoning(editingModel.defaultReasoningLevel);
      setDraftSupportsImage(editingModel.inputModalities.includes("image"));
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [editingModel]);

  const totalModels = useMemo(
    () => (snapshot ? snapshot.providers.reduce((sum, group) => sum + group.totalCount, 0) : 0),
    [snapshot],
  );

  const isProviderSignedIn = useCallback(
    (runtimeProviderId: string): boolean => {
      const launcherKey = launcherProviderKey(runtimeProviderId);
      const authMap = browser?.authenticatedByProvider ?? {};
      if (typeof authMap[launcherKey] === "boolean") {
        return authMap[launcherKey];
      }
      const match = providers.find((item) => item.id === launcherKey);
      return Boolean(match?.authenticated);
    },
    [browser, providers],
  );

  useEffect(() => {
    if (!snapshot || didInitCollapseRef.current || snapshot.providers.length === 0) return;
    didInitCollapseRef.current = true;
    const anySignedIn = snapshot.providers.some((group) => isProviderSignedIn(group.providerId));
    const initial: Record<string, boolean> = {};
    for (let index = 0; index < snapshot.providers.length; index += 1) {
      const group = snapshot.providers[index];
      const signedIn = isProviderSignedIn(group.providerId);
      initial[group.providerId] = anySignedIn ? !signedIn : index > 0;
    }
    setCollapsedProviders(initial);
  }, [snapshot, isProviderSignedIn]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
        setConfirmResetAll(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreMenuOpen(false);
        setConfirmResetAll(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [moreMenuOpen]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isFiltering =
    normalizedQuery.length > 0 || statusFilter !== "all" || selectedProvider !== "all";

  const totalCustomizedCount = useMemo(
    () =>
      snapshot
        ? snapshot.providers.reduce(
            (sum, group) => sum + group.models.filter((model) => model.customized).length,
            0,
          )
        : 0,
    [snapshot],
  );

  const visibleGroups = useMemo(() => {
    if (!snapshot) return [];
    const results: Array<{
      group: ManagedProviderGroupView;
      filteredModels: ManagedModelView[];
    }> = [];
    for (const group of snapshot.providers) {
      if (selectedProvider !== "all" && group.providerId !== selectedProvider) continue;
      const signedIn = isProviderSignedIn(group.providerId);
      if (statusFilter === "signed-in" && !signedIn) continue;

      const providerNameLower = providerDisplayName(group.providerId).toLowerCase();
      const filteredModels = group.models.filter((model) => {
        if (statusFilter === "enabled" && !model.effectiveEnabled) return false;
        if (statusFilter === "customized" && !model.customized) return false;
        if (normalizedQuery) {
          const matchesQuery =
            model.displayName.toLowerCase().includes(normalizedQuery) ||
            model.slug.toLowerCase().includes(normalizedQuery) ||
            providerNameLower.includes(normalizedQuery);
          if (!matchesQuery) return false;
        }
        return true;
      });

      if (filteredModels.length > 0 || (!normalizedQuery && statusFilter === "all")) {
        results.push({ group, filteredModels });
      }
    }
    return results;
  }, [snapshot, selectedProvider, statusFilter, normalizedQuery, isProviderSignedIn]);

  const shownModelsCount = useMemo(
    () => visibleGroups.reduce((sum, item) => sum + item.filteredModels.length, 0),
    [visibleGroups],
  );

  const forceExpandAll = normalizedQuery.length > 0 || selectedProvider !== "all";
  const allVisibleExpanded =
    visibleGroups.length > 0 &&
    visibleGroups.every((item) => !collapsedProviders[item.group.providerId]);

  const handleToggleAllAccordions = () => {
    const collapseTarget = allVisibleExpanded;
    setCollapsedProviders((prev) => {
      const next = { ...prev };
      for (const item of visibleGroups) {
        next[item.group.providerId] = collapseTarget;
      }
      return next;
    });
  };

  const handleSelectProvider = (providerId: string) => {
    setSelectedProvider((prev) => {
      const next = prev === providerId ? "all" : providerId;
      if (next !== "all") {
        setCollapsedProviders((collapsed) => ({ ...collapsed, [next]: false }));
      }
      return next;
    });
  };

  const handleClearFilters = () => {
    setSearchQuery("");
    setStatusFilter("all");
    setSelectedProvider("all");
  };

  const handleToggleModel = async (model: ManagedModelView) => {
    if (!model.available || saving || refreshingTarget !== null) return;
    if (model.effectiveEnabled && snapshot && snapshot.totalEnabledCount <= 1) {
      setError(copy.modelsMinimumRequiredHint);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await api.updateModelOverride(model.slug, {
        enabled: !model.enabled,
      });
      setSnapshot(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleProvider = async (group: ManagedProviderGroupView) => {
    if (group.availableCount === 0 || saving || refreshingTarget !== null) return;
    const isCurrentlyOn = group.enabledCount > 0;
    const nextEnabled = !isCurrentlyOn;
    if (!nextEnabled && snapshot && snapshot.totalEnabledCount - group.enabledCount < 1) {
      setError(copy.modelsMinimumRequiredHint);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await api.toggleProviderModels(group.providerId, nextEnabled);
      setSnapshot(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleRefresh = async (providerId?: string) => {
    if (saving || refreshingTarget !== null) return;
    setRefreshingTarget(providerId ?? "all");
    setError(null);
    try {
      const outcome = await api.refreshModels(providerId);
      setSnapshot(outcome.snapshot);
      setRefreshResults((prev) => {
        const next = { ...prev };
        for (const item of outcome.results) {
          next[item.providerId] = item;
        }
        return next;
      });
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setRefreshingTarget(null);
    }
  };

  const handleResetAll = async () => {
    if (saving || refreshingTarget !== null) return;
    if (!confirmResetAll) {
      setConfirmResetAll(true);
      return;
    }
    setConfirmResetAll(false);
    setMoreMenuOpen(false);
    setSaving(true);
    setError(null);
    try {
      const next = await api.resetModels();
      setSnapshot(next);
      setRefreshResults({});
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleOpenConfig = async () => {
    setMoreMenuOpen(false);
    setConfirmResetAll(false);
    setError(null);
    try {
      await api.openModelsConfig();
    } catch (cause) {
      setError(messageOf(cause));
    }
  };

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editingModel || saving) return;

    const cleanName = draftDisplayName.trim();
    const parsedCtx = Number.parseInt(draftContextWindow.replace(/[\s,_]/g, ""), 10);
    if (!cleanName) {
      setError(`${copy.modelsEditDisplayName} is required.`);
      return;
    }
    if (!Number.isFinite(parsedCtx) || parsedCtx < 4096 || parsedCtx > 10_000_000) {
      setError(`${copy.modelsEditContextWindow} must be between 4096 and 10000000.`);
      return;
    }

    const inputModalities: ModelInputModality[] = draftSupportsImage
      ? ["text", "image"]
      : ["text"];

    setSaving(true);
    setError(null);
    try {
      const next = await api.updateModelOverride(editingModel.slug, {
        displayName: cleanName,
        contextWindow: parsedCtx,
        defaultReasoningLevel: draftReasoning,
        inputModalities,
      });
      setSnapshot(next);
      setEditingModel(null);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleResetOne = async () => {
    if (!editingModel || saving) return;
    setSaving(true);
    setError(null);
    try {
      const next = await api.resetModels(editingModel.slug);
      setSnapshot(next);
      setEditingModel(null);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };

  const parsedPreviewCtx = Number.parseInt(draftContextWindow.replace(/[\s,_]/g, ""), 10);
  const autoCompactPreview =
    editingModel && Number.isFinite(parsedPreviewCtx) && parsedPreviewCtx >= 4096
      ? Math.max(
          1024,
          Math.min(
            parsedPreviewCtx,
            Math.round(parsedPreviewCtx * (editingModel.effectiveContextWindowPercent / 100)),
          ),
        )
      : editingModel?.autoCompactTokenLimit ?? 0;

  return (
    <section className="content-surface">
      <div className="content-scroll is-medium">
        <header className="surface-header">
          <h1>{copy.modelsTitle}</h1>
          <p>{copy.modelsSubtitle}</p>
        </header>

        {loading || !snapshot ? (
          <div className="surface-empty">
            <span className="tab-spinner" />
            <span>{copy.loading}</span>
          </div>
        ) : (
          <>
            <div className="models-toolbar">
              <div className="models-toolbar-summary">
                <div className="models-summary-pill">
                  <strong>
                    {copy.modelsActiveSummary
                      .replace("{enabled}", String(snapshot.totalEnabledCount))
                      .replace("{total}", String(totalModels))}
                  </strong>
                </div>
                {isFiltering ? (
                  <span className="models-filtered-count">
                    {copy.modelsShowingFiltered
                      .replace("{shown}", String(shownModelsCount))
                      .replace("{total}", String(totalModels))}
                  </span>
                ) : null}
              </div>
              <div className="models-toolbar-actions">
                {!forceExpandAll && visibleGroups.length > 1 ? (
                  <button
                    aria-expanded={allVisibleExpanded}
                    className="button-secondary models-inline-btn"
                    onClick={handleToggleAllAccordions}
                    type="button"
                  >
                    {allVisibleExpanded ? copy.modelsCollapseAll : copy.modelsExpandAll}
                  </button>
                ) : null}
                <button
                  className="button-secondary models-inline-btn"
                  disabled={saving || refreshingTarget !== null}
                  onClick={() => void handleRefresh()}
                  type="button"
                >
                  <Icon name="reload" style={{ width: 13, height: 13 }} />
                  <span>{refreshingTarget === "all" ? copy.modelsRefreshing : copy.modelsRefreshAll}</span>
                </button>
                <div className="models-more-wrap" ref={moreMenuRef}>
                  <button
                    aria-expanded={moreMenuOpen}
                    aria-haspopup="menu"
                    aria-label={copy.modelsMoreActions}
                    className="button-secondary models-more-trigger"
                    onClick={() => {
                      setMoreMenuOpen((prev) => {
                        if (prev) setConfirmResetAll(false);
                        return !prev;
                      });
                    }}
                    title={copy.modelsMoreActions}
                    type="button"
                  >
                    <Icon name="more" style={{ width: 15, height: 15 }} />
                  </button>
                  {moreMenuOpen ? (
                    <div aria-label={copy.modelsMoreActions} className="models-more-menu" role="menu">
                      <button
                        className="models-more-item"
                        disabled={saving}
                        onClick={() => void handleOpenConfig()}
                        role="menuitem"
                        type="button"
                      >
                        <Icon name="external" style={{ width: 13, height: 13 }} />
                        <span>{copy.modelsOpenJson}</span>
                      </button>
                      <button
                        className={`models-more-item${confirmResetAll ? " is-danger" : ""}`}
                        disabled={saving || refreshingTarget !== null}
                        onClick={() => void handleResetAll()}
                        role="menuitem"
                        type="button"
                      >
                        <Icon name="reload" style={{ width: 13, height: 13 }} />
                        <span>
                          {confirmResetAll ? copy.modelsConfirmResetAll : copy.modelsResetAll}
                        </span>
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="models-sticky-controls">
              <div className="models-filter-row">
                <div className="models-search-box">
                  <Icon className="models-search-icon" name="search" />
                  <input
                    aria-label={copy.modelsSearchPlaceholder}
                    className="models-search-input"
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder={copy.modelsSearchPlaceholder}
                    type="search"
                    value={searchQuery}
                  />
                  {searchQuery ? (
                    <button
                      aria-label={copy.modelsSearchClear}
                      className="models-search-clear"
                      onClick={() => setSearchQuery("")}
                      type="button"
                    >
                      <Icon name="close" style={{ width: 12, height: 12 }} />
                    </button>
                  ) : null}
                </div>

                <div
                  aria-label="Filter models by status"
                  className="models-status-pills"
                  role="group"
                >
                  {(
                    [
                      ["all", copy.modelsFilterAll],
                      ["enabled", `${copy.modelsFilterEnabled} (${snapshot.totalEnabledCount})`],
                      ["signed-in", copy.modelsFilterSignedIn],
                      [
                        "customized",
                        totalCustomizedCount > 0
                          ? `${copy.modelsFilterCustomized} (${totalCustomizedCount})`
                          : copy.modelsFilterCustomized,
                      ],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      aria-pressed={statusFilter === key}
                      className={`skills-filter-pill${statusFilter === key ? " is-active" : ""}`}
                      key={key}
                      onClick={() => setStatusFilter(key)}
                      type="button"
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div aria-label="Filter by provider" className="models-provider-pills" role="group">
                <button
                  aria-pressed={selectedProvider === "all"}
                  className={`skills-filter-pill models-provider-pill${
                    selectedProvider === "all" ? " is-active" : ""
                  }`}
                  onClick={() => setSelectedProvider("all")}
                  type="button"
                >
                  {copy.modelsProviderAll}
                </button>
                {snapshot.providers.map((group) => {
                  const signedIn = isProviderSignedIn(group.providerId);
                  const active = selectedProvider === group.providerId;
                  return (
                    <button
                      aria-pressed={active}
                      className={`skills-filter-pill models-provider-pill${
                        active ? " is-active" : ""
                      }`}
                      key={group.providerId}
                      onClick={() => handleSelectProvider(group.providerId)}
                      type="button"
                    >
                      <span
                        aria-hidden="true"
                        className={`models-provider-dot${signedIn ? " is-ok" : " is-muted"}`}
                      />
                      <span>{providerShortName(group.providerId)}</span>
                      <span className="models-pill-count">
                        {group.enabledCount}/{group.totalCount}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <p className="personalization-hint models-hotreload-hint">{copy.modelsHotReloadNote}</p>

            {visibleGroups.length === 0 ? (
              <div className="models-empty-state">
                <p>{copy.modelsEmptyFilterTitle}</p>
                <button
                  className="button-secondary"
                  onClick={handleClearFilters}
                  type="button"
                >
                  {copy.modelsEmptyFilterAction}
                </button>
              </div>
            ) : (
              visibleGroups.map(({ group, filteredModels }) => {
                const signedIn = isProviderSignedIn(group.providerId);
                const providerIsRefreshing =
                  refreshingTarget === "all" || refreshingTarget === group.providerId;
                const providerOn = group.enabledCount > 0;
                const cannotTurnOffProvider =
                  providerOn && snapshot.totalEnabledCount - group.enabledCount < 1;
                const lastResult = refreshResults[group.providerId];
                const isExpanded = forceExpandAll || !collapsedProviders[group.providerId];

                const enabledModels = filteredModels.filter((model) => model.effectiveEnabled);
                const inactiveModels = filteredModels.filter((model) => !model.effectiveEnabled);
                const shouldCollapseInactive =
                  !normalizedQuery &&
                  statusFilter === "all" &&
                  filteredModels.length > 5 &&
                  enabledModels.length > 0 &&
                  inactiveModels.length > 0;
                const showInactive = Boolean(expandedDisabledProviders[group.providerId]);
                const displayedModels = shouldCollapseInactive
                  ? showInactive
                    ? [...enabledModels, ...inactiveModels]
                    : enabledModels
                  : filteredModels;

                return (
                  <div
                    className={`models-provider-section${isExpanded ? "" : " is-collapsed"}`}
                    key={group.providerId}
                  >
                    <div className="models-provider-header">
                      <button
                        aria-expanded={isExpanded}
                        className="models-provider-toggle"
                        onClick={() => {
                          if (forceExpandAll) return;
                          setCollapsedProviders((prev) => ({
                            ...prev,
                            [group.providerId]: !prev[group.providerId],
                          }));
                        }}
                        type="button"
                      >
                        <Icon
                          className={`models-chevron${isExpanded ? " is-open" : ""}`}
                          name="chevron"
                        />
                        <div className="models-provider-meta">
                          <div className="models-provider-title">
                            <strong>{providerDisplayName(group.providerId)}</strong>
                            <span className={`models-status-badge${signedIn ? " is-ok" : " is-muted"}`}>
                              {signedIn
                                ? copy.modelsProviderSignedIn
                                : copy.modelsProviderSignedOut}
                            </span>
                            <span className="models-provider-count">
                              {group.enabledCount}/{group.totalCount}
                            </span>
                          </div>
                          <small className="models-provider-sub">
                            {group.lastRefreshedAt
                              ? copy.modelsLastSynced.replace(
                                  "{time}",
                                  formatTimeShort(group.lastRefreshedAt),
                                )
                              : copy.modelsUsingBuiltinDefaults}
                            {!signedIn && group.enabledCount > 0 ? (
                              <span className="models-signed-out-warn">
                                {" · "}
                                {copy.modelsSignedOutEnabledHint}
                              </span>
                            ) : null}
                          </small>
                        </div>
                      </button>

                      <div className="models-provider-actions">
                        <button
                          className="text-button models-inline-btn"
                          disabled={saving || refreshingTarget !== null}
                          onClick={() => void handleRefresh(group.providerId)}
                          type="button"
                        >
                          <Icon name="reload" style={{ width: 12, height: 12 }} />
                          <span>
                            {providerIsRefreshing
                              ? copy.modelsRefreshing
                              : copy.modelsRefreshProvider}
                          </span>
                        </button>

                        <button
                          aria-checked={providerOn}
                          aria-label={copy.modelsToggleProviderLabel.replace(
                            "{provider}",
                            providerDisplayName(group.providerId),
                          )}
                          className={`switch${providerOn ? " is-on" : ""}`}
                          disabled={
                            saving ||
                            refreshingTarget !== null ||
                            group.availableCount === 0 ||
                            cannotTurnOffProvider
                          }
                          onClick={() => void handleToggleProvider(group)}
                          role="switch"
                          title={
                            cannotTurnOffProvider
                              ? copy.modelsMinimumRequiredHint
                              : copy.modelsToggleProviderLabel.replace(
                                  "{provider}",
                                  providerDisplayName(group.providerId),
                                )
                          }
                          type="button"
                        >
                          <span />
                        </button>
                      </div>
                    </div>

                    {lastResult ? (
                      <div
                        className={`models-refresh-banner${
                          lastResult.status === "ok"
                            ? " is-ok"
                            : lastResult.status === "busy"
                              ? " is-warn"
                              : " is-error"
                        }`}
                      >
                        {lastResult.status === "ok"
                          ? copy.modelsRefreshSuccess
                              .replace("{count}", String(lastResult.discoveredCount))
                              .replace("{added}", String(lastResult.addedCount))
                              .replace("{unavailable}", String(lastResult.unavailableCount))
                          : lastResult.status === "busy"
                            ? copy.modelsRefreshBusy
                            : lastResult.message}
                      </div>
                    ) : group.lastError ? (
                      <div className="models-refresh-banner is-error">{group.lastError}</div>
                    ) : null}

                    {isExpanded ? (
                      <div className="models-list">
                        {displayedModels.map((model) => {
                          const isLastEnabled =
                            model.effectiveEnabled && snapshot.totalEnabledCount <= 1;
                          const sourceLabel =
                            model.source === "builtin"
                              ? copy.modelsBadgeBuiltin
                              : copy.modelsBadgeDiscovered;

                          return (
                            <div
                              className={`models-row${
                                model.effectiveEnabled ? "" : " is-disabled"
                              }${!model.available ? " is-unavailable" : ""}`}
                              key={model.slug}
                            >
                              <div className="models-row-info">
                                <div className="models-row-head">
                                  <strong>{model.displayName}</strong>
                                  <code className="models-slug-code">{model.slug}</code>
                                  {model.customized ? (
                                    <span className="skills-source-tag is-accent">
                                      {copy.modelsBadgeCustomized}
                                    </span>
                                  ) : null}
                                  {!model.available ? (
                                    <span className="skills-source-tag is-warning">
                                      {copy.modelsBadgeUnavailable}
                                    </span>
                                  ) : null}
                                </div>
                                <small className="models-row-specs">
                                  {formatContextCompact(model.contextWindow)} ctx ·{" "}
                                  {formatReasoningLabel(model.defaultReasoningLevel)} ·{" "}
                                  {model.inputModalities.includes("image")
                                    ? "Text + Image"
                                    : "Text only"}{" "}
                                  · {sourceLabel}
                                </small>
                              </div>

                              <div className="models-row-controls">
                                <button
                                  className="text-button"
                                  disabled={saving || refreshingTarget !== null}
                                  onClick={() => setEditingModel(model)}
                                  type="button"
                                >
                                  {copy.modelsEdit}
                                </button>
                                <button
                                  aria-checked={model.effectiveEnabled}
                                  aria-label={model.displayName}
                                  className={`switch${model.effectiveEnabled ? " is-on" : ""}`}
                                  disabled={
                                    saving ||
                                    refreshingTarget !== null ||
                                    !model.available ||
                                    isLastEnabled
                                  }
                                  onClick={() => void handleToggleModel(model)}
                                  role="switch"
                                  title={
                                    isLastEnabled ? copy.modelsMinimumRequiredHint : model.slug
                                  }
                                  type="button"
                                >
                                  <span />
                                </button>
                              </div>
                            </div>
                          );
                        })}

                        {shouldCollapseInactive ? (
                          <button
                            aria-expanded={showInactive}
                            className="models-show-more-btn"
                            onClick={() =>
                              setExpandedDisabledProviders((prev) => ({
                                ...prev,
                                [group.providerId]: !prev[group.providerId],
                              }))
                            }
                            type="button"
                          >
                            {showInactive
                              ? copy.modelsHideHiddenModels
                              : copy.modelsShowHiddenModels.replace(
                                  "{count}",
                                  String(inactiveModels.length),
                                )}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </>
        )}
      </div>

      <dialog
        aria-labelledby={dialogTitleId}
        className="models-edit-dialog"
        closedby="any"
        onClose={(event) => {
          event.currentTarget.returnValue = "";
          setEditingModel(null);
        }}
        ref={dialogRef}
      >
        {editingModel ? (
          <form className="models-edit-form" onSubmit={(event) => void handleSaveEdit(event)}>
            <header className="models-edit-header">
              <h2 id={dialogTitleId}>{copy.modelsEditTitle}</h2>
              <code className="models-slug-code">{editingModel.slug}</code>
            </header>

            <label className="models-field">
              <span>{copy.modelsEditDisplayName}</span>
              <input
                autoFocus
                className="models-text-input"
                maxLength={120}
                onChange={(event) => setDraftDisplayName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && event.nativeEvent.isComposing) {
                    event.preventDefault();
                  }
                }}
                required
                type="text"
                value={draftDisplayName}
              />
            </label>

            <label className="models-field">
              <span>{copy.modelsEditContextWindow}</span>
              <input
                className="models-text-input"
                max={10_000_000}
                min={4_096}
                onChange={(event) => setDraftContextWindow(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && event.nativeEvent.isComposing) {
                    event.preventDefault();
                  }
                }}
                required
                step={1}
                type="number"
                value={draftContextWindow}
              />
              <small className="models-field-hint">
                {copy.modelsEditAutoCompactHint.replace(
                  "{tokens}",
                  autoCompactPreview.toLocaleString("en-US"),
                )}
              </small>
            </label>

            <label className="models-field">
              <span>{copy.modelsEditReasoning}</span>
              <select
                className="models-select-input"
                onChange={(event) =>
                  setDraftReasoning(event.target.value as ModelReasoningEffort)
                }
                value={draftReasoning}
              >
                {editingModel.supportedReasoningLevels.map((effort) => (
                  <option key={effort} value={effort}>
                    {formatReasoningLabel(effort)}
                  </option>
                ))}
              </select>
            </label>

            <div className="models-field-switch">
              <span>{copy.modelsEditSupportsImage}</span>
              <button
                aria-checked={draftSupportsImage}
                aria-label={copy.modelsEditSupportsImage}
                className={`switch${draftSupportsImage ? " is-on" : ""}`}
                onClick={() => setDraftSupportsImage((prev) => !prev)}
                role="switch"
                type="button"
              >
                <span />
              </button>
            </div>

            <footer className="models-edit-footer">
              <button
                className="text-button"
                disabled={saving}
                onClick={() => void handleResetOne()}
                type="button"
              >
                {copy.modelsEditResetOne}
              </button>
              <div className="models-edit-footer-right">
                <button
                  className="button-secondary"
                  disabled={saving}
                  onClick={() => setEditingModel(null)}
                  type="button"
                >
                  {copy.modelsEditCancel}
                </button>
                <button className="button-primary" disabled={saving} type="submit">
                  {copy.modelsEditSave}
                </button>
              </div>
            </footer>
          </form>
        ) : null}
      </dialog>
    </section>
  );
}
