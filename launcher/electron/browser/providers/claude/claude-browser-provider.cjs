const { BaseBrowserProvider, sanitizeChromeUserAgent } = require("../base-browser-provider.cjs");
const { applyChromeClientHintsToSession } = require("../chrome-client-hints.cjs");
const {
  allowedClaudeNavigation,
  bindClaudeTurnContents,
  isInteractiveClaudeAuthUrl,
  markClaudeTurnSurface,
} = require("./claude-turn-surface.cjs");
const { ClaudeSmokeTester } = require("./claude-smoke-tester.cjs");

const CLAUDE_ORIGIN = "https://claude.ai";
const CLAUDE_CHAT_URL = `${CLAUDE_ORIGIN}/new`;
const CLAUDE_PARTITION = "persist:codex-web-claude";
const CLAUDE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{7,128}$/i;
const CLAUDE_CONVERSATION_PATH_PATTERN = /^\/chat\/([^/]+)\/?$/i;
const CLAUDE_RESERVED_IDS = new Set([
  "new",
  "login",
  "auth",
  "chat",
  "chats",
  "projects",
  "artifacts",
  "settings",
  "upgrade",
  "explore",
  "plugins",
  "downloads",
  "api",
  "claudeai-rpc",
]);
const CLAUDE_AUTH_COOKIE_NAMES = new Set([
  "sessionKey",
  "sessionKeyLC",
]);
const MAX_CLAUDE_SURFACES = 8;
const MAX_PERSISTED_CLAUDE_BINDINGS = 256;

const CLAUDE_AUTH_HOSTS = new Set([
  "claude.ai",
  "anthropic.com",
  "accounts.google.com",
  "appleid.apple.com",
  "challenges.cloudflare.com",
]);

function normalizeClaudeConversationId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || CLAUDE_RESERVED_IDS.has(trimmed.toLowerCase())) return null;
  return CLAUDE_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function claudeConversationUrl(conversationId) {
  const normalized = normalizeClaudeConversationId(conversationId);
  if (!normalized) throw new Error("Claude conversation id is invalid");
  return `${CLAUDE_ORIGIN}/chat/${normalized}`;
}

function parseClaudeConversationId(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.origin !== CLAUDE_ORIGIN || url.username || url.password) return null;
  const match = CLAUDE_CONVERSATION_PATH_PATTERN.exec(url.pathname);
  return normalizeClaudeConversationId(match?.[1]);
}

function isClaudeAuthCookieName(name) {
  if (typeof name !== "string") return false;
  return CLAUDE_AUTH_COOKIE_NAMES.has(name);
}

function hasClaudeAuthSessionCookies(cookies) {
  if (!Array.isArray(cookies)) return false;
  return cookies.some((cookie) => (
    cookie
    && isClaudeAuthCookieName(cookie.name)
    && typeof cookie.value === "string"
    && cookie.value.length > 0
  ));
}

function isClaudeAuthOrAppUrl(value) {
  return typeof value === "string" && (
    value.includes("claude.ai")
    || value.includes("anthropic.com")
  );
}

function allowedClaudeAuthUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (
    parsed.hostname === "claude.ai"
    || parsed.hostname.endsWith(".claude.ai")
    || parsed.hostname === "anthropic.com"
    || parsed.hostname.endsWith(".anthropic.com")
  ) {
    return true;
  }
  return CLAUDE_AUTH_HOSTS.has(parsed.hostname);
}

/**
 * Browser provider cho Claude Web (`claude.ai`) trong Electron Launcher.
 */
class ClaudeBrowserProvider extends BaseBrowserProvider {
  constructor({
    descriptorPath = null,
    partition = CLAUDE_PARTITION,
    smokeTester = new ClaudeSmokeTester(),
  } = {}) {
    super({
      id: "claude",
      displayName: "Claude",
      homeUrl: CLAUDE_CHAT_URL,
      origin: CLAUDE_ORIGIN,
      partition: partition || CLAUDE_PARTITION,
      maxSurfaces: MAX_CLAUDE_SURFACES,
      maxPersistedBindings: MAX_PERSISTED_CLAUDE_BINDINGS,
      smokeTitle: "Claude",
      descriptorPath,
      supportsProfiles: true,
      usesExternalChromeLogin: true,
    });
    this.smokeTester = smokeTester;
  }

  partitionForProfile(profileId = this.activeProfileId) {
    const normalized = typeof profileId === "string" ? profileId.trim().toLowerCase() : "";
    if (!normalized || normalized === "default") {
      return this.basePartition;
    }
    return `${this.basePartition}-${normalized}`;
  }

  onPrimarySessionCreated(browserSession) {
    if (typeof browserSession?.getUserAgent !== "function" || typeof browserSession?.setUserAgent !== "function") {
      return;
    }
    const cleanUa = sanitizeChromeUserAgent(browserSession.getUserAgent());
    if (cleanUa) browserSession.setUserAgent(cleanUa);
    applyChromeClientHintsToSession(browserSession, { userAgent: cleanUa || browserSession.getUserAgent() });
  }

  normalizeConversationId(value) {
    return normalizeClaudeConversationId(value);
  }

  conversationUrl(conversationId) {
    return claudeConversationUrl(conversationId);
  }

  parseConversationId(rawUrl) {
    return parseClaudeConversationId(rawUrl);
  }

  isAllowedNavigation(rawUrl) {
    return allowedClaudeNavigation(rawUrl);
  }

  markTurnSurface(contents, options) {
    return markClaudeTurnSurface(contents, options);
  }

  onBindTurnContents(contents, handlers) {
    return bindClaudeTurnContents(contents, handlers);
  }

  isAuthCookieDomain(domain) {
    if (typeof domain !== "string") return false;
    return domain.includes("claude.ai") || domain.includes("anthropic.com");
  }

  isAuthOrAppUrl(value) {
    return isClaudeAuthOrAppUrl(value);
  }

  isInteractiveAuthUrl(rawUrl) {
    return isInteractiveClaudeAuthUrl(rawUrl);
  }

  allowedAuthUrl(rawUrl) {
    return allowedClaudeAuthUrl(rawUrl);
  }

  hasExternalAuthSessionCookies(cookies) {
    return hasClaudeAuthSessionCookies(cookies);
  }

  async hasAuthCookies(browserSession) {
    if (typeof browserSession?.cookies?.get !== "function") return null;
    try {
      const cookies = await browserSession.cookies.get({});
      const nowSeconds = Date.now() / 1000;
      return Array.isArray(cookies) && cookies.some((cookie) => (
        cookie
        && isClaudeAuthCookieName(cookie.name)
        && typeof cookie.value === "string"
        && cookie.value.length > 0
        && typeof cookie.domain === "string"
        && (cookie.domain.includes("claude.ai") || cookie.domain.includes("anthropic.com"))
        && (!Number.isFinite(cookie.expirationDate) || cookie.expirationDate > nowSeconds)
      ));
    } catch {
      return null;
    }
  }

  async probeAuthentication(contents) {
    return await contents.executeJavaScript(`(() => {
      const href = location.href;
      const isClaude = href.includes("claude.ai");
      const isAuth = /claude\\.ai\\/(?:login|auth|oauth|magic-link)(?:\\/|$)/i.test(href)
        || href.includes("challenges.cloudflare.com")
        || href.includes("accounts.google.com");
      const composer = Boolean(
        document.querySelector('[data-testid="chat-input"][contenteditable="true"], [data-testid="chat-input"][role="textbox"]')
      );
      const profileMenu = Boolean(document.querySelector('button[data-testid="user-menu-button"]'));
      const cloudflareChallenge = Boolean(
        document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-running, .cf-turnstile')
        || (document.title || "").toLowerCase().includes("just a moment")
      );
      const loginControl = Boolean(
        document.querySelector('a[href*="/login"], button[data-testid="login-button"]')
        || Array.from(document.querySelectorAll('button, a')).some((el) => {
          const text = (el.textContent || "").trim();
          return /^(?:log in|sign in|sign up|continue with google|continue with email)$/i.test(text);
        })
      );
      return {
        url: href,
        composer,
        profileMenu,
        cloudflareChallenge,
        loginControl,
        authenticated: isClaude && !isAuth && !cloudflareChallenge && !loginControl && (profileMenu || composer),
        readyState: document.readyState,
      };
    })()`, true).catch(() => {
      const liveUrl = contents.getURL() || "";
      const isClaude = liveUrl.includes("claude.ai");
      const isAuth = /\/(?:login|auth|oauth|magic-link)(?:\/|$)/i.test(liveUrl)
        || liveUrl.includes("challenges.cloudflare.com");
      return {
        url: liveUrl,
        composer: false,
        profileMenu: false,
        cloudflareChallenge: false,
        loginControl: isAuth,
        authenticated: isClaude && !isAuth,
        readyState: "complete",
      };
    });
  }

  async runSmokeTest(context) {
    return await this.smokeTester.run({
      ...context,
      homeUrl: this.homeUrl,
      probeAuthentication: (contents) => this.probeAuthentication(contents),
    });
  }
}

module.exports = {
  CLAUDE_AUTH_HOSTS,
  CLAUDE_CHAT_URL,
  CLAUDE_ORIGIN,
  CLAUDE_PARTITION,
  ClaudeBrowserProvider,
  allowedClaudeAuthUrl,
  claudeConversationUrl,
  hasClaudeAuthSessionCookies,
  isClaudeAuthCookieName,
  isClaudeAuthOrAppUrl,
  normalizeClaudeConversationId,
  parseClaudeConversationId,
};
