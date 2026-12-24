"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../src/core.js");
const Diagnostics = require("../src/diagnostics.js");

function response(status, payload, headers) {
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

test("diagnostic text redacts JSON and form-encoded secrets", () => {
  const cleaned = Diagnostics.sanitizeText(
    '{"sessionid":"secret-session","csrftoken":"secret-csrf"} token=secret-token'
  );
  assert.equal(cleaned.includes("secret-session"), false);
  assert.equal(cleaned.includes("secret-csrf"), false);
  assert.equal(cleaned.includes("secret-token"), false);
});

test("diagnostic URLs redact media IDs, cursors, and query secrets", () => {
  const url = Diagnostics.sanitizeUrl(
    "https://www.instagram.com/api/v1/web/save/123_456/unsave/?max_id=secret-cursor&page_size=100"
  );
  assert.equal(url.includes("123_456"), false);
  assert.equal(url.includes("secret-cursor"), false);
  assert.equal(url.includes("page_size=100"), true);
  assert.equal(url.includes("__redacted__"), true);
});

test("diagnostic report keeps safe error samples without secrets or raw IDs", () => {
  const collector = new Diagnostics.DiagnosticsCollector({ now: () => 0 });
  const token = collector.begin({
    kind: "unsave",
    method: "POST",
    url: "https://www.instagram.com/api/v1/web/save/123_456/unsave/",
    mediaId: "123_456",
    headerNames: ["x-csrftoken", "content-type"]
  });
  collector.finish(token, {
    status: 404,
    contentType: "application/json",
    body: JSON.stringify({ message: "Not found", sessionid: "secret-session" })
  });

  const report = collector.getReport();
  const serialized = JSON.stringify(report);
  assert.equal(report.summary.byKind.unsave, 1);
  assert.equal(report.summary.byStatus["404"], 1);
  assert.equal(report.errorSamples.length, 1);
  assert.match(report.errorSamples[0].bodyPreview, /Not found/);
  assert.deepEqual(report.errorSamples[0].headerNames, ["content-type"]);
  assert.equal(serialized.includes("123_456"), false);
  assert.equal(serialized.includes("secret-session"), false);
  assert.equal(serialized.includes("x-csrftoken"), false);
});

test("successful list response bodies are omitted from diagnostics", () => {
  const collector = new Diagnostics.DiagnosticsCollector({ now: () => 0 });
  const token = collector.begin({
    kind: "list",
    method: "GET",
    url: "https://www.instagram.com/api/v1/feed/saved/posts/?page_size=100&max_id=private-cursor"
  });
  collector.finish(token, {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{ media: { pk: 1 }, caption: "private caption" }] })
  });

  const serialized = JSON.stringify(collector.getReport());
  assert.equal(serialized.includes("private caption"), false);
  assert.equal(serialized.includes("private-cursor"), false);
  assert.match(serialized, /list response omitted/);
});

test("diagnostic event storage is bounded while summary counts remain complete", () => {
  const collector = new Diagnostics.DiagnosticsCollector({ now: () => 0, maxEvents: 5, maxErrorSamples: 2 });
  for (let index = 0; index < 12; index += 1) {
    const token = collector.begin({ kind: "unsave", method: "POST", url: "https://www.instagram.com/save/1/unsave/" });
    collector.finish(token, { status: index < 2 ? 404 : 200, body: "{}" });
  }
  const report = collector.getReport();
  assert.equal(report.summary.completed, 12);
  assert.equal(report.summary.byStatus["200"], 10);
  assert.equal(report.summary.byStatus["404"], 2);
  assert.equal(report.events.length, 5);
  assert.equal(report.errorSamples.length, 2);
});

test("runtime errors do not duplicate HTTP response counts", () => {
  const collector = new Diagnostics.DiagnosticsCollector({ now: () => 0 });
  collector.addError({ status: 404, message: "request failed" });
  const report = collector.getReport();
  assert.equal(report.summary.errors, 1);
  assert.equal(report.summary.byKind.runtime, 1);
  assert.equal(report.summary.byStatus["404"], undefined);
});

test("core sends sanitized request diagnostics without exposing CSRF", async () => {
  const collector = new Diagnostics.DiagnosticsCollector({ now: () => 0 });
  const client = new Core.UnsaverClient({
    fetchImpl: async (url) => {
      if (url.includes("/api/v1/feed/saved/posts/")) {
        return response(200, { items: [{ media: { pk: 123 } }], more_available: false });
      }
      return response(200, { data: { xig_media_unsave: { media: { id: "123_456" } } } });
    },
    graphqlContext: {
      docId: "123456789012345",
      actorId: "17841400123456789",
      lsd: "test-lsd",
      dtsg: "test-dtsg"
    },
    getCsrfToken: () => "super-secret-csrf",
    delayMs: 0,
    listDelayMs: 0,
    maxRequestsPerWindow: 1000,
    sleepImpl: async () => {},
    diagnostics: collector
  });

  await client.run();
  const report = collector.getReport();
  const serialized = JSON.stringify(report);
  assert.equal(report.summary.byKind.list, 1);
  assert.equal(report.summary.byKind.unsave, 1);
  assert.equal(report.summary.byStatus["200"], 2);
  assert.equal(serialized.includes("super-secret-csrf"), false);
  assert.equal(serialized.includes("123"), false);
});

test("GraphQL response bodies and error messages never expose IDs or tokens", () => {
  const collector = new Diagnostics.DiagnosticsCollector({ now: () => 0 });
  const exactId = "3512345678901234567";
  const success = collector.begin({
    kind: "unsave",
    method: "POST",
    url: "https://www.instagram.com/api/graphql",
    mediaId: exactId,
    headerNames: ["x-fb-lsd", "content-type"]
  });
  collector.finish(success, {
    status: 200,
    contentType: "application/json",
    body: `for (;;);{"data":{"xig_media_unsave":{"media":{"id":"${exactId}_123"}}}}`
  });
  const failure = collector.begin({
    kind: "unsave",
    method: "POST",
    url: "https://www.instagram.com/api/graphql",
    mediaId: exactId
  });
  collector.finish(failure, {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ errors: [{ message: "media 777 failed", fb_dtsg: "secret-dtsg" }] })
  });

  const report = collector.getReport();
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(exactId), false);
  assert.equal(serialized.includes("777"), false);
  assert.equal(serialized.includes("secret-dtsg"), false);
  assert.equal(serialized.includes("x-fb-lsd"), false);
  assert.match(report.events[0].bodyPreview, /unsave response omitted/);
  assert.match(report.events[1].bodyPreview, /GraphQL error omitted/);
});

test("script discovery responses are bounded and omitted from diagnostics", () => {
  const collector = new Diagnostics.DiagnosticsCollector({ now: () => 0 });
  const token = collector.begin({
    kind: "config",
    method: "GET",
    url: "https://static.cdninstagram.com/bundle.js?private=secret-query",
    headerNames: []
  });
  collector.finish(token, {
    status: 200,
    contentType: "application/javascript",
    body: "__d(\"PolarisAPIUnsavePostMutation_instagramRelayOperation\", secret-source)"
  });
  const report = collector.getReport();
  const serialized = JSON.stringify(report);
  assert.equal(report.summary.byKind.config, 1);
  assert.equal(serialized.includes("secret-source"), false);
  assert.equal(serialized.includes("secret-query"), false);
  assert.match(report.events[0].bodyPreview, /script response omitted/);
});
