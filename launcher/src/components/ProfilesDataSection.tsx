import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import type {
  BrowserProviderInfo,
  LauncherApi,
  ProfileBundleImportResult,
  ProfileBundleInspection,
  StorageReport,
} from "../types";

const MIN_PASSPHRASE_LENGTH = 6;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ExportableProfileEntry {
  key: string;
  providerId: string;
  profileId: string;
  name: string;
  authenticated: boolean;
}

interface ExportableProviderGroup {
  providerId: string;
  displayName: string;
  entries: ExportableProfileEntry[];
}

function buildExportableGroups(providers: BrowserProviderInfo[]): ExportableProviderGroup[] {
  const groups: ExportableProviderGroup[] = [];
  for (const provider of providers) {
    if (provider.id === "duck-ai") continue;
    const rawProfiles = provider.supportsProfiles
      ? (provider.profiles ?? [{ id: "default", name: "Default", authenticated: false }])
      : [{ id: "default", name: provider.displayName, authenticated: Boolean(provider.authenticated) }];
    const entries: ExportableProfileEntry[] = rawProfiles.map((profile) => ({
      key: `${provider.id}::${profile.id}`,
      providerId: provider.id,
      profileId: profile.id,
      name: profile.name || profile.id,
      authenticated: Boolean(profile.authenticated),
    }));
    if (entries.length > 0) {
      groups.push({
        providerId: provider.id,
        displayName: provider.displayName,
        entries,
      });
    }
  }
  return groups;
}

export function ProfilesDataSection({
  api,
  providers,
  busy = false,
  highlighted = false,
  setError,
}: {
  api: LauncherApi;
  providers: BrowserProviderInfo[];
  busy?: boolean;
  highlighted?: boolean;
  setError: (error: string | null) => void;
}) {
  const [report, setReport] = useState<StorageReport | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageNotice, setStorageNotice] = useState<string | null>(null);
  const [confirmRemoveOrphans, setConfirmRemoveOrphans] = useState(false);

  const [exportOpen, setExportOpen] = useState(false);
  const [includeSessions, setIncludeSessions] = useState(false);
  const [includePreferences, setIncludePreferences] = useState(true);
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [exportConfirm, setExportConfirm] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());

  const [pickedBundle, setPickedBundle] = useState<ProfileBundleInspection | null>(null);
  const [importPassphrase, setImportPassphrase] = useState("");
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge");
  const [importSessions, setImportSessions] = useState(true);
  const [importPreferences, setImportPreferences] = useState(true);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<ProfileBundleImportResult | null>(null);

  const exportableGroups = useMemo(() => buildExportableGroups(providers), [providers]);
  const allExportableEntries = useMemo(
    () => exportableGroups.flatMap((group) => group.entries),
    [exportableGroups],
  );
  const allExportableKeySet = useMemo(
    () => new Set(allExportableEntries.map((entry) => entry.key)),
    [allExportableEntries],
  );

  // Giữ lựa chọn hợp lệ khi danh sách profile thay đổi; mặc định chọn tất cả khi mở export.
  const effectiveSelectedKeys = useMemo(() => {
    const filtered = new Set<string>();
    for (const key of selectedKeys) {
      if (allExportableKeySet.has(key)) filtered.add(key);
    }
    return filtered;
  }, [allExportableKeySet, selectedKeys]);

  const refreshReport = useCallback(async () => {
    setStorageBusy(true);
    try {
      const next = await api.getStorageReport();
      setReport(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setStorageBusy(false);
    }
  }, [api, setError]);

  useEffect(() => {
    void refreshReport();
  }, [refreshReport]);

  const totalExportableProfiles = allExportableEntries.length;

  const openExportPanel = () => {
    if (!exportOpen) {
      setSelectedKeys(new Set(allExportableEntries.map((entry) => entry.key)));
      setExportNotice(null);
    }
    setExportOpen((prev) => !prev);
  };

  const toggleProfileKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleProviderGroup = (group: ExportableProviderGroup) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      const allChecked = group.entries.every((entry) => next.has(entry.key));
      for (const entry of group.entries) {
        if (allChecked) next.delete(entry.key);
        else next.add(entry.key);
      }
      return next;
    });
  };

  const handleClearCaches = async () => {
    setStorageBusy(true);
    setStorageNotice(null);
    setError(null);
    try {
      const result = await api.clearPartitionCaches();
      setReport(result.report);
      setStorageNotice(
        `Cleared caches across ${result.clearedPartitions} partition(s) — freed ${formatBytes(result.freedBytes)}. Sign-in cookies were preserved.`,
      );
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setStorageBusy(false);
    }
  };

  const handleRemoveOrphans = async () => {
    setStorageBusy(true);
    setStorageNotice(null);
    setConfirmRemoveOrphans(false);
    setError(null);
    try {
      const result = await api.removeOrphanPartitions();
      setReport(result.report);
      const suffix = result.failed.length > 0
        ? ` (${result.failed.length} could not be deleted while locked)`
        : "";
      setStorageNotice(
        `Removed ${result.removed.length} unused partition(s) — freed ${formatBytes(result.freedBytes)}${suffix}.`,
      );
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setStorageBusy(false);
    }
  };

  const handleExport = async () => {
    setError(null);
    setExportNotice(null);
    const selectedList = allExportableEntries
      .filter((entry) => effectiveSelectedKeys.has(entry.key))
      .map((entry) => ({ providerId: entry.providerId, profileId: entry.profileId }));
    if (selectedList.length === 0) {
      setError("Select at least one profile to export.");
      return;
    }
    if (includeSessions) {
      if (exportPassphrase.length < MIN_PASSPHRASE_LENGTH) {
        setError(`Enter a passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters to encrypt exported sessions.`);
        return;
      }
      if (exportPassphrase !== exportConfirm) {
        setError("Passphrase confirmation does not match.");
        return;
      }
    } else if (exportPassphrase && exportPassphrase !== exportConfirm) {
      setError("Passphrase confirmation does not match.");
      return;
    }

    setExportBusy(true);
    try {
      const result = await api.exportProfilesBundle({
        includeSessions,
        includePreferences,
        passphrase: exportPassphrase,
        selectedProfiles: selectedList,
      });
      if (result.canceled) return;
      const details = result.includesSessions
        ? `${result.cookieCount} cookies, encrypted`
        : (result.encrypted ? "config only, encrypted" : "config only");
      setExportNotice(
        `Exported ${result.profileCount} profile(s) across ${result.providerCount} provider(s) (${details}, ${formatBytes(result.fileSizeBytes)}).`,
      );
      setExportPassphrase("");
      setExportConfirm("");
      setExportOpen(false);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setExportBusy(false);
    }
  };

  const handlePickImport = async () => {
    setError(null);
    setImportResult(null);
    try {
      const result = await api.pickProfilesBundleImport();
      if (result.canceled) return;
      setPickedBundle(result.bundle);
      setImportPassphrase("");
      setImportSessions(result.bundle.includesSessions);
      setImportMode("merge");
    } catch (cause) {
      setError(messageOf(cause));
    }
  };

  const handleImport = async () => {
    if (!pickedBundle) return;
    setError(null);
    setImportResult(null);
    if (pickedBundle.encrypted && !importPassphrase) {
      setError("Enter the passphrase used when exporting this bundle.");
      return;
    }
    setImportBusy(true);
    try {
      const result = await api.importProfilesBundle({
        filePath: pickedBundle.filePath,
        passphrase: importPassphrase,
        mode: importMode,
        importSessions,
        importPreferences,
      });
      setImportResult(result);
      setImportPassphrase("");
      setPickedBundle(null);
      void refreshReport();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setImportBusy(false);
    }
  };

  const anyBusy = busy || storageBusy || exportBusy || importBusy;

  return (
    <div className="profiles-data-stack">
      <div className={`updater-card${highlighted ? " is-highlighted" : ""}`}>
        <div className="updater-card-header">
          <div className="updater-card-title">
            <Icon name="folder" />
            <span>Profile Backup &amp; Transfer</span>
          </div>
          <span className="updater-status-badge">{totalExportableProfiles} profiles</span>
        </div>
        <p className="profiles-data-desc">
          Export lightweight profile lists and (optionally) encrypted session cookies to move to another machine — without copying gigabytes of browser cache.
        </p>

        <div className="profiles-data-actions">
          <button
            className="button-primary"
            disabled={anyBusy}
            onClick={openExportPanel}
            type="button"
          >
            <Icon name="external" />
            <span>Export profiles</span>
          </button>
          <button
            className="button-secondary"
            disabled={anyBusy}
            onClick={() => void handlePickImport()}
            type="button"
          >
            <Icon name="folder" />
            <span>Import profiles</span>
          </button>
        </div>

        {exportOpen ? (
          <div className="profiles-data-panel">
            <div className="profiles-data-selector">
              <div className="profiles-data-selector-head">
                <strong>
                  Select profiles ({effectiveSelectedKeys.size} / {totalExportableProfiles})
                </strong>
                <div className="profiles-data-selector-links">
                  <button
                    className="text-button"
                    onClick={() => setSelectedKeys(new Set(allExportableEntries.map((entry) => entry.key)))}
                    type="button"
                  >
                    Select all
                  </button>
                  <button
                    className="text-button"
                    onClick={() => setSelectedKeys(new Set())}
                    type="button"
                  >
                    Select none
                  </button>
                </div>
              </div>
              <div className="profiles-data-groups">
                {exportableGroups.map((group) => {
                  const checkedCount = group.entries.filter((entry) => effectiveSelectedKeys.has(entry.key)).length;
                  const allChecked = checkedCount === group.entries.length;
                  return (
                    <div className="profiles-data-group" key={group.providerId}>
                      <label className="profiles-data-group-head">
                        <input
                          checked={allChecked}
                          onChange={() => toggleProviderGroup(group)}
                          ref={(el) => {
                            if (el) el.indeterminate = checkedCount > 0 && !allChecked;
                          }}
                          type="checkbox"
                        />
                        <strong>{group.displayName}</strong>
                        <small>{checkedCount}/{group.entries.length}</small>
                      </label>
                      <div className="profiles-data-chips">
                        {group.entries.map((entry) => {
                          const checked = effectiveSelectedKeys.has(entry.key);
                          return (
                            <label
                              className={`profiles-data-chip${checked ? " is-selected" : ""}`}
                              key={entry.key}
                            >
                              <input
                                checked={checked}
                                onChange={() => toggleProfileKey(entry.key)}
                                type="checkbox"
                              />
                              <span
                                className={`profiles-data-auth-dot${entry.authenticated ? " is-authed" : ""}`}
                                title={entry.authenticated ? "Signed in" : "Not signed in"}
                              />
                              <span className="profiles-data-chip-name">{entry.name}</span>
                              {entry.profileId !== "default" ? <code>{entry.profileId}</code> : null}
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <label className="profiles-data-check">
              <input
                checked={includeSessions}
                onChange={(e) => setIncludeSessions(e.target.checked)}
                type="checkbox"
              />
              <span>Include sign-in sessions (cookies) — requires passphrase encryption</span>
            </label>
            <label className="profiles-data-check">
              <input
                checked={includePreferences}
                onChange={(e) => setIncludePreferences(e.target.checked)}
                type="checkbox"
              />
              <span>Include profile failover &amp; load-balance settings</span>
            </label>

            {includeSessions ? (
              <div className="updater-banner is-warning" role="note">
                <Icon name="alert" />
                <span>
                  Imported cookies work immediately while valid, but do not include Chrome DBSC keys — Google accounts will eventually need one sign-in on the new machine. Do not run both machines simultaneously with the same exported cookies.
                </span>
              </div>
            ) : null}

            <div className="profiles-data-fields">
              <input
                autoComplete="new-password"
                className="profiles-data-input"
                onChange={(e) => setExportPassphrase(e.target.value)}
                placeholder={includeSessions ? "Passphrase (min 6 chars, required)" : "Optional passphrase to encrypt"}
                type="password"
                value={exportPassphrase}
              />
              <input
                autoComplete="new-password"
                className="profiles-data-input"
                onChange={(e) => setExportConfirm(e.target.value)}
                placeholder="Confirm passphrase"
                type="password"
                value={exportConfirm}
              />
            </div>

            <div className="profiles-data-actions">
              <button
                className="button-primary"
                disabled={exportBusy || effectiveSelectedKeys.size === 0}
                onClick={() => void handleExport()}
                type="button"
              >
                <Icon name="check" />
                <span>
                  {exportBusy
                    ? "Exporting..."
                    : `Save bundle (${effectiveSelectedKeys.size})`}
                </span>
              </button>
              <button
                className="button-secondary"
                disabled={exportBusy}
                onClick={() => setExportOpen(false)}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {exportNotice ? (
          <div className="updater-banner is-info" role="status">
            <Icon name="check" />
            <span>{exportNotice}</span>
          </div>
        ) : null}

        {pickedBundle ? (
          <div className="profiles-data-panel">
            <div className="profiles-data-bundle-meta">
              <strong>
                {pickedBundle.profileCount} profile(s) · {pickedBundle.providerCount} provider(s) · {formatBytes(pickedBundle.fileSizeBytes)}
              </strong>
              <small>
                {pickedBundle.includesSessions ? "Includes encrypted sign-in cookies" : "Config only (no cookies)"}
                {pickedBundle.sourcePlatform ? ` · From ${pickedBundle.sourcePlatform}` : ""}
                {pickedBundle.exportedAt ? ` · ${new Date(pickedBundle.exportedAt).toLocaleString()}` : ""}
              </small>
            </div>

            <div className="profiles-data-mode-row">
              <label className="profiles-data-check">
                <input
                  checked={importMode === "merge"}
                  name="profile-import-mode"
                  onChange={() => setImportMode("merge")}
                  type="radio"
                />
                <span>Merge (keep existing profiles)</span>
              </label>
              <label className="profiles-data-check">
                <input
                  checked={importMode === "replace"}
                  name="profile-import-mode"
                  onChange={() => setImportMode("replace")}
                  type="radio"
                />
                <span>Replace (remove profiles not in bundle)</span>
              </label>
            </div>

            {pickedBundle.includesSessions ? (
              <label className="profiles-data-check">
                <input
                  checked={importSessions}
                  onChange={(e) => setImportSessions(e.target.checked)}
                  type="checkbox"
                />
                <span>Import sign-in cookies</span>
              </label>
            ) : null}
            <label className="profiles-data-check">
              <input
                checked={importPreferences}
                onChange={(e) => setImportPreferences(e.target.checked)}
                type="checkbox"
              />
              <span>Import failover &amp; load-balance settings</span>
            </label>

            {pickedBundle.encrypted ? (
              <input
                autoComplete="current-password"
                className="profiles-data-input"
                onChange={(e) => setImportPassphrase(e.target.value)}
                placeholder="Enter bundle passphrase"
                type="password"
                value={importPassphrase}
              />
            ) : null}

            <div className="profiles-data-actions">
              <button
                className="button-primary"
                disabled={importBusy}
                onClick={() => void handleImport()}
                type="button"
              >
                <Icon name="check" />
                <span>{importBusy ? "Importing..." : "Import now"}</span>
              </button>
              <button
                className="button-secondary"
                disabled={importBusy}
                onClick={() => setPickedBundle(null)}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {importResult ? (
          <div className="profiles-data-panel">
            <div className="profiles-data-bundle-meta">
              <strong>
                Import complete — {importResult.results.filter((r) => r.status === "ok" || r.status === "config_only").length}/{importResult.results.length} ready
              </strong>
            </div>
            <div className="profiles-data-results">
              {importResult.results.map((item) => (
                <div className="profiles-data-result-row" key={`${item.providerId}:${item.profileId}`}>
                  <span className="profiles-data-result-name">
                    <code>{item.providerId}/{item.profileId}</code> ({item.name})
                  </span>
                  <span
                    className={`updater-status-badge${
                      item.status === "ok"
                        ? " is-success"
                        : item.status === "error" || item.status === "no_auth_cookies"
                          ? " is-warning"
                          : ""
                    }`}
                  >
                    {item.status === "ok"
                      ? `OK (${item.cookiesImported} cookies)`
                      : item.status === "config_only"
                        ? "Config only"
                        : item.status === "no_auth_cookies"
                          ? "No auth cookies"
                          : item.status === "skipped"
                            ? "Skipped"
                            : "Error"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div className="updater-card">
        <div className="updater-card-header">
          <div className="updater-card-title">
            <Icon name="trash" />
            <span>Browser Storage &amp; Cache</span>
          </div>
          <button
            className="button-secondary"
            disabled={storageBusy}
            onClick={() => void refreshReport()}
            type="button"
          >
            <Icon name="reload" />
            <span>Refresh</span>
          </button>
        </div>

        <div className="profiles-data-stats">
          <div className="profiles-data-stat">
            <small>Active cache ({report?.activePartitionsCount ?? 0} partitions)</small>
            <strong>{report ? formatBytes(report.totalCacheBytes) : "..."}</strong>
          </div>
          <div className="profiles-data-stat">
            <small>Unused / legacy ({report?.orphanPartitions.length ?? 0} folders)</small>
            <strong>{report ? formatBytes(report.orphanBytes) : "..."}</strong>
          </div>
          <div className="profiles-data-stat">
            <small>Chrome login profiles (DBSC)</small>
            <strong>{report ? formatBytes(report.chromeLoginProfilesBytes) : "..."}</strong>
          </div>
        </div>

        <p className="profiles-data-desc">
          Clearing caches keeps all sign-in cookies and accounts intact. Deleting a profile now automatically cleans up its partition folder and cached files.
        </p>

        <div className="profiles-data-actions">
          <button
            className="button-primary"
            disabled={anyBusy || !report}
            onClick={() => void handleClearCaches()}
            type="button"
          >
            <Icon name="trash" />
            <span>{storageBusy ? "Working..." : "Clear browser caches"}</span>
          </button>
          <button
            className="button-secondary"
            disabled={anyBusy || !report || report.orphanPartitions.length === 0}
            onClick={() => setConfirmRemoveOrphans(true)}
            type="button"
          >
            <Icon name="trash" />
            <span>Remove unused partitions ({report?.orphanPartitions.length ?? 0})</span>
          </button>
        </div>

        {confirmRemoveOrphans && report && report.orphanPartitions.length > 0 ? (
          <div className="profiles-data-panel">
            <p className="profiles-data-desc">
              Remove {report.orphanPartitions.length} unused partition folder(s) ({formatBytes(report.orphanBytes)}):{" "}
              <code>{report.orphanPartitions.slice(0, 6).map((p) => p.name).join(", ")}</code>
              {report.orphanPartitions.length > 6 ? `, +${report.orphanPartitions.length - 6} more` : ""}?
            </p>
            <div className="profiles-data-actions">
              <button
                className="button-primary"
                disabled={storageBusy}
                onClick={() => void handleRemoveOrphans()}
                type="button"
              >
                Confirm remove
              </button>
              <button
                className="button-secondary"
                onClick={() => setConfirmRemoveOrphans(false)}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {storageNotice ? (
          <div className="updater-banner is-info" role="status">
            <Icon name="check" />
            <span>{storageNotice}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
