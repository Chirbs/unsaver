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

const TEST_GRAPHQL_CONTEXT = {
  docId: "123456789012345",
  actorId: "17841400123456789",
  lsd: "test-lsd",
  dtsg: "test-dtsg"
};

function mediaIdFromRequest(options) {
  const body = options && options.body ? String(options.body) : "";
  const params = new URLSearchParams(body);
  const variables = JSON.parse(params.get("variables") || "{}");
  return variables.input && variables.input.media_id;
}

function copiedHeaders(response) {
  const headers = {};
  for (const name of ["content-type", "retry-after"]) {
    const value = response.headers && response.headers.get ? response.headers.get(name) : null;
    if (value) headers[name] = value;
  }
  return headers;
}

function pageConfigFixture() {
  const page = {
    require: [["ScheduledServerJS", "handle", null, [
      ["DTSGInitialData", [], { token: "dtsg-current" }, 1],
      ["LSD", [], { token: "lsd-current" }, 2],
      ["CurrentUserInitialData", [], { IG_USER_EIMU: 0, APP_ID: "936619743392459" }, 3],
      ["SiteData", [], { haste_session: "hs-current", __spin_r: 1060658064 }, 4]
    ]]]
  };
  return [
    JSON.stringify(page).replace('"IG_USER_EIMU":0', '"IG_USER_EIMU":17841400123456789'),
    JSON.stringify({ u: "/ajax.php?__user=0&jazoest=2999&__comet_req=7&_hs=hs-current" })
  ];
}

function clientWithFetch(fetchImpl, options) {
  const settings = options || {};
  const wrappedFetch = async (url, requestOptions) => {
    const response = await fetchImpl(url, requestOptions);
    if (url !== `${Core.BASE_URL}${Core.GRAPHQL_PATH}`) return response;

    // Most older mocks returned the old REST success shape. Translate only that
    // shape; explicit GraphQL errors and HTTP errors remain under test.
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (_) {
      return jsonResponse(response.status, text, copiedHeaders(response));
    }
    if (payload && payload.status === "ok") {
      const id = mediaIdFromRequest(requestOptions);
      return jsonResponse(200, {
        data: { xig_media_unsave: { media: { id: `${id}_123` } } }
      }, copiedHeaders(response));
    }
    return jsonResponse(response.status, text, copiedHeaders(response));
  };

  return new Core.UnsaverClient({
    fetchImpl: wrappedFetch,
    getCsrfToken: () => "test-csrf",
    delayMs: 0,
    listDelayMs: 0,
    maxRequestsPerWindow: 1000,
    sleepImpl: async () => {},
    graphqlContext: TEST_GRAPHQL_CONTEXT,
    ...settings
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
  const actor = Core.parseJsonPreservingIds('{"IG_USER_EIMU":17841400123456789,"pk":123}');
  assert.equal(actor.IG_USER_EIMU, "17841400123456789");
  assert.equal(actor.pk, 123);
});

test("numeric ID prequote fallback works without JSON reviver context.source", () => {
  const raw = '{"pk":3512345678901234567,"IG_USER_EIMU":17841400123456789,"doc_id":123456789012345678,"APP_ID":936619743392459,"small":123,"note":"\\\"pk\\\":3512345678901234567"}';
  // Parse the transformed raw JSON without a reviver: this is the fallback
  // path used by browsers where JSON.parse does not provide context.source.
  const parsed = JSON.parse(Core.quoteLargeNumericIds(raw));
  assert.equal(parsed.pk, "3512345678901234567");
  assert.equal(parsed.IG_USER_EIMU, "17841400123456789");
  assert.equal(parsed.doc_id, "123456789012345678");
  assert.equal(parsed.APP_ID, 936619743392459);
  assert.equal(parsed.small, 123);
  assert.equal(parsed.note, '"pk":3512345678901234567');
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

test("selectIdsToUnsave maps first/last added ranges onto newest-first API order", () => {
  const ids = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
  assert.deepEqual(Core.selectIdsToUnsave(ids, 0, 0), ids);
  // keepFirst keeps the oldest saves: the suffix of newest-first API order.
  assert.deepEqual(Core.selectIdsToUnsave(ids, 2, 0), ["1", "2", "3", "4", "5", "6", "7", "8"]);
  // keepLast keeps the newest saves: the prefix of newest-first API order.
  assert.deepEqual(Core.selectIdsToUnsave(ids, 0, 2), ["3", "4", "5", "6", "7", "8", "9", "10"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 2, 2), ["3", "4", "5", "6", "7", "8"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 8, 8), []);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 20, 20), []);
  assert.deepEqual(Core.selectIdsToUnsave([], 0, 0), []);
});

test("run lists every page and preserves newest-first API order", async () => {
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
  assert.equal(requests[2].url, `${Core.BASE_URL}${Core.GRAPHQL_PATH}`);
  assert.equal(requests[3].url, `${Core.BASE_URL}${Core.GRAPHQL_PATH}`);
  assert.deepEqual([mediaIdFromRequest(requests[2].options), mediaIdFromRequest(requests[3].options)], ["111", "222"]);
  assert.equal(requests[2].options.method, "POST");
  assert.equal(requests[2].options.headers["x-csrftoken"], "test-csrf");
  assert.equal(requests[2].options.credentials, "include");
});

test("run unsaves only the middle in API order when first and last items are kept", async () => {
  const unsavedIds = [];
  const client = clientWithFetch(async (url, options) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [1, 2, 3, 4, 5].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    unsavedIds.push(mediaIdFromRequest(options));
    return jsonResponse(200, { status: "ok" });
  }, { keepFirst: 1, keepLast: 1 });

  const result = await client.run();
  assert.deepEqual(unsavedIds, ["2", "3", "4"]);
  assert.deepEqual(result, { total: 5, remove: 3, kept: 2, unsaved: 3, skipped: 0 });
});

test("run keeps the oldest first-added range instead of the newest API prefix", async () => {
  const unsavedIds = [];
  const client = clientWithFetch(async (url, options) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        // Newest saved first: 1, 2, 3, 4, 5 (oldest).
        items: [1, 2, 3, 4, 5].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    unsavedIds.push(mediaIdFromRequest(options));
    return jsonResponse(200, { status: "ok" });
  }, { keepFirst: 1, keepLast: 0 });

  const result = await client.run();
  assert.deepEqual(unsavedIds, ["1", "2", "3", "4"]);
  assert.deepEqual(result, { total: 5, remove: 4, kept: 1, unsaved: 4, skipped: 0 });
});

test("run reports confirmed and remaining counts when a later unsave fails", async () => {
  let posts = 0;
  const client = clientWithFetch(async (url, options) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, {
        items: [1, 2, 3].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    posts += 1;
    if (posts === 1) return jsonResponse(200, { status: "ok" });
    return jsonResponse(500, { message: "stop" });
  });

  await assert.rejects(
    () => client.run(),
    (error) => error.unsaved === 1 && error.skipped === 0 &&
      error.notConfirmed === 2 && error.total === 3 && error.kept === 0
  );
  assert.equal(posts, 2);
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

test("quick mode removes only five recent IDs in API order without loading remaining pages", async () => {
  const requests = [];
  const client = clientWithFetch(async (url, options) => {
    requests.push({ url, options });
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
  const listRequests = requests.filter((request) => request.url.includes("/api/v1/feed/saved/posts/"));
  assert.equal(listRequests.length, 1);
  assert.match(listRequests[0].url, /page_size=5/);
  const unsavedIds = requests.slice(1).map((request) => mediaIdFromRequest(request.options));
  assert.deepEqual(unsavedIds, ["1", "2", "3", "4", "5"]);
});

test("quick mode handles fewer than five saved items without extra pages", async () => {
  const unsavedIds = [];
  let listRequests = 0;
  const client = clientWithFetch(async (url, options) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      listRequests += 1;
      return jsonResponse(200, {
        items: [1, 2, 3].map((id) => ({ media: { pk: id } })),
        more_available: false
      });
    }
    unsavedIds.push(mediaIdFromRequest(options));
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
  const client = clientWithFetch(async (url, options) => {
    requests.push({ url, options });
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200,
        '{"items":[{"media":{"pk":3512345678901234567,"id":"3512345678901234567_123"}}],"more_available":false}'
      );
    }
    return jsonResponse(200, { status: "ok" });
  }, { removeLast: 1 });

  const result = await client.run();
  assert.equal(result.unsaved, 1);
  assert.equal(requests.filter((request) => request.url.includes("/api/v1/feed/saved/posts/")).length, 1);
  assert.equal(requests[1].url, `${Core.BASE_URL}${Core.GRAPHQL_PATH}`);
  assert.equal(mediaIdFromRequest(requests[1].options), exactId);
});

test("GraphQL doc ID is discovered from the current Relay bundle", () => {
  const module = (id) => `__d("PolarisAPIUnsavePostMutation_instagramRelayOperation",[],(function(a){a.exports="${id}"}))`;
  assert.equal(Core.extractGraphqlDocId(module("111222333444555")), "111222333444555");
  assert.equal(Core.extractGraphqlDocId(module("999888777666555")), "999888777666555");
  assert.equal(Core.extractGraphqlDocId("__d(\"OtherOperation\",[],(function(a){a.exports=\"123\"})"), "");
});

test("page config keeps an unquoted large actor ID and reads page tokens", () => {
  const config = Core.extractPageConfig(pageConfigFixture());
  assert.equal(config.actorId, "17841400123456789");
  assert.equal(config.lsd, "lsd-current");
  assert.equal(config.dtsg, "dtsg-current");
  assert.equal(config.envelope.__user, "0");
  assert.equal(config.envelope.jazoest, "2999");
  assert.equal(config.envelope.__comet_req, "7");
  assert.equal(config.envelope.__rev, "1060658064");

  const parsed = Core.parseJsonPreservingIds('{"IG_USER_EIMU":17841400123456789}');
  assert.equal(parsed.IG_USER_EIMU, "17841400123456789");
});

test("page config uses later define entries instead of the first regex match", () => {
  const script = (actorId, token) => JSON.stringify({
    require: [["ScheduledServerJS", "handle", null, [[
      ["CurrentUserInitialData", [], { IG_USER_EIMU: actorId }, 1],
      ["LSD", [], { token }, 2]
    ]]]]
  });
  const config = Core.extractPageConfig([
    script("17841400123456789", "old-token"),
    script("17841400123456790", "new-token")
  ]);
  assert.equal(config.actorId, "17841400123456790");
  assert.equal(config.lsd, "new-token");
});

test("page config reads JSON scripts from HTML and ignores JavaScript text", () => {
  const [configJson, eqmcJson] = pageConfigFixture();
  const html = `<script>window.fake={IG_USER_EIMU:"999",token:"bad"}</script>` +
    `<script type="application/json">${configJson}</script>` +
    `<script id="__eqmc" type="application/json">${eqmcJson}</script>`;
  const config = Core.extractPageConfig(html);
  assert.equal(config.actorId, "17841400123456789");
  assert.equal(config.lsd, "lsd-current");
  assert.equal(config.envelope.__user, "0");

  const wrapped = Core.extractPageConfig({ scripts: [configJson, eqmcJson] });
  assert.equal(wrapped.actorId, config.actorId);
  assert.equal(wrapped.dtsg, config.dtsg);
});

test("page config does not substitute actorID, ds_user_id or eqmc user", () => {
  const page = JSON.stringify({
    require: [["ScheduledServerJS", "handle", null, [[
      ["CurrentUserInitialData", [], {
        actorID: "17841400123456789",
        ds_user_id: "123",
        USER_ID: "123"
      }, 1]
    ]]]]
  });
  const config = Core.extractPageConfig([
    page,
    JSON.stringify({ u: "/ajax.php?__user=123&jazoest=2999" })
  ]);
  assert.equal(config.actorId, "");
  assert.equal(config.envelope.__user, "123");
});

test("GraphQL body uses exact media, actor, doc ID and page values", () => {
  const context = {
    ...TEST_GRAPHQL_CONTEXT,
    envelope: { __user: "0", jazoest: "2999", __comet_req: "7" }
  };
  const exactId = "3512345678901234567";
  const params = new URLSearchParams(Core.buildUnsaveBody(context, exactId, 42));
  const variables = JSON.parse(params.get("variables"));
  assert.equal(params.get("doc_id"), context.docId);
  assert.equal(params.get("av"), context.actorId);
  assert.equal(params.get("fb_dtsg"), context.dtsg);
  assert.equal(params.get("lsd"), context.lsd);
  assert.equal(params.get("__user"), "0");
  assert.equal(params.get("__comet_req"), "7");
  assert.equal(params.get("fb_api_req_friendly_name"), Core.UNSAVE_OPERATION);
  assert.deepEqual(variables.input, {
    media_id: exactId,
    actor_id: context.actorId,
    client_mutation_id: "42"
  });
});

test("unsave response requires the matching xig_media_unsave result", () => {
  const exactId = "3512345678901234567";
  assert.doesNotThrow(() => Core.validateUnsaveResponse({
    data: { xig_media_unsave: { media: { id: `${exactId}_123` } } }
  }, exactId));
  assert.throws(() => Core.validateUnsaveResponse({
    errors: [{ message: "document not found" }]
  }, exactId), /GraphQL-ошибку/);
  assert.throws(() => Core.validateUnsaveResponse({
    data: { xig_media_unsave: { media: { id: "999_123" } } }
  }, exactId), /другой публикации/);
  assert.throws(() => Core.validateUnsaveResponse({
    data: { xig_media_unsave: { media: null } }
  }, exactId), /не подтвердил/);
});

test("unsave discovers doc ID from bounded Instagram scripts", async () => {
  const requests = [];
  const module = (id) => `__d("PolarisAPIUnsavePostMutation_instagramRelayOperation",[],(function(a){a.exports="${id}"}))`;
  const client = new Core.UnsaverClient({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (url.includes("bundle-a.js")) return jsonResponse(200, "no matching operation");
      if (url.includes("bundle-b.js")) return jsonResponse(200, module("999888777666555"));
      if (url === `${Core.BASE_URL}${Core.GRAPHQL_PATH}`) {
        return jsonResponse(200, { data: { xig_media_unsave: { media: { id: "123_456" } } } });
      }
      throw new Error(`unexpected URL ${url}`);
    },
    pageScripts: pageConfigFixture(),
    scriptUrls: [
      "https://static.cdninstagram.com/bundle-a.js",
      "https://static.cdninstagram.com/bundle-b.js"
    ],
    getCsrfToken: () => "test-csrf",
    delayMs: 0,
    listDelayMs: 0,
    maxRequestsPerWindow: 1000,
    sleepImpl: async () => {}
  });

  await client.unsave("123");
  const graphqlRequest = requests.find((request) => request.url === `${Core.BASE_URL}${Core.GRAPHQL_PATH}`);
  assert.ok(graphqlRequest);
  const params = new URLSearchParams(graphqlRequest.options.body);
  assert.equal(params.get("doc_id"), "999888777666555");
  assert.equal(params.get("av"), "17841400123456789");
  const bundleRequests = requests.filter((request) => /bundle-[ab]\.js$/.test(request.url));
  assert.equal(bundleRequests.length, 2);
  for (const request of bundleRequests) {
    assert.equal(request.options.credentials, "omit");
    assert.equal(request.options.headers["x-ig-app-id"], undefined);
    assert.equal(request.options.headers["x-csrftoken"], undefined);
  }
  assert.equal(graphqlRequest.options.credentials, "include");
});

test("GraphQL errors never fall back to the retired REST unsave route", async () => {
  const urls = [];
  const client = clientWithFetch(async (url) => {
    urls.push(url);
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, { items: [{ media: { pk: 123 } }], more_available: false });
    }
    return jsonResponse(200, { errors: [{ message: "The GraphQL document was not found" }] });
  });

  await assert.rejects(() => client.run(), /GraphQL-ошибку/);
  assert.equal(urls.some((url) => url.includes("/api/v1/web/save/")), false);
  assert.equal(urls.filter((url) => url === `${Core.BASE_URL}${Core.GRAPHQL_PATH}`).length, 1);
});

test("extractMediaCode reads shortcodes from saved items", () => {
  assert.equal(Core.extractMediaCode({ media: { code: "Ab_c-1" } }), "Ab_c-1");
  assert.equal(Core.extractMediaCode({ node: { shortcode: "xyz123" } }), "xyz123");
  assert.equal(Core.extractMediaCode({ media_item: { code: "QwErTy" } }), "QwErTy");
  assert.equal(Core.extractMediaCode({ id: "123_456" }), "");
  assert.equal(Core.extractMediaCode(null), "");
  assert.equal(Core.extractMediaCode({ media: { code: "ab" } }), "");
});

test("listMedia returns id and code pairs across pages", async () => {
  const client = clientWithFetch(async (url) => {
    if (url.includes("max_id=c1")) {
      return jsonResponse(200, {
        items: [{ media: { pk: 333, code: "CCC333" } }],
        more_available: false
      });
    }
    return jsonResponse(200, {
      items: [
        { media: { pk: 111, code: "AAA111" } },
        { media: { pk: 222, code: "BBB222" } }
      ],
      more_available: true,
      next_max_id: "c1"
    });
  });

  const entries = await client.listMedia();
  assert.deepEqual(entries, [
    { id: "111", code: "AAA111" },
    { id: "222", code: "BBB222" },
    { id: "333", code: "CCC333" }
  ]);
});

test("unsaveMany dedupes ids and counts 404 as skipped", async () => {
  const posted = [];
  const client = clientWithFetch(async (url, options) => {
    if (url.includes("/api/v1/feed/saved/posts/")) {
      return jsonResponse(200, { items: [], more_available: false });
    }
    const id = mediaIdFromRequest(options);
    posted.push(id);
    if (id === "222") return jsonResponse(404, { message: "Not found" });
    return jsonResponse(200, { status: "ok" });
  });

  const result = await client.unsaveMany(["111", "222", "111"]);
  assert.deepEqual(posted, ["111", "222"]);
  assert.deepEqual(result, { total: 2, remove: 2, kept: 0, unsaved: 1, skipped: 1 });
});

test("unsaveMany with no valid ids makes no requests", async () => {
  let calls = 0;
  const client = clientWithFetch(async () => {
    calls += 1;
    return jsonResponse(200, { status: "ok" });
  });

  const result = await client.unsaveMany([]);
  assert.deepEqual(result, { total: 0, remove: 0, kept: 0, unsaved: 0, skipped: 0 });
  assert.equal(calls, 0);
});
