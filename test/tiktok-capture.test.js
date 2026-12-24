"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../src/tiktok-capture-core.js");
const Instagram = require("../src/core.js");

const sanitizeEntry = Core.sanitizeEntry;

function jsonResponse(status, payload, headers) {
  const responseHeaders = Object.fromEntries(
    Object.entries(headers || {}).map(([key, value]) => [key.toLowerCase(), value])
  );
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => responseHeaders[name.toLowerCase()] || null },
    text: async () => text
  };
}

const CONTEXT = {
  secUid: "test-sec-uid",
  deviceId: "7722735126107751969",
  odinId: "6892511941492900869",
  region: "US",
  language: "en",
  pageSize: 35
};

test("context prefers the signed-in account and preserves a large device ID", () => {
  const hydration = '{"__DEFAULT_SCOPE__":{"webapp.app-context":{"user":{"secUid":"own-sec-uid","uniqueId":"own-user"},"csrfToken":"app-csrf","wid":7722735126107751969},"webapp.user-detail":{"userInfo":{"user":{"secUid":"other-sec-uid","uniqueId":"other-user"}}}}}';
  const context = Core.extractContext(
    hydration,
    "tt_csrf_token=cookie-csrf",
    { location: { pathname: "/@own-user" } }
  );
  assert.equal(context.secUid, "own-sec-uid");
  assert.equal(context.csrfToken, "app-csrf");
  assert.equal(context.deviceId, "7722735126107751969");
});

test("context reads native AB versions and web ID metadata from hydration", () => {
  const context = Core.extractContext({
    __DEFAULT_SCOPE__: {
      "webapp.app-context": {
        user: { secUid: "test-sec-uid", uniqueId: "own-user" },
        abTestVersion: { versionName: "123,456" },
        webIdCreatedTime: "1798098487000"
      }
    }
  }, "");
  assert.equal(context.clientABVersions, "123,456");
  assert.equal(context.webIdLastTime, "1798098487000");
  const url = new URL(Core.buildListUrl(context, "favorites", "0"));
  assert.equal(url.searchParams.get("WebIdLastTime"), "1798098487000");
  assert.equal(url.searchParams.get("clientABVersions"), "123,456");
});

test("capture ignores unrelated TikTok requests, including following requests", () => {
  const recorder = new Core.CaptureRecorder();
  const entry = recorder.add({
    url: "https://www.tiktok.com/api/user/following/request/list/?aid=1988&msToken=secret",
    method: "GET",
    status: 200,
    body: "{}"
  });
  assert.equal(entry, null);
  assert.equal(recorder.entries.length, 0);
});

test("request sanitizer omits plain text and arbitrary form values", () => {
  const plain = sanitizeEntry({
    url: "https://www.tiktok.com/api/item/collect/",
    method: "POST",
    requestBody: "authorization: Bearer abc def; sessionid=foo",
    body: "statusCode: 0"
  });
  assert.equal(plain.request.body, "[request body omitted]");
  assert.equal(plain.response.body, "[non-JSON response omitted; 13 chars]");
  const form = sanitizeEntry({
    url: "https://www.tiktok.com/api/item/collect/",
    method: "POST",
    requestBody: "action=2&aid=1988&itemId=7712345678901234567&token=secret&channel=https://secret.invalid",
    body: "statusCode:0"
  });
  assert.equal(form.request.body, "action=2&aid=1988&itemId=7712345678901234567&token=__redacted__&channel=__redacted__");
});

test("capture redacts credentials and preserves exact opaque item IDs and API shape", () => {
  const recorder = new Core.CaptureRecorder();
  recorder.add({
    url: "https://www.tiktok.com/api/item/collect/?aid=1988&action=2&itemId=7712345678901234567&secUid=SECRET_SEC_UID&msToken=SECRET_TOKEN&X-Bogus=SECRET_BOGUS",
    method: "POST",
    status: 200,
    contentType: "application/json",
    responseHeaders: { "bd-tt-error-code": "0" },
    headers: { cookie: "sessionid=SECRET_COOKIE", accept: "*/*" },
    requestBody: "",
    body: '{"statusCode":0,"itemList":[{"id":7712345678901234567,"secUid":"SECRET_SEC_UID","author":{"uniqueId":"private-user"},"url":"https://www.tiktokcdn.com/SECRET_MEDIA","name":"private"}],"hasMore":false}'
  });

  assert.equal(recorder.entries.length, 1);
  const entry = recorder.entries[0];
  const serialized = JSON.stringify(entry);
  assert.doesNotMatch(serialized, /SECRET|private-user|sessionid|SECRET_BOGUS/);
  assert.match(entry.request.url, /action=2/);
  assert.match(entry.request.url, /itemId=7712345678901234567/);
  assert.match(entry.request.url, /secUid=__redacted__/);
  assert.match(entry.request.url, /msToken=__redacted__/);
  assert.equal(entry.request.headers.cookie, undefined);
  assert.equal(entry.response.headers["bd-tt-error-code"], "0");
  const body = JSON.parse(entry.response.body);
  assert.equal(body.statusCode, 0);
  assert.equal(body.itemList[0].id, "7712345678901234567");
  assert.equal(body.itemList[0].secUid, "[redacted]");
  assert.equal(body.itemList[0].author, "[redacted]");
  assert.equal(body.hasMore, false);
});

test("object XHR responses never export rounded numeric IDs", () => {
  const exact = "7712345678901234567";
  const rounded = JSON.parse(exact);
  const serialized = Core.serializeObjectResponse({ itemList: [{ id: rounded }] });
  assert.equal(serialized.bodyOmitted, true);
  assert.doesNotMatch(serialized.body, /7712345678901235000/);
  assert.match(serialized.body, /unsafe ID omitted/);

  const recorder = new Core.CaptureRecorder();
  recorder.add({
    url: "https://www.tiktok.com/api/collection/item_list/?collectionId=7000000000000000001",
    method: "GET",
    status: 200,
    body: serialized.body,
    bodyOmitted: serialized.bodyOmitted
  });
  const report = recorder.getReport({ complete: true });
  assert.equal(report.omittedBodies, 1);
  assert.equal(report.complete, false);
  assert.doesNotMatch(JSON.stringify(report), /7712345678901235000/);
});

test("capture report marks missing removal and list responses without inventing success", () => {
  const recorder = new Core.CaptureRecorder();
  recorder.add({
    url: "https://www.tiktok.com/api/user/collection_list/?aid=1988&secUid=secret&publicOnly=false",
    method: "GET",
    status: 200,
    body: '{"statusCode":0,"collectionList":[],"hasMore":false}'
  });
  const report = recorder.getReport({ complete: true });
  assert.equal(report.format, "unsaver-tiktok-capture");
  assert.equal(report.coverage.collectionListPages, 1);
  assert.equal(report.coverage.unsaveRequests, 0);
  assert.equal(report.complete, false);
  assert.ok(report.coverage.missing.includes("Подтверждение удаления"));
  assert.ok(report.coverage.missing.includes("Список избранного"));
});

test("capture does not require collection-item responses when there are no collections", () => {
  const recorder = new Core.CaptureRecorder();
  const add = (url, method, body, status = 200) => recorder.add({
    url: `https://www.tiktok.com${url}`,
    method,
    status,
    contentType: "application/json",
    body: JSON.stringify(body)
  });
  add(Core.COLLECTIONS_PATH, "GET", { statusCode: 0, collectionList: [], hasMore: false });
  add(Core.FAVORITES_PATH, "GET", { statusCode: 0, itemList: [{ id: "7712345678901234567" }], hasMore: false });
  add(Core.UNSAVE_PATH, "POST", { statusCode: 0 });
  const report = recorder.getReport({ complete: true });
  assert.equal(report.complete, true);
  assert.equal(report.coverage.missing.includes("Содержимое коллекций"), false);

  recorder.entries[0].response.status = 500;
  const failedEmptyCollections = recorder.getReport({ complete: true });
  assert.equal(failedEmptyCollections.complete, false);
  assert.ok(failedEmptyCollections.coverage.missing.includes("Содержимое коллекций"));
});

test("capture marks truncated history as incomplete", () => {
  const recorder = new Core.CaptureRecorder({ maxEntries: 1 });
  for (let index = 0; index < 2; index += 1) {
    recorder.add({
      url: "https://www.tiktok.com/api/user/collection_list/?aid=1988",
      method: "GET",
      status: 200,
      body: '{"statusCode":0,"collectionList":[],"hasMore":false}'
    });
  }
  const report = recorder.getReport({ complete: true });
  assert.equal(report.truncated, true);
  assert.equal(report.complete, false);
});

test("automatic capture walks every collection and every favorites page without POST", async () => {
  const requests = [];
  const firstCollection = "7000000000000000001";
  const secondCollection = "7000000000000000002";
  const largeItem = "7712345678901234567";
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    requests.push({ url: parsed, options });
    const path = parsed.pathname;
    const cursor = parsed.searchParams.get("cursor") || "0";
    const collection = parsed.searchParams.get("collectionId");
    if (path === Core.COLLECTIONS_PATH) {
      if (cursor === "0") {
        return jsonResponse(200, {
          statusCode: 0,
          collectionList: [
            { collectionId: firstCollection, name: "Download", total: "1" },
            { collectionId: secondCollection, name: "Other", total: "0" }
          ],
          hasMore: true,
          cursor: "30"
        });
      }
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false, cursor: "60" });
    }
    if (path === Core.COLLECTION_ITEMS_PATH) {
      assert.equal(parsed.searchParams.get("sourceType"), "113");
      if (collection === firstCollection) {
        return jsonResponse(200, `{"statusCode":0,"itemList":[{"id":${largeItem}}],"hasMore":false}`);
      }
      return jsonResponse(200, { statusCode: 0, itemList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      if (cursor === "0") {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: largeItem }, { id: "7712345678901234568" }],
          hasMore: true,
          cursor: "30"
        });
      }
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: "7712345678901234569" }], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };

  const recorded = [];
  const result = await Core.collectLists({
    fetchImpl,
    context: CONTEXT,
    onResponse: (entry) => recorded.push(entry)
  });
  assert.equal(result.complete, true);
  assert.equal(recorded.length, requests.length);
  assert.equal(requests.every(({ options }) => options.__unsaverCaptureSkipHook === true), true);
  assert.equal(result.collections, 2);
  assert.equal(result.collectionListPages, 2);
  assert.equal(result.collectionItemPages, 2);
  assert.equal(result.favoritesPages, 2);
  assert.equal(result.favorites, 3);
  assert.equal(requests.every(({ options }) => options.method === "GET"), true);
  assert.equal(requests.some(({ url }) => url.pathname === Core.UNSAVE_PATH), false);
  assert.ok(requests.some(({ url }) => url.pathname === Core.COLLECTION_ITEMS_PATH && url.searchParams.get("collectionId") === secondCollection));
});

test("default recorder retains every response instead of rolling at 400 entries", () => {
  const recorder = new Core.CaptureRecorder();
  for (let index = 0; index < 405; index += 1) {
    recorder.add({
      url: `https://www.tiktok.com/api/user/collect/item_list/?cursor=${index}`,
      method: "GET",
      status: 200,
      body: JSON.stringify({ statusCode: 0, itemList: [{ id: String(index + 1) }], hasMore: false })
    });
  }
  assert.equal(recorder.entries.length, 405);
  assert.equal(recorder.truncated, false);
});

test("automatic capture walks beyond 1000 small pages without POST", async () => {
  const pageCount = 1001;
  const totalItems = 12198;
  const requests = [];
  const recorded = [];
  const recorder = new Core.CaptureRecorder();
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    requests.push({ url: parsed, options });
    if (parsed.pathname === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      const index = Number(parsed.searchParams.get("cursor") || "0");
      const start = Math.floor(index * totalItems / pageCount);
      const end = Math.floor((index + 1) * totalItems / pageCount);
      const itemList = Array.from({ length: end - start }, (_, offset) => ({
        id: String(start + offset + 1)
      }));
      return jsonResponse(200, {
        statusCode: 0,
        itemList,
        cursor: String(index + 1),
        hasMore: index < pageCount - 1,
        total: String(totalItems)
      });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.collectLists({
    fetchImpl,
    context: CONTEXT,
    onResponse: (entry) => {
      recorded.push(entry);
      recorder.add(entry);
    }
  });
  assert.equal(result.complete, true);
  assert.equal(result.favoritesPages, pageCount);
  assert.equal(result.favorites, totalItems);
  assert.equal(requests.length, pageCount + 1);
  assert.equal(recorded.length, pageCount + 1);
  assert.equal(recorder.entries.length, pageCount + 1);
  assert.equal(requests.every(({ options }) => options.method === "GET"), true);
  assert.equal(requests.some(({ url }) => url.pathname === Core.UNSAVE_PATH), false);
  const report = recorder.getReport({
    complete: result.complete,
    requireRemoval: false,
    enumeration: result
  });
  assert.equal(report.complete, true);
  assert.equal(report.coverage.favoritesPages, pageCount);
  assert.equal(report.coverage.favoritesItems, totalItems);
  assert.equal(report.coverage.favoritesTotal, String(totalItems));
  assert.equal(report.coverage.favoritesComplete, true);
});

test("capture-only report does not require a removal POST", () => {
  const recorder = new Core.CaptureRecorder();
  const add = (path, body) => recorder.add({
    url: `https://www.tiktok.com${path}`,
    method: "GET",
    status: 200,
    body: JSON.stringify(body)
  });
  add(Core.COLLECTIONS_PATH, { statusCode: 0, collectionList: [], hasMore: false });
  add(Core.FAVORITES_PATH, { statusCode: 0, itemList: [{ id: "7712345678901234567" }], hasMore: false });
  const report = recorder.getReport({ complete: true, requireRemoval: false });
  assert.equal(report.complete, true);
  assert.equal(report.coverage.unsaveRequests, 0);
  assert.equal(report.coverage.missing.includes("Подтверждение удаления"), false);
  assert.equal(recorder.getReport({ complete: true }).complete, false);
  assert.equal(recorder.getReport({
    complete: true,
    requireRemoval: false,
    enumeration: { complete: false, favoritesComplete: false }
  }).complete, false);
  assert.equal(recorder.getReport({
    complete: true,
    requireRemoval: false,
    enumeration: { complete: true, favoritesComplete: true, favorites: 1, favoritesTotal: "2" }
  }).complete, false);
});

test("automatic capture rejects a short favorites list even when hasMore is false", async () => {
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: "7712345678901234567" }],
        hasMore: false,
        total: "2"
      });
    }
    throw new Error(`unexpected ${path}`);
  };
  const result = await Core.collectLists({ fetchImpl, context: CONTEXT });
  assert.equal(result.complete, false);
  assert.ok(result.errors.some((error) => error.code === "INCOMPLETE_FAVORITES" && /1 из 2/.test(error.message)));
  assert.deepEqual(result.idsToUnsave, []);
});

test("TikTok list URLs use browser parameters without inventing signatures", () => {
  const context = {
    ...CONTEXT,
    region: "de",
    language: "de-DE",
    verifyFp: "test-fingerprint",
    platform: "Win32",
    browserVersion: "5.0 (Windows)",
    rootReferer: "https://www.tiktok.com/",
    clientABVersions: "123,456",
    screenWidth: 1440,
    screenHeight: 900,
    timezone: "Europe/Berlin",
    now: () => 123456
  };
  const favorites = new URL(Core.buildListUrl(context, "favorites", "0"));
  assert.equal(favorites.searchParams.get("WebIdLastTime"), "123456");
  assert.equal(favorites.searchParams.get("region"), "DE");
  assert.equal(favorites.searchParams.get("priority_region"), "DE");
  assert.equal(favorites.searchParams.get("app_language"), "de-DE");
  assert.equal(favorites.searchParams.get("browser_platform"), "Win32");
  assert.equal(favorites.searchParams.get("browser_version"), "5.0 (Windows)");
  assert.equal(favorites.searchParams.get("os"), "windows");
  assert.equal(favorites.searchParams.get("data_collection_enabled"), "true");
  assert.equal(favorites.searchParams.get("from_page"), "user");
  assert.equal(favorites.searchParams.get("language"), "de-DE");
  assert.equal(favorites.searchParams.get("webcast_language"), "de-DE");
  assert.equal(favorites.searchParams.get("root_referer"), "https://www.tiktok.com/");
  assert.equal(favorites.searchParams.get("user_is_login"), "true");
  assert.equal(favorites.searchParams.get("clientABVersions"), "123,456");
  assert.equal(favorites.searchParams.get("count"), "35");
  assert.equal(favorites.searchParams.get("screen_width"), "1440");
  assert.equal(favorites.searchParams.get("screen_height"), "900");
  assert.equal(favorites.searchParams.get("tz_name"), "Europe/Berlin");
  assert.equal(favorites.searchParams.get("verifyFp"), "test-fingerprint");
  assert.equal(favorites.searchParams.get("post_item_list_request_type"), "0");
  assert.equal(favorites.searchParams.has("X-Bogus"), false);
  assert.equal(favorites.searchParams.has("msToken"), false);

  const collections = new URL(Core.buildListUrl(context, "collections", "0"));
  assert.equal(collections.searchParams.get("publicOnly"), "false");
  assert.equal(collections.searchParams.get("appId"), "1988");
  assert.equal(collections.searchParams.get("post_item_list_request_type"), "0");
  assert.equal(collections.searchParams.has("clientABVersions"), false);
  const collectionItems = new URL(Core.buildListUrl(
    context,
    "collectionItems",
    "0",
    { collectionId: "7000000000000000001" }
  ));
  assert.equal(collectionItems.searchParams.get("sourceType"), "113");
  assert.equal(collectionItems.searchParams.get("count"), "30");
  assert.equal(collectionItems.searchParams.get("from_page"), "user");
  assert.equal(collectionItems.searchParams.get("clientABVersions"), "123,456");
  assert.equal(collectionItems.searchParams.has("needPinnedItemIds"), false);
  assert.equal(collectionItems.searchParams.has("post_item_list_request_type"), false);

  const cookieUrl = new URL(Core.buildListUrl({
    ...context,
    verifyFp: "",
    cookieString: "store-country-code=fr; s_v_web_id=cookie-fingerprint"
  }, "favorites", "0"));
  assert.equal(cookieUrl.searchParams.get("region"), "FR");
  assert.equal(cookieUrl.searchParams.get("verifyFp"), "cookie-fingerprint");
});

test("TikTok unsave URL preserves the page browser envelope without list-only fields", () => {
  const context = {
    ...CONTEXT,
    region: "de",
    language: "de-DE",
    platform: "Win32",
    browserVersion: "5.0 (Windows)",
    rootReferer: "https://www.tiktok.com/",
    clientABVersions: "123,456",
    screenWidth: 1440,
    screenHeight: 900,
    timezone: "Europe/Berlin",
    verifyFp: "list-only-fingerprint",
    now: () => 123456
  };
  const url = new URL(Core.buildUnsaveUrl(context, "7712345678901234567"));
  assert.equal(url.pathname, Core.UNSAVE_PATH);
  assert.equal(url.searchParams.get("action"), "2");
  assert.equal(url.searchParams.get("itemId"), "7712345678901234567");
  assert.equal(url.searchParams.get("secUid"), "test-sec-uid");
  assert.equal(url.searchParams.get("WebIdLastTime"), "123456");
  assert.equal(url.searchParams.get("region"), "DE");
  assert.equal(url.searchParams.get("priority_region"), "DE");
  assert.equal(url.searchParams.get("app_language"), "de-DE");
  assert.equal(url.searchParams.get("browser_platform"), "Win32");
  assert.equal(url.searchParams.get("browser_version"), "5.0 (Windows)");
  assert.equal(url.searchParams.get("os"), "windows");
  assert.equal(url.searchParams.get("data_collection_enabled"), "true");
  assert.equal(url.searchParams.get("from_page"), "user");
  assert.equal(url.searchParams.get("root_referer"), "https://www.tiktok.com/");
  assert.equal(url.searchParams.get("device_id"), CONTEXT.deviceId);
  assert.equal(url.searchParams.get("odinId"), CONTEXT.odinId);
  for (const key of ["count", "cursor", "verifyFp", "clientABVersions", "X-Bogus", "X-Gnarly", "X-Dynosaur", "msToken"]) {
    assert.equal(url.searchParams.has(key), false, key);
  }
  const keys = Array.from(url.searchParams.keys());
  assert.deepEqual(keys, [...keys].sort());
  assert.deepEqual(keys.slice(0, 4), ["WebIdLastTime", "action", "aid", "app_language"]);
  assert.ok(keys.indexOf("itemId") < keys.indexOf("odinId"));
  assert.ok(keys.indexOf("odinId") < keys.indexOf("os"));
  assert.ok(keys.indexOf("screen_width") < keys.indexOf("secUid"));
});

test("TikTok list URLs use the same canonical neutral-key ordering", () => {
  const url = new URL(Core.buildListUrl(CONTEXT, "favorites", "0"));
  const keys = Array.from(url.searchParams.keys());
  assert.deepEqual(keys, [...keys].sort());
});

test("TikTok GET retries transient empty and throttled responses but records only the final response", async () => {
  let favoritesCalls = 0;
  const recorded = [];
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      favoritesCalls += 1;
      if (favoritesCalls === 1) return jsonResponse(200, "");
      if (favoritesCalls === 2) return jsonResponse(429, { message: "slow down" });
      return jsonResponse(200, { statusCode: 0, itemList: [], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };
  const result = await Core.collectLists({
    fetchImpl,
    context: CONTEXT,
    getAttempts: 3,
    retryDelayMs: 0,
    sleepImpl: async () => {},
    onResponse: (entry) => recorded.push(entry)
  });
  assert.equal(result.complete, true);
  assert.equal(favoritesCalls, 3);
  assert.equal(recorded.filter((entry) => new URL(entry.url).pathname === Core.FAVORITES_PATH).length, 1);
});

test("strict TikTok removal exhausts bounded GET retries without sending POST", async () => {
  let favoritesCalls = 0;
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      favoritesCalls += 1;
      return jsonResponse(200, "");
    }
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({
      fetchImpl,
      context: CONTEXT,
      confirm: true,
      bestEffort: false,
      delayMs: 0,
      getAttempts: 2,
      retryDelayMs: 0,
      sleepImpl: async () => {}
    }),
    (error) => error.code === "EMPTY_RESPONSE"
  );
  assert.equal(favoritesCalls, 2);
  assert.equal(posts, 0);
});

test("automatic capture reports an incomplete collection instead of claiming full coverage", async () => {
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001", total: "1" }],
        hasMore: false
      });
    }
    if (parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      return jsonResponse(200, { statusCode: 0, unexpected: [], hasMore: false });
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [], hasMore: false });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.collectLists({ fetchImpl, context: CONTEXT });
  assert.equal(result.complete, false);
  assert.ok(result.errors.some((error) => error.code === "UNKNOWN_LIST"));
});

test("automatic capture rejects an item without an exact ID", async () => {
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ author: {} }], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };
  const result = await Core.collectLists({ fetchImpl, context: CONTEXT });
  assert.equal(result.complete, false);
  assert.ok(result.errors.some((error) => error.code === "INVALID_ITEM"));
});

test("list parser accepts snake_case pagination but rejects missing pagination", () => {
  const page = Core.parseListPage({ status_code: 0, item_list: [], has_more: false }, "items");
  assert.equal(page.hasMore, false);
  assert.throws(() => Core.parseListPage({ statusCode: 0, itemList: [] }, "items"), /next|страниц/i);
});

test("selectIdsOutsideCollections uses the complete collection union and rejects rounded IDs", () => {
  assert.deepEqual(
    Core.selectIdsOutsideCollections(["1", "2", "2", "3"], new Set(["2"])),
    ["1", "3"]
  );
  assert.throws(
    () => Core.selectIdsOutsideCollections(["1", 7712345678901234567], []),
    (error) => error.code === "INVALID_ID"
  );
});

test("strict removal enumerates private and Download collections before one exact POST", async () => {
  const outside = "7712345678901234567";
  const inDownload = "7712345678901234568";
  const inPrivate = "7712345678901234569";
  const requests = [];
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    requests.push({ url: parsed, options });
    if (parsed.pathname === Core.UNSAVE_PATH) {
      assert.equal(options.method, "POST");
      assert.equal(parsed.searchParams.get("action"), "2");
      assert.equal(parsed.searchParams.get("itemId"), outside);
      assert.equal(options.headers["tt-csrf-token"], "test-csrf");
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    if (parsed.pathname === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [
          { collectionId: "7000000000000000001", name: "Download", total: "1" },
          { collectionId: "7000000000000000002", name: "Private", total: "1" }
        ],
        hasMore: false
      });
    }
    if (parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      const id = parsed.searchParams.get("collectionId") === "7000000000000000001" ? inDownload : inPrivate;
      return jsonResponse(200, { statusCode: 0, itemList: [{ id }], hasMore: false });
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      if ((parsed.searchParams.get("cursor") || "0") === "0") {
        return jsonResponse(200, `{"statusCode":0,"itemList":[{"id":${outside}},{"id":${inDownload}},{"id":${inPrivate}}],"hasMore":true,"cursor":"30"}`);
      }
      return jsonResponse(200, { statusCode: 0, itemList: [], hasMore: false });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };

  let confirmed = false;
  const result = await Core.removeOutsideCollections({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    delayMs: 0,
    confirm: (enumeration) => {
      confirmed = true;
      assert.deepEqual(enumeration.idsToUnsave, [outside]);
      assert.deepEqual(new Set(enumeration.collectionUnionIds), new Set([inDownload, inPrivate]));
      return true;
    }
  });
  assert.equal(confirmed, true);
  assert.equal(result.unsaved, 1);
  assert.equal(result.remaining, 0);
  assert.equal(requests.filter(({ url }) => url.pathname === Core.UNSAVE_PATH).length, 1);
  assert.equal(requests.filter(({ url }) => url.pathname === Core.FAVORITES_PATH).length, 2);
  assert.equal(requests.filter(({ url }) => url.pathname !== Core.UNSAVE_PATH)
    .every(({ options }) => options.__unsaverCaptureSkipHook === true), true);
  const post = requests.find(({ url }) => url.pathname === Core.UNSAVE_PATH);
  assert.equal(post.options.__unsaverCaptureSkipHook, undefined);
  assert.equal(post.options.credentials, "same-origin");
  assert.equal(post.options.cache, undefined);
  assert.equal(post.options.headers.accept, "*/*");
  assert.equal(post.url.searchParams.get("region"), "US");
  assert.equal(post.url.searchParams.has("WebIdLastTime"), true);
  assert.equal(post.url.searchParams.has("count"), false);
  assert.equal(post.url.searchParams.has("cursor"), false);
  assert.equal(post.url.searchParams.has("verifyFp"), false);
});

test("best-effort removal proceeds when a collection has no verifiable total", async () => {
  const collected = "7712345678901234568";
  const outside = "7712345678901234567";
  let posts = 0;
  let postedId = "";
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      postedId = new URL(url).searchParams.get("itemId");
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001" }],
        hasMore: false
      });
    }
    if (path === Core.COLLECTION_ITEMS_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: collected }], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: outside }, { id: collected }],
        hasMore: false
      });
    }
    throw new Error(`unexpected ${path}`);
  };
  const result = await Core.removeOutsideCollections({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    confirm: true,
    delayMs: 0
  });
  assert.equal(result.unsaved, 1);
  assert.equal(result.complete, false);
  assert.ok(result.errors.some((error) => error.code === "INCOMPLETE_COLLECTION"));
  assert.equal(posts, 1);
  assert.equal(postedId, outside);
});

test("best-effort removal proceeds after a terminal collection count mismatch", async () => {
  const first = "7712345678901234567";
  const second = "7712345678901234568";
  const outside = "7712345678901234569";
  let posts = 0;
  let postedId = "";
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      postedId = new URL(url).searchParams.get("itemId");
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001", total: "3" }],
        hasMore: false
      });
    }
    if (path === Core.COLLECTION_ITEMS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: first }, { id: second }],
        cursor: "3",
        hasMore: false
      });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: first }, { id: outside }],
        hasMore: false
      });
    }
    throw new Error(`unexpected ${path}`);
  };
  const result = await Core.removeOutsideCollections({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    confirm: (enumeration) => {
      assert.equal(enumeration.complete, false);
      assert.deepEqual(enumeration.idsToUnsave, [outside]);
      return true;
    },
    delayMs: 0
  });
  assert.equal(result.unsaved, 1);
  assert.equal(result.complete, false);
  assert.ok(result.errors.some((error) => error.code === "INCOMPLETE_COLLECTION" && /2 из 3/.test(error.message)));
  assert.equal(posts, 1);
  assert.equal(postedId, outside);
});

test("best-effort incomplete union still requires confirmation before POST", async () => {
  const outside = "7712345678901234567";
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001", total: "2" }],
        hasMore: false
      });
    }
    if (path === Core.COLLECTION_ITEMS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: "7712345678901234568" }],
        hasMore: false
      });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: outside }], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({
      fetchImpl,
      context: CONTEXT,
      confirm: false,
      delayMs: 0
    }),
    (error) => error.code === "CONFIRMATION_REQUIRED"
  );
  assert.equal(posts, 0);
});

test("best-effort keeps partial collection IDs when a later page has no list", async () => {
  const collected = "7712345678901234568";
  const outside = "7712345678901234567";
  const posted = [];
  let collectionPages = 0;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001", total: "2" }],
        hasMore: false
      });
    }
    if (path === Core.COLLECTION_ITEMS_PATH) {
      collectionPages += 1;
      if (collectionPages === 1) {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: collected }],
          cursor: "30",
          hasMore: true
        });
      }
      // This is the shape in the supplied capture: pagination continues, but
      // the expected item list envelope is absent.
      return jsonResponse(200, { statusCode: 0, cursor: "60", hasMore: true });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: outside }, { id: collected }],
        hasMore: false
      });
    }
    throw new Error(`unexpected ${path}`);
  };
  const result = await Core.removeOutsideCollections({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    confirm: (enumeration) => {
      assert.deepEqual(enumeration.collectionUnionIds, [collected]);
      assert.deepEqual(enumeration.idsToUnsave, [outside]);
      return true;
    },
    delayMs: 0
  });
  assert.equal(result.unsaved, 1);
  assert.equal(result.complete, false);
  assert.ok(result.errors.some((error) => error.code === "MISSING_ENVELOPE"));
  assert.deepEqual(posted, [outside]);
});

test("delete-all removes every favorite without requesting collections", async () => {
  const ids = ["7712345678901234567", "7712345678901234568", "7712345678901234569"];
  const requests = [];
  const posted = [];
  const recorder = new Core.CaptureRecorder({ enabled: true });
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed);
    if (parsed.pathname === Core.COLLECTIONS_PATH || parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      throw new Error("delete-all must not request collections");
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      if ((parsed.searchParams.get("cursor") || "0") === "0") {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: ids[0] }, { id: ids[1] }],
          cursor: "30",
          hasMore: true
        });
      }
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: ids[2] }], hasMore: false });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  let confirmed = false;
  const result = await Core.removeAllFavorites({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    delayMs: 0,
    onResponse: (entry) => recorder.add(entry),
    confirm: (enumeration) => {
      confirmed = true;
      assert.deepEqual(enumeration.idsToUnsave, ids);
      assert.deepEqual(enumeration.collectionUnionIds, []);
      return true;
    }
  });
  assert.equal(confirmed, true);
  assert.equal(result.unsaved, 3);
  assert.equal(result.skipped, 0);
  assert.equal(result.complete, true);
  assert.deepEqual(posted, ids);
  assert.equal(requests.filter((url) => url.pathname === Core.FAVORITES_PATH).length, 2);
  assert.equal(requests.some((url) => url.pathname === Core.COLLECTIONS_PATH || url.pathname === Core.COLLECTION_ITEMS_PATH), false);
  const report = recorder.getReport({
    complete: result.complete,
    enumeration: result,
    errors: result.errors,
    requireRemoval: true,
    requireCollections: false
  });
  assert.deepEqual(report.coverage.required, ["Список избранного", "Подтверждение удаления"]);
  assert.equal(report.coverage.missing.includes("Список коллекций"), false);
  assert.equal(report.complete, true);
});

test("delete-all uses retrieved favorites after a missing list envelope", async () => {
  const first = "7712345678901234567";
  const second = "7712345678901234568";
  const posted = [];
  let favoritesCalls = 0;
  let confirmed = false;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.COLLECTIONS_PATH || parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      throw new Error("delete-all must not request collections");
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      favoritesCalls += 1;
      if (favoritesCalls === 1) {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: first }, { id: second }],
          cursor: "30",
          hasMore: true,
          total: "3"
        });
      }
      // Same shape as the supplied capture: status 0, a new cursor and
      // hasMore=true, but no itemList envelope.
      return jsonResponse(200, {
        statusCode: 0,
        status_code: 0,
        cursor: "60",
        hasMore: true,
        total: "3"
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.removeAllFavorites({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    delayMs: 0,
    confirm: (enumeration) => {
      confirmed = true;
      assert.equal(enumeration.complete, false);
      assert.equal(enumeration.favoritesTotal, "3");
      assert.deepEqual(enumeration.savedIds, [first, second]);
      assert.deepEqual(enumeration.idsToUnsave, [first, second]);
      assert.ok(enumeration.errors.some((error) => error.code === "MISSING_ENVELOPE"));
      return true;
    }
  });
  assert.equal(confirmed, true);
  assert.equal(favoritesCalls, 2);
  assert.equal(result.unsaved, 2);
  assert.equal(result.complete, false);
  assert.deepEqual(posted, [first, second]);
});

test("delete-all uses retrieved favorites after a favorites total mismatch", async () => {
  const first = "7712345678901234567";
  const posted = [];
  let confirmed = false;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.COLLECTIONS_PATH || parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      throw new Error("delete-all must not request collections");
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: first }],
        hasMore: false,
        total: "2"
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.removeAllFavorites({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    delayMs: 0,
    confirm: (enumeration) => {
      confirmed = true;
      assert.equal(enumeration.complete, false);
      assert.deepEqual(enumeration.idsToUnsave, [first]);
      assert.ok(enumeration.errors.some((error) => error.code === "INCOMPLETE_FAVORITES"));
      return true;
    }
  });
  assert.equal(confirmed, true);
  assert.equal(result.unsaved, 1);
  assert.equal(result.complete, false);
  assert.deepEqual(posted, [first]);
});

test("best-effort skips TikTok 100001 from a collection and deletes unconfirmed IDs", async () => {
  const outside = "7712345678901234567";
  const inGoodCollection = "7712345678901234568";
  const inFailedCollection = "7712345678901234569";
  const posted = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [
          { collectionId: "7000000000000000001", total: "1" },
          { collectionId: "7000000000000000002", total: "1" }
        ],
        hasMore: false
      });
    }
    if (parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      if (parsed.searchParams.get("collectionId") === "7000000000000000001") {
        return jsonResponse(200, { statusCode: 0, itemList: [{ id: inGoodCollection }], hasMore: false });
      }
      return jsonResponse(200, { statusCode: 100001, status_code: 0, cursor: "0", hasMore: false });
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: outside }, { id: inGoodCollection }, { id: inFailedCollection }],
        hasMore: false
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.removeOutsideCollections({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    delayMs: 0,
    confirm: (enumeration) => {
      assert.deepEqual(enumeration.collectionUnionIds, [inGoodCollection]);
      assert.deepEqual(enumeration.idsToUnsave, [outside, inFailedCollection]);
      return true;
    }
  });
  assert.equal(result.unsaved, 2);
  assert.equal(result.skipped, 0);
  assert.equal(result.complete, false);
  assert.ok(result.errors.some((error) => error.code === "TIKTOK_STATUS" && /100001/.test(error.message)));
  assert.deepEqual(posted, [outside, inFailedCollection]);
});

test("delete-all stops after a failed POST without retrying it", async () => {
  const first = "7712345678901234567";
  const second = "7712345678901234568";
  const posted = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.COLLECTIONS_PATH || parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      throw new Error("delete-all must not request collections");
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: first }, { id: second }], hasMore: false });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      const id = parsed.searchParams.get("itemId");
      posted.push(id);
      if (id === first) return jsonResponse(200, { statusCode: 100001, status_code: 0 });
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  await assert.rejects(
    () => Core.removeAllFavorites({
      fetchImpl,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      confirm: true,
      delayMs: 0
    }),
    (error) => {
      assert.equal(error.code, "TIKTOK_STATUS");
      assert.match(error.message, /100001/);
      assert.equal(error.unsaved, 0);
      assert.equal(error.remaining, 2);
      return true;
    }
  );
  assert.deepEqual(posted, [first]);
});

test("best-effort still stops when favorites itself returns TikTok 100001", async () => {
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 100001, status_code: 0, itemList: [], hasMore: false });
    }
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({
      fetchImpl,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      confirm: true,
      delayMs: 0
    }),
    (error) => error.code === "TIKTOK_STATUS" && /100001/.test(error.message)
  );
  assert.equal(posts, 0);
});

test("delete-all cancellation stops later POSTs and reports confirmed progress", async () => {
  const first = "7712345678901234567";
  const second = "7712345678901234568";
  const posted = [];
  const controller = new AbortController();
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.COLLECTIONS_PATH || parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      throw new Error("delete-all must not request collections");
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: first }, { id: second }], hasMore: false });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  await assert.rejects(
    () => Core.removeAllFavorites({
      fetchImpl,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      signal: controller.signal,
      confirm: true,
      delayMs: 0,
      onProgress: (update) => {
        if (update.stage === "unsaving") controller.abort();
      }
    }),
    (error) => {
      assert.equal(error.code, "CANCELLED");
      assert.equal(error.unsaved, 1);
      assert.equal(error.remaining, 1);
      return true;
    }
  );
  assert.deepEqual(posted, [first]);
});

test("strict removal reports TikTok status 100001 even when legacy status_code is zero", async () => {
  let posts = 0;
  let favoritesCalls = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001", total: "1" }],
        hasMore: false
      });
    }
    if (path === Core.COLLECTION_ITEMS_PATH) {
      return jsonResponse(200, {
        cursor: "0",
        hasMore: false,
        statusCode: 100001,
        status_code: 0,
        status_msg: ""
      });
    }
    if (path === Core.FAVORITES_PATH) {
      favoritesCalls += 1;
      return jsonResponse(200, { statusCode: 0, itemList: [], hasMore: false });
    }
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({
      fetchImpl,
      context: CONTEXT,
      confirm: true,
      bestEffort: false,
      delayMs: 0,
      getAttempts: 1,
      retryDelayMs: 0
    }),
    (error) => error.code === "TIKTOK_STATUS" && error.apiStatus === "100001" &&
      /100001/.test(error.message)
  );
  assert.equal(posts, 0);
  assert.equal(favoritesCalls, 0);
});

test("strict removal stops before POST when pagination or expected envelope is incomplete", async () => {
  for (const favorites of [
    { statusCode: 0, itemList: [{ id: "7712345678901234567" }] },
    { statusCode: 0, itemList: [{ id: "7712345678901234567" }], hasMore: true }
  ]) {
    let posts = 0;
    const fetchImpl = async (url) => {
      const path = new URL(url).pathname;
      if (path === Core.UNSAVE_PATH) {
        posts += 1;
        return jsonResponse(200, { statusCode: 0 });
      }
      if (path === Core.COLLECTIONS_PATH) {
        return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
      }
      if (path === Core.FAVORITES_PATH) return jsonResponse(200, favorites);
      throw new Error(`unexpected ${path}`);
    };
    await assert.rejects(
      () => Core.removeOutsideCollections({ fetchImpl, context: CONTEXT, confirm: true, bestEffort: false, delayMs: 0 }),
      (error) => error.code === "UNKNOWN_PAGINATION"
    );
    assert.equal(posts, 0);
  }
});

test("strict removal rejects conflicting item IDs and incomplete totals", async () => {
  const cases = [
    {
      payload: { statusCode: 0, itemList: [{ id: "1", aweme_id: "2" }], hasMore: false },
      code: "AMBIGUOUS_ITEM"
    },
    {
      payload: { statusCode: 0, itemList: [{ id: "1" }], hasMore: false, total: 2 },
      code: "INCOMPLETE_FAVORITES"
    }
  ];
  for (const item of cases) {
    let posts = 0;
    const fetchImpl = async (url) => {
      const path = new URL(url).pathname;
      if (path === Core.UNSAVE_PATH) {
        posts += 1;
        return jsonResponse(200, { statusCode: 0 });
      }
      if (path === Core.COLLECTIONS_PATH) {
        return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
      }
      if (path === Core.FAVORITES_PATH) return jsonResponse(200, item.payload);
      throw new Error(`unexpected ${path}`);
    };
    await assert.rejects(
      () => Core.removeOutsideCollections({ fetchImpl, context: CONTEXT, confirm: true, bestEffort: false, delayMs: 0 }),
      (error) => error.code === item.code
    );
    assert.equal(posts, 0);
  }
});

test("strict removal does not retry or count a POST with fatal_item_ids", async () => {
  const id = "7712345678901234567";
  assert.doesNotThrow(() => Core.validateUnsaveResponse({
    statusCode: 0,
    extra: { fatal_item_ids: [] }
  }, { "bd-tt-error-code": "0" }));
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id }], hasMore: false });
    }
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, {
        statusCode: 0,
        status_code: 0,
        extra: { fatal_item_ids: [id] }
      }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({
      fetchImpl,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      confirm: true,
      bestEffort: false,
      delayMs: 0
    }),
    (error) => error.code === "TIKTOK_STATUS" && error.apiStatus === "FATAL_ITEM" && error.unsaved === 0
  );
  assert.equal(posts, 1);
});

test("strict removal treats a conflicting TikTok header as ambiguous and sends no POST", async () => {
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [{ collectionId: "7000000000000000001", total: "1" }], hasMore: false });
    }
    if (path === Core.COLLECTION_ITEMS_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: "7712345678901234568" }], hasMore: false }, { "bd-tt-error-code": "1" });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: "7712345678901234567" }], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({ fetchImpl, context: CONTEXT, confirm: true, bestEffort: false, delayMs: 0 }),
    (error) => error.code === "TIKTOK_HEADER_ERROR"
  );
  assert.equal(posts, 0);
});

test("an ambiguous removal response stops all later POSTs and reports confirmed progress", async () => {
  const first = "7712345678901234567";
  const second = "7712345678901234568";
  let posts = 0;
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posts += 1;
      if (posts === 1) return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
      return jsonResponse(200, {}, { "bd-tt-error-code": "0" });
    }
    if (parsed.pathname === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: first }, { id: second }], hasMore: false });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({ fetchImpl, context: CONTEXT, confirm: true, bestEffort: false, delayMs: 0 }),
    (error) => {
      assert.equal(error.code, "MISSING_ENVELOPE");
      assert.equal(error.unsaved, 1);
      assert.equal(error.remaining, 1);
      return true;
    }
  );
  assert.equal(posts, 2);
});

test("strict removal refuses a different profile before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse(200, {});
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({
      fetchImpl,
      context: { ...CONTEXT, uniqueId: "own-user" },
      location: { pathname: "/@other-user" },
      confirm: true,
      delayMs: 0
    }),
    (error) => error.code === "WRONG_PROFILE"
  );
  assert.equal(calls, 0);
});

test("removal without confirmation never sends a POST", async () => {
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: "7712345678901234567" }], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({ fetchImpl, context: CONTEXT, confirm: false, delayMs: 0 }),
    (error) => error.code === "CONFIRMATION_REQUIRED"
  );
  assert.equal(posts, 0);
});

test("Instagram fast mode has bounded defaults and stops on the first 429", async () => {
  const regular = new Instagram.UnsaverClient({ getCsrfToken: () => "test" });
  assert.equal(regular.delayMs, 1500);
  assert.equal(regular.listDelayMs, 50);
  assert.equal(regular.maxRequestsPerWindow, 180);

  let calls = 0;
  const fast = new Instagram.UnsaverClient({
    fastMode: true,
    getCsrfToken: () => "test",
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse(429, { message: "slow down" }, { "retry-after": "0" });
    },
    sleepImpl: async () => {}
  });
  assert.equal(fast.delayMs, Instagram.FAST_DELAY_MS);
  assert.equal(fast.listDelayMs, Instagram.FAST_LIST_DELAY_MS);
  assert.equal(fast.maxRequestsPerWindow, Instagram.FAST_MAX_REQUESTS_PER_WINDOW);
  await assert.rejects(() => fast.request("/api/graphql", { method: "POST", body: "" }), (error) => {
    assert.equal(error.status, 429);
    return true;
  });
  assert.equal(calls, 1);
});

test("capture preserves exact IDs in ID arrays and removes URL and body secrets", () => {
  const exact = "7712345678901234567";
  const recorder = new Core.CaptureRecorder();
  const entry = recorder.add({
    url: `https://user:pass@www.tiktok.com/api/collection/item_list/?collectionId=7000000000000000001`,
    method: "GET",
    status: 200,
    contentType: "application/json",
    body: `{"statusCode":0,"itemList":[${exact}],"hasMore":false}`,
    requestBody: "tt_csrf_token=secret; sec_uid=abc; authorization=Bearer abc"
  });
  assert.ok(entry);
  assert.equal(entry.response.body.includes(exact), true);
  assert.doesNotMatch(entry.response.body, /7712345678901235000/);
  assert.doesNotMatch(entry.request.url, /user:pass/);
  assert.doesNotMatch(entry.request.body, /secret|abc|Bearer/);
});

test("object responses omit rounded IDs inside raw ID arrays", () => {
  const rounded = JSON.parse("7712345678901234567");
  const serialized = Core.serializeObjectResponse({ itemList: [rounded] });
  assert.equal(serialized.bodyOmitted, true);
  assert.doesNotMatch(serialized.body, /7712345678901235000/);
  assert.match(serialized.body, /unsafe ID omitted/);
});

test("capture report rejects an HTTP 200 TikTok error envelope", () => {
  const recorder = new Core.CaptureRecorder();
  const add = (path, method, payload) => recorder.add({
    url: `https://www.tiktok.com${path}`,
    method,
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(payload)
  });
  add(Core.COLLECTIONS_PATH, "GET", { statusCode: 0, collectionList: [], hasMore: false });
  add(Core.FAVORITES_PATH, "GET", { statusCode: 1, itemList: [], hasMore: false });
  add(Core.UNSAVE_PATH, "POST", { statusCode: 0 });
  const report = recorder.getReport({ complete: true });
  assert.equal(report.complete, false);
  assert.ok(report.coverage.invalid.includes("Список избранного"));
});

test("strict removal rejects conflicting collection metadata totals", async () => {
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001", total: 0, itemCount: 1 }],
        hasMore: false
      });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({ fetchImpl, context: CONTEXT, confirm: true, bestEffort: false, delayMs: 0 }),
    (error) => error.code === "AMBIGUOUS_COLLECTION"
  );
  assert.equal(posts, 0);
});

test("strict removal stops later POSTs if the profile changes after a confirmed POST", async () => {
  const location = { pathname: "/@own-user" };
  const first = "7712345678901234567";
  const second = "7712345678901234568";
  let posts = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.UNSAVE_PATH) {
      posts += 1;
      location.pathname = "/@other-user";
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, { statusCode: 0, itemList: [{ id: first }, { id: second }], hasMore: false });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    () => Core.removeOutsideCollections({
      fetchImpl,
      context: { ...CONTEXT, uniqueId: "own-user" },
      location,
      confirm: true,
      delayMs: 0
    }),
    (error) => error.code === "WRONG_PROFILE" && error.unsaved === 1
  );
  assert.equal(posts, 1);
});

test("Instagram and TikTok removals run concurrently with independent clients", async () => {
  const instagram = new Instagram.UnsaverClient({
    getCsrfToken: () => "test-csrf",
    delayMs: 0,
    listDelayMs: 0,
    maxRequestsPerWindow: 1000,
    sleepImpl: async () => {},
    graphqlContext: {
      docId: "123456789012345",
      actorId: "17841400123456789",
      lsd: "test-lsd",
      dtsg: "test-dtsg"
    },
    fetchImpl: async (url, options) => {
      if (url.includes("/api/v1/feed/saved/posts/")) {
        return jsonResponse(200, { items: [{ media: { pk: "111" } }], more_available: false });
      }
      const params = new URLSearchParams(options.body || "");
      const variables = JSON.parse(params.get("variables") || "{}");
      const id = variables.input.media_id;
      return jsonResponse(200, {
        data: { xig_media_unsave: { media: { id: `${id}_123` } } }
      });
    }
  });
  let tiktokPosts = 0;
  const tiktokFetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, { statusCode: 0, collectionList: [], hasMore: false });
    }
    if (path === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: "7712345678901234567" }],
        hasMore: false
      });
    }
    if (path === Core.UNSAVE_PATH) {
      tiktokPosts += 1;
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${path}`);
  };

  const [instagramResult, tiktokResult] = await Promise.all([
    instagram.run(),
    Core.removeOutsideCollections({
      fetchImpl: tiktokFetch,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      confirm: true,
      delayMs: 0
    })
  ]);
  assert.equal(instagramResult.unsaved, 1);
  assert.equal(tiktokResult.unsaved, 1);
  assert.equal(tiktokPosts, 1);
  assert.equal(instagram.cancelled, false);
});

test("TikTok retention uses API prefix/suffix and conservatively keeps overlapping ranges", () => {
  const ids = ["1", "2", "3", "4", "5"];
  assert.deepEqual(Core.selectIdsToUnsave(ids, 0, 2), ["3", "4", "5"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 2, 0), ["1", "2", "3"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 2, 2), ["3"]);
  assert.deepEqual(Core.selectIdsToUnsave(ids, 3, 3), []);
  assert.deepEqual(Core.selectIdsForRemoval(ids, { removeLast: 2 }), ["1", "2"]);
});

test("streaming TikTok removal overlaps the next GET with an in-flight POST", async () => {
  const ids = ["1", "2", "3", "4"];
  const events = [];
  const posted = [];
  let releaseFirstPost;
  let markSecondGet;
  let markFirstPost;
  const firstPostGate = new Promise((resolve) => { releaseFirstPost = resolve; });
  const secondGet = new Promise((resolve) => { markSecondGet = resolve; });
  const firstPostStarted = new Promise((resolve) => { markFirstPost = resolve; });
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    const method = options && options.method ? options.method : "GET";
    if (parsed.pathname === Core.FAVORITES_PATH) {
      const cursor = parsed.searchParams.get("cursor") || "0";
      if (cursor === "0") {
        events.push("get-1");
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: ids[0] }, { id: ids[1] }],
          cursor: "30",
          hasMore: true,
          total: "4"
        });
      }
      events.push("get-2");
      markSecondGet();
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: ids[2] }, { id: ids[3] }],
        hasMore: false,
        total: "4"
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      const id = parsed.searchParams.get("itemId");
      posted.push(id);
      events.push(`post-${id}`);
      if (id === ids[0]) {
        markFirstPost();
        await firstPostGate;
      }
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${method} ${parsed.pathname}`);
  };

  const operation = Core.removeAllFavorites({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    stream: true,
    delayMs: 0,
    confirm: (enumeration) => {
      assert.equal(enumeration.streaming, true);
      assert.deepEqual(enumeration.idsToUnsave, ids.slice(0, 2));
      return true;
    }
  });
  await firstPostStarted;
  await secondGet;
  assert.deepEqual(events.slice(0, 3), ["get-1", "post-1", "get-2"]);
  releaseFirstPost();
  const result = await operation;
  assert.equal(result.unsaved, 4);
  assert.deepEqual(posted, ids);
  assert.equal(result.complete, true);
});

test("streaming TikTok 10204 stops later POSTs without retry and reports zero confirmed", async () => {
  const posted = [];
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.FAVORITES_PATH) {
      const cursor = parsed.searchParams.get("cursor") || "0";
      if (cursor === "0") {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: "1" }, { id: "2" }],
          cursor: "30",
          hasMore: true,
          total: "3"
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: "3" }],
        hasMore: false,
        total: "3"
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 10204, status_code: 10204 });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  await assert.rejects(
    () => Core.removeAllFavorites({
      fetchImpl,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      stream: true,
      confirm: true,
      delayMs: 0,
      getAttempts: 1
    }),
    (error) => {
      assert.equal(error.code, "TIKTOK_STATUS");
      assert.equal(String(error.apiStatus), "10204");
      assert.equal(error.unsaved, 0);
      return true;
    }
  );
  assert.deepEqual(posted, ["1"]);
});

test("TikTok quick mode confirms and removes only the bounded first five IDs", async () => {
  const ids = ["1", "2", "3", "4", "5", "6", "7"];
  const favoritesCursors = [];
  const posted = [];
  let confirmedIds = null;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.FAVORITES_PATH) {
      const cursor = parsed.searchParams.get("cursor") || "0";
      favoritesCursors.push(cursor);
      if (cursor === "0") {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: ids.slice(0, 3).map((id) => ({ id })),
          cursor: "30",
          hasMore: true,
          total: "7"
        });
      }
      if (cursor === "30") {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: ids.slice(3, 6).map((id) => ({ id })),
          cursor: "60",
          hasMore: true,
          total: "7"
        });
      }
      throw new Error("quick mode requested a page beyond its bound");
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.removeAllFavorites({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    removeLast: 5,
    delayMs: 0,
    confirm: (enumeration) => {
      confirmedIds = enumeration.idsToUnsave.slice();
      return true;
    }
  });
  assert.deepEqual(confirmedIds, ids.slice(0, 5));
  assert.deepEqual(posted, ids.slice(0, 5));
  assert.deepEqual(favoritesCursors, ["0", "30"]);
  assert.equal(result.unsaved, 5);
  assert.equal(result.favoritesPages, 2);
  assert.equal(result.total, 5);
  assert.deepEqual(result.savedIds, ids.slice(0, 5));
  assert.equal(result.complete, false);
});

test("TikTok retention selects the full list and overlapping ranges delete nothing", async () => {
  const ids = ["1", "2", "3", "4", "5"];
  const makeFetch = (posted) => async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: ids.map((id) => ({ id })),
        hasMore: false
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const posted = [];
  const retained = await Core.removeAllFavorites({
    fetchImpl: makeFetch(posted),
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    keepLast: 2,
    stream: true,
    delayMs: 0,
    confirm: (enumeration) => {
      assert.deepEqual(enumeration.idsToUnsave, ["3", "4", "5"]);
      return true;
    }
  });
  assert.equal(retained.unsaved, 3);
  assert.equal(retained.kept, 2);
  assert.deepEqual(posted, ["3", "4", "5"]);

  const overlappingPosted = [];
  const overlapping = await Core.removeAllFavorites({
    fetchImpl: makeFetch(overlappingPosted),
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    keepFirst: 3,
    keepLast: 3,
    delayMs: 0,
    confirm: () => { throw new Error("overlapping ranges must not request confirmation"); }
  });
  assert.equal(overlapping.unsaved, 0);
  assert.equal(overlapping.kept, ids.length);
  assert.deepEqual(overlappingPosted, []);
});

test("streaming TikTok removal still requires confirmation before the first POST", async () => {
  let posts = 0;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: "1" }],
        hasMore: false
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posts += 1;
      return jsonResponse(200, { statusCode: 0 });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  await assert.rejects(
    () => Core.removeAllFavorites({
      fetchImpl,
      context: CONTEXT,
      stream: true,
      confirm: false,
      delayMs: 0
    }),
    (error) => error.code === "CONFIRMATION_REQUIRED"
  );
  assert.equal(posts, 0);
});

test("TikTok quick outside-collections mode stays bounded before collection filtering", async () => {
  const collected = "2";
  const favoritesCursors = [];
  const posted = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.COLLECTIONS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        collectionList: [{ collectionId: "7000000000000000001", total: "1" }],
        hasMore: false
      });
    }
    if (parsed.pathname === Core.COLLECTION_ITEMS_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: collected }],
        hasMore: false
      });
    }
    if (parsed.pathname === Core.FAVORITES_PATH) {
      const cursor = parsed.searchParams.get("cursor") || "0";
      favoritesCursors.push(cursor);
      if (cursor === "0") {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: "1" }, { id: collected }, { id: "3" }],
          cursor: "30",
          hasMore: true,
          total: "5"
        });
      }
      if (cursor === "30") {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: [{ id: "4" }, { id: "5" }],
          hasMore: false,
          total: "5"
        });
      }
      throw new Error("bounded outside-collections trial paged too far");
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.removeOutsideCollections({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    removeLast: 3,
    delayMs: 0,
    confirm: (enumeration) => {
      assert.deepEqual(enumeration.idsToUnsave, ["1", "3"]);
      return true;
    }
  });
  assert.deepEqual(favoritesCursors, ["0"]);
  assert.deepEqual(posted, ["1", "3"]);
  assert.equal(result.unsaved, 2);
  assert.equal(result.complete, false);
});

test("streaming TikTok removal drains later pages after an earlier queue empties", async () => {
  const ids = ["1", "2", "3"];
  const posted = [];
  const favoritesCursors = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.FAVORITES_PATH) {
      const cursor = parsed.searchParams.get("cursor") || "0";
      favoritesCursors.push(cursor);
      if (cursor !== "0") await new Promise((resolve) => setTimeout(resolve, 15));
      const index = cursor === "0" ? 0 : cursor === "30" ? 1 : 2;
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: ids[index] }],
        cursor: index < 2 ? String((index + 1) * 30) : "",
        hasMore: index < 2,
        total: "3"
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  const result = await Core.removeAllFavorites({
    fetchImpl,
    context: { ...CONTEXT, csrfToken: "test-csrf" },
    stream: true,
    delayMs: 0,
    confirm: true,
    getAttempts: 1
  });
  assert.deepEqual(favoritesCursors, ["0", "30", "60"]);
  assert.deepEqual(posted, ids);
  assert.equal(result.unsaved, 3);
  assert.equal(result.remaining, 0);
  assert.equal(result.complete, true);
});

test("TikTok trial trims excess IDs within a page and recognizes an exact terminal bound", async () => {
  async function run(ids, limit) {
    const posted = [];
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === Core.FAVORITES_PATH) {
        return jsonResponse(200, {
          statusCode: 0,
          itemList: ids.map((id) => ({ id })),
          hasMore: false,
          total: String(ids.length)
        });
      }
      if (parsed.pathname === Core.UNSAVE_PATH) {
        posted.push(parsed.searchParams.get("itemId"));
        return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
      }
      throw new Error(`unexpected ${parsed.pathname}`);
    };
    const result = await Core.removeAllFavorites({
      fetchImpl,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      removeLast: limit,
      delayMs: 0,
      confirm: true,
      getAttempts: 1
    });
    return { posted, result };
  }

  const excess = await run(["1", "2", "3", "4"], 2);
  assert.deepEqual(excess.posted, ["1", "2"]);
  assert.equal(excess.result.total, 2);
  assert.equal(excess.result.favoritesLimitReached, true);
  assert.equal(excess.result.complete, false);

  const exact = await run(["1", "2"], 2);
  assert.deepEqual(exact.posted, ["1", "2"]);
  assert.equal(exact.result.total, 2);
  assert.equal(exact.result.favoritesLimitReached, false);
  assert.equal(exact.result.complete, true);
});

test("streaming TikTok cancellation wakes the worker and stops later POSTs", async () => {
  const first = "1";
  const second = "2";
  const controller = new AbortController();
  const posted = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === Core.FAVORITES_PATH) {
      return jsonResponse(200, {
        statusCode: 0,
        itemList: [{ id: first }, { id: second }],
        hasMore: false,
        total: "2"
      });
    }
    if (parsed.pathname === Core.UNSAVE_PATH) {
      posted.push(parsed.searchParams.get("itemId"));
      return jsonResponse(200, { statusCode: 0 }, { "bd-tt-error-code": "0" });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };
  await assert.rejects(
    () => Core.removeAllFavorites({
      fetchImpl,
      context: { ...CONTEXT, csrfToken: "test-csrf" },
      stream: true,
      signal: controller.signal,
      confirm: true,
      delayMs: 0,
      onProgress: (update) => {
        if (update.stage === "unsaving") controller.abort();
      }
    }),
    (error) => {
      assert.equal(error.code, "CANCELLED");
      assert.equal(error.unsaved, 1);
      assert.equal(error.remaining, 1);
      return true;
    }
  );
  assert.deepEqual(posted, [first]);
});
