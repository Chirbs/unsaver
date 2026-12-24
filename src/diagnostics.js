(function (root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.InstagramUnsaverDiagnostics = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MAX_EVENTS = 100;
  const MAX_ERROR_SAMPLES = 20;
  const MAX_PREVIEW_LENGTH = 500;

  function sanitizeText(value) {
    const secretName = "(?:sessionid|csrftoken|authorization|password|access_token|refresh_token|id_token|token|fb_dtsg|lsd|jazoest|actor_id|actorID|media_id|mediaId|doc_id|av|__user)";
    return String(value === undefined || value === null ? "" : value)
      .replace(/(\/save\/)[^/\s]+(\/unsave\/)/gi, "$1__redacted__$2")
      .replace(new RegExp(`("${secretName}"\\s*:\\s*)("(?:\\\\.|[^"\\\\])*"|[^,}\\s]+)`, "gi"), "$1\"__redacted__\"")
      .replace(new RegExp(`(${secretName}\\s*[:=]\\s*)[^\\s;&,}]+`, "gi"), "$1__redacted__")
      .replace(/((?:media_id|mediaId|actor_id|actorID|doc_id|fb_dtsg|lsd|jazoest|av|__user)\s*["']?\s*[:=]\s*["']?)[^"'\s,;&}]+/gi, "$1__redacted__")
      // Bare and composite Instagram IDs can occur inside a server error message.
      .replace(/\d+(?:_\d+)?/g, "__redacted__")
      .slice(0, MAX_PREVIEW_LENGTH);
  }

  function sanitizeUrl(value) {
    const source = String(value || "");
    try {
      const url = new URL(source);
      url.pathname = url.pathname.replace(/(\/save\/)[^/]+(\/unsave\/)/gi, "$1__redacted__$2");
      for (const key of Array.from(url.searchParams.keys())) {
        if (key !== "page_size") url.searchParams.set(key, "__redacted__");
      }
      return url.toString();
    } catch (_) {
      return sanitizeText(source)
        .replace(/([?&][^=&]+)=[^&]*/g, "$1=__redacted__");
    }
  }

  function mediaIdMetadata(value) {
    if (value === undefined || value === null || value === "") return null;
    const id = String(value);
    return {
      length: id.length,
      numeric: /^\d+$/.test(id),
      hasUnderscore: id.includes("_")
    };
  }

  function safeHeaderNames(names) {
    if (!Array.isArray(names)) return [];
    return names
      .filter((name) => !/authorization|cookie|csrf|token|lsd|fb_dtsg|jazoest/i.test(String(name)))
      .slice(0, 20);
  }

  function bodyPreview(body, kind, status, contentType) {
    const source = String(body || "");
    if (!source) return "";

    const isError = status >= 400;
    if (kind === "config") return `[script response omitted; ${source.length} chars]`;
    if (kind === "list" && !isError) {
      return `[list response omitted; ${source.length} chars]`;
    }
    if (/html/i.test(String(contentType || "")) || /^\s*</.test(source)) {
      return `[HTML response omitted; ${source.length} chars]`;
    }

    let data;
    try {
      const jsonText = source.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, "");
      data = JSON.parse(jsonText);
    } catch (_) {
      return sanitizeText(source);
    }

    if (!data || typeof data !== "object") return sanitizeText(source);
    const hasErrors = Array.isArray(data.errors) && data.errors.length > 0;
    if (kind === "unsave" && data.data && !hasErrors) {
      return `[unsave response omitted; ${source.length} chars]`;
    }
    if (hasErrors) {
      // GraphQL errors can echo variables, actor IDs or media IDs. Keep only
      // the transport status; never copy those messages into an export.
      return `[GraphQL error omitted; ${source.length} chars]`;
    }

    const safe = {};
    for (const key of ["status", "message", "code", "error_type"]) {
      if (data[key] !== undefined && data[key] !== null) {
        safe[key] = typeof data[key] === "string" ? sanitizeText(data[key]) : data[key];
      }
    }
    if (data.error && typeof data.error === "object") {
      safe.error = sanitizeText(data.error.message || data.error.type || "error");
    } else if (data.error) {
      safe.error = sanitizeText(data.error);
    }
    const result = JSON.stringify(safe);
    return result && result !== "{}" ? result.slice(0, MAX_PREVIEW_LENGTH) : `[JSON response omitted; ${source.length} chars]`;
  }

  class DiagnosticsCollector {
    constructor(options) {
      const settings = options || {};
      this.now = settings.now || Date.now;
      this.maxEvents = settings.maxEvents || MAX_EVENTS;
      this.maxErrorSamples = settings.maxErrorSamples || MAX_ERROR_SAMPLES;
      this.events = [];
      this.errorSamples = [];
      this.summary = {
        started: 0,
        completed: 0,
        errors: 0,
        byKind: { list: 0, config: 0, unsave: 0, runtime: 0 },
        byStatus: {}
      };
    }

    timestamp() {
      return new Date(this.now()).toISOString();
    }

    begin(details) {
      const settings = details || {};
      const kind = settings.kind === "list" || settings.kind === "config" ? settings.kind : "unsave";
      this.summary.started += 1;
      this.summary.byKind[kind] += 1;
      return {
        timestamp: this.timestamp(),
        kind,
        method: settings.method || "GET",
        url: sanitizeUrl(settings.url),
        mediaId: mediaIdMetadata(settings.mediaId),
        headerNames: safeHeaderNames(settings.headerNames)
      };
    }

    finish(token, details) {
      const info = details || {};
      const status = Number(info.status) || 0;
      const kind = token && (token.kind === "list" || token.kind === "config") ? token.kind : "unsave";
      const event = {
        timestamp: token ? token.timestamp : this.timestamp(),
        kind,
        method: token ? token.method : "GET",
        url: token ? token.url : "",
        mediaId: token ? token.mediaId : null,
        headerNames: token ? token.headerNames : [],
        status,
        contentType: sanitizeText(info.contentType),
        bodyPreview: bodyPreview(info.body, kind, status, info.contentType),
        error: info.error ? sanitizeText(info.error.message || info.error) : ""
      };

      this.summary.completed += 1;
      const statusKey = String(status);
      this.summary.byStatus[statusKey] = (this.summary.byStatus[statusKey] || 0) + 1;
      if (status >= 400 || event.error) this.summary.errors += 1;
      this.store(event);
      return event;
    }

    addError(error) {
      const event = {
        timestamp: this.timestamp(),
        kind: "runtime",
        method: "",
        url: "",
        mediaId: null,
        headerNames: [],
        status: Number(error && error.status) || 0,
        contentType: "",
        bodyPreview: "",
        error: sanitizeText(error && (error.message || error))
      };
      this.summary.errors += 1;
      this.summary.byKind.runtime += 1;
      this.store(event);
      return event;
    }

    store(event) {
      if (this.events.length < this.maxEvents) this.events.push(event);
      if ((event.status >= 400 || event.error) && this.errorSamples.length < this.maxErrorSamples) {
        this.errorSamples.push(event);
      }
    }

    getReport() {
      return {
        format: "unsaver-diagnostics",
        version: 1,
        summary: {
          ...this.summary,
          byKind: { ...this.summary.byKind },
          byStatus: { ...this.summary.byStatus }
        },
        events: this.events.slice(),
        errorSamples: this.errorSamples.slice(),
        privacy: "No cookies, tokens, raw media IDs, or saved-post list contents are included."
      };
    }
  }

  return {
    DiagnosticsCollector,
    bodyPreview,
    mediaIdMetadata,
    sanitizeText,
    sanitizeUrl
  };
});
