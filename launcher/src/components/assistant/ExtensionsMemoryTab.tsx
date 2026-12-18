import { useCallback, useEffect, useState } from "react";
import type {
  AssistantMcpServerEntry,
  AssistantMemoryFiles,
  AssistantSettingsPatch,
  AssistantSkillsSnapshot,
  AssistantStateSnapshot,
  LauncherApi,
} from "../../types";

type MemoryKey = "profile" | "preferences" | "notes";

export function ExtensionsMemoryTab({
  api,
  state,
  busy,
  onSaveSettings,
  setError,
}: {
  api: LauncherApi;
  state: AssistantStateSnapshot;
  busy: boolean;
  onSaveSettings: (patch: AssistantSettingsPatch) => Promise<void>;
  setError: (err: string | null) => void;
}) {
  const [skillsSnap, setSkillsSnap] = useState<AssistantSkillsSnapshot | null>(null);
  const [memory, setMemory] = useState<AssistantMemoryFiles>({ profile: "", preferences: "", notes: "" });
  const [activeMemKey, setActiveMemKey] = useState<MemoryKey>("profile");
  const [memDraft, setMemDraft] = useState("");
  const [memDirty, setMemDirty] = useState(false);
  const [savingMem, setSavingMem] = useState(false);

  const [newMcpId, setNewMcpId] = useState("");
  const [newMcpName, setNewMcpName] = useState("");
  const [newMcpCommand, setNewMcpCommand] = useState("");
  const [newMcpArgs, setNewMcpArgs] = useState("");

  const loadData = useCallback(async () => {
    try {
      const [sk, mem] = await Promise.all([api.getAssistantSkills(), api.getAssistantMemory()]);
      setSkillsSnap(sk);
      setMemory(mem.memory);
      setMemDraft(mem.memory[activeMemKey] ?? "");
      setMemDirty(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [activeMemKey, api, setError]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSelectMemoryTab = (key: MemoryKey) => {
    setActiveMemKey(key);
    setMemDraft(memory[key] ?? "");
    setMemDirty(false);
  };

  const handleSaveMemory = async () => {
    setSavingMem(true);
    setError(null);
    try {
      const res = await api.saveAssistantMemory(activeMemKey, memDraft);
      setMemory(res.memory);
      setMemDraft(res.memory[activeMemKey] ?? "");
      setMemDirty(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMem(false);
    }
  };

  const toggleSkillEnabled = async (skillName: string, currentlyEnabled: boolean) => {
    const currentDisabled = new Set(state.settings.skills.disabledSkills);
    if (currentlyEnabled) currentDisabled.add(skillName);
    else currentDisabled.delete(skillName);
    await onSaveSettings({ skills: { disabledSkills: Array.from(currentDisabled) } });
    setSkillsSnap(await api.getAssistantSkills());
  };

  const toggleInheritHost = async () => {
    await onSaveSettings({
      skills: { inheritHostCodexSkills: !state.settings.skills.inheritHostCodexSkills },
    });
    setSkillsSnap(await api.getAssistantSkills());
  };

  const toggleInheritedHostSkill = async (name: string) => {
    const current = new Set(state.settings.skills.inheritedHostSkillNames);
    if (current.has(name)) current.delete(name);
    else current.add(name);
    await onSaveSettings({ skills: { inheritedHostSkillNames: Array.from(current) } });
    setSkillsSnap(await api.getAssistantSkills());
  };

  const handleAddExtraDir = async () => {
    const picked = await api.pickAssistantDirectory();
    if (picked.canceled || !picked.path) return;
    const next = Array.from(new Set([...state.settings.skills.extraDirs, picked.path]));
    await onSaveSettings({ skills: { extraDirs: next } });
    setSkillsSnap(await api.getAssistantSkills());
  };

  const handleRemoveExtraDir = async (dir: string) => {
    const next = state.settings.skills.extraDirs.filter((d) => d !== dir);
    await onSaveSettings({ skills: { extraDirs: next } });
    setSkillsSnap(await api.getAssistantSkills());
  };

  const toggleMcpEnabled = async (server: AssistantMcpServerEntry) => {
    const next = state.settings.mcp.servers.map((s) =>
      s.id === server.id ? { ...s, enabled: !s.enabled } : s,
    );
    await onSaveSettings({ mcp: { servers: next } });
  };

  const toggleMcpAutoApprove = async (serverId: string) => {
    const set = new Set(state.settings.security.autoApproveMcpServers);
    if (set.has(serverId)) set.delete(serverId);
    else set.add(serverId);
    await onSaveSettings({ security: { autoApproveMcpServers: Array.from(set) } });
  };

  const deleteCustomMcp = async (serverId: string) => {
    const next = state.settings.mcp.servers.filter((s) => s.id !== serverId || s.preset);
    await onSaveSettings({ mcp: { servers: next } });
  };

  const addCustomMcp = async () => {
    const id = newMcpId.trim();
    const command = newMcpCommand.trim();
    if (!id || !command) return;
    const args = newMcpArgs
      .split(/\s+/)
      .map((a) => a.trim())
      .filter(Boolean);
    const entry: AssistantMcpServerEntry = {
      id,
      name: newMcpName.trim() || id,
      description: "Custom MCP server",
      enabled: true,
      preset: false,
      command,
      args,
    };
    const next = [...state.settings.mcp.servers.filter((s) => s.id !== id), entry];
    await onSaveSettings({ mcp: { servers: next } });
    setNewMcpId("");
    setNewMcpName("");
    setNewMcpCommand("");
    setNewMcpArgs("");
  };

  const autoApproveSet = new Set(state.settings.security.autoApproveMcpServers);
  const inheritedSet = new Set(state.settings.skills.inheritedHostSkillNames);

  return (
    <div className="assistant-tab-stack">
      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>Assistant Skills</h3>
          <div className="assistant-row-actions">
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => void api.openAssistantPath(state.paths.assistantSkillsDir)}
              type="button"
            >
              Open Skills Folder
            </button>
            <button className="button secondary" disabled={busy} onClick={handleAddExtraDir} type="button">
              Add Extra Dir…
            </button>
          </div>
        </div>
        <p className="personalization-hint">
          Dedicated skills directory: <code>{state.paths.assistantSkillsDir}</code>
        </p>

        <div className="setting-row assistant-setting-inline">
          <div>
            <strong>Inherit selected skills from ~/.codex/skills</strong>
            <p>Selectively share specific host skills without exposing your full coding setup.</p>
          </div>
          <button
            aria-checked={state.settings.skills.inheritHostCodexSkills}
            className={`switch${state.settings.skills.inheritHostCodexSkills ? " is-on" : ""}`}
            disabled={busy}
            onClick={() => void toggleInheritHost()}
            role="switch"
            type="button"
          >
            <span />
          </button>
        </div>

        {state.settings.skills.inheritHostCodexSkills && (skillsSnap?.hostSkills.length ?? 0) > 0 ? (
          <div className="assistant-host-skills">
            <span className="assistant-sub-label">Host skills (~/.codex/skills):</span>
            <div className="assistant-pill-wrap">
              {skillsSnap?.hostSkills.map((host) => {
                const selected = inheritedSet.has(host.name);
                return (
                  <button
                    className={`skills-filter-pill${selected ? " is-active" : ""}`}
                    disabled={busy}
                    key={host.name}
                    onClick={() => void toggleInheritedHostSkill(host.name)}
                    title={host.description}
                    type="button"
                  >
                    {selected ? "✓ " : "+ "}
                    {host.name}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {state.settings.skills.extraDirs.length > 0 ? (
          <div className="assistant-chip-list">
            <span className="assistant-sub-label">Extra skill directories:</span>
            {state.settings.skills.extraDirs.map((dir) => (
              <div className="assistant-list-row" key={dir}>
                <code>{dir}</code>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void handleRemoveExtraDir(dir)}
                  type="button"
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="assistant-chip-list">
          <span className="assistant-sub-label">Loaded assistant skills ({skillsSnap?.skills.length ?? 0}):</span>
          {(skillsSnap?.skills.length ?? 0) === 0 ? (
            <p className="assistant-muted">No assistant skills loaded yet.</p>
          ) : (
            skillsSnap?.skills.map((skill) => (
              <div className="assistant-list-row" key={skill.name}>
                <div>
                  <strong>{skill.name}</strong> <span className="assistant-pill is-muted">{skill.source}</span>
                  {skill.description ? <p className="assistant-muted">{skill.description}</p> : null}
                </div>
                <button
                  aria-checked={skill.enabled}
                  className={`switch${skill.enabled ? " is-on" : ""}`}
                  disabled={busy}
                  onClick={() => void toggleSkillEnabled(skill.name, skill.enabled)}
                  role="switch"
                  type="button"
                >
                  <span />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="assistant-card">
        <h3>Assistant MCP Servers</h3>
        <p className="personalization-hint">
          Built-in <code>assistant_telegram</code> is always enabled. Enable additional local MCP servers below.
        </p>

        <div className="assistant-chip-list">
          {state.settings.mcp.servers.map((server) => (
            <div className="assistant-list-row" key={server.id}>
              <div className="assistant-mcp-meta">
                <div>
                  <strong>{server.name}</strong> <code>{server.id}</code>
                  {server.preset ? <span className="assistant-pill is-muted">preset</span> : null}
                </div>
                <small>
                  <code>
                    {server.command} {server.args.join(" ")}
                  </code>
                </small>
              </div>
              <div className="assistant-row-actions">
                <button
                  className={`skills-filter-pill${autoApproveSet.has(server.id) ? " is-active" : ""}`}
                  disabled={busy}
                  onClick={() => void toggleMcpAutoApprove(server.id)}
                  type="button"
                >
                  {autoApproveSet.has(server.id) ? "Auto-approve ON" : "Auto-approve OFF"}
                </button>
                <button
                  aria-checked={server.enabled}
                  className={`switch${server.enabled ? " is-on" : ""}`}
                  disabled={busy}
                  onClick={() => void toggleMcpEnabled(server)}
                  role="switch"
                  type="button"
                >
                  <span />
                </button>
                {!server.preset ? (
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() => void deleteCustomMcp(server.id)}
                    type="button"
                  >
                    Delete
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>

        <div className="assistant-form-grid">
          <label className="assistant-field">
            <span>New Server ID</span>
            <input
              onChange={(e) => setNewMcpId(e.target.value)}
              placeholder="e.g. local_notes"
              type="text"
              value={newMcpId}
            />
          </label>
          <label className="assistant-field">
            <span>Display Name</span>
            <input
              onChange={(e) => setNewMcpName(e.target.value)}
              placeholder="Local Notes MCP"
              type="text"
              value={newMcpName}
            />
          </label>
          <label className="assistant-field">
            <span>Command</span>
            <input
              onChange={(e) => setNewMcpCommand(e.target.value)}
              placeholder="node"
              type="text"
              value={newMcpCommand}
            />
          </label>
          <label className="assistant-field">
            <span>Args (space-separated)</span>
            <input
              onChange={(e) => setNewMcpArgs(e.target.value)}
              placeholder="/path/to/server.js --stdio"
              type="text"
              value={newMcpArgs}
            />
          </label>
        </div>
        <div className="assistant-row-actions">
          <button
            className="button secondary"
            disabled={busy || !newMcpId.trim() || !newMcpCommand.trim()}
            onClick={() => void addCustomMcp()}
            type="button"
          >
            Add MCP Server
          </button>
        </div>
      </div>

      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>Long-term Memory ({state.paths.memoryDir})</h3>
          <div className="assistant-row-actions">
            {(["profile", "preferences", "notes"] as MemoryKey[]).map((key) => (
              <button
                className={`skills-filter-pill${activeMemKey === key ? " is-active" : ""}`}
                key={key}
                onClick={() => handleSelectMemoryTab(key)}
                type="button"
              >
                {key}.md
              </button>
            ))}
          </div>
        </div>
        <textarea
          className="assistant-memory-editor"
          onChange={(e) => {
            setMemDraft(e.target.value);
            setMemDirty(true);
          }}
          rows={10}
          value={memDraft}
        />
        <div className="assistant-row-actions">
          <button className="button primary" disabled={savingMem || !memDirty} onClick={handleSaveMemory} type="button">
            {savingMem ? "Saving…" : `Save ${activeMemKey}.md`}
          </button>
          {memDirty ? <span className="assistant-muted">Unsaved changes</span> : null}
        </div>
      </div>
    </div>
  );
}
