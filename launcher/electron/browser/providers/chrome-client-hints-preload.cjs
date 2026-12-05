"use strict";

const { webFrame } = require("electron");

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

try {
  const versionInfo = extractChromeVersion(typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (versionInfo && webFrame && typeof webFrame.executeJavaScript === "function") {
    void webFrame.executeJavaScript(buildClientHintsPatchScript(versionInfo)).catch(() => {});
  }
} catch {}
