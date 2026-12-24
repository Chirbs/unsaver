"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const Core = require("../src/tiktok-capture-core.js");
const Instagram = require("../src/core.js");

const MESSAGE = "unsaver-tiktok-settings";
const tick = () => new Promise((resolve) => setImmediate(resolve));

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.style = {};
    this.classList = { toggle() {} };
    this.textContent = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
  }

  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, listener) {
    (this.listeners[name] || (this.listeners[name] = [])).push(listener);
  }
  click() { return Promise.all((this.listeners.click || []).map((listener) => listener())); }
  remove() { this.removed = true; }
}

function findById(root, id) {
  if (root.id === id) return root;
  for (const child of root.children || []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function findByText(root, text) {
  if (root.tagName === "BUTTON" && root.textContent === text) return root;
  for (const child of root.children || []) {
    const found = findByText(child, text);
    if (found) return found;
  }
  return null;
}

function loadBridge(stored) {
  const posted = [];
  const writes = [];
  const listeners = {};
  let storageListener;
  const sandbox = {
    console,
    location: { origin: "https://www.tiktok.com" },
    window: {
      postMessage: (data, origin) => posted.push({ data, origin }),
      addEventListener: (name, listener) => {
        (listeners[name] || (listeners[name] = [])).push(listener);
      }
    },
    chrome: {
      storage: {
        local: {
          get: async (defaults) => ({ ...defaults, ...stored }),
          set: async (values) => {
            writes.push(values);
            Object.assign(stored, values);
          }
        },
        onChanged: { addListener: (listener) => { storageListener = listener; } }
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve("../src/tiktok-settings.js"), "utf8"), sandbox);
  return { posted, writes, listeners, stored, storageListener: () => storageListener };
}

test("TikTok settings bridge reads, requests and saves only TikTok keys", async () => {
  const bridge = loadBridge({ tiktokKeepFirst: 2, tiktokKeepLast: 3, tiktokRemoveLast: 0 });
  await tick();
  const initial = bridge.posted.find((entry) => entry.data.kind === "settings");
  assert.deepEqual({ ...initial.data.settings }, {
    tiktokKeepFirst: 2,
    tiktokKeepLast: 3,
    tiktokRemoveLast: 0
  });
  assert.equal(initial.origin, "https://www.tiktok.com");

  const message = bridge.listeners.message[0];
  message({ origin: "https://www.tiktok.com", data: { source: MESSAGE, kind: "request" } });
  await tick();
  assert.ok(bridge.posted.filter((entry) => entry.data.kind === "settings").length >= 2);

  message({
    origin: "https://www.tiktok.com",
    data: {
      source: MESSAGE,
      kind: "save",
      settings: { tiktokKeepFirst: 4, tiktokKeepLast: 0, tiktokRemoveLast: 5 }
    }
  });
  await tick();
  assert.deepEqual({ ...bridge.writes[0] }, {
    tiktokKeepFirst: 4,
    tiktokKeepLast: 0,
    tiktokRemoveLast: 5
  });
  assert.equal(Object.hasOwn(bridge.stored, "keepFirst"), false);

  bridge.stored.tiktokRemoveLast = 7;
  bridge.storageListener()({ tiktokRemoveLast: { oldValue: 5, newValue: 7 } }, "local");
  await tick();
  const changed = bridge.posted.filter((entry) => entry.data.kind === "settings").at(-1);
  assert.equal(changed.data.settings.tiktokRemoveLast, 7);
});

test("popup saves TikTok settings independently from Instagram settings", async () => {
  const ids = [
    "delay", "fast-mode", "keep-first", "keep-last", "remove-last",
    "tiktok-keep-first", "tiktok-keep-last", "tiktok-remove-last", "save", "settings-status"
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, new FakeElement(id === "save" ? "button" : "input")]));
  const stored = {
    delayMs: 1500,
    keepFirst: 1,
    keepLast: 2,
    removeLast: 0,
    fastMode: false,
    tiktokKeepFirst: 4,
    tiktokKeepLast: 5,
    tiktokRemoveLast: 0
  };
  const writes = [];
  const sandbox = {
    console,
    document: { getElementById: (id) => elements[id] || null },
    InstagramUnsaverCore: Instagram,
    chrome: {
      storage: {
        local: {
          get: async () => ({ ...stored }),
          set: async (values) => { writes.push(values); Object.assign(stored, values); }
        }
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve("../src/popup.js"), "utf8"), sandbox);
  await tick();
  assert.equal(elements["tiktok-keep-first"].value, "4");
  elements["tiktok-keep-first"].value = "6";
  elements["tiktok-keep-last"].value = "7";
  elements["tiktok-remove-last"].value = "0";
  await elements.save.click();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].keepFirst, 1);
  assert.equal(writes[0].keepLast, 2);
  assert.equal(writes[0].removeLast, 0);
  assert.equal(writes[0].tiktokKeepFirst, 6);
  assert.equal(writes[0].tiktokKeepLast, 7);
  assert.equal(writes[0].tiktokRemoveLast, 0);

  elements["tiktok-remove-last"].value = "2";
  await elements.save.click();
  assert.equal(writes.length, 1, "quick mode plus retention must not be saved");
  assert.match(elements["settings-status"].textContent, /TikTok пробного режима/);
});

function loadPanel(overrides = {}) {
  const body = new FakeElement("body");
  const document = { body, createElement: (tag) => new FakeElement(tag) };
  const listeners = {};
  const posted = [];
  const sandbox = {
    console,
    document,
    location: {
      hostname: "www.tiktok.com",
      pathname: "/@own-user",
      origin: "https://www.tiktok.com"
    },
    TikTokCaptureCore: overrides.core || Core,
    setInterval: () => 1,
    setTimeout: () => 1,
    clearTimeout: () => {},
    AbortController,
    URL,
    Blob: class Blob {}
  };
  sandbox.window = sandbox;
  sandbox.fetch = overrides.fetch || (async () => { throw new Error("panel test must not fetch"); });
  sandbox.postMessage = (data, origin) => posted.push({ data, origin });
  sandbox.addEventListener = (name, listener) => {
    (listeners[name] || (listeners[name] = [])).push(listener);
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve("../src/tiktok-content.js"), "utf8"), sandbox);
  return { body, listeners, posted };
}

test("TikTok panel applies isolated-bridge settings and persists panel edits", () => {
  const panel = loadPanel();
  const first = findById(panel.body, "unsaver-tiktok-keep-first");
  const last = findById(panel.body, "unsaver-tiktok-keep-last");
  const quick = findById(panel.body, "unsaver-tiktok-remove-last");
  assert.ok(first && last && quick, "TikTok settings controls should be created");
  assert.equal(first.value, "0");

  panel.listeners.message[0]({
    source: null,
    data: {
      source: MESSAGE,
      kind: "settings",
      settings: { tiktokKeepFirst: 2, tiktokKeepLast: 0, tiktokRemoveLast: 0 }
    }
  });
  assert.equal(first.value, "2");
  assert.equal(last.value, "0");
  assert.equal(quick.value, "0");

  first.value = "0";
  first.listeners.change[0]();
  const saved = panel.posted.find((entry) => entry.data.kind === "save");
  assert.deepEqual({ ...saved.data.settings }, {
    tiktokKeepFirst: 0,
    tiktokKeepLast: 0,
    tiktokRemoveLast: 0
  });
  assert.equal(typeof findByText(panel.body, "Удалить вообще всё").click, "function");
});

test("TikTok panel serializes starts while initial settings are loading", async () => {
  let finishCapture;
  const capture = new Promise((resolve) => { finishCapture = resolve; });
  let collectCalls = 0;
  let removalCalls = 0;
  const core = {
    ...Core,
    collectLists: () => {
      collectCalls += 1;
      return capture;
    },
    removeAllFavorites: async () => {
      removalCalls += 1;
      return { complete: true, errors: [], unsaved: 0 };
    },
    removeOutsideCollections: async () => {
      removalCalls += 1;
      return { complete: true, errors: [], unsaved: 0 };
    }
  };
  const panel = loadPanel({ core });
  const start = findByText(panel.body, "Собрать списки");
  const remove = findByText(panel.body, "Удалить вообще всё");
  const firstClick = start.click();
  assert.equal(start.disabled, true);
  assert.equal(remove.disabled, true);
  const secondClick = remove.click();

  panel.listeners.message[0]({
    source: null,
    data: {
      source: MESSAGE,
      kind: "settings",
      settings: { tiktokKeepFirst: 0, tiktokKeepLast: 0, tiktokRemoveLast: 0 }
    }
  });
  finishCapture({
    complete: true,
    collections: 0,
    favoritesPages: 1,
    favorites: 0,
    favoritesTotal: "",
    errors: []
  });
  await Promise.all([firstClick, secondClick]);
  assert.equal(collectCalls, 1);
  assert.equal(removalCalls, 0);
  assert.equal(start.disabled, false);
});
