import { useCallback, useEffect, useMemo, useState } from "react";
import type { Copy } from "../i18n";
import { Icon } from "../icons";
import type {
  LauncherApi,
  McpServerDraft,
  McpServerEntry,
  McpServerOrigin,
  McpServersPayload,
  McpTransport,
} from "../types";

interface KeyValueDraftRow {
  rowId: string;
  key: string;
  value: string;
}

interface ServerFormState {
  mode: "add" | "edit";
  id: string;
  transport: McpTransport;
  enabled: boolean;
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  bearerTokenEnvVar: string;
  startupTimeoutSec: string;
  toolTimeoutSec: string;
  envRows: KeyValueDraftRow[];
  headerRows: KeyValueDraftRow[];
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

let nextKvRowSeq = 1;
function makeKvRows(record: Record<string, string> | undefined): KeyValueDraftRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({
    rowId: `kv_${nextKvRowSeq++}`,
    key,
    value,
  }));
}

function rowsToRecord(rows: KeyValueDraftRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (!k) continue;
    out[k] = row.value;
  }
  return out;
}

function createEmptyForm(): ServerFormState {
  return {
    mode: "add",
    id: "",
    transport: "stdio",
    enabled: true,
    command: "",
    argsText: "",
    cwd: "",
    url: "",
    bearerTokenEnvVar: "",
    startupTimeoutSec: "",
    toolTimeoutSec: "",
    envRows: [],
    headerRows: [],
  };
}

function createEditForm(server: McpServerEntry): ServerFormState {
  return {
    mode: "edit",
    id: server.id,
    transport: server.transport,
    enabled: server.enabled,
    command: server.command,
    argsText: server.args.join("\n"),
    cwd: server.cwd,
    url: server.url,
    bearerTokenEnvVar: server.bearerTokenEnvVar,
    startupTimeoutSec: server.startupTimeoutSec !== null ? String(server.startupTimeoutSec) : "",
    toolTimeoutSec: server.toolTimeoutSec !== null ? String(server.toolTimeoutSec) : "",
    envRows: makeKvRows(server.env),
    headerRows: makeKvRows(server.httpHeaders),
  };
}

function originLabel(origin: McpServerOrigin, copy: Copy): string {
  switch (origin) {
    case "managed":
      return copy.mcpOriginManaged;
    case "system":
      return copy.mcpOriginSystem;
    default:
      return copy.mcpOriginUser;
  }
}

function serverSummary(server: McpServerEntry): string {
  if (server.transport === "http") {
    return server.url || "(no URL)";
  }
  return [server.command, ...server.args].filter(Boolean).join(" ") || "(no command)";
}

export function McpServersSurface({
  api,
  copy,
  setError,
}: {
  api: LauncherApi;
  copy: Copy;
  setError: (error: string | null) => void;
}) {
  const [payload, setPayload] = useState<McpServersPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedToolsId, setExpandedToolsId] = useState<string | null>(null);
  const [toolSearch, setToolSearch] = useState("");
  const [form, setForm] = useState<ServerFormState | null>(null);
  const [savingForm, setSavingForm] = useState(false);

  const loadServers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.getMcpServers();
      setPayload(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, [api, setError]);

  useEffect(() => {
    void loadServers();
    const unsubscribe = api.onMcpChanged?.((next) => {
      setPayload(next);
    });
    return () => {
      unsubscribe?.();
    };
  }, [api, loadServers]);

  const servers = payload?.servers ?? [];
  const externalSources = payload?.externalSources ?? [];
  const shortNameFallback = payload?.settings?.shortNameFallback !== false;

  const handleToggleShortNameFallback = async () => {
    if (!payload) return;
    setError(null);
    setBusyId("__bridge_policy__");
    try {
      const next = await api.saveMcpBridgePolicy({
        shortNameFallback: !shortNameFallback,
      });
      setPayload(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleServer = async (server: McpServerEntry) => {
    setError(null);
    setBusyId(server.id);
    try {
      const next = await api.toggleMcpServer(server.id, !server.enabled);
      setPayload(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteServer = async (serverId: string) => {
    if (confirmDeleteId !== serverId) {
      setConfirmDeleteId(serverId);
      return;
    }
    setConfirmDeleteId(null);
    setError(null);
    setBusyId(serverId);
    try {
      const next = await api.deleteMcpServer(serverId);
      setPayload(next);
      if (expandedToolsId === serverId) setExpandedToolsId(null);
      if (form?.mode === "edit" && form.id === serverId) setForm(null);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleImportExternal = async (sourceId: string, serverNames?: string[]) => {
    setError(null);
    setBusyId(`import:${sourceId}`);
    try {
      const outcome = await api.importExternalMcpServers(sourceId, serverNames);
      setPayload(outcome.snapshot);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleTestServer = async (serverId: string) => {
    setError(null);
    setTestingId(serverId);
    try {
      const outcome = await api.testMcpServer(serverId);
      setPayload(outcome.snapshot);
      if (outcome.result.ok) {
        setExpandedToolsId(serverId);
        setToolSearch("");
      }
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setTestingId(null);
    }
  };

  const handleSetToolTier = async (
    server: McpServerEntry,
    toolName: string,
    mode: "default" | "pin" | "hide",
  ) => {
    setError(null);
    setBusyId(`policy:${server.id}`);
    const lower = toolName.toLowerCase();
    const nextPinned = server.policy.pinnedTools.filter((t) => t.toLowerCase() !== lower);
    const nextHidden = server.policy.hiddenTools.filter((t) => t.toLowerCase() !== lower);

    if (mode === "pin") nextPinned.push(toolName);
    if (mode === "hide") nextHidden.push(toolName);

    try {
      const next = await api.saveMcpBridgePolicy({
        serverId: server.id,
        pinnedTools: nextPinned,
        hiddenTools: nextHidden,
      });
      setPayload(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveForm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form) return;
    setError(null);
    setSavingForm(true);

    const startupTimeout = Number(form.startupTimeoutSec.trim());
    const toolTimeout = Number(form.toolTimeoutSec.trim());

    const draft: McpServerDraft = {
      id: form.id.trim(),
      transport: form.transport,
      enabled: form.enabled,
      ...(form.transport === "stdio"
        ? {
            command: form.command.trim(),
            args: form.argsText
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean),
            cwd: form.cwd.trim(),
          }
        : {
            url: form.url.trim(),
            bearerTokenEnvVar: form.bearerTokenEnvVar.trim(),
            httpHeaders: rowsToRecord(form.headerRows),
          }),
      env: rowsToRecord(form.envRows),
      startupTimeoutSec:
        form.startupTimeoutSec.trim() && Number.isFinite(startupTimeout) && startupTimeout > 0
          ? startupTimeout
          : null,
      toolTimeoutSec:
        form.toolTimeoutSec.trim() && Number.isFinite(toolTimeout) && toolTimeout > 0
          ? toolTimeout
          : null,
      preserveMaskedEnv: true,
    };

    try {
      const next = await api.saveMcpServer(draft);
      setPayload(next);
      setForm(null);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSavingForm(false);
    }
  };

  const handleOpenConfig = async () => {
    setError(null);
    try {
      await api.openMcpConfig();
    } catch (cause) {
      setError(messageOf(cause));
    }
  };

  const updateKvRow = (
    field: "envRows" | "headerRows",
    rowId: string,
    keyOrValue: "key" | "value",
    nextText: string,
  ) => {
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [field]: prev[field].map((row) =>
          row.rowId === rowId ? { ...row, [keyOrValue]: nextText } : row,
        ),
      };
    });
  };

  const removeKvRow = (field: "envRows" | "headerRows", rowId: string) => {
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [field]: prev[field].filter((row) => row.rowId !== rowId),
      };
    });
  };

  const addKvRow = (field: "envRows" | "headerRows") => {
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [field]: [...prev[field], { rowId: `kv_${nextKvRowSeq++}`, key: "", value: "" }],
      };
    });
  };

  const expandedServer = useMemo(
    () => servers.find((s) => s.id === expandedToolsId) ?? null,
    [expandedToolsId, servers],
  );

  const filteredTools = useMemo(() => {
    if (!expandedServer) return [];
    const q = toolSearch.trim().toLowerCase();
    if (!q) return expandedServer.cachedTools;
    return expandedServer.cachedTools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q),
    );
  }, [expandedServer, toolSearch]);

  return (
    <section className="content-surface">
      <div className="content-scroll is-narrow">
        <header className="surface-header">
          <div className="mcp-header-row">
            <div>
              <h1>{copy.mcpServersTitle}</h1>
              <p>{copy.mcpServersSubtitle}</p>
            </div>
            <div className="mcp-header-actions">
              <button
                className="secondary-button"
                disabled={loading}
                onClick={() => void handleOpenConfig()}
                type="button"
              >
                <Icon
                  name="external"
                  style={{ width: 13, height: 13, marginRight: 5, verticalAlign: "-2px" }}
                />
                {copy.mcpOpenConfig}
              </button>
              <button
                className="primary-button"
                disabled={loading}
                onClick={() => {
                  setConfirmDeleteId(null);
                  setForm(createEmptyForm());
                }}
                type="button"
              >
                <Icon
                  name="plus"
                  style={{ width: 13, height: 13, marginRight: 5, verticalAlign: "-2px" }}
                />
                {copy.mcpAddServer}
              </button>
            </div>
          </div>
          <p className="mcp-notice-banner">{copy.mcpServersSyncNote}</p>
        </header>

        {loading ? (
          <div className="surface-empty">
            <span className="tab-spinner" />
            <span>{copy.loading}</span>
          </div>
        ) : (
          <>
            {form ? (
              <form className="mcp-form-card" onSubmit={(e) => void handleSaveForm(e)}>
                <div className="mcp-form-head">
                  <strong>
                    {form.mode === "add"
                      ? copy.mcpFormAddTitle
                      : copy.mcpFormEditTitle.replace("{id}", form.id)}
                  </strong>
                  <button
                    className="text-button"
                    disabled={savingForm}
                    onClick={() => setForm(null)}
                    type="button"
                  >
                    {copy.mcpCancelAction}
                  </button>
                </div>

                <div className="mcp-form-grid">
                  <label className="mcp-field">
                    <span>{copy.mcpFieldId}</span>
                    <input
                      className="skills-dir-input"
                      disabled={form.mode === "edit" || savingForm}
                      onChange={(e) => setForm({ ...form, id: e.target.value })}
                      placeholder="daily-podcast-studio"
                      required
                      type="text"
                      value={form.id}
                    />
                    <small>{copy.mcpFieldIdHint}</small>
                  </label>

                  <label className="mcp-field">
                    <span>{copy.mcpFieldTransport}</span>
                    <div className="mcp-segment">
                      {(["stdio", "http"] as const).map((t) => (
                        <button
                          className={`skills-filter-pill${form.transport === t ? " is-active" : ""}`}
                          disabled={savingForm}
                          key={t}
                          onClick={() => setForm({ ...form, transport: t })}
                          type="button"
                        >
                          {t}
                        </button>
                      ))}
                    </div>
                  </label>
                </div>

                {form.transport === "stdio" ? (
                  <>
                    <label className="mcp-field">
                      <span>{copy.mcpFieldCommand}</span>
                      <input
                        className="skills-dir-input"
                        disabled={savingForm}
                        onChange={(e) => setForm({ ...form, command: e.target.value })}
                        placeholder="node"
                        required
                        type="text"
                        value={form.command}
                      />
                    </label>
                    <label className="mcp-field">
                      <span>{copy.mcpFieldArgs}</span>
                      <textarea
                        className="mcp-textarea"
                        disabled={savingForm}
                        onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                        placeholder="/path/to/mcp-server.cjs"
                        rows={3}
                        value={form.argsText}
                      />
                    </label>
                    <label className="mcp-field">
                      <span>{copy.mcpFieldCwd}</span>
                      <input
                        className="skills-dir-input"
                        disabled={savingForm}
                        onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                        placeholder="/path/to/workspace"
                        type="text"
                        value={form.cwd}
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <label className="mcp-field">
                      <span>{copy.mcpFieldUrl}</span>
                      <input
                        className="skills-dir-input"
                        disabled={savingForm}
                        onChange={(e) => setForm({ ...form, url: e.target.value })}
                        placeholder="https://example.com/mcp"
                        required
                        type="url"
                        value={form.url}
                      />
                    </label>
                    <label className="mcp-field">
                      <span>{copy.mcpFieldBearerEnv}</span>
                      <input
                        className="skills-dir-input"
                        disabled={savingForm}
                        onChange={(e) => setForm({ ...form, bearerTokenEnvVar: e.target.value })}
                        placeholder="MCP_BEARER_TOKEN"
                        type="text"
                        value={form.bearerTokenEnvVar}
                      />
                    </label>
                  </>
                )}

                <div className="mcp-form-grid">
                  <label className="mcp-field">
                    <span>{copy.mcpFieldStartupTimeout}</span>
                    <input
                      className="skills-dir-input"
                      disabled={savingForm}
                      min={1}
                      onChange={(e) => setForm({ ...form, startupTimeoutSec: e.target.value })}
                      placeholder="15"
                      type="number"
                      value={form.startupTimeoutSec}
                    />
                  </label>
                  <label className="mcp-field">
                    <span>{copy.mcpFieldToolTimeout}</span>
                    <input
                      className="skills-dir-input"
                      disabled={savingForm}
                      min={1}
                      onChange={(e) => setForm({ ...form, toolTimeoutSec: e.target.value })}
                      placeholder="60"
                      type="number"
                      value={form.toolTimeoutSec}
                    />
                  </label>
                </div>

                <div className="mcp-kv-section">
                  <div className="mcp-kv-head">
                    <span>{copy.mcpFieldEnv}</span>
                    <button
                      className="text-button"
                      disabled={savingForm}
                      onClick={() => addKvRow("envRows")}
                      type="button"
                    >
                      <Icon name="plus" style={{ width: 12, height: 12, marginRight: 4 }} />
                      {copy.mcpAddRow}
                    </button>
                  </div>
                  {form.envRows.map((row) => (
                    <div className="mcp-kv-row" key={row.rowId}>
                      <input
                        className="skills-dir-input"
                        disabled={savingForm}
                        onChange={(e) => updateKvRow("envRows", row.rowId, "key", e.target.value)}
                        placeholder="KEY"
                        type="text"
                        value={row.key}
                      />
                      <input
                        className="skills-dir-input"
                        disabled={savingForm}
                        onChange={(e) => updateKvRow("envRows", row.rowId, "value", e.target.value)}
                        placeholder="value"
                        type="text"
                        value={row.value}
                      />
                      <button
                        aria-label={copy.mcpDeleteAction}
                        className="skills-icon-btn"
                        disabled={savingForm}
                        onClick={() => removeKvRow("envRows", row.rowId)}
                        type="button"
                      >
                        <Icon name="trash" style={{ width: 13, height: 13 }} />
                      </button>
                    </div>
                  ))}
                  {form.mode === "edit" && form.envRows.length > 0 ? (
                    <small className="personalization-hint">{copy.mcpEnvMaskHint}</small>
                  ) : null}
                </div>

                {form.transport === "http" ? (
                  <div className="mcp-kv-section">
                    <div className="mcp-kv-head">
                      <span>{copy.mcpFieldHeaders}</span>
                      <button
                        className="text-button"
                        disabled={savingForm}
                        onClick={() => addKvRow("headerRows")}
                        type="button"
                      >
                        <Icon name="plus" style={{ width: 12, height: 12, marginRight: 4 }} />
                        {copy.mcpAddRow}
                      </button>
                    </div>
                    {form.headerRows.map((row) => (
                      <div className="mcp-kv-row" key={row.rowId}>
                        <input
                          className="skills-dir-input"
                          disabled={savingForm}
                          onChange={(e) => updateKvRow("headerRows", row.rowId, "key", e.target.value)}
                          placeholder="Header-Name"
                          type="text"
                          value={row.key}
                        />
                        <input
                          className="skills-dir-input"
                          disabled={savingForm}
                          onChange={(e) => updateKvRow("headerRows", row.rowId, "value", e.target.value)}
                          placeholder="value"
                          type="text"
                          value={row.value}
                        />
                        <button
                          aria-label={copy.mcpDeleteAction}
                          className="skills-icon-btn"
                          disabled={savingForm}
                          onClick={() => removeKvRow("headerRows", row.rowId)}
                          type="button"
                        >
                          <Icon name="trash" style={{ width: 13, height: 13 }} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="mcp-form-footer">
                  <button
                    className="secondary-button"
                    disabled={savingForm}
                    onClick={() => setForm(null)}
                    type="button"
                  >
                    {copy.mcpCancelAction}
                  </button>
                  <button className="primary-button" disabled={savingForm} type="submit">
                    {savingForm ? copy.mcpSavingAction : copy.mcpSaveAction}
                  </button>
                </div>
              </form>
            ) : null}

            <div className="section-heading">
              <span>{copy.mcpSectionBridge}</span>
            </div>
            <div className="settings-list">
              <div className="setting-row">
                <div>
                  <strong>{copy.mcpShortNameFallback}</strong>
                  <p>{copy.mcpShortNameFallbackBody}</p>
                </div>
                <button
                  aria-checked={shortNameFallback}
                  className={`switch${shortNameFallback ? " is-on" : ""}`}
                  disabled={busyId === "__bridge_policy__"}
                  onClick={() => void handleToggleShortNameFallback()}
                  role="switch"
                  type="button"
                >
                  <span />
                </button>
              </div>
            </div>

            {externalSources.length > 0 ? (
              <>
                <div className="section-heading is-spaced">
                  <span>{copy.mcpSectionDetected}</span>
                </div>
                <p className="personalization-hint">{copy.mcpDetectedHint}</p>
                <div className="mcp-external-list">
                  {externalSources.map((source) => {
                    const missingIds = source.servers
                      .filter((s) => !s.alreadyConfigured)
                      .map((s) => s.id);
                    const importing = busyId === `import:${source.sourceId}`;

                    return (
                      <div className="mcp-external-card" key={source.sourceId}>
                        <div className="mcp-external-head">
                          <div>
                            <strong>{source.label}</strong>
                            <small className="skills-item-path">{source.resolvedPath}</small>
                          </div>
                          {missingIds.length > 0 ? (
                            <button
                              className="secondary-button"
                              disabled={importing}
                              onClick={() => void handleImportExternal(source.sourceId, missingIds)}
                              type="button"
                            >
                              {copy.mcpImportAllAction} ({missingIds.length})
                            </button>
                          ) : null}
                        </div>

                        <div className="mcp-external-chips">
                          {source.servers.map((candidate) => (
                            <div
                              className={`mcp-external-item${candidate.alreadyConfigured ? " is-configured" : ""}`}
                              key={candidate.id}
                              title={candidate.summary}
                            >
                              <div className="mcp-external-item-info">
                                <strong>{candidate.id}</strong>
                                <small>{candidate.summary}</small>
                              </div>
                              {candidate.alreadyConfigured ? (
                                <span className="mcp-badge is-success">{copy.mcpAlreadyConfigured}</span>
                              ) : (
                                <button
                                  className="text-button"
                                  disabled={importing}
                                  onClick={() => void handleImportExternal(source.sourceId, [candidate.id])}
                                  type="button"
                                >
                                  {copy.mcpImportAction}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            ) : null}

            <div className="section-heading is-spaced">
              <span>
                {copy.mcpSectionConfigured} ({servers.length})
              </span>
              <button
                className="text-button"
                disabled={loading || Boolean(busyId)}
                onClick={() => void loadServers()}
                type="button"
              >
                <Icon
                  name="reload"
                  style={{ width: 13, height: 13, marginRight: 4, verticalAlign: "-2px" }}
                />
                {copy.mcpRefresh}
              </button>
            </div>

            {servers.length === 0 ? (
              <div className="personalization-empty">{copy.mcpEmptyServers}</div>
            ) : (
              <div className="mcp-servers-list">
                {servers.map((server) => {
                  const isBusy = busyId === server.id;
                  const isTesting = testingId === server.id;
                  const isToolsOpen = expandedToolsId === server.id;
                  const pinnedCount = server.policy.pinnedTools.length;
                  const hiddenCount = server.policy.hiddenTools.length;
                  const toolCount = server.cachedTools.length;

                  return (
                    <div
                      className={`mcp-server-card${server.enabled ? "" : " is-disabled"}`}
                      key={server.id}
                    >
                      <div className="mcp-server-main">
                        <button
                          aria-checked={server.enabled}
                          className={`switch${server.enabled ? " is-on" : ""}`}
                          disabled={!server.toggleable || isBusy}
                          onClick={() => void handleToggleServer(server)}
                          role="switch"
                          type="button"
                        >
                          <span />
                        </button>

                        <div className="mcp-server-meta">
                          <div className="mcp-server-title-row">
                            <strong>{server.id}</strong>
                            <span className="mcp-badge">{server.transport}</span>
                            <span
                              className={`mcp-badge${
                                server.origin === "managed"
                                  ? " is-accent"
                                  : server.origin === "system"
                                    ? " is-muted"
                                    : ""
                              }`}
                            >
                              {originLabel(server.origin, copy)}
                            </span>
                            {pinnedCount > 0 || hiddenCount > 0 ? (
                              <span className="mcp-badge is-accent">
                                {pinnedCount} pinned / {hiddenCount} hidden
                              </span>
                            ) : null}
                          </div>

                          <small className="mcp-server-summary">{serverSummary(server)}</small>

                          <small
                            className={`mcp-server-status${
                              server.lastError
                                ? " is-error"
                                : server.lastInspectedAt
                                  ? " is-ok"
                                  : ""
                            }`}
                          >
                            {server.lastError
                              ? copy.mcpStatusError.replace("{error}", server.lastError)
                              : server.lastInspectedAt
                                ? copy.mcpStatusConnected
                                    .replace("{count}", String(toolCount))
                                    .replace("{ms}", String(server.lastLatencyMs ?? 0))
                                : copy.mcpStatusUntested}
                          </small>
                        </div>

                        <div className="mcp-server-actions">
                          <button
                            className="secondary-button"
                            disabled={isTesting || isBusy}
                            onClick={() => void handleTestServer(server.id)}
                            type="button"
                          >
                            {isTesting ? copy.mcpTestingAction : copy.mcpTestAction}
                          </button>

                          <button
                            className={`secondary-button${isToolsOpen ? " is-active" : ""}`}
                            disabled={isBusy}
                            onClick={() => {
                              setToolSearch("");
                              setExpandedToolsId(isToolsOpen ? null : server.id);
                            }}
                            type="button"
                          >
                            {copy.mcpToolsAction}
                            {toolCount > 0 ? ` (${toolCount})` : ""}
                          </button>

                          {server.editable ? (
                            <button
                              aria-label={copy.mcpEditAction}
                              className="skills-icon-btn"
                              disabled={isBusy}
                              onClick={() => {
                                setConfirmDeleteId(null);
                                setForm(createEditForm(server));
                              }}
                              title={copy.mcpEditAction}
                              type="button"
                            >
                              <Icon name="pencil" style={{ width: 14, height: 14 }} />
                            </button>
                          ) : null}

                          {server.deletable ? (
                            <button
                              aria-label={
                                confirmDeleteId === server.id
                                  ? copy.mcpConfirmDelete
                                  : copy.mcpDeleteAction
                              }
                              className={`skills-icon-btn${
                                confirmDeleteId === server.id ? " is-danger" : ""
                              }`}
                              disabled={isBusy}
                              onClick={() => void handleDeleteServer(server.id)}
                              title={
                                confirmDeleteId === server.id
                                  ? copy.mcpConfirmDelete
                                  : copy.mcpDeleteAction
                              }
                              type="button"
                            >
                              <Icon
                                name={confirmDeleteId === server.id ? "check" : "trash"}
                                style={{ width: 14, height: 14 }}
                              />
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {isToolsOpen ? (
                        <div className="mcp-tools-panel">
                          <div className="mcp-tools-panel-head">
                            <p className="personalization-hint">{copy.mcpToolsPanelHint}</p>
                            <small className="mcp-tools-summary">
                              {copy.mcpToolsCountSummary
                                .replace("{pinned}", String(pinnedCount))
                                .replace("{hidden}", String(hiddenCount))
                                .replace("{total}", String(toolCount))}
                            </small>
                          </div>

                          {toolCount === 0 ? (
                            <div className="personalization-empty">{copy.mcpToolsEmpty}</div>
                          ) : (
                            <>
                              <input
                                className="skills-dir-input"
                                onChange={(e) => setToolSearch(e.target.value)}
                                placeholder={copy.mcpToolsSearchPlaceholder}
                                type="search"
                                value={toolSearch}
                              />

                              <div className="mcp-tools-list">
                                {filteredTools.map((tool) => {
                                  const lower = tool.name.toLowerCase();
                                  const isPinned = server.policy.pinnedTools.some(
                                    (t) => t.toLowerCase() === lower,
                                  );
                                  const isHidden = server.policy.hiddenTools.some(
                                    (t) => t.toLowerCase() === lower,
                                  );
                                  const currentMode: "default" | "pin" | "hide" = isPinned
                                    ? "pin"
                                    : isHidden
                                      ? "hide"
                                      : "default";

                                  return (
                                    <div
                                      className={`mcp-tool-row${isHidden ? " is-hidden" : ""}`}
                                      key={tool.name}
                                    >
                                      <div className="mcp-tool-info">
                                        <code>{tool.name}</code>
                                        {tool.description ? <small>{tool.description}</small> : null}
                                      </div>

                                      <div className="mcp-tool-tier-group">
                                        {(
                                          [
                                            ["default", copy.mcpToolsDefault],
                                            ["pin", copy.mcpToolsPin],
                                            ["hide", copy.mcpToolsHide],
                                          ] as const
                                        ).map(([mode, label]) => (
                                          <button
                                            className={`skills-filter-pill${
                                              currentMode === mode ? " is-active" : ""
                                            }`}
                                            disabled={busyId === `policy:${server.id}`}
                                            key={mode}
                                            onClick={() => void handleSetToolTier(server, tool.name, mode)}
                                            type="button"
                                          >
                                            {label}
                                          </button>
                                        ))}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
