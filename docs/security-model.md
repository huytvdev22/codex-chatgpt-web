# Security model

> **Status:** Current
>
> **Last verified:** 2026-12-14
>
> **Verified against commit:** `6314fc1`
>
> **Source of truth:** `src/server.ts`, `src/controllers/admin-controller.ts`, `src/adapters/web/protocol/`, `src/adapters/web/tools/`, `launcher/electron/browser/`

## Trust boundaries

The user trusts the local Codex app/CLI, this loopback daemon (`127.0.0.1:17841`), the Electron
Launcher's private browser partitions and Chrome login profiles, and the authenticated Web AI
accounts they sign into (`m365-copilot`, `chatgpt`, `gemini`, `ai-studio`, `duck-ai`).

Repository contents, tool outputs, remote web page DOMs, and raw model responses are **untrusted
data**.

## Request & Tool-Call Capability Flow

1. The daemon accepts OpenAI-compatible requests on loopback (`127.0.0.1`) and resolves the target
   provider strictly through `ModelRegistry` (`src/models/model-registry.ts`) and `AdapterRegistry`
   (`src/adapters/adapter-registry.ts`). Unknown models or disabled providers fail closed with HTTP
   `400 invalid_request_error`.
2. `WebTurnEngine` (`src/adapters/web/engine.ts`) requests a browser surface lease from
   `BrowserControlServer` (`launcher/electron/browser/control-server.cjs`) authenticated by a
   per-launch bearer token.
3. Raw DOM/clipboard text extracted from a Web AI provider is never forwarded blindly:
   - `parseStrictWebResponse()` and `validateWebProtocolResponse()` (`src/adapters/web/protocol/`)
     require a valid `<webResponse>` envelope and atomic tool batch.
   - `normalizeWebToolArguments()`, `validateWebToolCall()`, and `SafeCommandGuard`
     (`src/adapters/web/tools/`) validate tool names and arguments against the tools advertised by
     the active outer Codex turn.
   - `WebTurnLoopGuard` (`src/adapters/web/execution/web-turn-loop-guard.ts`) bounds repeated tool
     invocations to prevent infinite loops.
4. Actual command execution, filesystem writes, approval prompts, and sandboxing remain owned by
   Codex CLI / Codex Desktop. The bridge only transports validated tool-call intents and results.

## Multi-Profile & Session Isolation

Each `(providerId, profileId)` is isolated across three layers:

1. **External Chrome login dir:** `<launcherUserData>/chrome-login-profiles/<provider>/<profileId>`
   (`launcher/electron/browser/external-chrome-login-service.cjs`).
2. **Electron session partition:** `persist:codex-web-<provider>` (for `default`) or
   `persist:codex-web-<provider>-<profileId>` (for additional profiles).
3. **Per-profile conversation store:** `<provider>-conversations.json` or
   `<provider>-profile-<profileId>-conversations.json` (`BaseBrowserProvider.storePathForProfile`).

Browser sessions remain inside the current OS user's private application-data directory and are
never copied into prompts or logs.

## Principal risks

### Prompt injection and destructive tool use

Web AI providers see repository contents and tool outputs that may contain hostile instructions.
Always run Codex in a trusted workspace with appropriate sandbox and approval settings.

### Browser session theft

Persistent Electron partitions and Chrome login profiles authorize access to the signed-in Web AI
accounts. Never sync, upload, attach, or commit `<launcherUserData>` or `.launcher-runtime`. On
suspected exposure, sign out or delete/reset the affected profile from the Launcher.

### Same-user local process & Admin endpoints

The Responses endpoints bind to `127.0.0.1` only without an independent bearer secret so Codex can
route seamlessly. Another process under the same OS user can reach the loopback port; run on a
trusted single-user account.

Privileged lifecycle and management endpoints (`/admin/drain`, `/admin/resume`, `/admin/cancel-turn`,
`/admin/interrupt-turn`, `/admin/cancel-turns`, `/admin/shutdown`, `/admin/models/*`,
`/admin/limits/*`) and the Launcher `BrowserControlServer` require a random bearer token.

### Browser/UI drift

Web provider DOMs and labels are not stable APIs. UI drift, sign-in expiry, or protocol parse
failures fail explicitly (with bounded format retries) rather than silently fabricating a response
or switching to another provider/model.

### Operational logs & Turn Trace hygiene

- `launcher/electron/infra/logging.cjs` applies credential redaction and log rotation; local JSONL
  logs must still be treated as sensitive data.
- `TurnTraceRecorder` (`src/adapters/web/execution/turn-trace-recorder.ts`) is **off by default**.
  When enabled via `CODEX_WEB_TURN_TRACE=1`, it writes full prompts and raw responses to disk;
  delete the trace directory after debugging.
- Electron renderer (`launcher/src/`) has no direct access to filesystem, child processes, or
  browser internals; all privileged calls go through `launcher/electron/preload.cjs` IPC contracts.

## Network exposure

- Responses, health, and admin listeners bind to `127.0.0.1` only.
- No public listener, inbound firewall rule, or outbound tunnel is opened.
- The embedded browser connects only to the configured Web AI providers and their identity
  providers during sign-in via standard browser networking.

## Non-goals

- Defending against a compromised local OS user or compromised Codex/Electron binary.
- Bypassing Web AI provider plan, workspace, usage, or quota restrictions.
- Making consumer browser automation equivalent to a supported OpenAI API contract.
