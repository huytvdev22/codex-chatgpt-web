import { useCallback, useEffect, useMemo, useState } from "react";
import type { AssistantAuditEntry, AssistantThreadRecord, LauncherApi } from "../../types";

export function ActivityAuditTab({
  api,
  setError,
}: {
  api: LauncherApi;
  setError: (err: string | null) => void;
}) {
  const [threads, setThreads] = useState<AssistantThreadRecord[]>([]);
  const [logs, setLogs] = useState<AssistantAuditEntry[]>([]);
  const [kindFilter, setKindFilter] = useState("all");
  const [loading, setLoading] = useState(true);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [threadsRes, logsRes] = await Promise.all([
        api.getAssistantThreads(),
        api.getAssistantAuditLogs(120),
      ]);
      setThreads(Array.isArray(threadsRes.threads) ? threadsRes.threads : []);
      setLogs(Array.isArray(logsRes.logs) ? logsRes.logs : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, setError]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const kinds = useMemo(
    () => ["all", ...Array.from(new Set(logs.map((entry) => entry.kind))).sort()],
    [logs],
  );
  const filteredLogs = useMemo(
    () => (kindFilter === "all" ? logs : logs.filter((entry) => entry.kind === kindFilter)),
    [kindFilter, logs],
  );

  return (
    <div className="assistant-tab-stack">
      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>Telegram Threads ({threads.length})</h3>
          <button className="button secondary" disabled={loading} onClick={() => void loadAll()} type="button">
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>

        {threads.length === 0 ? (
          <p className="assistant-muted">No Telegram conversations recorded yet.</p>
        ) : (
          <div className="assistant-table-wrap">
            <table className="assistant-table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Thread Key</th>
                  <th>Model Override</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {threads.map((t) => (
                  <tr key={t.threadKey}>
                    <td>{t.title || "—"}</td>
                    <td><code>{t.threadKey}</code></td>
                    <td><code>{t.modelOverride || "default"}</code></td>
                    <td>{new Date(t.updatedAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>Audit Log ({filteredLogs.length})</h3>
          <select onChange={(e) => setKindFilter(e.target.value)} value={kindFilter}>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k === "all" ? "All events" : k}
              </option>
            ))}
          </select>
        </div>

        {filteredLogs.length === 0 ? (
          <p className="assistant-muted">No audit entries available.</p>
        ) : (
          <div className="assistant-table-wrap">
            <table className="assistant-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Event</th>
                  <th>Actor</th>
                  <th>Summary</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.map((entry) => (
                  <tr key={entry.id}>
                    <td>{new Date(entry.createdAt).toLocaleString()}</td>
                    <td><code>{entry.kind}</code></td>
                    <td>{entry.actor}</td>
                    <td>{entry.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
