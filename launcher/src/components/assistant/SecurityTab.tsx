import { useEffect, useState } from "react";
import type { AssistantSettingsPatch, AssistantStateSnapshot, LauncherApi } from "../../types";

export function SecurityTab({
  api,
  state,
  busy,
  onSave,
}: {
  api: LauncherApi;
  state: AssistantStateSnapshot;
  busy: boolean;
  onSave: (patch: AssistantSettingsPatch) => Promise<void>;
}) {
  const [allowedRoots, setAllowedRoots] = useState<string[]>(state.settings.security.allowedRoots);
  const [newRoot, setNewRoot] = useState("");
  const [autoApproveMcp, setAutoApproveMcp] = useState<string[]>(
    state.settings.security.autoApproveMcpServers,
  );
  const [newMcpName, setNewMcpName] = useState("");

  useEffect(() => {
    setAllowedRoots(state.settings.security.allowedRoots);
    setAutoApproveMcp(state.settings.security.autoApproveMcpServers);
  }, [state.settings.security]);

  const handleAddRoot = async (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const next = Array.from(new Set([...allowedRoots, trimmed]));
    setAllowedRoots(next);
    setNewRoot("");
    await onSave({ security: { allowedRoots: next } });
  };

  const handlePickRoot = async () => {
    const picked = await api.pickAssistantDirectory();
    if (!picked.canceled && picked.path) {
      await handleAddRoot(picked.path);
    }
  };

  const handleRemoveRoot = async (target: string) => {
    const next = allowedRoots.filter((r) => r !== target);
    setAllowedRoots(next);
    await onSave({ security: { allowedRoots: next } });
  };

  const handleAddAutoMcp = async () => {
    const clean = newMcpName.trim();
    if (!clean) return;
    const next = Array.from(new Set([...autoApproveMcp, clean]));
    setAutoApproveMcp(next);
    setNewMcpName("");
    await onSave({ security: { autoApproveMcpServers: next } });
  };

  const handleRemoveAutoMcp = async (id: string) => {
    const next = autoApproveMcp.filter((entry) => entry !== id);
    setAutoApproveMcp(next);
    await onSave({ security: { autoApproveMcpServers: next } });
  };

  return (
    <div className="assistant-tab-stack">
      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>Allowed Roots</h3>
          <button className="button secondary" disabled={busy} onClick={handlePickRoot} type="button">
            Add Folder…
          </button>
        </div>
        <p className="personalization-hint">
          The assistant can freely read/write inside <code>{state.paths.workspaceDir}</code>. Folders listed below are
          also accessible according to your Telegram approval mode.
        </p>

        <div className="assistant-chip-list">
          {allowedRoots.length === 0 ? (
            <p className="assistant-muted">No extra Allowed Roots configured.</p>
          ) : (
            allowedRoots.map((rootPath) => (
              <div className="assistant-list-row" key={rootPath}>
                <code>{rootPath}</code>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void handleRemoveRoot(rootPath)}
                  type="button"
                >
                  Remove
                </button>
              </div>
            ))
          )}
        </div>

        <div className="assistant-inline-input">
          <input
            onChange={(e) => setNewRoot(e.target.value)}
            placeholder="Or enter a folder path manually (e.g. ~/Projects)"
            type="text"
            value={newRoot}
          />
          <button
            className="button secondary"
            disabled={busy || !newRoot.trim()}
            onClick={() => void handleAddRoot(newRoot)}
            type="button"
          >
            Add Path
          </button>
        </div>
      </div>

      <div className="assistant-card">
        <h3>Auto-Approved MCP Servers</h3>
        <p className="personalization-hint">
          Only applies when Telegram approval mode is <code>auto</code> or <code>full</code>. Hard Denylist paths remain
          strictly blocked even for auto-approved servers.
        </p>

        <div className="assistant-chip-list">
          {autoApproveMcp.map((id) => (
            <div className="assistant-list-row" key={id}>
              <code>{id}</code>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void handleRemoveAutoMcp(id)}
                type="button"
              >
                Remove
              </button>
            </div>
          ))}
        </div>

        <div className="assistant-inline-input">
          <input
            onChange={(e) => setNewMcpName(e.target.value)}
            placeholder="MCP server ID (e.g. assistant_telegram)"
            type="text"
            value={newMcpName}
          />
          <button
            className="button secondary"
            disabled={busy || !newMcpName.trim()}
            onClick={() => void handleAddAutoMcp()}
            type="button"
          >
            Add
          </button>
        </div>
      </div>

      <div className="assistant-card">
        <h3>Hard Denylist (Code-Enforced, Read-Only)</h3>
        <p className="personalization-hint">
          Always blocked from reading, modifying, or sending back to Telegram regardless of approval mode:
        </p>
        <div className="assistant-denylist">
          {state.hardDenylist.map((item) => (
            <code className="assistant-deny-tag" key={item}>
              {item}
            </code>
          ))}
        </div>
      </div>
    </div>
  );
}
