(function (root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.InstagramUnsaverCore = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const BASE_URL = "https://www.instagram.com";
  const APP_ID = "936619743392459";
  const DEFAULT_DELAY_MS = 1500;
  const DEFAULT_LIST_DELAY_MS = 50;
  // Opt-in fast mode keeps requests sequential and stops on the first 429.
  // It is deliberately not the default: no pacing can promise a ban-free run.
  const FAST_DELAY_MS = 250;
  const FAST_LIST_DELAY_MS = 25;
  const FAST_MAX_REQUESTS_PER_WINDOW = 600;
  const RATE_WINDOW_MS = 5 * 60 * 1000;
  const MAX_REQUESTS_PER_WINDOW = 180;
  const MAX_BACKOFF_MS = 5 * 60 * 1000;
  const PAGE_SIZE = 100;
  const FALLBACK_PAGE_SIZE = 50;
  const MAX_PAGES = 1000;
  const MAX_KEEP_COUNT = 1000000;
  const MAX_CONSECUTIVE_NOT_FOUND = 3;
  const UNSAVE_OPERATION = "PolarisAPIUnsavePostMutation";
  const GRAPHQL_PATH = "/api/graphql";
  const MAX_GRAPHQL_SCRIPT_REQUESTS = 12;
  const PRESERVED_ID_KEYS = new Set([
    "pk",
    "media_id",
    "mediaId",
    "media_pk",
    "strong_id__",
    "id",
    "IG_USER_EIMU",
    "actorID",
    "actor_id",
    "doc_id",
    "docId",
    "APP_ID",
    "next_max_id",
    "nextMaxId",
    "end_cursor",
    "max_id"
  ]);
  class CancelledError extends Error {
    constructor() {
      super("Операция отменена");
      this.name = "CancelledError";
    }
  }

  class UnsaverError extends Error {
    constructor(message, status) {
      super(message);
      this.name = "UnsaverError";
      this.status = status || 0;
    }
  }

  function normalizeDelay(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_DELAY_MS;
    return Math.min(60000, Math.max(0, Math.round(number)));
  }

  function normalizeListDelay(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_LIST_DELAY_MS;
    return Math.min(1000, Math.max(0, Math.round(number)));
  }

  function normalizeCount(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return 0;
    return Math.min(MAX_KEEP_COUNT, Math.floor(number));
  }

  function selectIdsToUnsave(ids, keepFirst, keepLast) {
    const list = Array.isArray(ids) ? ids : [];
    const keepOldest = normalizeCount(keepFirst);
    const keepNewest = normalizeCount(keepLast);

    // The confirmed Saved feed is newest-saved first. The UI's "first added"
    // range is therefore a suffix of this array, while "last added" is a
    // prefix. Keep the positional meaning out of the user-facing settings.
    // If the ranges overlap or cover the list, keeping everything is safer
    // than deleting an item that belongs to either requested range.
    if (keepOldest + keepNewest >= list.length) return [];
    return list.slice(keepNewest, list.length - keepOldest);
  }

  function readCookie(name, cookieString) {
    const source = cookieString === undefined
      ? (typeof document !== "undefined" ? document.cookie : "")
      : cookieString;

    for (const part of String(source || "").split(";")) {
      const trimmed = part.trim();
      const separator = trimmed.indexOf("=");
      if (separator < 0 || trimmed.slice(0, separator) !== name) continue;

      const value = trimmed.slice(separator + 1);
      try {
        return decodeURIComponent(value);
      } catch (_) {
        return value;
      }
    }

    return "";
  }

  function quoteLargeNumericIds(text) {
    // JSON.parse rounds unsafe integers before a reviver can inspect them on
    // older Chrome versions. Quote only numeric values belonging to ID keys;
    // skip string tokens so JSON strings that merely mention an ID are unchanged.
    const source = String(text);
    let output = "";
    let copiedThrough = 0;
    let index = 0;

    while (index < source.length) {
      if (source[index] !== '"') {
        index += 1;
        continue;
      }

      const stringStart = index;
      index += 1;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2;
          continue;
        }
        if (source[index] === '"') {
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) break;

      const stringEnd = index;
      let colon = index;
      while (/\s/.test(source[colon] || "")) colon += 1;
      if (source[colon] !== ":") continue;

      let key;
      try {
        key = JSON.parse(source.slice(stringStart, stringEnd));
      } catch (_) {
        continue;
      }
      if (!PRESERVED_ID_KEYS.has(key)) continue;

      let numberStart = colon + 1;
      while (/\s/.test(source[numberStart] || "")) numberStart += 1;
      let numberEnd = numberStart;
      while (numberEnd < source.length && !/[\s,\}\]]/.test(source[numberEnd])) numberEnd += 1;
      const token = source.slice(numberStart, numberEnd);
      if (!/^-?\d{16,}$/.test(token)) {
        index = stringEnd;
        continue;
      }

      output += source.slice(copiedThrough, numberStart) + '"' + token + '"';
      copiedThrough = numberEnd;
      index = numberEnd;
    }

    return output + source.slice(copiedThrough);
  }

  function parseJsonPreservingIds(text) {
    const exactText = quoteLargeNumericIds(text);
    return JSON.parse(exactText, (key, value, context) => {
      if (
        PRESERVED_ID_KEYS.has(key) &&
        typeof value === "number" &&
        !Number.isSafeInteger(value) &&
        context &&
        typeof context.source === "string" &&
        /^-?\d+$/.test(context.source)
      ) {
        // Newer Chrome engines expose the original JSON token to revivers.
        // Keep the exact digits instead of the rounded JavaScript number.
        return context.source;
      }
      return value;
    });
  }

  function mediaIdString(value) {
    if (typeof value === "number") {
      return Number.isSafeInteger(value) ? String(value) : "";
    }
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    if (!trimmed) return "";
    // Composite IDs are "<media pk>_<owner id>". GraphQL uses only the PK.
    const match = trimmed.match(/^(\d+)(?:_\d+)?$/);
    return match ? match[1] : trimmed;
  }

  function isZeroId(value) {
    return /^0+$/.test(String(value || ""));
  }

  function idString(value) {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string" && value.trim()) return value.trim();
    return "";
  }

  function exactNumericId(value) {
    if (typeof value === "number") {
      return Number.isSafeInteger(value) && value >= 0 ? String(value) : "";
    }
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    return /^\d+$/.test(trimmed) ? trimmed : "";
  }

  function scriptTexts(source) {
    if (!source) return [];
    if (typeof source === "string") return [source];
    let values;
    if (Array.isArray(source)) values = source;
    else if (Array.isArray(source.scripts)) values = source.scripts;
    else if (source.scripts && typeof source.scripts.length === "number") {
      values = Array.from(source.scripts);
    } else return [];
    return values
      .map((item) => typeof item === "string" ? item : item && item.textContent || "")
      .filter((text) => typeof text === "string" && text.length > 0);
  }

  function extractGraphqlDocId(source) {
    const text = Array.isArray(source) ? source.join("\n") : String(source || "");
    const operation = "PolarisAPIUnsavePostMutation_instagramRelayOperation";
    const patterns = [
      new RegExp(`__d\\(\\s*["']${operation}["']\\s*,\\s*\\[\\s*\\]\\s*,\\s*\\(\\s*function\\s*\\([^)]*\\)\\s*\\{\\s*[A-Za-z_$][\\w$]*\\.exports\\s*=\\s*["'](\\d+)["']`, "g"),
      new RegExp(`__d\\(\\s*["']${operation}["'][\\s\\S]{0,1200}?\\.exports\\s*=\\s*["'](\\d+)["']`, "g"),
      /"PolarisAPIUnsavePostMutation"[\s\S]{0,2000}?"(?:doc_id|queryID)"\s*:\s*"(\d+)"/g
    ];
    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(text))) {
        if (/^\d+$/.test(match[1])) return match[1];
      }
    }
    return "";
  }

  const ENVELOPE_KEYS = [
    "__user", "__a", "__d", "__req", "jazoest", "__comet_req",
    "_s", "_hs", "__hs", "dpr", "_ccg", "_rev", "_hsi",
    "_dyn", "_csr", "_hstop", "_hblp", "_slp", "__dyn", "__csr",
    "__rev", "__ccg", "__hsi", "__spin_r", "__spin_b", "__spin_t"
  ];

  function extractEqmcEnvelope(source) {
    const texts = scriptTexts(source);
    let candidates = [];
    if (source && typeof source.getElementById === "function") {
      const element = source.getElementById("__eqmc");
      if (element && element.textContent) candidates.push(element.textContent);
    }
    for (const text of texts) {
      const match = text.match(/<script\b[^>]*\bid=["']__eqmc["'][^>]*>([\s\S]*?)<\/script\s*>/i);
      if (match) candidates.push(match[1]);
      // This also makes the pure parser useful with a script's textContent alone.
      if (/^\s*\{/.test(text) && text.includes('"u"')) candidates.push(text);
    }

    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate);
        if (!parsed || typeof parsed.u !== "string") continue;
        const url = new URL(parsed.u.replace(/&amp;/g, "&"), BASE_URL);
        const envelope = {};
        for (const key of ENVELOPE_KEYS) {
          if (url.searchParams.has(key)) envelope[key] = url.searchParams.get(key);
        }
        return envelope;
      } catch (_) {
        // Try the next inline script; a malformed unrelated script is harmless.
      }
    }
    return {};
  }

  function isRecord(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function htmlScriptEntries(source) {
    const entries = [];
    const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    let match;
    while ((match = pattern.exec(String(source || "")))) {
      const attributes = match[1] || "";
      const type = attributes.match(/(?:^|\s)type\s*=\s*["']?([^"'\s>]+)/i);
      const id = attributes.match(/(?:^|\s)id\s*=\s*["']?([^"'\s>]+)/i);
      entries.push({
        type: type ? type[1].toLowerCase() : "",
        id: id ? id[1] : "",
        text: match[2] || ""
      });
    }
    return entries;
  }

  function jsonScriptTexts(source) {
    if (!source) return [];
    if (typeof source === "string") {
      if (source.trim().startsWith("{")) return [source];
      return htmlScriptEntries(source)
        .filter((script) => script.type === "application/json")
        .map((script) => script.text);
    }
    if (Array.isArray(source)) {
      const texts = [];
      for (const item of source) {
        if (typeof item === "string") texts.push(...jsonScriptTexts(item));
        else if (item && typeof item.textContent === "string") {
          const type = String(item.type || "").trim().toLowerCase();
          if (!type || type === "application/json") texts.push(item.textContent);
        } else if (item) texts.push(...jsonScriptTexts(item));
      }
      return texts;
    }
    const scripts = source.scripts;
    if (scripts && typeof scripts.length === "number") {
      return Array.from(scripts).flatMap((script) => {
        if (typeof script === "string") return jsonScriptTexts(script);
        if (!script || script.src) return [];
        const type = String(script.type || "").trim().toLowerCase();
        if (type && type !== "application/json") return [];
        return [script.textContent || ""];
      });
    }
    return [];
  }

  function visitPageConfigScripts(scripts, visitor) {
    const define = (entry) => {
      if (!Array.isArray(entry)) return;
      const [name, , value, id] = entry;
      if (typeof name === "string" && typeof id === "number" && id > 0) {
        visitor.define(name, value, id);
      }
    };
    const handle = (item) => {
      if (Array.isArray(item)) {
        // Accept both a single define tuple and the nested list of tuples used
        // by ScheduledServerJS payloads.
        if (typeof item[0] === "string" && typeof item[3] === "number") define(item);
        else for (const entry of item) define(entry);
        return;
      }
      if (!isRecord(item) || !isRecord(item.__bbox)) return;
      walk(item.__bbox.require);
      if (Array.isArray(item.__bbox.define)) {
        for (const entry of item.__bbox.define) define(entry);
      }
    };
    const walk = (modules) => {
      if (!Array.isArray(modules)) return;
      for (const module of modules) {
        if (!Array.isArray(module)) continue;
        const [name, command, , items] = module;
        if (!Array.isArray(items)) continue;
        if (name === "Bootloader" && command === "handlePayload") visitor.bootloader(items);
        if ((name === "ScheduledServerJS" || name === "ScheduledServerJSWithCSS") && command === "handle") {
          for (const item of items) handle(item);
        }
      }
    };

    for (const text of scripts) {
      let parsed;
      try {
        parsed = parseJsonPreservingIds(text);
      } catch (_) {
        continue;
      }
      if (isRecord(parsed)) walk(parsed.require);
    }
  }

  function extractPageConfig(source) {
    // Later define entries replace earlier ones, matching the page's module
    // ordering. Only JSON scripts are inspected; arbitrary JS/HTML text cannot
    // accidentally supply actor or token values.
    const entries = new Map();
    visitPageConfigScripts(jsonScriptTexts(source), {
      define: (name, value) => entries.set(name, value),
      bootloader: () => {}
    });
    const entry = (name) => {
      const value = entries.get(name);
      return isRecord(value) ? value : {};
    };
    const stringField = (object, key) => (
      isRecord(object) && typeof object[key] === "string" ? object[key] : ""
    );
    const idField = (object, key) => (
      isRecord(object) ? exactNumericId(object[key]) : ""
    );

    const user = entry("CurrentUserInitialData");
    const site = entry("SiteData");
    const connection = entry("WebConnectionClassServerGuess");
    // Some Instagram pages still expose the revision as client_revision;
    // __spin_r is the current name used by the web envelope.
    const spinR = idField(site, "__spin_r") || idField(site, "client_revision");
    const siteFields = {
      __hs: stringField(site, "haste_session"),
      dpr: idField(site, "pr") || stringField(site, "pr"),
      __ccg: stringField(connection, "connectionClass"),
      __rev: spinR,
      __hsi: idField(site, "hsi") || stringField(site, "hsi"),
      __spin_r: spinR,
      __spin_b: stringField(site, "__spin_b"),
      __spin_t: idField(site, "__spin_t")
    };
    const envelope = {};
    for (const [key, value] of Object.entries(siteFields)) {
      if (value) envelope[key] = value;
    }

    return {
      // The GraphQL actor is CurrentUserInitialData.IG_USER_EIMU. Do not
      // substitute actorID, ds_user_id, USER_ID or the eqmc __user value.
      actorId: idField(user, "IG_USER_EIMU"),
      appId: idField(user, "APP_ID") || stringField(user, "APP_ID"),
      lsd: stringField(entry("LSD"), "token"),
      dtsg: stringField(entry("DTSGInitData"), "token") ||
        stringField(entry("DTSGInitialData"), "token"),
      envelope: { ...envelope, ...extractEqmcEnvelope(source) }
    };
  }

  function isAllowedGraphqlScriptUrl(value) {
    try {
      const url = new URL(String(value || ""), BASE_URL);
      const host = url.hostname.toLowerCase();
      const allowed = host === "instagram.com" || host === "www.instagram.com" ||
        host.endsWith(".cdninstagram.com") || host === "static.xx.fbcdn.net" ||
        host.endsWith(".fbcdn.net");
      return url.protocol === "https:" && allowed && /\.js$/.test(url.pathname);
    } catch (_) {
      return false;
    }
  }

  function graphqlScriptUrls(documentObject, performanceObject, extraUrls) {
    const urls = [];
    if (documentObject && documentObject.scripts) {
      for (const script of Array.from(documentObject.scripts)) {
        if (script.src) urls.push(script.src);
      }
    }
    if (performanceObject && typeof performanceObject.getEntriesByType === "function") {
      for (const entry of performanceObject.getEntriesByType("resource") || []) {
        if (entry && entry.name) urls.push(entry.name);
      }
    }
    for (const url of extraUrls || []) urls.push(url);
    return Array.from(new Set(urls)).filter(isAllowedGraphqlScriptUrl);
  }

  function jazoestForDtsg(dtsg) {
    let sum = 0;
    for (const character of String(dtsg || "")) sum += character.charCodeAt(0);
    return sum ? `2${sum}` : "";
  }

  function buildUnsaveBody(context, mediaIdValue, clientMutationId) {
    const settings = context || {};
    const docId = exactNumericId(firstValue(settings.docId, settings.doc_id));
    const actorId = exactNumericId(firstValue(settings.actorId, settings.actor_id));
    const mediaId = mediaIdString(mediaIdValue);
    const lsd = idString(firstValue(settings.lsd));
    const dtsg = idString(firstValue(settings.dtsg, settings.fb_dtsg));
    if (!docId || isZeroId(docId) || !actorId || isZeroId(actorId) || !/^\d+$/.test(mediaId) || !lsd || !dtsg) {
      throw new UnsaverError("Не удалось подготовить GraphQL unsave: обновите страницу Instagram и проверьте вход");
    }

    const envelope = settings.envelope && typeof settings.envelope === "object"
      ? settings.envelope
      : {};
    const fields = {};
    for (const key of ENVELOPE_KEYS) {
      if (envelope[key] !== undefined && envelope[key] !== null && envelope[key] !== "") {
        fields[key] = String(envelope[key]);
      }
    }
    fields.av = actorId;
    fields.__d = fields.__d || "www";
    fields.__a = fields.__a || "1";
    fields.fb_dtsg = dtsg;
    fields.jazoest = fields.jazoest || idString(firstValue(settings.jazoest)) || jazoestForDtsg(dtsg);
    fields.lsd = lsd;
    fields.fb_api_caller_class = "RelayModern";
    fields.fb_api_req_friendly_name = UNSAVE_OPERATION;
    fields.variables = JSON.stringify({
      input: {
        media_id: mediaId,
        actor_id: actorId,
        client_mutation_id: String(clientMutationId)
      }
    });
    fields.server_timestamps = "true";
    fields.doc_id = docId;
    return new URLSearchParams(fields).toString();
  }

  function graphQLErrorMessage(payload) {
    const errors = payload && Array.isArray(payload.errors) ? payload.errors : [];
    for (const error of errors) {
      if (!error || typeof error !== "object") continue;
      const code = firstValue(error.code, error.error_code, error.status);
      if (code !== undefined && code !== null && code !== "") {
        return `code ${String(code).replace(/[^\w-]/g, "").slice(0, 40)}`;
      }
    }
    const code = payload && payload.code;
    return code !== undefined && code !== null && code !== ""
      ? `code ${String(code).replace(/[^\w-]/g, "").slice(0, 40)}`
      : "";
  }

  function validateUnsaveResponse(payload, expectedMediaId) {
    if (payload && Array.isArray(payload.errors) && payload.errors.length) {
      const detail = graphQLErrorMessage(payload);
      throw new UnsaverError(`Instagram вернул GraphQL-ошибку${detail ? `: ${detail}` : ""}`, 200);
    }
    const root = payload && payload.data && payload.data.xig_media_unsave;
    const media = root && root.media;
    const responseId = media ? mediaIdString(media.id) : "";
    if (!responseId) {
      const detail = graphQLErrorMessage(payload);
      throw new UnsaverError(`Instagram не подтвердил удаление сохранённой публикации${detail ? `: ${detail}` : ""}`, 200);
    }
    const expected = mediaIdString(expectedMediaId);
    if (expected && responseId !== expected) {
      throw new UnsaverError("Instagram подтвердил удаление другой публикации", 200);
    }
    return payload;
  }

  function extractMediaId(item) {
    let hasUnsafeNumericId = false;
    const readId = (value) => {
      if (typeof value === "number" && !Number.isSafeInteger(value)) {
        hasUnsafeNumericId = true;
        return "";
      }
      return mediaIdString(value);
    };
    const unsafeError = () => new UnsaverError(
      "Instagram вернул media ID без точного строкового представления. Обновите страницу и сохраните диагностику"
    );

    if (!item || typeof item !== "object") {
      const id = readId(item);
      if (id) return id;
      if (hasUnsafeNumericId) throw unsafeError();
      return "";
    }

    if (typeof item.media === "string" || typeof item.media === "number") {
      const id = readId(item.media);
      if (id) return id;
    }

    const candidates = [item.media, item.node, item.media_item, item];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      for (const key of ["pk", "media_id", "mediaId", "id"]) {
        const id = readId(candidate[key]);
        if (id) return id;
      }
    }

    if (hasUnsafeNumericId) throw unsafeError();
    return "";
  }

  function extractMediaCode(item) {
    if (!item || typeof item !== "object") return "";
    const candidates = [item.media, item.node, item.media_item, item];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      for (const key of ["code", "shortcode"]) {
        const value = candidate[key];
        if (typeof value === "string" && /^[A-Za-z0-9_-]{4,}$/.test(value)) return value;
      }
    }
    return "";
  }

  function firstValue(...values) {
    for (const value of values) {
      if (value !== undefined && value !== null && value !== "") return value;
    }
    return "";
  }

  function asBoolean(value, fallback) {
    if (typeof value === "boolean") return value;
    if (value === 0 || value === "0" || value === "false") return false;
    if (value === 1 || value === "1" || value === "true") return true;
    return fallback;
  }

  function parseSavedPage(payload) {
    if (!payload || typeof payload !== "object") {
      throw new UnsaverError("Instagram вернул пустой или некорректный ответ");
    }

    const graph = payload.data && payload.data.user && payload.data.user.edge_saved_media;
    const container = graph || payload;
    let items = [];

    if (Array.isArray(payload)) {
      items = payload;
    } else if (Array.isArray(container.items)) {
      items = container.items;
    } else if (Array.isArray(payload.items)) {
      items = payload.items;
    } else if (payload.data && Array.isArray(payload.data.items)) {
      items = payload.data.items;
    } else if (Array.isArray(container.edges)) {
      items = container.edges.map((edge) => edge && (edge.node || edge));
    } else if (Array.isArray(payload.edges)) {
      items = payload.edges.map((edge) => edge && (edge.node || edge));
    } else if (Array.isArray(payload.data)) {
      items = payload.data;
    }

    const pageInfo = container.page_info || payload.page_info || {};
    const nextMaxId = idString(firstValue(
      container.next_max_id,
      payload.next_max_id,
      container.nextMaxId,
      pageInfo.end_cursor
    ));
    const hasMore = asBoolean(firstValue(
      container.more_available,
      payload.more_available,
      pageInfo.has_next_page
    ), Boolean(nextMaxId));

    return { items, nextMaxId, hasMore };
  }

  function parseRetryAfter(value, now) {
    if (!value) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

    const date = Date.parse(value);
    if (!Number.isFinite(date)) return 0;
    return Math.max(0, date - now);
  }

  class UnsaverClient {
    constructor(options) {
      const settings = options || {};
      this.fetchImpl = settings.fetchImpl || ((...args) => globalThis.fetch(...args));
      this.getCsrfToken = settings.getCsrfToken || (() => readCookie("csrftoken"));
      this.fastMode = settings.fastMode === true;
      this.delayMs = normalizeDelay(settings.delayMs === undefined
        ? (this.fastMode ? FAST_DELAY_MS : DEFAULT_DELAY_MS)
        : settings.delayMs);
      this.listDelayMs = normalizeListDelay(settings.listDelayMs === undefined
        ? (this.fastMode ? FAST_LIST_DELAY_MS : DEFAULT_LIST_DELAY_MS)
        : settings.listDelayMs);
      this.diagnostics = settings.diagnostics || null;
      this.keepFirst = normalizeCount(settings.keepFirst === undefined ? 0 : settings.keepFirst);
      this.keepLast = normalizeCount(settings.keepLast === undefined ? 0 : settings.keepLast);
      this.removeLast = normalizeCount(settings.removeLast === undefined ? 0 : settings.removeLast);
      this.windowMs = settings.windowMs || RATE_WINDOW_MS;
      this.maxRequestsPerWindow = settings.maxRequestsPerWindow ||
        (this.fastMode ? FAST_MAX_REQUESTS_PER_WINDOW : MAX_REQUESTS_PER_WINDOW);
      this.sleepImpl = settings.sleepImpl || null;
      this.now = settings.now || Date.now;
      this.document = settings.document !== undefined
        ? settings.document
        : (typeof document !== "undefined" ? document : null);
      this.performance = settings.performance !== undefined
        ? settings.performance
        : (typeof performance !== "undefined" ? performance : null);
      this.pageSource = settings.pageScripts || this.document;
      this.scriptUrls = settings.scriptUrls || [];
      this.suppliedGraphqlContext = settings.graphqlContext || settings.pageContext || settings.pageConfig || null;
      this.graphqlContextPromise = null;
      this.mutationSequence = 0;
      this.cancelled = false;
      this.lastRequestAt = null;
      this.requestTimes = [];
    }

    cancel() {
      this.cancelled = true;
    }

    throwIfCancelled() {
      if (this.cancelled) throw new CancelledError();
    }

    async sleep(ms) {
      this.throwIfCancelled();
      if (ms <= 0) return;

      if (this.sleepImpl) {
        await this.sleepImpl(ms);
        this.throwIfCancelled();
        return;
      }

      // Sleep in short chunks so Cancel remains responsive during a long backoff.
      let remaining = ms;
      while (remaining > 0) {
        this.throwIfCancelled();
        const chunk = Math.min(250, remaining);
        await new Promise((resolve) => setTimeout(resolve, chunk));
        remaining -= chunk;
      }
      this.throwIfCancelled();
    }

    async pace(kind) {
      const delayMs = kind === "unsave" ? this.delayMs : this.listDelayMs;
      while (true) {
        this.throwIfCancelled();
        const now = this.now();
        this.requestTimes = this.requestTimes.filter((time) => now - time < this.windowMs);

        let wait = 0;
        if (this.requestTimes.length >= this.maxRequestsPerWindow) {
          const oldest = this.requestTimes[0];
          wait = Math.max(wait, this.windowMs - (now - oldest) + 1);
        }

        if (this.lastRequestAt !== null) {
          wait = Math.max(wait, delayMs - (now - this.lastRequestAt));
        }

        if (wait > 0) {
          await this.sleep(wait);
          continue;
        }

        this.lastRequestAt = now;
        this.requestTimes.push(now);
        return;
      }
    }

    headers(method) {
      const headers = {
        "x-ig-app-id": APP_ID,
        "x-requested-with": "XMLHttpRequest"
      };
      const csrf = this.getCsrfToken();
      if (csrf) headers["x-csrftoken"] = csrf;
      if (method !== "GET") headers["content-type"] = "application/x-www-form-urlencoded";
      return headers;
    }

    async request(path, options) {
      const settings = options || {};
      const method = settings.method || "GET";
      const expectJson = settings.expectJson !== false;
      const kind = settings.kind === "list" || settings.kind === "config" ? settings.kind : "unsave";
      let lastError = null;

      for (let attempt = 0; attempt < 4; attempt += 1) {
        this.throwIfCancelled();
        await this.pace(kind);

        const requestUrl = String(path);
        const url = /^https?:\/\//i.test(requestUrl) ? requestUrl : BASE_URL + requestUrl;
        const requestHeaders = kind === "config"
          ? { accept: "application/javascript,*/*;q=0.8" }
          : { ...this.headers(method), ...(settings.headers || {}) };
        const diagnostic = this.diagnostics
          ? this.diagnostics.begin({
              kind,
              method,
              url,
              mediaId: settings.mediaId || "",
              headerNames: Object.keys(requestHeaders)
            })
          : null;

        let response;
        try {
          response = await this.fetchImpl(url, {
            method,
            // Public bundles do not need Instagram cookies. Avoid credentials
            // and custom headers on cross-origin CDN requests (and their CORS
            // preflight); API requests retain the session and CSRF headers.
            credentials: kind === "config" ? "omit" : "include",
            cache: "no-store",
            headers: requestHeaders,
            body: method === "GET" ? undefined : (settings.body || "")
          });
        } catch (error) {
          if (diagnostic) this.diagnostics.finish(diagnostic, { error });
          throw new UnsaverError(`Не удалось связаться с Instagram: ${error.message}`);
        }

        let text = "";
        try {
          text = await response.text();
        } catch (error) {
          if (diagnostic) this.diagnostics.finish(diagnostic, { error, status: response.status });
          throw new UnsaverError(`Не удалось прочитать ответ Instagram: ${error.message}`, response.status);
        }

        if (diagnostic) {
          this.diagnostics.finish(diagnostic, {
            status: response.status,
            contentType: response.headers && response.headers.get
              ? response.headers.get("content-type") || ""
              : "",
            body: text
          });
        }

        const status = response.status;
        if (status === 429) {
          lastError = new UnsaverError("Instagram ограничил частоту запросов (HTTP 429)", 429);
          // Fast mode is explicitly opt-in. Do not keep hammering a service
          // that has already asked us to slow down; the user can retry later.
          if (this.fastMode || attempt >= 3) throw lastError;

          const retryAfter = parseRetryAfter(
            response.headers && response.headers.get ? response.headers.get("retry-after") : "",
            this.now()
          );
          if (retryAfter > MAX_BACKOFF_MS) {
            throw new UnsaverError("Instagram попросил повторить позже. Попробуйте ещё раз через некоторое время.", 429);
          }
          await this.sleep(retryAfter || (5000 * (2 ** attempt)));
          continue;
        }

        if (status >= 500 && method === "GET" && attempt < 2) {
          lastError = new UnsaverError(`Instagram временно недоступен (HTTP ${status})`, status);
          await this.sleep(1000 * (2 ** attempt));
          continue;
        }

        if (!response.ok) {
          let message = `Instagram вернул HTTP ${status}`;
          if (status === 401 || status === 403) {
            message += ". Обновите страницу и проверьте вход. Капчу расширение не обходит";
          }
          throw new UnsaverError(message, status);
        }

        if (settings.rawResponse) return { raw: text };
        if (!text) return {};

        let data;
        try {
          // Instagram occasionally prefixes GraphQL JSON with an anti-XSSI line.
          const jsonText = text.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, "");
          data = parseJsonPreservingIds(jsonText);
        } catch (_) {
          if (expectJson) {
            throw new UnsaverError("Instagram вернул не JSON. Возможно, изменился API или нужен повторный вход", status);
          }
          if (/^\s*</.test(text)) {
            throw new UnsaverError("Instagram вернул HTML вместо ответа API. Обновите страницу и проверьте вход", status);
          }
          return { raw: text };
        }

        if (data && (data.status === "fail" || data.status === "error")) {
          throw new UnsaverError(data.message || "Instagram не выполнил операцию", status);
        }
        return data;
      }

      throw lastError || new UnsaverError("Не удалось выполнить запрос к Instagram");
    }

    async getGraphqlContext() {
      if (!this.graphqlContextPromise) {
        this.graphqlContextPromise = this.resolveGraphqlContext().catch((error) => {
          this.graphqlContextPromise = null;
          throw error;
        });
      }
      return this.graphqlContextPromise;
    }

    async resolveGraphqlContext() {
      let supplied = this.suppliedGraphqlContext;
      if (typeof supplied === "function") supplied = await supplied(this.document);
      supplied = supplied || {};
      const page = extractPageConfig(this.pageSource);
      let docId = firstValue(supplied.docId, supplied.doc_id, extractGraphqlDocId(scriptTexts(this.pageSource)));

      if (!docId) {
        const urls = graphqlScriptUrls(this.document, this.performance, this.scriptUrls);
        for (const url of urls.slice(0, MAX_GRAPHQL_SCRIPT_REQUESTS)) {
          this.throwIfCancelled();
          try {
            const result = await this.request(url, {
              method: "GET",
              kind: "config",
              rawResponse: true,
              expectJson: false
            });
            docId = extractGraphqlDocId(result.raw || "");
            if (docId) break;
          } catch (error) {
            if (error.name === "CancelledError" || [401, 403, 429].includes(error.status)) throw error;
            // A missing or unavailable bundle is not a reason to use a stale ID.
          }
        }
      }

      const context = {
        docId: exactNumericId(docId),
        actorId: exactNumericId(firstValue(supplied.actorId, supplied.actor_id, page.actorId)),
        appId: exactNumericId(firstValue(supplied.appId, page.appId)) || APP_ID,
        lsd: idString(firstValue(supplied.lsd, page.lsd)),
        dtsg: idString(firstValue(supplied.dtsg, supplied.fb_dtsg, page.dtsg)),
        envelope: { ...page.envelope, ...(supplied.envelope || {}) }
      };
      if (!context.docId || isZeroId(context.docId)) {
        throw new UnsaverError("Не удалось найти текущий doc_id GraphQL mutation. Обновите страницу Instagram и повторите попытку");
      }
      if (!context.actorId || isZeroId(context.actorId)) {
        throw new UnsaverError("Не найден актуальный actor_id на странице Instagram. Обновите страницу и проверьте вход");
      }
      if (!context.lsd || !context.dtsg) {
        throw new UnsaverError("Не найдены page-токены Instagram. Обновите страницу и проверьте вход");
      }
      return context;
    }

    async unsave(mediaId) {
      const context = await this.getGraphqlContext();
      this.mutationSequence += 1;
      const body = buildUnsaveBody(context, mediaId, this.mutationSequence);
      const payload = await this.request(GRAPHQL_PATH, {
        method: "POST",
        body,
        expectJson: true,
        kind: "unsave",
        mediaId,
        headers: {
          "x-ig-app-id": context.appId,
          "x-fb-lsd": context.lsd,
          "x-fb-friendly-name": UNSAVE_OPERATION
        }
      });
      return validateUnsaveResponse(payload, mediaId);
    }

    async listEntries(onProgress, limit) {
      const maxIds = normalizeCount(limit || 0);
      const entries = [];
      const seenIds = new Set();
      const seenCursors = new Set();
      let cursor = "";
      let pageSize = maxIds > 0 ? Math.min(PAGE_SIZE, Math.max(1, maxIds)) : PAGE_SIZE;
      let page = 0;
      const pageLimit = maxIds > 0 ? 1 : MAX_PAGES;

      while (page < pageLimit) {
        this.throwIfCancelled();
        const query = `page_size=${pageSize}${cursor ? `&max_id=${encodeURIComponent(cursor)}` : ""}`;
        let payload;
        try {
          payload = await this.request(`/api/v1/feed/saved/posts/?${query}`, {
            method: "GET",
            expectJson: true,
            kind: "list"
          });
        } catch (error) {
          if ((error.status === 400 || error.status === 422) && pageSize !== FALLBACK_PAGE_SIZE) {
            pageSize = FALLBACK_PAGE_SIZE;
            continue;
          }
          throw error;
        }

        const parsed = parseSavedPage(payload);
        for (const item of parsed.items) {
          const id = extractMediaId(item);
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            entries.push({ id, code: extractMediaCode(item) });
            if (maxIds > 0 && entries.length >= maxIds) break;
          }
        }

        page += 1;
        if (onProgress) {
          onProgress({ stage: "listing", page, count: entries.length });
        }

        // A recent-items run does not need the remaining pages. In particular,
        // do not require a cursor once enough unique IDs have been collected.
        if (maxIds > 0 && entries.length >= maxIds) return entries;
        if (!parsed.hasMore) return entries;
        if (!parsed.nextMaxId) {
          throw new UnsaverError("Instagram не вернул курсор для следующей страницы списка");
        }
        if (seenCursors.has(parsed.nextMaxId)) {
          throw new UnsaverError("Instagram вернул повторяющийся курсор пагинации");
        }

        seenCursors.add(parsed.nextMaxId);
        cursor = parsed.nextMaxId;
      }

      // Quick diagnostics are deliberately bounded to one page. Returning
      // partial IDs is safer than walking the entire feed to find enough items.
      if (maxIds > 0) return entries;
      throw new UnsaverError("Список сохранённых публикаций слишком большой или пагинация не завершается");
    }

    async listIds(onProgress, limit) {
      const entries = await this.listEntries(onProgress, limit);
      return entries.map((entry) => entry.id);
    }

    async listMedia(onProgress, limit) {
      return this.listEntries(onProgress, limit);
    }

    async listAll(onProgress) {
      return this.listIds(onProgress, 0);
    }

    async listRecent(limit, onProgress) {
      const count = normalizeCount(limit);
      if (count <= 0) return [];
      return this.listIds(onProgress, count);
    }

    async run(onProgress) {
      this.throwIfCancelled();
      const quick = this.removeLast > 0;
      if (quick && (this.keepFirst > 0 || this.keepLast > 0)) {
        throw new UnsaverError("В быстром тесте установите оба диапазона «Первые добавленные» и «Последние добавленные» в 0");
      }
      if (!this.getCsrfToken()) {
        throw new UnsaverError("Не найден csrftoken. Обновите Instagram и убедитесь, что вы вошли в аккаунт");
      }

      const ids = quick
        ? await this.listRecent(this.removeLast, onProgress)
        : await this.listAll(onProgress);
      const idsToUnsave = quick
        ? ids.slice(0, this.removeLast)
        : selectIdsToUnsave(ids, this.keepFirst, this.keepLast);
      const kept = ids.length - idsToUnsave.length;

      if (onProgress) {
        onProgress({
          stage: "selected",
          total: ids.length,
          remove: idsToUnsave.length,
          kept
        });
      }

      const { unsaved, skipped } = await this.unsaveIds(idsToUnsave, kept, ids.length, onProgress);

      const result = {
        total: ids.length,
        remove: idsToUnsave.length,
        kept,
        unsaved,
        skipped
      };
      if (quick) {
        result.mode = "recent";
        result.limit = this.removeLast;
      }
      return result;
    }

    async unsaveIds(idsToUnsave, kept, total, onProgress) {
      let unsaved = 0;
      let skipped = 0;
      let consecutiveNotFound = 0;
      // Preserve the Saved API order. On a newest-saved feed this processes
      // the newest saves first; do not reverse it without contrary evidence.
      // Quick mode still reads only its bounded first page.
      try {
        for (let index = 0; index < idsToUnsave.length; index += 1) {
          this.throwIfCancelled();
          const id = idsToUnsave[index];
          if (onProgress) {
            onProgress({
              stage: "unsaving",
              current: index + 1,
              total: idsToUnsave.length,
              unsaved,
              skipped,
              kept
            });
          }

          try {
            await this.unsave(id);
            unsaved += 1;
            consecutiveNotFound = 0;
          } catch (error) {
            // An item can disappear between listing and unsaving. Count that separately,
            // but stop a repeated 404 pattern instead of sending hundreds of bad requests.
            if (error.status === 404) {
              skipped += 1;
              consecutiveNotFound += 1;
              if (consecutiveNotFound >= MAX_CONSECUTIVE_NOT_FOUND) {
                throw new UnsaverError(
                  "Instagram вернул HTTP 404 несколько раз подряд. Проверьте endpoint и media ID; сохраните диагностику JSON.",
                  404
                );
              }
            } else {
              throw error;
            }
          }

          if (onProgress) {
            onProgress({
              stage: "unsaving",
              current: index + 1,
              total: idsToUnsave.length,
              unsaved,
              skipped,
              kept
            });
          }
        }

        if (idsToUnsave.length > 0 && unsaved === 0 && skipped === idsToUnsave.length) {
          throw new UnsaverError(
            "Instagram вернул HTTP 404 для всех выбранных публикаций. Проверьте API и сохраните диагностику JSON.",
            404
          );
        }
      } catch (error) {
        if (error && (typeof error === "object" || typeof error === "function")) {
          error.unsaved = unsaved;
          error.skipped = skipped;
          error.notConfirmed = idsToUnsave.length - unsaved - skipped;
          error.kept = kept;
          error.total = total;
        }
        throw error;
      }

      return { unsaved, skipped };
    }

    async unsaveMany(mediaIds, onProgress) {
      this.throwIfCancelled();
      if (!this.getCsrfToken()) {
        throw new UnsaverError("Не найден csrftoken. Обновите Instagram и убедитесь, что вы вошли в аккаунт");
      }

      const seen = new Set();
      const ids = [];
      for (const value of Array.isArray(mediaIds) ? mediaIds : []) {
        const id = mediaIdString(value);
        if (/^\d+$/.test(id) && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }

      if (ids.length === 0) {
        return { total: 0, remove: 0, kept: 0, unsaved: 0, skipped: 0 };
      }

      if (onProgress) {
        onProgress({ stage: "selected", total: ids.length, remove: ids.length, kept: 0 });
      }

      const { unsaved, skipped } = await this.unsaveIds(ids, 0, ids.length, onProgress);
      return { total: ids.length, remove: ids.length, kept: 0, unsaved, skipped };
    }
  }

  return {
    APP_ID,
    BASE_URL,
    GRAPHQL_PATH,
    UNSAVE_OPERATION,
    MAX_GRAPHQL_SCRIPT_REQUESTS,
    DEFAULT_DELAY_MS,
    DEFAULT_LIST_DELAY_MS,
    FAST_DELAY_MS,
    FAST_LIST_DELAY_MS,
    FAST_MAX_REQUESTS_PER_WINDOW,
    PAGE_SIZE,
    MAX_KEEP_COUNT,
    MAX_CONSECUTIVE_NOT_FOUND,
    MAX_REQUESTS_PER_WINDOW,
    RATE_WINDOW_MS,
    CancelledError,
    UnsaverError,
    UnsaverClient,
    buildUnsaveBody,
    exactNumericId,
    extractGraphqlDocId,
    extractPageConfig,
    graphqlScriptUrls,
    isAllowedGraphqlScriptUrl,
    validateUnsaveResponse,
    extractMediaId,
    extractMediaCode,
    normalizeCount,
    normalizeDelay,
    normalizeListDelay,
    parseJsonPreservingIds,
    quoteLargeNumericIds,
    parseRetryAfter,
    parseSavedPage,
    readCookie,
    selectIdsToUnsave
  };
});
