import type { AssistantStateSnapshot } from "../../types";

function formatUptime(sec: number): string {
  if (!sec || sec <= 0) return "0s";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function OverviewTab({
  state,
  busy,
  onRefresh,
  onRefreshGateway,
  onOpenWorkspace,
}: {
  state: AssistantStateSnapshot;
  busy: boolean;
  onRefresh: () => void;
  onRefreshGateway: () => void;
  onOpenWorkspace: () => void;
}) {
  const tgConnected = state.telegram.state === "listening";
  const codexRunning = state.codex.running;
  const gatewayOnline = state.gateway.online;
  const botUsername = state.telegram.botUsername || state.settings.telegram.botUsername;
  const configured = state.settings.telegram.hasBotToken && Boolean(state.settings.telegram.allowedChatId);

  return (
    <div className="assistant-tab-stack">
      <div className="assistant-cards-grid">
        <div className="assistant-card">
          <div className="assistant-card-head">
            <h3>Telegram Bot</h3>
            <span className={`assistant-pill ${tgConnected ? "is-ok" : configured ? "is-warn" : "is-muted"}`}>
              {tgConnected ? "Listening" : state.telegram.state || "Stopped"}
            </span>
          </div>
          <p className="assistant-card-meta">
            Bot: <strong>{botUsername ? `@${botUsername}` : "Not paired"}</strong>
          </p>
          <p className="assistant-card-meta">
            Chat ID: <code>{state.settings.telegram.allowedChatId || "—"}</code> · Offset:{" "}
            <code>{state.telegram.offset}</code>
          </p>
          {state.telegram.lastError ? (
            <p className="assistant-card-error">{state.telegram.lastError}</p>
          ) : null}
        </div>

        <div className="assistant-card">
          <div className="assistant-card-head">
            <h3>Codex App-Server</h3>
            <span className={`assistant-pill ${codexRunning ? "is-ok" : state.codexBinary.found ? "is-muted" : "is-error"}`}>
              {codexRunning ? "Active" : state.codexBinary.found ? "Idle" : "CLI Missing"}
            </span>
          </div>
          <p className="assistant-card-meta">
            Model: <code>{state.effectiveModel}</code> ({state.settings.gateway.reasoningEffort})
          </p>
          <p className="assistant-card-meta">
            CLI: <code>{state.codexBinary.path || "Not detected"}</code>
            {state.codexBinary.version ? ` (${state.codexBinary.version})` : ""}
          </p>
          {state.codex.lastError ? <p className="assistant-card-error">{state.codex.lastError}</p> : null}
        </div>

        <div className="assistant-card">
          <div className="assistant-card-head">
            <h3>Codex Hub Gateway</h3>
            <span className={`assistant-pill ${gatewayOnline ? "is-ok" : "is-warn"}`}>
              {gatewayOnline ? "Online" : state.status === "running" ? "Offline" : "Standby"}
            </span>
          </div>
          <p className="assistant-card-meta">
            URL: <code>{state.settings.gateway.baseUrl}</code>
          </p>
          <p className="assistant-card-meta">
            Version: <code>{state.gateway.version || "—"}</code> · Models loaded:{" "}
            <strong>{state.models.length}</strong>
          </p>
          {state.gateway.error && state.status === "running" ? (
            <p className="assistant-card-error">{state.gateway.error}</p>
          ) : null}
        </div>

        <div className="assistant-card">
          <div className="assistant-card-head">
            <h3>Daemon &amp; Activity</h3>
            <span className={`assistant-pill ${state.status === "running" ? "is-ok" : state.status === "error" ? "is-error" : "is-muted"}`}>
              {state.status}
            </span>
          </div>
          <p className="assistant-card-meta">
            PID: <code>{state.pid ?? "—"}</code> · Uptime: <strong>{formatUptime(state.daemon.uptimeSec)}</strong>
          </p>
          <p className="assistant-card-meta">
            Active turns: <strong>{state.activeTurns.length}</strong> · Pending approvals:{" "}
            <strong>{state.pendingApprovals}</strong>
          </p>
          {state.lastError ? <p className="assistant-card-error">{state.lastError}</p> : null}
        </div>
      </div>

      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>Isolated Storage &amp; Quick Actions</h3>
          <div className="assistant-row-actions">
            <button className="button secondary" disabled={busy} onClick={onRefresh} type="button">
              Refresh Status
            </button>
            <button
              className="button secondary"
              disabled={busy || state.status !== "running"}
              onClick={onRefreshGateway}
              type="button"
            >
              Poll Gateway Now
            </button>
            <button className="button secondary" disabled={busy} onClick={onOpenWorkspace} type="button">
              Open Workspace Folder
            </button>
          </div>
        </div>
        <div className="assistant-kv-list">
          <div>
            <span>Data directory</span>
            <code>{state.paths.dataDir}</code>
          </div>
          <div>
            <span>CODEX_HOME (isolated)</span>
            <code>{state.paths.codexHomeDir}</code>
          </div>
          <div>
            <span>Workspace</span>
            <code>{state.paths.workspaceDir}</code>
          </div>
        </div>
      </div>

      {(state.gateway.profileIssues.length > 0 || state.gateway.limitWarnings.length > 0) ? (
        <div className="assistant-card">
          <h3>Gateway Alerts</h3>
          <ul className="assistant-alert-list">
            {state.gateway.profileIssues.map((issue) => (
              <li key={`${issue.providerId}:${issue.profileId}`}>
                <strong>{issue.providerId}</strong> ({issue.profileName}): <code>{issue.status}</code>
              </li>
            ))}
            {state.gateway.limitWarnings.map((warn) => (
              <li key={`${warn.providerId}:${warn.profileName}`}>
                <strong>{warn.providerId}</strong> ({warn.profileName}): {warn.usedPercent}% used
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
