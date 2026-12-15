import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { defaultChromeExecutable } from "./config";

export type ExtractedCookieSameSite = "Strict" | "Lax" | "None" | "Unspecified";

export interface ExtractedCookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: ExtractedCookieSameSite;
}

export interface ExtractedLocalStorageEntry {
  name: string;
  value: string;
}

export interface ChromeSessionExtractionResult {
  origin: string;
  cookies: ExtractedCookieRecord[];
  localStorage: ExtractedLocalStorageEntry[];
  finalUrl?: string;
  authenticated?: boolean;
}

export interface CdpCookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  session?: boolean;
  sameSite?: string;
  partitionKey?: unknown;
}

export const DEFAULT_CHROME_COOKIE_ROOT_DOMAINS = [
  "google.com",
  "aistudio.google.com",
  "googleusercontent.com",
  "gstatic.com",
  "youtube.com",
] as const;

export const CHROME_COOKIE_ROOT_DOMAINS_BY_PROVIDER: Record<string, readonly string[]> = {
  "ai-studio": DEFAULT_CHROME_COOKIE_ROOT_DOMAINS,
  gemini: [
    "google.com",
    "gemini.google.com",
    "googleusercontent.com",
    "gstatic.com",
    "youtube.com",
  ],
  chatgpt: [
    "chatgpt.com",
    "openai.com",
    "oaistatic.com",
    "oaiusercontent.com",
  ],
  claude: [
    "claude.ai",
    "anthropic.com",
  ],
};

export function resolveChromeCookieRootDomains(providerId?: string): readonly string[] {
  const normalized = providerId?.trim().toLowerCase() || "ai-studio";
  const domains = CHROME_COOKIE_ROOT_DOMAINS_BY_PROVIDER[normalized];
  if (!domains) {
    throw new Error(`Unsupported external Chrome login provider: ${normalized}`);
  }
  return domains;
}

const SESSION_ARTIFACT_FILES = [
  "Current Session",
  "Current Tabs",
  "Last Session",
  "Last Tabs",
] as const;

const CHROMIUM_SINGLETON_FILES = [
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
] as const;

export function isAllowedChromeSessionHost(
  rawHostname: string,
  allowedRootDomains: readonly string[] = DEFAULT_CHROME_COOKIE_ROOT_DOMAINS,
): boolean {
  const hostname = rawHostname.trim().toLowerCase().replace(/^\.+/, "");
  if (!hostname
    || !/^[a-z0-9.-]+$/.test(hostname)
    || hostname.startsWith(".")
    || hostname.endsWith(".")
    || hostname.includes("..")) {
    return false;
  }
  try {
    const parsed = new URL(`https://${hostname}/`);
    if (parsed.hostname !== hostname
      || parsed.host !== hostname
      || parsed.username
      || parsed.password
      || parsed.pathname !== "/"
      || parsed.search
      || parsed.hash) {
      return false;
    }
  } catch {
    return false;
  }
  return allowedRootDomains.some((root) => hostname === root || hostname.endsWith(`.${root}`));
}

export function removeTemporaryChromeTabSessions(profileDir: string): void {
  const defaultProfile = join(profileDir, "Default");
  rmSync(join(defaultProfile, "Sessions"), { recursive: true, force: true });
  for (const name of SESSION_ARTIFACT_FILES) {
    rmSync(join(defaultProfile, name), { force: true });
  }
}

export function removeStaleChromeLockfiles(profileDir: string): void {
  for (const name of CHROMIUM_SINGLETON_FILES) {
    rmSync(join(profileDir, name), { force: true });
  }
}

export function normalizeCdpSameSite(raw?: string): ExtractedCookieSameSite {
  if (raw === "Strict") return "Strict";
  if (raw === "Lax") return "Lax";
  if (raw === "None") return "None";
  return "Unspecified";
}

export function sanitizeHeadlessChromeUserAgent(userAgent: string): string {
  if (typeof userAgent !== "string") return "";
  return userAgent.replace(/HeadlessChrome\//gi, "Chrome/");
}

export function isGoogleAuthTransitionUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "accounts.google.com") {
    return false;
  }
  if (parsed.searchParams.get("passive") === "true") {
    return true;
  }
  const path = parsed.pathname.toLowerCase();
  return (
    path.startsWith("/checkcookie") ||
    path.startsWith("/rotatecookies") ||
    path.startsWith("/rotatecookiespage") ||
    path.startsWith("/setsid") ||
    path.startsWith("/setosid") ||
    path.startsWith("/mergesession") ||
    path.startsWith("/listaccounts")
  );
}

export function isInteractiveExternalLoginUrl(rawUrl: string, providerId?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const normalizedProvider = providerId?.trim().toLowerCase() || "ai-studio";
  if (normalizedProvider === "chatgpt") {
    return parsed.hostname === "auth.openai.com"
      || parsed.hostname === "auth0.openai.com"
      || /^\/auth(?:\/|$)/i.test(parsed.pathname);
  }
  if (normalizedProvider === "claude") {
    if (parsed.hostname === "challenges.cloudflare.com" || parsed.hostname === "appleid.apple.com") {
      return true;
    }
    if (parsed.hostname === "claude.ai" || parsed.hostname.endsWith(".claude.ai")) {
      return /^\/(?:login|auth|oauth|magic-link)(?:\/|$)/i.test(parsed.pathname);
    }
    if (parsed.hostname === "accounts.google.com") {
      return !isGoogleAuthTransitionUrl(rawUrl);
    }
    return false;
  }
  const googleAuthHosts = new Set([
    "accounts.google.com",
    "accounts.youtube.com",
    "myaccount.google.com",
    "gds.google.com",
    "consent.google.com",
  ]);
  if (!googleAuthHosts.has(parsed.hostname)) return false;
  if (isGoogleAuthTransitionUrl(rawUrl)) {
    return false;
  }
  return true;
}

async function probeExtractedPageSignedInDom(
  page: Page,
  providerId?: string,
): Promise<boolean | null> {
  if (!page || typeof page.evaluate !== "function") return null;
  const normalizedProvider = providerId?.trim().toLowerCase() || "ai-studio";
  if (
    normalizedProvider !== "gemini" &&
    normalizedProvider !== "ai-studio" &&
    normalizedProvider !== "claude"
  ) {
    return null;
  }
  try {
    return await page.evaluate((prov) => {
      if (prov === "gemini") {
        const accountControl = Boolean(
          document.querySelector(
            'a[href*="accounts.google.com/SignOutOptions"], a[aria-label*="Google Account" i], img[alt*="Google Account" i], button[aria-label*="Google Account" i]',
          ),
        );
        const hasGuestPromptText = Array.from(
          document.querySelectorAll("a, button, span, div, p"),
        ).some((el) => {
          const text = (el.textContent || "").trim();
          return /sign in to save activity/i.test(text);
        });
        const signInButton = Boolean(
          document.querySelector(
            'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/InteractiveLogin"], a[href*="accounts.google.com/v3/signin"], a[aria-label*="Sign in" i], button[aria-label*="Sign in" i]',
          ) ||
            hasGuestPromptText ||
            Array.from(
              document.querySelectorAll(
                'a[href*="accounts.google.com"]:not([href*="SignOutOptions"]), button',
              ),
            ).some((el) => /^(?:sign in|log in|đăng nhập)$/i.test((el.textContent || "").trim())),
        );
        if (signInButton && !accountControl) return false;
        if (accountControl && !signInButton) return true;
        return null;
      }

      if (prov === "ai-studio") {
        const composer = Boolean(
          document.querySelector('textarea[aria-label="Enter a prompt"]'),
        );
        const signInButton = Boolean(
          document.querySelector(
            'a[href*="accounts.google.com"], button[aria-label*="Sign in" i]',
          ),
        );
        if (signInButton && !composer) return false;
        if (composer) return true;
        return null;
      }

      if (prov === "claude") {
        const hasChallenge = Boolean(
          document.querySelector(
            'iframe[src*="challenges.cloudflare.com"], #challenge-running, .cf-turnstile',
          ) || (document.title || "").toLowerCase().includes("just a moment"),
        );
        if (hasChallenge) return false;
        const userMenu = Boolean(
          document.querySelector('button[data-testid="user-menu-button"]'),
        );
        const composer = Boolean(
          document.querySelector(
            '[data-testid="chat-input"][contenteditable="true"], [data-testid="chat-input"][role="textbox"]',
          ),
        );
        const loginControl = Boolean(
          document.querySelector('a[href*="/login"], button[data-testid="login-button"]') ||
            Array.from(document.querySelectorAll("a, button")).some((el) =>
              /^(?:log in|sign in|sign up|continue with google|continue with email)$/i.test(
                (el.textContent || "").trim(),
              ),
            ),
        );
        if (loginControl && !userMenu && !composer) return false;
        if (userMenu || composer) return true;
        return null;
      }

      return null;
    }, normalizedProvider);
  } catch {
    return null;
  }
}

export function filterExtractedCdpCookies(
  cdpCookies: readonly CdpCookieRecord[],
  allowedRootDomains: readonly string[] = DEFAULT_CHROME_COOKIE_ROOT_DOMAINS,
): ExtractedCookieRecord[] {
  return (cdpCookies || [])
    .filter((cookie) => cookie
      && typeof cookie.name === "string"
      && typeof cookie.value === "string"
      && typeof cookie.domain === "string"
      && !cookie.partitionKey
      && isAllowedChromeSessionHost(cookie.domain, allowedRootDomains))
    .map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/",
      expires: cookie.session === true || !Number.isFinite(cookie.expires) ? -1 : cookie.expires,
      httpOnly: Boolean(cookie.httpOnly),
      secure: Boolean(cookie.secure),
      sameSite: normalizeCdpSameSite(cookie.sameSite),
    }));
}

export function filterExtractedStorageState(
  storageState: Awaited<ReturnType<BrowserContext["storageState"]>>,
  targetOrigin: string,
  allowedRootDomains: readonly string[] = DEFAULT_CHROME_COOKIE_ROOT_DOMAINS,
  cdpCookies?: readonly CdpCookieRecord[] | null,
): ChromeSessionExtractionResult {
  const cookies: ExtractedCookieRecord[] = Array.isArray(cdpCookies)
    ? filterExtractedCdpCookies(cdpCookies, allowedRootDomains)
    : (storageState.cookies || [])
        .filter((cookie) => !Object.prototype.hasOwnProperty.call(cookie, "partitionKey")
          && isAllowedChromeSessionHost(cookie.domain, allowedRootDomains))
        .map((cookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          expires: cookie.expires,
          httpOnly: cookie.httpOnly,
          secure: cookie.secure,
          sameSite: cookie.sameSite,
        }));

  const originEntry = (storageState.origins || []).find((entry) => entry.origin === targetOrigin);
  const localStorage: ExtractedLocalStorageEntry[] = originEntry
    ? originEntry.localStorage.map((item) => ({ name: item.name, value: item.value }))
    : [];

  return {
    origin: targetOrigin,
    cookies,
    localStorage,
  };
}

async function readAllCdpCookies(
  context: BrowserContext,
  existingPage?: Page,
): Promise<CdpCookieRecord[] | null> {
  let page = existingPage;
  let createdPage = false;
  try {
    if (!page || page.isClosed()) {
      page = context.pages().find((candidate) => !candidate.isClosed());
    }
    if (!page) {
      page = await context.newPage();
      createdPage = true;
    }
    const cdpSession = await context.newCDPSession(page);
    try {
      const response = await cdpSession.send("Storage.getCookies") as {
        cookies?: CdpCookieRecord[];
      };
      if (Array.isArray(response?.cookies)) {
        return response.cookies;
      }
    } catch {
      const fallback = await cdpSession.send("Network.getAllCookies") as {
        cookies?: CdpCookieRecord[];
      };
      if (Array.isArray(fallback?.cookies)) {
        return fallback.cookies;
      }
    } finally {
      await cdpSession.detach().catch(() => {});
    }
  } catch {
    return null;
  } finally {
    if (createdPage && page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
  return null;
}

export async function extractChromeProfileSession(options: {
  profileDir: string;
  targetUrl: string;
  providerId?: string;
  chromeExecutablePath?: string;
  timeoutMs?: number;
  refreshOnline?: boolean;
  refreshWaitMs?: number;
}): Promise<ChromeSessionExtractionResult> {
  const profileDir = options.profileDir.trim();
  if (!profileDir || !existsSync(profileDir) || !statSync(profileDir).isDirectory()) {
    throw new Error(`Chrome login profile directory does not exist: ${profileDir}`);
  }
  const allowedRootDomains = resolveChromeCookieRootDomains(options.providerId);
  const targetParsed = new URL(options.targetUrl);
  if (targetParsed.protocol !== "https:" || !isAllowedChromeSessionHost(targetParsed.hostname, allowedRootDomains)) {
    throw new Error(`Unsupported external login target origin: ${targetParsed.origin}`);
  }

  const executablePath = (options.chromeExecutablePath?.trim() || defaultChromeExecutable()).trim();
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(`Google Chrome executable was not found: ${executablePath}`);
  }

  removeStaleChromeLockfiles(profileDir);
  removeTemporaryChromeTabSessions(profileDir);

  const timeoutMs = options.timeoutMs ?? 30_000;
  const refreshOnline = options.refreshOnline === true;
  const refreshWaitMs = Math.max(2_000, Math.min(options.refreshWaitMs ?? 15_000, Math.min(timeoutMs, 30_000)));
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath,
      headless: true,
      chromiumSandbox: true,
      offline: !refreshOnline,
      serviceWorkers: refreshOnline ? "allow" : "block",
      ignoreDefaultArgs: [
        "--no-sandbox",
        "--enable-automation",
        "--password-store=basic",
        "--use-mock-keychain",
      ],
      args: [
        "--disable-background-mode",
        ...(refreshOnline ? [] : ["--disable-background-networking"]),
        "--no-first-run",
        "--no-default-browser-check",
        ...(refreshOnline ? [] : ["--restore-last-session"]),
      ],
      timeout: timeoutMs,
    });

    let activePage: Page | undefined;
    let finalUrl: string | undefined;
    let authenticated: boolean | undefined;

    if (refreshOnline) {
      activePage = context.pages().find((candidate) => !candidate.isClosed()) ?? await context.newPage();
      try {
        const cdp = await context.newCDPSession(activePage);
        try {
          let rawUa = await activePage.evaluate(() => navigator.userAgent).catch(() => "");
          if (!rawUa) {
            const versionInfo = await cdp.send("Browser.getVersion").catch(() => null) as { userAgent?: string } | null;
            rawUa = versionInfo?.userAgent || "";
          }
          if (rawUa && /HeadlessChrome\//i.test(rawUa)) {
            await cdp.send("Network.setUserAgentOverride", {
              userAgent: sanitizeHeadlessChromeUserAgent(rawUa),
            });
          }
        } finally {
          await cdp.detach().catch(() => {});
        }
      } catch {}

      await activePage.goto(options.targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: refreshWaitMs,
      }).catch(() => {});
      const settleDeadline = Date.now() + Math.min(refreshWaitMs, 8_000);
      let reachedTargetAt: number | null = null;
      let interactiveLoginSince: number | null = null;
      while (Date.now() < settleDeadline && !activePage.isClosed()) {
        const currentUrl = activePage.url() || "";
        if (isInteractiveExternalLoginUrl(currentUrl, options.providerId)) {
          reachedTargetAt = null;
          if (interactiveLoginSince === null) {
            interactiveLoginSince = Date.now();
          } else if (Date.now() - interactiveLoginSince >= 2_000) {
            const loginPromptState = await activePage.evaluate(() => ({
              ready: document.readyState === "complete",
              hasInput: Boolean(document.querySelector('input[type="email"], input[type="password"]')),
            })).catch(() => null);
            if (loginPromptState?.ready || loginPromptState?.hasInput) {
              break;
            }
          }
        } else {
          interactiveLoginSince = null;
          try {
            if (new URL(currentUrl).origin === targetParsed.origin) {
              if (reachedTargetAt === null) {
                reachedTargetAt = Date.now();
              } else if (Date.now() - reachedTargetAt >= 2_500) {
                break;
              }
            }
          } catch {}
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      finalUrl = activePage.url() || "";
      const onTargetOrigin = (() => {
        try {
          return new URL(finalUrl).origin === targetParsed.origin;
        } catch {
          return false;
        }
      })();
      authenticated = onTargetOrigin && !isInteractiveExternalLoginUrl(finalUrl, options.providerId);
      const normalizedProvider = options.providerId?.trim().toLowerCase() || "ai-studio";
      if (
        authenticated &&
        (normalizedProvider === "gemini" ||
          normalizedProvider === "ai-studio" ||
          normalizedProvider === "claude")
      ) {
        const domSignedIn = await probeExtractedPageSignedInDom(activePage, options.providerId);
        if (domSignedIn === false) {
          authenticated = false;
        }
      }
    } else {
      await context.setOffline(true);
    }

    const cdpCookies = await readAllCdpCookies(context, activePage);
    const storageState = await context.storageState();
    const result = filterExtractedStorageState(
      storageState,
      targetParsed.origin,
      allowedRootDomains,
      cdpCookies,
    );
    return {
      ...result,
      ...(finalUrl !== undefined ? { finalUrl } : {}),
      ...(authenticated !== undefined ? { authenticated } : {}),
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
}
