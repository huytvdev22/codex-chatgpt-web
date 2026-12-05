"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CLIENT_HINTS_PRELOAD_ID = "codex-chrome-client-hints";
const DEFAULT_PRELOAD_PATH = path.join(__dirname, "chrome-client-hints-preload.cjs");
const PATCHED_SESSIONS = new WeakSet();

/**
 * Tách thông tin phiên bản Chrome (`full` và `major`) từ chuỗi User-Agent.
 */
function parseChromeVersionFromUserAgent(userAgent) {
  if (typeof userAgent !== "string") return null;
  const match = userAgent.match(/Chrome\/(\d+(?:\.\d+)*)/i);
  if (!match || !match[1]) return null;
  const full = match[1];
  const major = full.split(".")[0] || "";
  if (!major) return null;
  return { full, major };
}

/**
 * Bổ sung brand `"Google Chrome"` vào giá trị header `Sec-CH-UA` hoặc `Sec-CH-UA-Full-Version-List`
 * nếu chưa có, giữ nguyên thứ tự các brand gốc của Chromium.
 */
function appendGoogleChromeBrandHeader(headerValue, version) {
  if (typeof headerValue !== "string" || !headerValue.trim() || !version) return headerValue;
  if (/"Google Chrome"\s*;/i.test(headerValue)) return headerValue;
  return `${headerValue.trim()}, "Google Chrome";v="${version}"`;
}

/**
 * Chuẩn hóa cặp header `sec-ch-ua` và `sec-ch-ua-full-version-list` trong requestHeaders.
 */
function applyChromeClientHintsHeaders(requestHeaders, versionInfo) {
  if (!requestHeaders || typeof requestHeaders !== "object" || !versionInfo) {
    return { headers: requestHeaders, changed: false };
  }
  let changed = false;
  const nextHeaders = { ...requestHeaders };

  for (const key of Object.keys(nextHeaders)) {
    const lower = key.toLowerCase();
    if (lower === "sec-ch-ua" && typeof nextHeaders[key] === "string") {
      const updated = appendGoogleChromeBrandHeader(nextHeaders[key], versionInfo.major);
      if (updated !== nextHeaders[key]) {
        nextHeaders[key] = updated;
        changed = true;
      }
    } else if (lower === "sec-ch-ua-full-version-list" && typeof nextHeaders[key] === "string") {
      const updated = appendGoogleChromeBrandHeader(nextHeaders[key], versionInfo.full);
      if (updated !== nextHeaders[key]) {
        nextHeaders[key] = updated;
        changed = true;
      }
    }
  }

  return { headers: changed ? nextHeaders : requestHeaders, changed };
}

/**
 * Đồng bộ Client Hints (`Sec-CH-UA` trên HTTP header và `navigator.userAgentData` trong DOM)
 * cho một Electron `session`, đảm bảo không gắn lặp lại trên cùng một session.
 */
function applyChromeClientHintsToSession(browserSession, {
  userAgent = null,
  preloadPath = DEFAULT_PRELOAD_PATH,
} = {}) {
  if (!browserSession || typeof browserSession !== "object") return false;
  if (PATCHED_SESSIONS.has(browserSession)) return true;

  const rawUa = typeof userAgent === "string" && userAgent.trim()
    ? userAgent
    : (typeof browserSession.getUserAgent === "function" ? browserSession.getUserAgent() : "");
  const versionInfo = parseChromeVersionFromUserAgent(rawUa);
  if (!versionInfo) return false;

  PATCHED_SESSIONS.add(browserSession);

  if (typeof browserSession.webRequest?.onBeforeSendHeaders === "function") {
    browserSession.webRequest.onBeforeSendHeaders({ urls: ["https://*/*"] }, (details, callback) => {
      const { headers, changed } = applyChromeClientHintsHeaders(details?.requestHeaders, versionInfo);
      callback(changed ? { requestHeaders: headers } : { cancel: false });
    });
  }

  if (typeof browserSession.registerPreloadScript === "function" && preloadPath && fs.existsSync(preloadPath)) {
    try {
      const existing = typeof browserSession.getPreloadScripts === "function"
        ? browserSession.getPreloadScripts()
        : [];
      const alreadyRegistered = Array.isArray(existing)
        && existing.some((entry) => entry && entry.id === CLIENT_HINTS_PRELOAD_ID);
      if (!alreadyRegistered) {
        browserSession.registerPreloadScript({
          id: CLIENT_HINTS_PRELOAD_ID,
          type: "frame",
          filePath: preloadPath,
        });
      }
    } catch {}
  }

  return true;
}

module.exports = {
  CLIENT_HINTS_PRELOAD_ID,
  appendGoogleChromeBrandHeader,
  applyChromeClientHintsHeaders,
  applyChromeClientHintsToSession,
  parseChromeVersionFromUserAgent,
};
