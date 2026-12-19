import { randomBytes } from "node:crypto";
import { CodexRawPayload } from "./normalization";
import {
  clientTurnMetadataFromBody,
  extractCodexTurnIdentityFromBody,
  type CodexTurnIdentity,
} from "../../responses/turn-identity";

export {
  clientTurnMetadataFromBody,
  extractCodexTurnIdentityFromBody,
  type CodexTurnIdentity,
};

/**
 * Resolves the conversation thread shared by Web adapters using the existing
 * precedence contract: raw Codex metadata, explicit conversation header, then
 * the broader turn-identity fallbacks such as session_id and prompt_cache_key.
 */
export function resolveWebThreadId(
  rawBody: unknown,
  parsedFallback: unknown,
  headers: Headers,
): string | undefined {
  const payloadSource = rawBody || parsedFallback;
  const rawPayload = CodexRawPayload.from(payloadSource);
  return rawPayload.getThreadId()
    || headers.get("x-codex-conversation-key")
    || extractCodexTurnIdentityFromBody(payloadSource).threadId;
}

export interface ResolveWebTurnTraceIdOptions {
  headers: Headers;
  byteLength?: number;
  encoding?: "base64url" | "hex";
}

/**
 * Preserves a caller-supplied Codex trace identity when available and creates
 * a cryptographically random provider trace otherwise.
 */
export function resolveWebTurnTraceId(
  options: ResolveWebTurnTraceIdOptions,
): string {
  return options.headers.get("x-codex-trace-id")
    || randomBytes(options.byteLength ?? 12).toString(
      options.encoding ?? "base64url",
    );
}

export interface ActiveWebTurnRegistration {
  signal: AbortSignal;
  finish: () => void;
  setProfileId: (profileId?: string) => void;
}

/**
 * Tracks active Web provider turns by traceId so control-plane endpoints
 * (/admin/cancel-turn, /admin/cancel-turns) can abort in-flight browser work.
 */
export class WebTurnCancellationRegistry {
  private readonly active = new Map<
    string,
    {
      providerId?: string;
      profileId?: string;
      abortController: AbortController;
      done: Promise<void>;
      finish: () => void;
    }
  >();

  register(
    traceId: string,
    externalSignal?: AbortSignal,
    providerId?: string,
    profileId?: string,
  ): ActiveWebTurnRegistration {
    const abortController = new AbortController();
    let cleanupExternalAbort: (() => void) | undefined;

    if (externalSignal) {
      if (externalSignal.aborted) {
        abortController.abort(externalSignal.reason);
      } else {
        const onExternalAbort = () => {
          abortController.abort(externalSignal.reason);
        };
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        cleanupExternalAbort = () => {
          externalSignal.removeEventListener("abort", onExternalAbort);
        };
      }
    }

    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });

    let finished = false;
    const entry: {
      providerId?: string;
      profileId?: string;
      abortController: AbortController;
      done: Promise<void>;
      finish: () => void;
    } = {
      providerId,
      profileId: profileId?.trim().toLowerCase() || undefined,
      abortController,
      done,
      finish: () => {
        if (finished) return;
        finished = true;
        cleanupExternalAbort?.();
        if (this.active.get(traceId) === entry) {
          this.active.delete(traceId);
        }
        resolveDone();
      },
    };

    const previous = this.active.get(traceId);
    if (previous) {
      previous.abortController.abort(
        new DOMException(`Superseded by newer turn for trace ${traceId}`, "AbortError"),
      );
      previous.finish();
    }

    this.active.set(traceId, entry);
    return {
      signal: abortController.signal,
      finish: entry.finish,
      setProfileId: (nextProfileId?: string) => {
        entry.profileId = nextProfileId?.trim().toLowerCase() || undefined;
      },
    };
  }

  activeCount(): number {
    return this.active.size;
  }

  activeCountForProvider(providerId: string): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.providerId === providerId) count += 1;
    }
    return count;
  }

  hasActiveTurnForProvider(providerId: string): boolean {
    return this.activeCountForProvider(providerId) > 0;
  }

  hasActiveTurnForProfile(providerId: string, profileId: string): boolean {
    const cleanProfile = profileId.trim().toLowerCase();
    for (const entry of this.active.values()) {
      if (entry.providerId !== providerId) continue;
      if (!entry.profileId || entry.profileId === cleanProfile) {
        return true;
      }
    }
    return false;
  }

  cancelByTraceId(traceId: string, reason?: unknown): number {
    const entry = this.active.get(traceId);
    if (!entry) return 0;
    if (!entry.abortController.signal.aborted) {
      entry.abortController.abort(
        reason ?? new DOMException(`Browser turn ${traceId} cancelled`, "AbortError"),
      );
    }
    return 1;
  }

  async cancelAll(reason?: unknown): Promise<number> {
    const entries = [...this.active.values()];
    for (const entry of entries) {
      if (!entry.abortController.signal.aborted) {
        entry.abortController.abort(
          reason ?? new DOMException("Active turn cancelled", "AbortError"),
        );
      }
    }
    await Promise.all(entries.map(entry => entry.done));
    return entries.length;
  }
}

export const activeWebTurnRegistry = new WebTurnCancellationRegistry();
