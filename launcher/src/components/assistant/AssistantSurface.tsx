import { useCallback, useEffect, useState } from "react";
import type { Copy } from "../../i18n";
import type { AssistantSettingsPatch, AssistantStateSnapshot, LauncherApi } from "../../types";
import { ActivityAuditTab } from "./ActivityAuditTab";
import { ExtensionsMemoryTab } from "./ExtensionsMemoryTab";
import { OverviewTab } from "./OverviewTab";
import { SecurityTab } from "./SecurityTab";
import { TelegramGatewayTab } from "./TelegramGatewayTab";

type AssistantSubTab = "overview" | "telegram" | "security" | "extensions" | "audit";

export function AssistantSurface({
  api,
  copy,
  setError,
}: {
  api: LauncherApi;
  copy: Copy;
  setError: (error: string | null) => void;
}) {
  const [state, setState] = useState<AssistantStateSnapshot | null>(null);
  const [subTab, setSubTab] = useState<AssistantSubTab>("overview");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const refreshState = useCallback(async () => {
    try {
      const next = await api.getAssistantState();
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, setError]);

  useEffect(() => {
    void refreshState();
    const unsub = api.onAssistantStateChanged((next) => {
      setState(next);
      setLoading(false);
    });
    return () => unsub();
  }, [api, refreshState]);

  const runAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await refreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = async (patch: AssistantSettingsPatch) => {
    await runAction(() => api.saveAssistantSettings(patch));
  };

  const statusTone =
    state?.status === "running"
      ? "is-ok"
      : state?.status === "error"
        ? "is-error"
        : state?.status === "starting" || state?.status === "stopping"
          ? "is-warn"
          : "is-muted";

  const statusLabel =
    state?.status === "running"
      ? copy.assistantStatusRunning
      : state?.status === "starting"
        ? copy.assistantStatusStarting
        : state?.status === "stopping"
          ? copy.assistantStatusStopping
          : state?.status === "error"
            ? copy.assistantStatusError
            : copy.assistantStatusStopped;

  return (
    <section className="content-surface">
      <div className="content-scroll is-medium">
        <header className="surface-header assistant-header">
          <div className="assistant-title-row">
            <h1>
              {copy.assistantTitle} <span className="assistant-beta-badge">{copy.assistantBetaBadge}</span>
            </h1>
            {state ? (
              <div className="assistant-row-actions">
                <span className={`assistant-pill ${statusTone}`}>{statusLabel}</span>
                <span className={`assistant-pill ${state.codexBinary.found ? "is-ok" : "is-error"}`}>
                  {state.codexBinary.found ? copy.assistantCodexCliReady : copy.assistantCodexCliMissing}
                </span>
              </div>
            ) : null}
          </div>
          <p>{copy.assistantSubtitle}</p>
        </header>

        <div className="assistant-banner">{copy.assistantIsolationNotice}</div>

        {loading || !state ? (
          <div className="surface-empty">
            <span className="tab-spinner" />
            <span>Loading assistant status…</span>
          </div>
        ) : (
          <>
            <div className="assistant-control-bar">
              <div className="assistant-row-actions">
                {state.status === "running" || state.status === "starting" ? (
                  <>
                    <button
                      className="button secondary"
                      disabled={busy}
                      onClick={() => void runAction(() => api.stopAssistant())}
                      type="button"
                    >
                      {copy.assistantStop}
                    </button>
                    <button
                      className="button secondary"
                      disabled={busy}
                      onClick={() => void runAction(() => api.restartAssistant())}
                      type="button"
                    >
                      {copy.assistantRestart}
                    </button>
                  </>
                ) : (
                  <button
                    className="button primary"
                    disabled={busy || !state.codexBinary.found}
                    onClick={() => void runAction(() => api.startAssistant())}
                    type="button"
                  >
                    {copy.assistantStart}
                  </button>
                )}
              </div>

              <label className="assistant-autostart-toggle">
                <span>{copy.assistantAutoStart}</span>
                <button
                  aria-checked={state.settings.launcher.autoStart}
                  className={`switch${state.settings.launcher.autoStart ? " is-on" : ""}`}
                  disabled={busy || state.isDevProfile}
                  onClick={() =>
                    void handleSaveSettings({
                      launcher: { autoStart: !state.settings.launcher.autoStart },
                    })
                  }
                  role="switch"
                  title={
                    state.isDevProfile
                      ? "Disabled in DEV profile to prevent Telegram 409 conflicts"
                      : undefined
                  }
                  type="button"
                >
                  <span />
                </button>
              </label>
            </div>

            <div className="assistant-subtabs" role="tablist">
              {(
                [
                  ["overview", copy.assistantTabOverview],
                  ["telegram", copy.assistantTabTelegram],
                  ["security", copy.assistantTabSecurity],
                  ["extensions", copy.assistantTabExtensions],
                  ["audit", copy.assistantTabAudit],
                ] as Array<[AssistantSubTab, string]>
              ).map(([tabId, label]) => (
                <button
                  aria-selected={subTab === tabId}
                  className={`skills-filter-pill${subTab === tabId ? " is-active" : ""}`}
                  key={tabId}
                  onClick={() => setSubTab(tabId)}
                  role="tab"
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>

            {subTab === "overview" ? (
              <OverviewTab
                busy={busy}
                onOpenWorkspace={() => void api.openAssistantPath(state.paths.workspaceDir)}
                onRefresh={() => void refreshState()}
                onRefreshGateway={() => void runAction(() => api.refreshAssistantGateway())}
                state={state}
              />
            ) : null}

            {subTab === "telegram" ? (
              <TelegramGatewayTab
                api={api}
                busy={busy}
                onPaired={refreshState}
                onSave={handleSaveSettings}
                setError={setError}
                state={state}
              />
            ) : null}

            {subTab === "security" ? (
              <SecurityTab api={api} busy={busy} onSave={handleSaveSettings} state={state} />
            ) : null}

            {subTab === "extensions" ? (
              <ExtensionsMemoryTab
                api={api}
                busy={busy}
                onSaveSettings={handleSaveSettings}
                setError={setError}
                state={state}
              />
            ) : null}

            {subTab === "audit" ? <ActivityAuditTab api={api} setError={setError} /> : null}
          </>
        )}
      </div>
    </section>
  );
}
