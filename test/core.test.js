"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../src/core.js");

function jsonResponse(status, payload, headers) {
  const responseHeaders = Object.fromEntries(
    Object.entries(headers || {}).map(([key, value]) => [key.toLowerCase(), value])
  );
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => responseHeaders[name.toLowerCase()] || null },
    text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload))
  };
}

function clientWithFetch(fetchImpl, options) {
  return new Core.UnsaverClient({
    fetchImpl,
    getCsrfToken: () => "test-csrf",
    delayMs: 0,
    listDelayMs: 0,
    maxRequestsPerWindow: 1000,
    sleepImpl: async () => {},
    ...options
  });
}

test("readCookie reads and decodes a cookie without losing equals signs", () => {
  assert.equal(
    Core.readCookie("csrftoken", "sessionid=secret; csrftoken=abc%3D123%3D; other=x"),
    "abc=123="
  );
  assert.equal(Core.readCookie("missing", "a=b"), "");
});

test("extractMediaId supports current and GraphQL-shaped saved items", () => {
  assert.equal(Core.extractMediaId({ media: { pk: 123456, id: "123456_789" } }), "123456");
  assert.equal(Core.extractMediaId({ node: { id: "987654" } }), "987654");
  assert.equal(Core.extractMediaId({ media_id: "555" }), "555");
  assert.equal(Core.extractMediaId({ media: null }), "");
});

test("parseJsonPreservingIds keeps large numeric media IDs exact", () => {
  const parsed = Core.parseJsonPreservingIds('{"pk":3512345678901234567}');
  assert.equal(parsed.pk, "3512345678901234567");
});

test("extractMediaId recovers exact digits from a string id after numeric rounding", () => {
  const rounded = JSON.parse('{"pk":3512345678901234567}').pk;
  const item = { media: { pk: rounded, id: "3512345678901234567_123" } };
  assert.equal(Core.extractMediaId(item), "3512345678901234567");
});

test("extractMediaId refuses an unsafe numeric ID without an exact alternative", () => {
  const rounded = JSON.parse('{"pk":3512345678901234567}').pk;
  assert.throws(
    () => Core.extractMediaId({ media: { pk: rounded } }),
    /точного строкового представления/
  );
});

test("parseSavedPage reads items and a next cursor", () => {
  const parsed = Core.parseSavedPage({
    items: [{ media: { pk: 1 } }],
    more_available: true,
    next_max_id: "cursor-1"
  });
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.nextMaxId, "cursor-1");
  assert.equal(parsed.hasMore, true);
});

test("parseSavedPage reads GraphQL edges and page info", () => {
  const parsed = Core.parseSavedPage({
    data: {
      user: {
        edge_saved_media: {
          edges: [{ node: { id: "42" } }],
          page_info: { has_next_page: false, end_cursor: "done" }
        }
      }
    }
  });
  assert.equal(Core.extractMediaId(parsed.items[0]), "42");
  assert.equal(parsed.hasMore, false);
});

test("parseSavedPage accepts a plain array response", () => {
  const parsed = Core.parseSavedPage([{ id: "77" }]);
  assert.equal(parsed.items.length, 1);
  assert.equal(Core.extractMediaId(parsed.items[0]), "77");
  assert.equal(parsed.hasMore, false);
});

test("selectIdsToUnsave keeps independently selectable first and last ranges", () => {
  const ids = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
  assert.deepEqual(Core.selectIdsToUnsave(ids, 0, 0), ids);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 2, 0), ["3", "4", "5", "6", "7", "8", "9", "10"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 0, 2), ["1", "2", "3", "4", "5", "6", "7", "8"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 2, 2), ["3", "4", "5", "6", "7", "8"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 8, 8), []);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 20, 20), []);
  assert.deepEqual(Core.selectIdsToUnsave([], 0, 0), []);
});

test("run lists every page and unsaves each unique media id", async () => {
  const requests = [];
  const client = clientWithFetch(async (url, options) => {
    requests.push({ url, options });
    if (url.includes("/api/v1/feed/saved/posts/")) {
      if (url.includes("max_id=cursor-1")) {
        return jsonResponse(200, {
          items: [{ media: { pk: 222 } }, { media: { pk: 111 } }],
          more_available: false
        });
      }
      return jsonResponse(200, {
        items: [{ media: { pk: 111 } }],
        more_available: true,
        next_max_id: "cursor-1"
      });
    }
    return jsonResponse(200, { status: "ok" });
  });

  const result = await client.run();
  assert.deepEqual(result, { total: 2, remove: 2, kept: 0, unsaved: 2, skipped: 0 });
  assert.equal(requests.length, 4);
  assert.match(requests[0].url, /page_size=100/);
  assert.match(requests[1].url, /max_id=cursor-1/);
  assert.match(requests[2].url, /\/api\/v1\/web\/save\/111\/unsave\/$/);
  assert.match(requests[3].url, /\/api\/v1\/web\/save\/222\/unsave\/$/);
  assert.equal(requests[2].options.method, "POST");
  assert.equal(requests[2].options.headers["x-csrftoken"], "test-csrf");
  assert.equal(requests[2].options.credentials, "include");
});

test("run unsaves only the middle when first and last items are kept", async () => {
  const unsavedIds = [];
  const client = clientWithFetch(async (url) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [1, 2, 3, 4, 5].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    const match = url.match(/\/save\/(\d+)\/unsave\/$/);
    unsavedIds.push(match[1]);
    return jsonResponse(200, { status: "ok" });
  }, { keepFirst: 1, keepLast: 1 });

  const result = await client.run();
  assert.deepEqual(unsavedIds, ["2", "3", "4"]);
  assert.deepEqual(result, { total: 5, remove: 3, kept: 2, unsaved: 3, skipped: 0 });
});

test("run stops after three consecutive 404 responses", async () => {
  let unsaveRequests = 0;
  const client = clientWithFetch(async (url) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [1, 2, 3, 4, 5].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    unsaveRequests += 1;
    return jsonResponse(404, { message: "Not found" });
  });

  await assert.rejects(
    () => client.run(),
    (error) => error.status === 404 && /диагностику/.test(error.message)
  );
  assert.equal(unsaveRequests, 3);
});

test("an isolated 404 is skipped without stopping later unsaves", async () => {
  let unsaveRequests = 0;
  const client = clientWithFetch(async (url) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [1, 2, 3].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    unsaveRequests += 1;
    return unsaveRequests === 1
      ? jsonResponse(404, { message: "Already gone" })
      : jsonResponse(200, { status: "ok" });
  });

  const result = await client.run();
  assert.equal(unsaveRequests, 3);
  assert.deepEqual(result, { total: 3, remove: 3, kept: 0, unsaved: 2, skipped: 1 });
});

test("pace applies the configured delay between requests", async () => {
  let now = 0;
  const sleeps = [];
  const client = clientWithFetch(async (url) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [{ media: { pk: 111 } }, { media: { pk: 222 } }],
        more_available: false
      });
    }
    return jsonResponse(200, { status: "ok" });
  }, {
    delayMs: 100,
    now: () => now,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      now += ms;
    }
  });

  await client.run();
  assert.deepEqual(sleeps, [100, 100]);
});

test("list pages use a short delay while unsave keeps its configured delay", async () => {
  let now = 0;
  const sleeps = [];
  const client = clientWithFetch(async (url) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      if (url.includes("max_id=cursor-1")) return jsonResponse(200, { items: [], more_available: false });
      return jsonResponse(200, {
        items: [{ media: { pk: 111 } }],
        more_available: true,
        next_max_id: "cursor-1"
      });
    }
    return jsonResponse(200, { status: "ok" });
  }, {
    delayMs: 1500,
    listDelayMs: 50,
    now: () => now,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      now += ms;
    }
  });

  await client.run();
  assert.deepEqual(sleeps, [50, 1500]);
});

test("list falls back to the previous page size when Instagram rejects 100", async () => {
  const urls = [];
  const client = clientWithFetch(async (url) => {
    urls.push(url);
    if (url.includes("page_size=100")) return jsonResponse(400, { message: "bad page size" });
    return jsonResponse(200, { items: [], more_available: false });
  });

  const ids = await client.listAll();
  assert.deepEqual(ids, []);
  assert.equal(urls.length, 2);
  assert.match(urls[0], /page_size=100/);
  assert.match(urls[1], /page_size=50/);
});

test("pace enforces the rolling request window", async () => {
  let now = 0;
  const sleeps = [];
  const client = clientWithFetch(async (url) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [{ media: { pk: 111 } }, { media: { pk: 222 } }],
        more_available: false
      });
    }
    return jsonResponse(200, { status: "ok" });
  }, {
    delayMs: 0,
    maxRequestsPerWindow: 2,
    windowMs: 1000,
    now: () => now,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      now += ms;
    }
  });

  await client.run();
  assert.deepEqual(sleeps, [1001]);
});

test("run stops on a cancelled client", async () => {
  const client = clientWithFetch(async () => jsonResponse(200, { items: [] }));
  client.cancel();
  await assert.rejects(() => client.run(), (error) => error.name === "CancelledError");
});

test("a 429 response is retried after the requested backoff", async () => {
  const sleeps = [];
  let feedRequests = 0;
  const client = clientWithFetch(async () => {
    feedRequests += 1;
    if (feedRequests === 1) return jsonResponse(429, { message: "slow down" }, { "Retry-After": "0" });
    return jsonResponse(200, { items: [] });
  }, {
    sleepImpl: async (ms) => sleeps.push(ms)
  });

  const result = await client.run();
  assert.deepEqual(result, { total: 0, remove: 0, kept: 0, unsaved: 0, skipped: 0 });
  assert.equal(feedRequests, 2);
  assert.deepEqual(sleeps, [5000]);
});

test("normalizeDelay keeps UI values bounded", () => {
  assert.equal(Core.normalizeDelay("1500"), 1500);
  assert.equal(Core.normalizeDelay(-10), 0);
  assert.equal(Core.normalizeDelay("not-a-number"), Core.DEFAULT_DELAY_MS);
  assert.equal(Core.normalizeDelay(100000), 60000);
});

test("normalizeCount accepts zero and bounds saved settings", () => {
  assert.equal(Core.normalizeCount(0), 0);
  assert.equal(Core.normalizeCount("20"), 20);
  assert.equal(Core.normalizeCount(20.9), 20);
  assert.equal(Core.normalizeCount(-1), 0);
  assert.equal(Core.normalizeCount("invalid"), 0);
  assert.equal(Core.normalizeCount(100000000), Core.MAX_KEEP_COUNT);
});

test("quick mode removes only five recent IDs without loading remaining pages", async () => {
  const requests = [];
  const client = clientWithFetch(async (url) => {
    requests.push(url);
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [1, 2, 3, 4, 5, 6, 7].map((id) => ({ media: { pk: id } })),
        more_available: true
      });
    }
    return jsonResponse(200, { status: "ok" });
  }, { removeLast: 5 });

  const result = await client.run();
  assert.deepEqual(result, {
    total: 5,
    remove: 5,
    kept: 0,
    unsaved: 5,
    skipped: 0,
    mode: "recent",
    limit: 5
  });
  const listRequests = requests.filter((url) => url.includes("/api/v1/feed/saved/posts/"));
  assert.equal(listRequests.length, 1);
  assert.match(listRequests[0], /page_size=5/);
  const unsavedIds = requests.slice(1).map((url) => url.match(/\/save\/(\d+)\/unsave\//)[1]);
  assert.deepEqual(unsavedIds, ["1", "2", "3", "4", "5"]);
});

test("quick mode handles fewer than five saved items without extra pages", async () => {
  const unsavedIds = [];
  let listRequests = 0;
  const client = clientWithFetch(async (url) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      listRequests += 1;
      return jsonResponse(200, {
        items: [1, 2, 3].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    unsavedIds.push(url.match(/\/save\/(\d+)\/unsave\//)[1]);
    return jsonResponse(200, { status: "ok" });
  }, { removeLast: 5 });

  const result = await client.run();
  assert.equal(listRequests, 1);
  assert.deepEqual(unsavedIds, ["1", "2", "3"]);
  assert.deepEqual(result, {
    total: 3,
    remove: 3,
    kept: 0,
    unsaved: 3,
    skipped: 0,
    mode: "recent",
    limit: 5
  });
});

test("quick mode never paginates past the first page when IDs are insufficient", async () => {
  const urls = [];
  const client = clientWithFetch(async (url) => {
    urls.push(url);
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [{ media: { pk: 1 } }, { media: { pk: 2 } }],
        more_available: true,
        next_max_id: "cursor-1"
      });
    }
    return jsonResponse(200, { status: "ok" });
  }, { removeLast: 5 });

  const result = await client.run();
  assert.equal(urls.filter((url) => url.includes("/api/v1/feed/saved/posts/")).length, 1);
  assert.equal(urls.some((url) => url.includes("max_id=")), false);
  assert.deepEqual(result, {
    total: 2,
    remove: 2,
    kept: 0,
    unsaved: 2,
    skipped: 0,
    mode: "recent",
    limit: 5
  });
});

test("quick mode rejects retention ranges before making requests", async () => {
  let requests = 0;
  const client = clientWithFetch(async () => {
    requests += 1;
    return jsonResponse(200, { items: [] });
  }, { removeLast: 5, keepFirst: 1 });

  await assert.rejects(
    () => client.run(),
    (error) => error.message.includes("Первые") && error.message.includes("Последние")
  );
  assert.equal(requests, 0);
});

test("quick mode sends the exact large ID from the saved feed", async () => {
  const requests = [];
  const exactId = "3512345678901234567";
  const client = clientWithFetch(async (url) => {
    requests.push(url);
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200,
        '{"items":[{"media":{"pk":3512345678901234567,"id":"3512345678901234567_123"}}],"more_available":false}'
      );
    }
    return jsonResponse(200, { status: "ok" });
  }, { removeLast: 1 });

  const result = await client.run();
  assert.equal(result.unsaved, 1);
  assert.equal(requests.filter((url) => url.includes("/api/v1/feed/saved/posts/")).length, 1);
  assert.match(requests[1], new RegExp(`/api/v1/web/save/${exactId}/unsave/$`));
});
