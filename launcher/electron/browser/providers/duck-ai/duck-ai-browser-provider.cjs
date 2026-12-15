const { BaseBrowserProvider, sanitizeChromeUserAgent } = require("../base-browser-provider.cjs");
const {
  allowedDuckAiNavigation,
  bindDuckAiTurnContents,
  markDuckAiTurnSurface,
} = require("./duck-ai-turn-surface.cjs");
const { DuckAiSmokeTester } = require("./duck-ai-smoke-tester.cjs");

const DUCK_AI_ORIGIN = "https://duck.ai";
const DUCK_AI_CHAT_URL = `${DUCK_AI_ORIGIN}/`;
const DUCK_AI_PARTITION = "persist:codex-web-duck-ai";
const DUCK_AI_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_DUCK_AI_SURFACES = 8;
const MAX_PERSISTED_DUCK_AI_BINDINGS = 256;

const ALLOWED_DUCK_AI_ORIGINS = new Set([
  "https://duck.ai",
  "https://www.duck.ai",
]);

function normalizeDuckAiConversationId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return DUCK_AI_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function duckAiConversationUrl(conversationId) {
  const normalized = normalizeDuckAiConversationId(conversationId);
  if (!normalized) throw new Error("Duck.ai conversation id is invalid");
  return `${DUCK_AI_ORIGIN}/?chatID=${encodeURIComponent(normalized)}`;
}

function parseDuckAiConversationId(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!ALLOWED_DUCK_AI_ORIGINS.has(url.origin) || url.username || url.password) return null;
  return normalizeDuckAiConversationId(url.searchParams.get("chatID"));
}

/**
 * Browser provider cho Duck.ai (`https://duck.ai/`) trong Electron Launcher.
 */
class DuckAiBrowserProvider extends BaseBrowserProvider {
  constructor({
    descriptorPath = null,
    partition = DUCK_AI_PARTITION,
    smokeTester = new DuckAiSmokeTester(),
  } = {}) {
    super({
      id: "duck-ai",
      displayName: "Duck.ai",
      homeUrl: DUCK_AI_CHAT_URL,
      origin: DUCK_AI_ORIGIN,
      partition: partition || DUCK_AI_PARTITION,
      maxSurfaces: MAX_DUCK_AI_SURFACES,
      maxPersistedBindings: MAX_PERSISTED_DUCK_AI_BINDINGS,
      smokeTitle: "Duck.ai",
      descriptorPath,
      supportsProfiles: false,
      usesExternalChromeLogin: false,
    });
    this.smokeTester = smokeTester;
  }

  onPrimarySessionCreated(browserSession) {
    if (typeof browserSession?.getUserAgent !== "function" || typeof browserSession?.setUserAgent !== "function") {
      return;
    }
    const cleanUa = sanitizeChromeUserAgent(browserSession.getUserAgent());
    if (cleanUa) browserSession.setUserAgent(cleanUa);
  }

  normalizeConversationId(value) {
    return normalizeDuckAiConversationId(value);
  }

  conversationUrl(conversationId) {
    return duckAiConversationUrl(conversationId);
  }

  parseConversationId(rawUrl) {
    return parseDuckAiConversationId(rawUrl);
  }

  isAllowedNavigation(rawUrl) {
    return allowedDuckAiNavigation(rawUrl);
  }

  markTurnSurface(contents, options) {
    return markDuckAiTurnSurface(contents, options);
  }

  onBindTurnContents(contents, handlers) {
    return bindDuckAiTurnContents(contents, handlers);
  }

  requiresAuthentication() {
    return false;
  }

  async hasAuthCookies(_browserSession) {
    return true;
  }

  async probeAuthentication(contents) {
    return await contents.executeJavaScript(`(() => {
      const href = location.href;
      const isDuckAi = location.hostname === "duck.ai" || location.hostname === "www.duck.ai";
      const composer = Array.from(document.querySelectorAll('form textarea[aria-label="Ask anything privately"], form textarea[aria-label="Reply to Duck.ai"], form textarea'))
        .some((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      return {
        url: href,
        composer,
        signInButton: false,
        authenticated: isDuckAi && composer,
        readyState: document.readyState,
      };
    })()`, true).catch(() => {
      const liveUrl = contents.getURL() || "";
      const isDuckAi = liveUrl.startsWith("https://duck.ai") || liveUrl.startsWith("https://www.duck.ai");
      return {
        url: liveUrl,
        composer: false,
        signInButton: false,
        authenticated: isDuckAi,
        readyState: "complete",
      };
    });
  }

  async runSmokeTest(context) {
    return await this.smokeTester.run({
      ...context,
      homeUrl: this.homeUrl,
    });
  }
}

module.exports = {
  DUCK_AI_CHAT_URL,
  DUCK_AI_ORIGIN,
  DUCK_AI_PARTITION,
  DuckAiBrowserProvider,
  duckAiConversationUrl,
  normalizeDuckAiConversationId,
  parseDuckAiConversationId,
};
