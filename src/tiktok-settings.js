(() => {
  "use strict";

  // This file runs in the isolated world. The capture/removal panel runs in
  // TikTok's MAIN world and cannot use chrome.storage directly.
  const MESSAGE = "unsaver-tiktok-settings";
  const DEFAULTS = {
    tiktokKeepFirst: 0,
    tiktokKeepLast: 0,
    tiktokRemoveLast: 0
  };
  const KEYS = Object.keys(DEFAULTS);

  function normalize(values) {
    if (!values || typeof values !== "object") return null;
    const result = {};
    for (const key of KEYS) {
      const value = Number(values[key]);
      if (!Number.isInteger(value) || value < 0) return null;
      result[key] = Math.min(1000000, value);
    }
    return result;
  }

  function post(kind, settings) {
    try {
      const origin = location.origin && location.origin !== "null" ? location.origin : "*";
      window.postMessage({ source: MESSAGE, kind, settings }, origin);
    } catch (_) {
      // A missing bridge must not affect TikTok or the capture panel.
    }
  }

  async function sendStored() {
    if (!globalThis.chrome || !chrome.storage || !chrome.storage.local) return;
    try {
      const stored = await chrome.storage.local.get(DEFAULTS);
      const settings = normalize(stored);
      if (settings) post("settings", settings);
    } catch (_) {
      // Defaults in the MAIN-world panel remain usable.
    }
  }

  window.addEventListener("message", (event) => {
    if (event.origin && event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.source !== MESSAGE) return;
    if (data.kind === "request") {
      sendStored();
      return;
    }
    if (data.kind !== "save" || !globalThis.chrome || !chrome.storage || !chrome.storage.local) return;
    const settings = normalize(data.settings);
    if (!settings) return;
    try {
      const result = chrome.storage.local.set(settings);
      if (result && result.catch) result.catch(() => {});
    } catch (_) {
      // The in-memory panel value still applies to the current run.
    }
  });

  if (globalThis.chrome && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !KEYS.some((key) => changes[key])) return;
      sendStored();
    });
  }

  sendStored();
})();
