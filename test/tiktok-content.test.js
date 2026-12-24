"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const Core = require("../src/tiktok-capture-core.js");

function loadContentScript(fetchImpl) {
  const context = {
    console,
    URL,
    URLSearchParams,
    Promise,
    TikTokCaptureCore: Core,
    location: {
      hostname: "www.tiktok.com",
      pathname: "/login",
      origin: "https://www.tiktok.com"
    },
    document: { cookie: "" },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    fetch: fetchImpl,
    addEventListener: () => {},
    postMessage: () => {}
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(require.resolve("../src/tiktok-content.js"), "utf8"),
    context,
    { filename: "tiktok-content.js" }
  );
  return context;
}

test("TikTok capture hook leaves non-recording fetch promises untouched", () => {
  const nativePromise = Promise.resolve({ ok: true });
  const context = loadContentScript(() => nativePromise);
  const result = context.fetch(
    "https://www.tiktok.com/api/item/collect/?action=2",
    { method: "POST" }
  );
  assert.strictEqual(result, nativePromise);
});

test("TikTok capture hook composes with a later page signing wrapper", async () => {
  let nativeUrl = "";
  const nativePromise = Promise.resolve({ ok: true });
  const context = loadContentScript((url) => {
    nativeUrl = String(url);
    return nativePromise;
  });
  const captureHook = context.fetch;
  context.fetch = function (input, init) {
    return captureHook.call(this, `${input}&X-Bogus=page-signed`, init);
  };
  const result = context.fetch("https://www.tiktok.com/api/item/collect/?action=2", {
    method: "POST"
  });
  assert.strictEqual(result, nativePromise);
  await result;
  assert.match(nativeUrl, /X-Bogus=page-signed/);
});
