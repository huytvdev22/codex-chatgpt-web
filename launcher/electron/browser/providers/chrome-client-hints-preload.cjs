"use strict";

function loadWebFrame() {
  try {
    return require("electron")?.webFrame || null;
  } catch {
    return null;
  }
}

function extractChromeVersion(userAgent) {
  if (typeof userAgent !== "string") return null;
  const match = userAgent.match(/Chrome\/(\d+(?:\.\d+)*)/i);
  if (!match || !match[1]) return null;
  const full = match[1];
  const major = full.split(".")[0] || "";
  if (!major) return null;
  return { full, major };
}

function buildClientHintsPatchScript(versionInfo) {
  const majorJson = JSON.stringify(versionInfo.major);
  const fullJson = JSON.stringify(versionInfo.full);
  return `(() => {
    try {
      const uad = navigator.userAgentData;
      if (!uad) return;
      const proto = Object.getPrototypeOf(uad);
      if (!proto || proto.__codexPatchedClientHints) return;
      Object.defineProperty(proto, "__codexPatchedClientHints", {
        value: true,
        configurable: false,
        enumerable: false,
        writable: false,
      });

      const majorVersion = ${majorJson};
      const fullVersion = ${fullJson};
      const patchBrandList = (list, targetVersion) => {
        if (!Array.isArray(list)) return list;
        const next = list.map((item) => (item && typeof item === "object" ? { ...item } : item));
        if (!next.some((item) => item && item.brand === "Google Chrome")) {
          next.push({ brand: "Google Chrome", version: targetVersion });
        }
        return next;
      };

      const origBrandsDesc = Object.getOwnPropertyDescriptor(proto, "brands");
      if (origBrandsDesc && typeof origBrandsDesc.get === "function") {
        Object.defineProperty(proto, "brands", {
          configurable: true,
          enumerable: true,
          get() {
            return patchBrandList(origBrandsDesc.get.call(this), majorVersion);
          },
        });
      }

      const origGetHighEntropy = proto.getHighEntropyValues;
      if (typeof origGetHighEntropy === "function") {
        proto.getHighEntropyValues = async function(hints) {
          const result = await origGetHighEntropy.call(this, hints);
          if (!result || typeof result !== "object") return result;
          const patched = { ...result };
          if (Array.isArray(patched.brands)) {
            patched.brands = patchBrandList(patched.brands, majorVersion);
          }
          if (Array.isArray(patched.fullVersionList)) {
            const chromiumEntry = patched.fullVersionList.find((item) => item && item.brand === "Chromium");
            const targetFull = (chromiumEntry && chromiumEntry.version) || fullVersion;
            patched.fullVersionList = patchBrandList(patched.fullVersionList, targetFull);
          }
          return patched;
        };
      }

      const origToJSON = proto.toJSON;
      if (typeof origToJSON === "function") {
        proto.toJSON = function() {
          const result = origToJSON.call(this);
          if (result && typeof result === "object" && Array.isArray(result.brands)) {
            return { ...result, brands: patchBrandList(result.brands, majorVersion) };
          }
          return result;
        };
      }
    } catch {}
  })();`;
}

/**
 * Bổ sung các API chuẩn của Google Chrome trên `window.chrome` (`loadTimes`, `csi`, `app`)
 * khi Electron khởi tạo object `window.chrome` rỗng, giúp đồng bộ fingerprint với Client Hints.
 */
function buildChromeRuntimeShimScript() {
  return `(() => {
    try {
      if (typeof window === "undefined") return;
      if (!window.chrome || typeof window.chrome !== "object") {
        Object.defineProperty(window, "chrome", {
          value: {},
          configurable: true,
          enumerable: true,
          writable: true,
        });
      }
      const chromeObj = window.chrome;
      if (chromeObj.__codexPatchedChromeRuntime) return;
      Object.defineProperty(chromeObj, "__codexPatchedChromeRuntime", {
        value: true,
        configurable: false,
        enumerable: false,
        writable: false,
      });

      const readNavigationTiming = () => {
        try {
          const entries = typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
            ? performance.getEntriesByType("navigation")
            : null;
          return Array.isArray(entries) && entries.length > 0 ? entries[0] : null;
        } catch {
          return null;
        }
      };

      if (typeof chromeObj.loadTimes !== "function") {
        chromeObj.loadTimes = function loadTimes() {
          const originMs = typeof performance !== "undefined" && Number.isFinite(performance.timeOrigin)
            ? performance.timeOrigin
            : Date.now();
          const nav = readNavigationTiming();
          const toSec = (offsetMs) => Math.round((originMs + Math.max(0, Number(offsetMs) || 0))) / 1000;
          const protocol = (nav && typeof nav.nextHopProtocol === "string" && nav.nextHopProtocol) || "h2";
          return {
            requestTime: toSec(nav?.requestStart || 0),
            startLoadTime: toSec(nav?.fetchStart || 0),
            commitLoadTime: toSec(nav?.responseStart || 0),
            finishDocumentLoadTime: toSec(nav?.domContentLoadedEventEnd || 0),
            finishLoadTime: toSec(nav?.loadEventEnd || 0),
            firstPaintTime: 0,
            firstPaintAfterLoadTime: 0,
            navigationType: "Other",
            wasFetchedViaSpdy: protocol === "h2" || protocol === "h3",
            wasNpnNegotiated: true,
            npnNegotiatedProtocol: protocol,
            wasAlternateProtocolAvailable: false,
            connectionInfo: protocol,
          };
        };
      }

      if (typeof chromeObj.csi !== "function") {
        chromeObj.csi = function csi() {
          const originMs = typeof performance !== "undefined" && Number.isFinite(performance.timeOrigin)
            ? performance.timeOrigin
            : Date.now();
          const nav = readNavigationTiming();
          const nowMs = typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : 0;
          return {
            startE: Math.round(originMs),
            onloadT: Math.round(originMs + (Number(nav?.domContentLoadedEventEnd) || 0)),
            pageT: Math.max(0, nowMs),
            tran: 15,
          };
        };
      }

      if (!chromeObj.app || typeof chromeObj.app !== "object") {
        const installStateEnum = {
          DISABLED: "disabled",
          INSTALLED: "installed",
          NOT_INSTALLED: "not_installed",
        };
        const runningStateEnum = {
          CANNOT_RUN: "cannot_run",
          READY_TO_RUN: "ready_to_run",
          RUNNING: "running",
        };
        chromeObj.app = {
          isInstalled: false,
          getDetails: function getDetails() { return null; },
          getIsInstalled: function getIsInstalled() { return false; },
          installState: function installState(callback) {
            if (typeof callback === "function") callback(installStateEnum.NOT_INSTALLED);
          },
          runningState: function runningState() { return runningStateEnum.CANNOT_RUN; },
          InstallState: installStateEnum,
          RunningState: runningStateEnum,
        };
      }
    } catch {}
  })();`;
}

try {
  const webFrame = loadWebFrame();
  if (webFrame && typeof webFrame.executeJavaScript === "function") {
    const versionInfo = extractChromeVersion(typeof navigator !== "undefined" ? navigator.userAgent : "");
    const scripts = [];
    if (versionInfo) scripts.push(buildClientHintsPatchScript(versionInfo));
    scripts.push(buildChromeRuntimeShimScript());
    void webFrame.executeJavaScript(scripts.join("\n")).catch(() => {});
  }
} catch {}

if (typeof module === "object" && module && module.exports) {
  module.exports = {
    buildChromeRuntimeShimScript,
    buildClientHintsPatchScript,
    extractChromeVersion,
  };
}
