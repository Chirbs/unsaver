"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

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
    this.hidden = false;
  }

  append(...children) {
    this.children.push(...children);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  addEventListener(name, listener) {
    (this.listeners[name] || (this.listeners[name] = [])).push(listener);
  }

  click() {
    return Promise.all((this.listeners.click || []).map((listener) => listener()));
  }

  remove() {
    this.removed = true;
  }
}

function findButton(root, text) {
  if (root.tagName === "BUTTON" && root.textContent === text) return root;
  for (const child of root.children) {
    const found = findButton(child, text);
    if (found) return found;
  }
  return null;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("storage changes from another tab do not reconfigure an active Instagram run", async () => {
  const source = fs.readFileSync(require.resolve("../src/content.js"), "utf8");
  const body = new FakeElement("body");
  const document = {
    body,
    createElement: (tag) => new FakeElement(tag)
  };
  let storageListener;
  const clients = [];
  const firstRun = deferred();
  const clientOptions = [];

  class FakeClient {
    constructor(options) {
      this.options = options;
      this.cancelled = false;
      clients.push(this);
      clientOptions.push(options);
    }

    run() {
      if (clients.length === 1) return firstRun.promise;
      return Promise.resolve({ total: 1, remove: 1, unsaved: 1, skipped: 0, kept: 0, limit: 1 });
    }

    cancel() {
      this.cancelled = true;
    }
  }

  const Core = {
    DEFAULT_DELAY_MS: 1500,
    DEFAULT_LIST_DELAY_MS: 50,
    FAST_DELAY_MS: 250,
    FAST_LIST_DELAY_MS: 25,
    FAST_MAX_REQUESTS_PER_WINDOW: 600,
    MAX_KEEP_COUNT: 1000000,
    normalizeDelay: (value) => Math.min(10000, Math.max(500, Number(value) || 1500)),
    normalizeListDelay: (value) => Math.min(10000, Math.max(0, Number(value) || 50)),
    normalizeCount: (value) => Math.min(1000000, Math.max(0, Number(value) || 0)),
    readCookie: () => "",
    UnsaverClient: FakeClient
  };
  const sandbox = {
    console,
    document,
    location: { pathname: "/account/saved" },
    InstagramUnsaverCore: Core,
    chrome: {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {}
        },
        onChanged: {
          addListener: (listener) => { storageListener = listener; }
        }
      },
      runtime: { getManifest: () => ({ version: "test" }) }
    },
    window: { confirm: () => true },
    setInterval: () => 0,
    setTimeout: () => 0,
    URL,
    Blob: class Blob {}
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "src/content.js" });
  await new Promise((resolve) => setImmediate(resolve));

  const start = findButton(body, "Удалить сохранённые");
  assert.ok(start, "Instagram panel should be created");
  const firstClick = start.click();
  while (clients.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof storageListener, "function");

  storageListener({
    fastMode: { oldValue: false, newValue: true },
    delayMs: { oldValue: 1500, newValue: 250 },
    keepFirst: { oldValue: 0, newValue: 7 }
  }, "local");
  firstRun.resolve({ total: 1, remove: 1, unsaved: 1, skipped: 0, kept: 0, limit: 1 });
  await firstClick;

  await start.click();
  assert.equal(clientOptions.length, 2);
  assert.equal(clientOptions[1].fastMode, false);
  assert.equal(clientOptions[1].delayMs, 1500);
  assert.equal(clientOptions[1].keepFirst, 0);
});
