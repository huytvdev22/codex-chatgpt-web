import { useEffect, useState } from "react";
import type { AssistantSettingsPatch, AssistantStateSnapshot, LauncherApi } from "../../types";

export function TelegramGatewayTab({
  api,
  state,
  busy,
  onSave,
  onPaired,
  setError,
}: {
  api: LauncherApi;
  state: AssistantStateSnapshot;
  busy: boolean;
  onSave: (patch: AssistantSettingsPatch) => Promise<void>;
  onPaired: () => Promise<void>;
  setError: (err: string | null) => void;
}) {
  const [botTokenInput, setBotTokenInput] = useState("");
  const [allowedChatId, setAllowedChatId] = useState(state.settings.telegram.allowedChatId);
  const [allowedUserId, setAllowedUserId] = useState(state.settings.telegram.allowedUserId);
  const [maxReplayAgeSec, setMaxReplayAgeSec] = useState(String(state.settings.telegram.maxReplayAgeSec));
  const [baseUrl, setBaseUrl] = useState(state.settings.gateway.baseUrl);
  const [defaultModel, setDefaultModel] = useState(state.settings.gateway.defaultModel);
  const [reasoningEffort, setReasoningEffort] = useState<"low" | "medium" | "high">(
    state.settings.gateway.reasoningEffort,
  );
  const [allowM365Copilot, setAllowM365Copilot] = useState(state.settings.gateway.allowM365Copilot);
  const [healthPollIntervalSec, setHealthPollIntervalSec] = useState(
    String(state.settings.gateway.healthPollIntervalSec),
  );
  const [limitWarnThresholdPercent, setLimitWarnThresholdPercent] = useState(
    String(state.settings.gateway.limitWarnThresholdPercent),
  );
  const [codexBinaryPath, setCodexBinaryPath] = useState(state.settings.codex.binaryPath);
  const [pairing, setPairing] = useState(false);
  const [pairSecondsLeft, setPairSecondsLeft] = useState(0);
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const [codexMcpBusy, setCodexMcpBusy] = useState(false);
  const [codexMcpNotice, setCodexMcpNotice] = useState<string | null>(null);

  useEffect(() => {
    setAllowedChatId(state.settings.telegram.allowedChatId);
    setAllowedUserId(state.settings.telegram.allowedUserId);
    setMaxReplayAgeSec(String(state.settings.telegram.maxReplayAgeSec));
    setBaseUrl(state.settings.gateway.baseUrl);
    setDefaultModel(state.settings.gateway.defaultModel);
    setReasoningEffort(state.settings.gateway.reasoningEffort);
    setAllowM365Copilot(state.settings.gateway.allowM365Copilot);
    setHealthPollIntervalSec(String(state.settings.gateway.healthPollIntervalSec));
    setLimitWarnThresholdPercent(String(state.settings.gateway.limitWarnThresholdPercent));
    setCodexBinaryPath(state.settings.codex.binaryPath);
  }, [state.settings]);

  useEffect(() => {
    if (!pairing) return undefined;
    const timer = setInterval(() => {
      setPairSecondsLeft((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [pairing]);

  const handleSave = async () => {
    await onSave({
      telegram: {
        ...(botTokenInput.trim() ? { botToken: botTokenInput.trim() } : {}),
        allowedChatId: allowedChatId.trim(),
        allowedUserId: allowedUserId.trim(),
        maxReplayAgeSec: Math.max(30, Number(maxReplayAgeSec) || 300),
      },
      gateway: {
        baseUrl: baseUrl.trim() || "http://127.0.0.1:17841",
        defaultModel: defaultModel.trim(),
        reasoningEffort,
        allowM365Copilot,
        healthPollIntervalSec: Math.max(15, Number(healthPollIntervalSec) || 60),
        limitWarnThresholdPercent: Math.min(99, Math.max(50, Number(limitWarnThresholdPercent) || 85)),
      },
      codex: {
        binaryPath: codexBinaryPath.trim(),
      },
    });
    setBotTokenInput("");
  };

  const handlePair = async () => {
    setError(null);
    setPairNotice(null);
    setPairing(true);
    setPairSecondsLeft(60);
    try {
      const res = await api.pairAssistantTelegram(botTokenInput.trim());
      setBotTokenInput("");
      setPairNotice(
        `Paired with @${res.pair.botUsername || "bot"} (chatId=${res.pair.chatId}, userId=${res.pair.userId}).`,
      );
      await onPaired();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPairing(false);
      setPairSecondsLeft(0);
    }
  };

  const handleClearToken = async () => {
    setBotTokenInput("");
    await onSave({ telegram: { clearBotToken: true } });
  };

  const handleBrowseCodex = async () => {
    const picked = await api.pickAssistantCodexBinary();
    if (!picked.canceled && picked.path) {
      setCodexBinaryPath(picked.path);
    }
  };

  const codexMcp = state.codexMcp ?? null;
  const codexMcpEnabled = codexMcp?.enabled === true;
  const codexMcpConfigured = codexMcp?.configured === true;

  const handleToggleCodexMcp = async () => {
    const nextEnabled = !codexMcpEnabled;
    setError(null);
    setCodexMcpNotice(null);
    setCodexMcpBusy(true);
    try {
      await api.setAssistantCodexMcp(nextEnabled);
      setCodexMcpNotice(
        "Updated ~/.codex/config.toml. Restart Codex Desktop or CLI once for changes to take effect.",
      );
      await onPaired();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCodexMcpBusy(false);
    }
  };

  return (
    <div className="assistant-tab-stack">
      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>Telegram Bot Connection</h3>
          {state.settings.telegram.botUsername ? (
            <span className="assistant-pill is-ok">@{state.settings.telegram.botUsername}</span>
          ) : (
            <span className="assistant-pill is-muted">Not paired</span>
          )}
        </div>
        <p className="personalization-hint">
          Create a bot via <code>@BotFather</code>, paste the token below, click Pair, then send{" "}
          <code>/start</code> to your bot within 60 seconds.
        </p>

        <div className="assistant-form-grid">
          <label className="assistant-field assistant-field-wide">
            <span>Bot Token</span>
            <div className="assistant-inline-input">
              <input
                autoComplete="off"
                onChange={(e) => setBotTokenInput(e.target.value)}
                placeholder={
                  state.settings.telegram.hasBotToken
                    ? `Saved: ${state.settings.telegram.botTokenMasked} (enter new token to replace)`
                    : "123456789:ABCdef..."
                }
                type="password"
                value={botTokenInput}
              />
              {state.settings.telegram.hasBotToken ? (
                <button className="button secondary" disabled={busy || pairing} onClick={handleClearToken} type="button">
                  Clear
                </button>
              ) : null}
            </div>
          </label>

          <label className="assistant-field">
            <span>Allowed Chat ID</span>
            <input
              onChange={(e) => setAllowedChatId(e.target.value)}
              placeholder="Auto-filled after pairing"
              type="text"
              value={allowedChatId}
            />
          </label>

          <label className="assistant-field">
            <span>Allowed User ID</span>
            <input
              onChange={(e) => setAllowedUserId(e.target.value)}
              placeholder="Auto-filled after pairing"
              type="text"
              value={allowedUserId}
            />
          </label>

          <label className="assistant-field">
            <span>Max Callback Replay Age (sec)</span>
            <input
              min={30}
              onChange={(e) => setMaxReplayAgeSec(e.target.value)}
              type="number"
              value={maxReplayAgeSec}
            />
          </label>
        </div>

        <div className="assistant-row-actions">
          <button
            className="button primary"
            disabled={busy || pairing || (!botTokenInput.trim() && !state.settings.telegram.hasBotToken)}
            onClick={handlePair}
            type="button"
          >
            {pairing ? `Waiting for /start (${pairSecondsLeft}s)…` : "Pair with Telegram (60s)"}
          </button>
          {pairNotice ? <span className="assistant-inline-success">{pairNotice}</span> : null}
        </div>
      </div>

      <div className="assistant-card">
        <div className="assistant-card-head">
          <h3>
            Codex Desktop / CLI Integration (<code>codex_telegram</code> MCP)
          </h3>
          <span className={`assistant-pill ${codexMcpEnabled ? "is-ok" : "is-muted"}`}>
            {codexMcpEnabled ? "Enabled" : "Disabled"}
          </span>
        </div>
        <p className="personalization-hint">
          Allow Codex Desktop and CLI to send messages, screenshots, and files directly to your paired Telegram
          chats. Reads your bot settings on demand without requiring the Telegram Assistant daemon to run, while
          enforcing the Hard Denylist and Allowed Chat IDs.
        </p>

        <div className="setting-row assistant-setting-inline">
          <div>
            <strong>Expose Telegram MCP to Codex Desktop / CLI</strong>
            <p>
              {!codexMcpConfigured && !codexMcpEnabled
                ? "Pair a Telegram bot and set an Allowed Chat ID above before enabling this MCP."
                : "Writes a managed [mcp_servers.codex_telegram] block into ~/.codex/config.toml."}
            </p>
          </div>
          <button
            aria-checked={codexMcpEnabled}
            className={`switch${codexMcpEnabled ? " is-on" : ""}`}
            disabled={busy || pairing || codexMcpBusy || (!codexMcpEnabled && !codexMcpConfigured)}
            onClick={() => void handleToggleCodexMcp()}
            role="switch"
            type="button"
          >
            <span />
          </button>
        </div>

        <div className="assistant-kv-list">
          <div>
            <span>Default target chat</span>
            <code>{codexMcp?.defaultChatId || "Not set"}</code>
          </div>
          <div>
            <span>Exposed tools</span>
            <code>telegram_send_message, telegram_send_photo, telegram_send_file</code>
          </div>
          <div>
            <span>Config path</span>
            <code>{codexMcp?.configPath || "~/.codex/config.toml"}</code>
          </div>
        </div>

        {codexMcpNotice ? <p className="assistant-inline-success">{codexMcpNotice}</p> : null}
      </div>

      <div className="assistant-card">
        <h3>Model, Gateway &amp; Codex CLI</h3>
        <div className="assistant-form-grid">
          <label className="assistant-field">
            <span>Default Model</span>
            <select onChange={(e) => setDefaultModel(e.target.value)} value={defaultModel}>
              <option value="">Auto ({state.effectiveModel})</option>
              {state.models.map((m) => (
                <option key={m.slug} value={m.slug}>
                  {m.displayName} ({m.slug})
                </option>
              ))}
              {defaultModel && !state.models.some((m) => m.slug === defaultModel) ? (
                <option value={defaultModel}>{defaultModel}</option>
              ) : null}
            </select>
          </label>

          <label className="assistant-field">
            <span>Reasoning Effort</span>
            <select
              onChange={(e) => setReasoningEffort(e.target.value as "low" | "medium" | "high")}
              value={reasoningEffort}
            >
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
          </label>

          <label className="assistant-field">
            <span>Gateway Base URL</span>
            <input
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="http://127.0.0.1:17841"
              type="text"
              value={baseUrl}
            />
          </label>

          <label className="assistant-field">
            <span>Codex CLI Binary Path (optional)</span>
            <div className="assistant-inline-input">
              <input
                onChange={(e) => setCodexBinaryPath(e.target.value)}
                placeholder={
                  state.codexBinary.path
                    ? `Auto-detected: ${state.codexBinary.path}`
                    : "Auto-detect on PATH / Homebrew / NVM"
                }
                type="text"
                value={codexBinaryPath}
              />
              <button className="button secondary" disabled={busy} onClick={handleBrowseCodex} type="button">
                Browse
              </button>
            </div>
          </label>

          <label className="assistant-field">
            <span>Health Poll Interval (sec)</span>
            <input
              min={15}
              onChange={(e) => setHealthPollIntervalSec(e.target.value)}
              type="number"
              value={healthPollIntervalSec}
            />
          </label>

          <label className="assistant-field">
            <span>Quota Alert Threshold (%)</span>
            <input
              max={99}
              min={50}
              onChange={(e) => setLimitWarnThresholdPercent(e.target.value)}
              type="number"
              value={limitWarnThresholdPercent}
            />
          </label>
        </div>

        <div className="setting-row assistant-setting-inline">
          <div>
            <strong>Allow M365 Copilot on Telegram</strong>
            <p>
              Disabled by default to prevent sending personal Telegram messages to enterprise Microsoft 365 tenants.
            </p>
          </div>
          <button
            aria-checked={allowM365Copilot}
            className={`switch${allowM365Copilot ? " is-on" : ""}`}
            disabled={busy}
            onClick={() => setAllowM365Copilot((prev) => !prev)}
            role="switch"
            type="button"
          >
            <span />
          </button>
        </div>

        <div className="assistant-row-actions">
          <button className="button primary" disabled={busy || pairing} onClick={handleSave} type="button">
            Save Settings
          </button>
        </div>
      </div>
    </div>
  );
}
