(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TikTokCaptureCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ORIGIN = "https://www.tiktok.com";
  const FAVORITES_PATH = "/api/user/collect/item_list/";
  const COLLECTIONS_PATH = "/api/user/collection_list/";
  const COLLECTION_ITEMS_PATH = "/api/collection/item_list/";
  const UNSAVE_PATH = "/api/item/collect/";
  const RELEVANT_PATHS = new Set([
    FAVORITES_PATH,
    COLLECTIONS_PATH,
    COLLECTION_ITEMS_PATH,
    UNSAVE_PATH
  ]);
  const SAFE_QUERY_KEYS = new Set([
    "aid", "action", "app_name", "channel", "count", "coverFormat",
    "device_platform", "needPinnedItemIds", "post_item_list_request_type",
    "publicOnly", "sourceType"
  ]);
  const OPAQUE_ID_QUERY_KEYS = new Set(["itemId", "collectionId"]);
  const ID_KEYS = new Set([
    "id", "aweme_id", "awemeId", "itemId", "item_id",
    "collectionId", "collection_id", "cursor", "wid",
    "deviceId", "device_id", "odinId", "odin_id", "userId", "user_id"
  ]);
  const TOTAL_KEYS = new Set(["total", "totalCount", "total_count", "itemCount", "item_count"]);
  const NUMERIC_KEYS = new Set([...ID_KEYS, ...TOTAL_KEYS]);
  const ID_LIST_KEYS = new Set([
    "itemList", "item_list", "aweme_list", "awemeList", "collectionList",
    "collection_list", "collections", "ids", "itemIds", "item_ids",
    "collectionIds", "collection_ids", "mediaIds", "media_ids"
  ]);
  const OPAQUE_ID_KEYS = new Set([
    "id", "aweme_id", "awemeId", "itemId", "item_id", "collectionId", "collection_id"
  ]);
  const SECRET_KEY = /(cookie|authorization|password|secret|token|sessionid|csrf|msToken|X-Bogus|X-Gnarly|X-Dynosaur|verifyFp|secUid|sec_uid|userId|user_id|odinId|odin_id|deviceId|device_id|wid|sid_guard|openId|open_id)/i;
  const PRIVATE_KEY = /(avatar|cover|playAddr|downloadAddr|urlList|\burls?\b|\buri\b|\bsrc(?:Set)?\b|thumbnail|uniqueId|nickname|description|caption|\bdesc\b|\btext\b|email|phone|location|music|challenge|openId|open_id|\buid\b)/i;
  // A capture is a complete diagnostic artifact, not a rolling window. Keep
  // every response by default; callers can opt into a bounded recorder for
  // memory-constrained manual capture, in which case truncation is explicit.
  const MAX_ENTRIES = Infinity;
  const MAX_BODY_LENGTH = 2 * 1024 * 1024;
  const DEFAULT_PAGE_SIZE = 35;
  const DEFAULT_MAX_PAGES = 100000;
  const DEFAULT_GET_ATTEMPTS = 4;
  const DEFAULT_RETRY_DELAY_MS = 500;
  const MAX_RETRY_DELAY_MS = 5000;
  const COLLECTION_ITEM_PAGE_SIZE = 30;
  const MAX_REMOVAL_COUNT = 1000000;

  function normalizeRemovalCount(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return 0;
    return Math.min(MAX_REMOVAL_COUNT, Math.floor(number));
  }

  // TikTok's Saved feed is consumed in API order. Do not sort by createTime:
  // that is the publication date, not a confirmed saved-at ordering. As in
  // Instagram, keepLast is a prefix and keepFirst is a suffix of this list.
  function selectIdsToUnsave(ids, keepFirst, keepLast) {
    const list = Array.isArray(ids) ? ids : [];
    const keepOldest = normalizeRemovalCount(keepFirst);
    const keepNewest = normalizeRemovalCount(keepLast);
    if (keepOldest + keepNewest >= list.length) return [];
    return list.slice(keepNewest, list.length - keepOldest);
  }

  function selectIdsForRemoval(ids, options) {
    const settings = options || {};
    const list = Array.isArray(ids) ? ids.slice() : [];
    const quickLimit = normalizeRemovalCount(settings.removeLast);
    if (quickLimit > 0) return list.slice(0, quickLimit);
    return selectIdsToUnsave(list, settings.keepFirst, settings.keepLast);
  }

  class CaptureError extends Error {
    constructor(message, code) {
      super(message);
      this.name = "CaptureError";
      this.code = code || "CAPTURE_ERROR";
    }
  }

  function isRecord(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function hasField(value, key) {
    return isRecord(value) && Object.prototype.hasOwnProperty.call(value, key) &&
      value[key] !== undefined && value[key] !== null && value[key] !== "";
  }

  function firstValue(...values) {
    for (const value of values) {
      if (value !== undefined && value !== null && value !== "") return value;
    }
    return "";
  }

  function quoteLargeNumericIds(text) {
    // JSON.parse rounds unsafe integers before a reviver can inspect them on
    // older Chrome versions. Track object keys and ID-list arrays so both
    // {"id": 7712345678901234567} and {"itemList": [7712345678901234567]}
    // retain their original digits. Strings are skipped as string tokens.
    const source = String(text);
    const stack = [];
    let output = "";
    let copiedThrough = 0;
    let index = 0;

    while (index < source.length) {
      const character = source[index];
      if (character === '"') {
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
        const current = stack[stack.length - 1];
        let next = index;
        while (/\s/.test(source[next] || "")) next += 1;
        if (current && current.type === "object" && source[next] === ":") {
          try {
            current.key = JSON.parse(source.slice(stringStart, index));
          } catch (_) {
            current.key = "";
          }
        }
        continue;
      }
      if (character === "{" || character === "[") {
        const parent = stack[stack.length - 1];
        if (character === "{") {
          stack.push({ type: "object", key: "" });
        } else {
          const idList = Boolean(parent && (
            (parent.type === "object" && ID_LIST_KEYS.has(parent.key)) ||
            (parent.type === "array" && parent.idList)
          ));
          stack.push({ type: "array", idList });
        }
        index += 1;
        continue;
      }
      if (character === "}" || character === "]") {
        stack.pop();
        index += 1;
        continue;
      }
      if (character === ",") {
        const current = stack[stack.length - 1];
        if (current && current.type === "object") current.key = "";
        index += 1;
        continue;
      }
      if (character === "-" || /\d/.test(character)) {
        const numberStart = index;
        let numberEnd = index;
        while (numberEnd < source.length && /[0-9eE+.-]/.test(source[numberEnd])) numberEnd += 1;
        const token = source.slice(numberStart, numberEnd);
        const current = stack[stack.length - 1];
        const preserve = current && (
          (current.type === "object" && NUMERIC_KEYS.has(current.key)) ||
          (current.type === "array" && current.idList)
        );
        if (preserve && /^\d{16,}$/.test(token)) {
          output += source.slice(copiedThrough, numberStart) + '"' + token + '"';
          copiedThrough = numberEnd;
        }
        index = numberEnd;
        continue;
      }
      index += 1;
    }
    return output + source.slice(copiedThrough);
  }

  function parseJsonPreservingIds(text) {
    const exact = quoteLargeNumericIds(text);
    return JSON.parse(exact, (key, value, context) => {
      if (
        NUMERIC_KEYS.has(key) &&
        typeof value === "number" &&
        !Number.isSafeInteger(value) &&
        context &&
        typeof context.source === "string" &&
        /^\d+$/.test(context.source)
      ) return context.source;
      return value;
    });
  }

  function exactId(value) {
    if (typeof value === "number") {
      return Number.isSafeInteger(value) && value >= 0 ? String(value) : "";
    }
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    return /^\d+$/.test(trimmed) ? trimmed : "";
  }

  function optionalExactId(value) {
    if (value === undefined || value === null || value === "") return "";
    const id = exactId(value);
    if (!id) throw new CaptureError("TikTok context contains an invalid or rounded ID", "INVALID_CONTEXT");
    return id;
  }

  function validateSecUid(value) {
    if (typeof value !== "string" || !value) {
      throw new CaptureError("Не найден secUid текущего аккаунта", "NO_ACCOUNT");
    }
    if (!/^[\w-]+$/.test(value)) {
      throw new CaptureError("TikTok context contains an invalid secUid", "INVALID_CONTEXT");
    }
    return value;
  }

  function itemId(value) {
    if (typeof value === "string" || typeof value === "number") return exactId(value);
    if (!isRecord(value)) return "";
    return exactId(firstValue(value.id, value.aweme_id, value.awemeId, value.itemId, value.item_id));
  }

  function collectionId(value) {
    if (!isRecord(value)) return exactId(value);
    const nested = isRecord(value.collectionInfo) ? value.collectionInfo : {};
    return exactId(firstValue(
      value.collectionId,
      value.collection_id,
      nested.collectionId,
      nested.collection_id,
      value.id
    ));
  }

  function strictItemId(value) {
    if (typeof value === "string" || typeof value === "number") {
      const id = exactId(value);
      if (!id) throw new CaptureError("В списке TikTok есть элемент без точного ID", "INVALID_ITEM");
      return id;
    }
    if (!isRecord(value)) {
      throw new CaptureError("В списке TikTok есть элемент без точного ID", "INVALID_ITEM");
    }

    const candidates = [];
    const read = (object) => {
      for (const key of ["id", "aweme_id", "awemeId", "itemId", "item_id"]) {
        if (!hasField(object, key)) continue;
        const id = exactId(object[key]);
        if (!id) throw new CaptureError("В списке TikTok есть элемент без точного ID", "INVALID_ITEM");
        candidates.push(id);
      }
    };
    read(value);
    // Some responses wrap the same item in item/aweme/node. Accept that shape
    // only when every available representation agrees; conflicting IDs are
    // ambiguous and must never become deletion candidates.
    for (const key of ["item", "aweme", "node"]) {
      if (isRecord(value[key])) read(value[key]);
    }
    if (candidates.length === 0) {
      throw new CaptureError("В списке TikTok есть элемент без точного ID", "INVALID_ITEM");
    }
    if (new Set(candidates).size !== 1) {
      throw new CaptureError("TikTok вернул conflicting item ID", "AMBIGUOUS_ITEM");
    }
    return candidates[0];
  }

  function strictCollectionId(value) {
    if (typeof value === "string" || typeof value === "number") {
      const id = exactId(value);
      if (!id) throw new CaptureError("В списке коллекций есть элемент без точного ID", "INVALID_COLLECTION");
      return id;
    }
    if (!isRecord(value)) {
      throw new CaptureError("В списке коллекций есть элемент без ID", "INVALID_COLLECTION");
    }
    const candidates = [];
    const read = (object, keys) => {
      for (const key of keys) {
        if (!hasField(object, key)) continue;
        const id = exactId(object[key]);
        if (!id) throw new CaptureError("В списке коллекций есть элемент без точного ID", "INVALID_COLLECTION");
        candidates.push(id);
      }
    };
    read(value, ["collectionId", "collection_id", "id"]);
    if (isRecord(value.collectionInfo)) read(value.collectionInfo, ["collectionId", "collection_id", "id"]);
    if (candidates.length === 0) {
      throw new CaptureError("В списке коллекций есть элемент без ID", "INVALID_COLLECTION");
    }
    if (new Set(candidates).size !== 1) {
      throw new CaptureError("TikTok вернул conflicting collection ID", "AMBIGUOUS_COLLECTION");
    }
    return candidates[0];
  }

  function collectionTotal(value) {
    if (!isRecord(value)) return "";
    const keys = ["total", "itemCount", "item_count"].filter((key) => hasField(value, key));
    if (keys.length === 0) return "";
    const totals = keys.map((key) => {
      const total = exactId(value[key]);
      if (!total) throw new CaptureError("TikTok вернул некорректное количество элементов коллекции", "INVALID_COLLECTION_TOTAL");
      return total;
    });
    if (new Set(totals).size !== 1) {
      throw new CaptureError("TikTok вернул conflicting collection totals", "AMBIGUOUS_COLLECTION");
    }
    return totals[0];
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

  function findTikTokMetadata(source) {
    const result = { clientABVersions: "", webIdLastTime: "" };
    const seen = new Set();
    let visits = 0;
    const validAbVersions = (value) => typeof value === "string" &&
      value.length <= 2000 && /^\d+(?:,\d+)*$/.test(value);
    const validWebId = (value) => {
      if (typeof value === "string") return /^\d{1,30}$/.test(value) ? value : "";
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
      return "";
    };

    function visit(value, depth) {
      if ((result.clientABVersions && result.webIdLastTime) || depth > 8 ||
          visits > 5000 || !value || typeof value !== "object" || seen.has(value)) return;
      visits += 1;
      seen.add(value);
      if (!Array.isArray(value)) {
        for (const key of ["clientABVersions", "client_ab_versions"]) {
          if (validAbVersions(value[key])) result.clientABVersions = value[key];
        }
        const ab = value.abTestVersion || value.ab_test_version;
        const candidates = Array.isArray(ab) ? ab : [ab];
        for (const candidate of candidates) {
          if (isRecord(candidate) && validAbVersions(candidate.versionName)) {
            result.clientABVersions = candidate.versionName;
          } else if (validAbVersions(candidate)) {
            result.clientABVersions = candidate;
          }
        }
        for (const key of ["webIdCreatedTime", "webIdLastTime", "web_id_created_time"]) {
          const webId = validWebId(value[key]);
          if (webId) result.webIdLastTime = webId;
        }
      }
      for (const child of Object.values(value)) visit(child, depth + 1);
    }

    visit(source, 0);
    return result;
  }

  function hydrationCandidates(source) {
    if (!source) return [];
    if (isRecord(source) && source.__DEFAULT_SCOPE__) return [source];
    if (typeof source === "string") {
      if (source.trim().startsWith("{")) return [source];
      const result = [];
      const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
      let match;
      while ((match = pattern.exec(source))) {
        if (/__UNIVERSAL_DATA(?:_FOR_REHYDRATION)?__/.test(match[1] || "")) {
          result.push(match[2] || "");
        }
      }
      return result;
    }
    if (Array.isArray(source)) return source.flatMap((item) => hydrationCandidates(item));
    const result = [];
    if (typeof source.getElementById === "function") {
      for (const id of ["__UNIVERSAL_DATA_FOR_REHYDRATION__", "__UNIVERSAL_DATA__"]) {
        const element = source.getElementById(id);
        if (element && element.textContent) result.push(element.textContent);
      }
    }
    if (source.scripts) {
      for (const script of Array.from(source.scripts)) {
        if (script && script.id && /__UNIVERSAL_DATA(?:_FOR_REHYDRATION)?__/.test(script.id) && script.textContent) {
          result.push(script.textContent);
        }
      }
    }
    return result;
  }

  function contextFromData(data, cookieString, options) {
    const settings = options || {};
    const scope = isRecord(data) && isRecord(data.__DEFAULT_SCOPE__) ? data.__DEFAULT_SCOPE__ : {};
    const app = isRecord(scope["webapp.app-context"]) ? scope["webapp.app-context"] : {};
    const detail = isRecord(scope["webapp.user-detail"]) ? scope["webapp.user-detail"] : {};
    const appUser = isRecord(app.user) && app.user.secUid
      ? app.user
      : (isRecord(app.userInfo) && isRecord(app.userInfo.user) && app.userInfo.user.secUid
        ? app.userInfo.user
        : (isRecord(app.user) ? app.user : {}));
    const detailUser = isRecord(detail.userInfo) && isRecord(detail.userInfo.user)
      ? detail.userInfo.user
      : (isRecord(detail.user) ? detail.user : {});
    const path = settings.location && settings.location.pathname ? settings.location.pathname : "";
    const profileMatch = path.match(/^\/@([^/?#]+)/);
    const canUseDetail = detailUser.secUid && (
      !profileMatch ||
      !detailUser.uniqueId ||
      detailUser.uniqueId === profileMatch[1]
    );
    const user = appUser.secUid ? appUser : (canUseDetail ? detailUser : {});
    const csrfToken = firstValue(app.csrfToken, app.csrf_token) ||
      readCookie("tt_csrf_token", cookieString) || readCookie("csrftoken", cookieString);
    const metadata = findTikTokMetadata(data);
    return {
      secUid: typeof user.secUid === "string" ? user.secUid : "",
      uniqueId: typeof user.uniqueId === "string" ? user.uniqueId : "",
      csrfToken: typeof csrfToken === "string" ? csrfToken : "",
      deviceId: exactId(firstValue(app.wid, app.deviceId, app.device_id)),
      odinId: exactId(firstValue(app.odinId, app.odin_id)),
      region: typeof app.region === "string" ? app.region : "",
      language: typeof firstValue(app.language, app.app_language) === "string"
        ? firstValue(app.language, app.app_language)
        : "",
      clientABVersions: metadata.clientABVersions,
      webIdLastTime: metadata.webIdLastTime
    };
  }

  function assertOwnProfile(context, location) {
    if (location && typeof location.hostname === "string" && location.hostname &&
        location.hostname !== "www.tiktok.com") {
      throw new CaptureError("Для удаления откройте свой профиль TikTok", "WRONG_PROFILE");
    }
    const path = location && location.pathname ? location.pathname : "";
    const match = path.match(/^\/@([^/?#]+)/);
    if (!match) {
      if (location && typeof location.pathname === "string" && location.pathname) {
        throw new CaptureError("Для удаления откройте свой профиль TikTok", "WRONG_PROFILE");
      }
      return;
    }
    let requested = match[1];
    try {
      requested = decodeURIComponent(requested);
    } catch (_) {
      // An invalid encoded profile name is not a safe reason to delete.
      throw new CaptureError("Не удалось проверить профиль TikTok", "WRONG_PROFILE");
    }
    if (!context.uniqueId || context.uniqueId !== requested) {
      throw new CaptureError("Для удаления откройте свой профиль TikTok", "WRONG_PROFILE");
    }
  }

  function extractContext(source, cookieString, options) {
    for (const candidate of hydrationCandidates(source)) {
      try {
        const data = typeof candidate === "string" ? parseJsonPreservingIds(candidate) : candidate;
        const context = contextFromData(data, cookieString, options);
        if (context.secUid) return context;
      } catch (_) {
        // Try the next hydration script.
      }
    }
    return contextFromData({}, cookieString, options);
  }

  function pathOf(value) {
    try {
      const url = new URL(String(value), ORIGIN);
      if (url.protocol !== "https:" || url.hostname !== "www.tiktok.com") return "";
      return url.pathname;
    } catch (_) {
      return "";
    }
  }

  function isRelevantUrl(value) {
    return RELEVANT_PATHS.has(pathOf(value));
  }

  function sanitizeUrl(value) {
    try {
      const url = new URL(String(value), ORIGIN);
      if (url.protocol !== "https:" || url.hostname !== "www.tiktok.com") return "[external URL omitted]";
      // Userinfo is never needed for a same-origin TikTok API request.
      url.username = "";
      url.password = "";
      for (const key of Array.from(url.searchParams.keys())) {
        if (SAFE_QUERY_KEYS.has(key)) continue;
        if (OPAQUE_ID_QUERY_KEYS.has(key)) {
          const exact = exactId(url.searchParams.get(key));
          url.searchParams.set(key, exact || "__redacted__");
        } else {
          url.searchParams.set(key, "__redacted__");
        }
      }
      url.hash = "";
      return url.toString();
    } catch (_) {
      return "[invalid URL omitted]";
    }
  }

  function safeHeaders(headers) {
    const result = {};
    if (!headers) return result;
    const names = ["accept", "content-type", "accept-language"];
    const read = (name) => {
      if (typeof headers.get === "function") return headers.get(name);
      if (headers[name] !== undefined) return headers[name];
      const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
      return key ? headers[key] : "";
    };
    for (const name of names) {
      const value = read(name);
      if (typeof value === "string" && value && value.length < 200) result[name] = value;
    }
    return result;
  }

  function safeResponseHeaders(headers) {
    const result = {};
    if (!headers) return result;
    let value = "";
    try {
      if (typeof headers.get === "function") value = headers.get("bd-tt-error-code") || "";
      else if (headers["bd-tt-error-code"] !== undefined) value = headers["bd-tt-error-code"];
    } catch (_) {
      value = "";
    }
    if (value !== "" && /^\d+$/.test(String(value))) result["bd-tt-error-code"] = String(value);
    return result;
  }

  function rawResponseHeader(headers, name) {
    if (!headers) return "";
    try {
      if (typeof headers.get === "function") return headers.get(name) || "";
      const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
      return key ? headers[key] || "" : "";
    } catch (_) {
      return "";
    }
  }

  function validateResponseErrorCode(headers, strict) {
    const value = String(rawResponseHeader(headers, "bd-tt-error-code") || "");
    if (!value) return "";
    if (!/^\d+$/.test(value)) {
      if (strict) throw new CaptureError("TikTok вернул неоднозначный error code", "AMBIGUOUS_RESPONSE");
      return value;
    }
    if (strict && value !== "0") {
      throw new CaptureError(`TikTok вернул error code ${value.slice(0, 30)}`, "TIKTOK_HEADER_ERROR");
    }
    return value;
  }

  function sanitizeText(value) {
    const secretName = String.raw`(?:[a-z0-9_.-]*(?:token|secret|password|authorization|cookie|sessionid|csrf|msToken|x-bogus|x-gnarly|x-dinosaur|verifyfp|secUid|sec_uid|odinId|odin_id|deviceId|device_id|wid|sid_guard|uniqueId|nickname|username|openId|open_id)[a-z0-9_.-]*)`;
    const assignment = new RegExp(`(${secretName})\\s*[:=]\\s*(?:"[^"]*"|'[^']*'|[^;&,}\\]]+)`, "gi");
    return String(value === undefined || value === null ? "" : value)
      .replace(assignment, (match, name) => `${name}=__redacted__`)
      .replace(/\b(?:Bearer|Basic)\s+[a-z0-9._~+/-]+/gi, "[redacted credential]")
      .replace(/https?:\/\/[^\s;&,}\]]+/gi, "[redacted URL]")
      .replace(/\d{16,}/g, "__redacted__")
      .slice(0, 300);
  }

  function sanitizeJson(value, key, parent, inIdList) {
    if (Array.isArray(value)) {
      const childIdList = inIdList === true || ID_LIST_KEYS.has(key);
      return value.map((item) => sanitizeJson(
        item,
        key,
        parent,
        childIdList && !isRecord(item)
      ));
    }
    if (!isRecord(value)) {
      const numeric = NUMERIC_KEYS.has(key) || inIdList === true;
      if (SECRET_KEY.test(key || "") || PRIVATE_KEY.test(key || "")) return "[redacted]";
      if (numeric && typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0) return "[unsafe ID omitted]";
        return String(value);
      }
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (inIdList === true || OPAQUE_ID_KEYS.has(key)) {
          return /^\d+$/.test(trimmed) ? trimmed : "[redacted]";
        }
        if (key === "name" || key === "uniqueId") return "[redacted]";
        if (TOTAL_KEYS.has(key) && !/^\d+$/.test(trimmed)) return "[redacted]";
        if (typeof value === "string" && (
          /https?:\/\/|tiktokcdn|tiktokv|sessionid|csrf|msToken|X-Bogus|X-Gnarly|X-Dynosaur|authorization|password/i.test(value) ||
          (!NUMERIC_KEYS.has(key) && /\d{16,}/.test(value))
        )) return "[redacted]";
        if (value.length > 300) return sanitizeText(value);
        return value;
      }
      return value;
    }
    const result = {};
    const isCollection = key === "collection" || Boolean(value.collectionId || value.collection_id);
    for (const [childKey, childValue] of Object.entries(value)) {
      if (SECRET_KEY.test(childKey)) {
        result[childKey] = "[redacted]";
        continue;
      }
      if (PRIVATE_KEY.test(childKey) || childKey === "author" || childKey === "user" || childKey === "creator") {
        result[childKey] = "[redacted]";
        continue;
      }
      if (childKey === "name") {
        result[childKey] = isCollection && childValue === "Download"
          ? "Download"
          : "[name redacted]";
        continue;
      }
      result[childKey] = sanitizeJson(childValue, childKey, value, false);
    }
    return result;
  }

  function sanitizeResponseBody(text, contentType) {
    const source = String(text || "");
    if (!source) return "";
    if (source.length > MAX_BODY_LENGTH) return `[response too large; ${source.length} chars omitted]`;
    try {
      const jsonText = source.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, "");
      const data = parseJsonPreservingIds(jsonText);
      return JSON.stringify(sanitizeJson(data, "", null));
    } catch (_) {
      if (/html/i.test(String(contentType || "")) || /^\s*</.test(source)) {
        return `[HTML response omitted; ${source.length} chars]`;
      }
      return `[non-JSON response omitted; ${source.length} chars]`;
    }
  }

  function serializeObjectResponse(value) {
    let unsafeIds = false;
    function visit(child, key, inIdList) {
      if (Array.isArray(child)) {
        const childIdList = inIdList === true || ID_LIST_KEYS.has(key);
        return child.map((item) => visit(item, key, childIdList && !isRecord(item)));
      }
      if (isRecord(child)) {
        const result = {};
        for (const [childKey, childValue] of Object.entries(child)) {
          result[childKey] = visit(childValue, childKey, false);
        }
        return result;
      }
      if ((NUMERIC_KEYS.has(key) || inIdList === true) && typeof child === "number") {
        if (!Number.isSafeInteger(child) || child < 0) {
          // The original digits are no longer available after an XHR JSON
          // parser has rounded the number. Never export that rounded value.
          unsafeIds = true;
          return "[unsafe ID omitted]";
        }
        return String(child);
      }
      return child;
    }
    try {
      const body = JSON.stringify(visit(value, "", false));
      return { body: body || "", bodyOmitted: unsafeIds };
    } catch (_) {
      return { body: "", bodyOmitted: true };
    }
  }

  function sanitizeRequestBody(body) {
    const source = String(body || "");
    if (!source) return "";
    if (source.length > 100000) return `[request body omitted; ${source.length} chars]`;
    try {
      const trimmed = source.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const parsed = sanitizeJson(parseJsonPreservingIds(trimmed), "", null);
        // Request diagnostics are deliberately more conservative than response
        // diagnostics: unknown string fields are not needed to understand the
        // API shape and may contain personal data.
        const redactUnknownStrings = (value, key) => {
          if (Array.isArray(value)) return value.map((item) => redactUnknownStrings(item, key));
          if (!isRecord(value)) {
            if (typeof value === "string" && !SAFE_QUERY_KEYS.has(key) &&
                !NUMERIC_KEYS.has(key) && !ID_LIST_KEYS.has(key)) return "[redacted]";
            return value;
          }
          const result = {};
          for (const [childKey, childValue] of Object.entries(value)) {
            result[childKey] = redactUnknownStrings(childValue, childKey);
          }
          return result;
        };
        return JSON.stringify(redactUnknownStrings(parsed, ""));
      }
      // Only a strict form-encoded shape is safe to parse. Plain text, URLs,
      // semicolon-separated text and bodies with literal whitespace are omitted
      // instead of being reinterpreted as a single form key.
      const formPattern = /^[A-Za-z0-9_.-]+=[^&\s]*(?:&[A-Za-z0-9_.-]+=[^&\s]*)*$/;
      if (!formPattern.test(source)) return "[request body omitted]";
      const params = new URLSearchParams(source);
      const entries = Array.from(params.entries());
      if (entries.length > 0) {
        const safe = new URLSearchParams();
        const safeFormValue = (key, value) => {
          if (value.length >= 200 || /\d{16,}/.test(value)) return false;
          if (["aid", "action", "count", "coverFormat", "post_item_list_request_type", "sourceType"].includes(key)) {
            return /^\d+$/.test(value);
          }
          if (key === "needPinnedItemIds" || key === "publicOnly") return /^(?:true|false|0|1)$/i.test(value);
          if (key === "app_name" || key === "channel") return value === "tiktok_web";
          if (key === "device_platform") return value === "web_pc";
          return false;
        };
        for (const [key, value] of entries) {
          if (SAFE_QUERY_KEYS.has(key) && safeFormValue(key, value)) {
            safe.set(key, value);
          } else if (OPAQUE_ID_QUERY_KEYS.has(key)) {
            safe.set(key, exactId(value) || "__redacted__");
          } else {
            safe.set(key, "__redacted__");
          }
        }
        return safe.toString();
      }
    } catch (_) {
      // Fall through to an explicit omission rather than exporting raw text.
    }
    return "[request body omitted]";
  }

  function sanitizeEntry(entry) {
    const settings = entry || {};
    const path = pathOf(settings.url);
    return {
      path,
      request: {
        method: String(settings.method || "GET").toUpperCase(),
        url: sanitizeUrl(settings.url),
        headers: safeHeaders(settings.headers),
        body: sanitizeRequestBody(settings.requestBody)
      },
      response: {
        status: Number(settings.status) || 0,
        contentType: typeof settings.contentType === "string" ? settings.contentType.slice(0, 200) : "",
        headers: safeResponseHeaders(settings.responseHeaders),
        body: sanitizeResponseBody(settings.body, settings.contentType),
        bodyOmitted: Boolean(settings.bodyOmitted) ||
          (settings.body !== undefined && settings.body !== null && typeof settings.body !== "string") ||
          String(settings.body || "").length > MAX_BODY_LENGTH
      }
    };
  }

  function capturedEntryIsSuccessful(entry) {
    if (!entry || entry.response.bodyOmitted) return false;
    const status = Number(entry.response.status);
    if (status < 200 || status >= 300) return false;
    const expectedMethod = entry.path === UNSAVE_PATH ? "POST" : "GET";
    if (entry.request.method !== expectedMethod) return false;
    try {
      const source = entry.response.body;
      if (typeof source !== "string" || !source.trim()) return false;
      const payload = parseJsonPreservingIds(source.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, ""));
      if (entry.path === UNSAVE_PATH) {
        validateUnsaveResponse(payload, entry.response.headers);
        return true;
      }
      const kind = entry.path === COLLECTIONS_PATH
        ? "collections"
        : (entry.path === FAVORITES_PATH ? "favorites" : "collectionItems");
      if (kind === "collectionItems" && entry.path !== COLLECTION_ITEMS_PATH) return false;
      const page = parseListPage(payload, kind, { strict: true });
      for (const item of page.items) {
        if (kind === "collections") strictCollectionId(item);
        else strictItemId(item);
      }
      if (page.hasMore && (!page.cursor || /^\[.*\]$/.test(page.cursor))) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  function capturedEntryIsTerminal(entry) {
    if (!entry || entry.path === UNSAVE_PATH || !capturedEntryIsSuccessful(entry)) return false;
    try {
      const payload = parseJsonPreservingIds(entry.response.body.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, ""));
      const kind = entry.path === COLLECTIONS_PATH
        ? "collections"
        : (entry.path === FAVORITES_PATH ? "favorites" : "collectionItems");
      return !parseListPage(payload, kind, { strict: true }).hasMore;
    } catch (_) {
      return false;
    }
  }

  class CaptureRecorder {
    constructor(options) {
      const settings = options || {};
      this.enabled = settings.enabled !== false;
      this.entries = [];
      const requestedMaxEntries = Number(settings.maxEntries);
      this.maxEntries = settings.maxEntries === undefined || requestedMaxEntries === 0
        ? MAX_ENTRIES
        : (Number.isFinite(requestedMaxEntries) && requestedMaxEntries > 0
          ? Math.max(1, Math.floor(requestedMaxEntries))
          : MAX_ENTRIES);
      // Host-page requests are recorded by default for manual capture. An
      // automatic walk records only its own explicitly observed responses.
      this.captureHostRequests = settings.captureHostRequests !== false;
      this.now = settings.now || Date.now;
      this.truncated = false;
      this.startedAt = new Date(this.now()).toISOString();
    }

    clear() {
      this.entries = [];
      this.truncated = false;
      this.startedAt = new Date(this.now()).toISOString();
    }

    add(entry) {
      if (!this.enabled || !isRelevantUrl(entry && entry.url)) return null;
      let clean;
      try {
        clean = sanitizeEntry(entry);
      } catch (_) {
        // Diagnostics must never break the host page's request. Mark the
        // capture incomplete instead of silently claiming full coverage.
        this.truncated = true;
        return null;
      }
      this.entries.push(clean);
      if (this.entries.length > this.maxEntries) {
        this.entries.splice(0, this.entries.length - this.maxEntries);
        this.truncated = true;
      }
      return clean;
    }

    getReport(options) {
      const settings = options || {};
      const enumeration = settings.enumeration && typeof settings.enumeration === "object"
        ? settings.enumeration
        : null;
      const collectionListEntries = this.entries.filter((entry) =>
        entry.path === COLLECTIONS_PATH && entry.request.method === "GET"
      );
      let confirmedEmptyCollections = false;
      if (collectionListEntries.length === 1) {
        const entry = collectionListEntries[0];
        try {
          if (capturedEntryIsSuccessful(entry) && capturedEntryIsTerminal(entry)) {
            const payload = parseJsonPreservingIds(entry.response.body.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, ""));
            const page = parseListPage(payload, "collections", { strict: true });
            confirmedEmptyCollections = page.items.length === 0 && !page.hasMore;
          }
        } catch (_) {
          confirmedEmptyCollections = false;
        }
      }
      const needsCollectionItems = !confirmedEmptyCollections;
      // Capture-only runs never send POST /api/item/collect/. Requiring that
      // response here made every successful automatic capture look partial.
      // Delete-all removal deliberately does not require collection responses.
      const requireRemoval = settings.requireRemoval !== false;
      const requireCollections = settings.requireCollections !== false;
      const required = [
        { path: FAVORITES_PATH, label: "Список избранного" },
        ...(requireCollections ? [{ path: COLLECTIONS_PATH, label: "Список коллекций" }] : []),
        ...(requireCollections && needsCollectionItems
          ? [{ path: COLLECTION_ITEMS_PATH, label: "Содержимое коллекций" }]
          : []),
        ...(requireRemoval ? [{ path: UNSAVE_PATH, label: "Подтверждение удаления" }] : [])
      ];
      const matches = (item, entry) => entry.path === item.path &&
        entry.request.method === (item.path === UNSAVE_PATH ? "POST" : "GET");
      const present = required.filter((item) => this.entries.some((entry) => matches(item, entry)));
      const missing = required.filter((item) => !present.includes(item));
      const requiredEntries = this.entries.filter((entry) =>
        !requireRemoval || required.some((item) => entry.path === item.path)
      );
      const invalidRequired = requiredEntries.filter((entry) => !capturedEntryIsSuccessful(entry));
      const coverageLabels = new Map(required.map((item) => [item.path, item.label]));
      if (!requireRemoval) coverageLabels.set(UNSAVE_PATH, "Подтверждение удаления");
      const successfulRequired = invalidRequired.length === 0 && required.every((item) => {
        const valid = this.entries.some((entry) => matches(item, entry) && capturedEntryIsSuccessful(entry));
        return item.path === UNSAVE_PATH ? valid : valid && this.entries.some((entry) =>
          matches(item, entry) && capturedEntryIsTerminal(entry)
        );
      });
      const errors = Array.isArray(settings.errors)
        ? settings.errors.slice(0, 30).map((error) => sanitizeText(error && error.message ? error.message : error))
        : [];
      const enumerationIncomplete = Boolean(enumeration && (
        enumeration.complete !== true ||
        enumeration.favoritesComplete !== true ||
        (enumeration.favoritesTotal && String(enumeration.favorites) !== String(enumeration.favoritesTotal))
      ));
      return {
        format: "unsaver-tiktok-capture",
        version: 1,
        createdAt: new Date(this.now()).toISOString(),
        startedAt: this.startedAt,
        entries: this.entries.slice(),
        coverage: {
          required: required.map((item) => item.label),
          present: present.map((item) => item.label),
          missing: missing.map((item) => item.label),
          invalid: Array.from(new Set(invalidRequired.map((entry) =>
            coverageLabels.get(entry.path) || entry.path
          ))),
          favoritesPages: enumeration && Number.isFinite(Number(enumeration.favoritesPages))
            ? Number(enumeration.favoritesPages)
            : this.entries.filter((entry) => entry.path === FAVORITES_PATH && entry.request.method === "GET").length,
          ...(enumeration ? {
            favoritesItems: Number(enumeration.favorites) || 0,
            favoritesTotal: enumeration.favoritesTotal || "",
            favoritesComplete: enumeration.favoritesComplete === true
          } : {}),
          collectionListPages: this.entries.filter((entry) => entry.path === COLLECTIONS_PATH && entry.request.method === "GET").length,
          collectionItemPages: this.entries.filter((entry) => entry.path === COLLECTION_ITEMS_PATH && entry.request.method === "GET").length,
          unsaveRequests: this.entries.filter((entry) => entry.path === UNSAVE_PATH && entry.request.method === "POST").length
        },
        complete: Boolean(settings.complete && !enumerationIncomplete && missing.length === 0 && successfulRequired &&
          !this.truncated && !this.entries.some((entry) => entry.response.bodyOmitted) && errors.length === 0),
        truncated: this.truncated,
        omittedBodies: this.entries.filter((entry) => entry.response.bodyOmitted).length,
        errors,
        privacy: "Cookies, authorization headers, tokens, signed URLs, profile identifiers and personal metadata are redacted. Numeric item and collection IDs are retained only as opaque API identifiers. Capture itself performs no deletion; removal requires explicit confirmation. Best-effort removal may use a partial collection union and can affect collection membership."
      };
    }
  }

  function normalizePageSize(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_PAGE_SIZE;
    return Math.min(35, Math.max(1, Math.floor(number)));
  }

  function browserParameterContext(context) {
    const settings = context || {};
    const nav = typeof globalThis.navigator === "object" && globalThis.navigator
      ? globalThis.navigator
      : {};
    const screen = typeof globalThis.screen === "object" && globalThis.screen
      ? globalThis.screen
      : {};
    const cookieString = settings.cookieString ||
      (typeof document !== "undefined" && document.cookie ? document.cookie : "");
    const region = String(readCookie("store-country-code", cookieString) || settings.region || "US").toUpperCase();
    const language = settings.language || nav.language || "en-US";
    const browserLanguage = settings.browserLanguage || nav.language || language;
    const platform = settings.platform || nav.platform || "MacIntel";
    const os = /win/i.test(platform) ? "windows" : (/android/i.test(platform) ? "android" : (/ios|iphone|ipad/i.test(platform) ? "ios" : "mac"));
    const locationObject = typeof globalThis.location === "object" && globalThis.location
      ? globalThis.location
      : {};
    const pageOrigin = /^https?:\/\//.test(locationObject.origin || "") ? locationObject.origin : ORIGIN;
    let timezone = settings.timezone || "";
    if (!timezone) {
      try {
        timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      } catch (_) {
        timezone = "UTC";
      }
    }
    return {
      region,
      language,
      browserLanguage,
      platform,
      os,
      timezone,
      browserVersion: settings.browserVersion || nav.appVersion || nav.userAgent || "",
      rootReferer: settings.rootReferer || `${pageOrigin}/`,
      verifyFp: settings.verifyFp || readCookie("s_v_web_id", cookieString),
      clientABVersions: typeof settings.clientABVersions === "string" ? settings.clientABVersions : "",
      webIdLastTime: settings.webIdLastTime || "",
      userIsLogin: settings.userIsLogin === undefined ? Boolean(settings.secUid) : Boolean(settings.userIsLogin),
      screenWidth: String(settings.screenWidth || screen.width || 1920),
      screenHeight: String(settings.screenHeight || screen.height || 1080),
      now: typeof settings.now === "function" ? settings.now : Date.now
    };
  }

  function baseParams(context, cursor, includeClientABVersions) {
    const browser = browserParameterContext(context);
    const params = new URLSearchParams({
      WebIdLastTime: browser.webIdLastTime ? String(browser.webIdLastTime) : String(browser.now()),
      aid: "1988",
      app_language: browser.language,
      app_name: "tiktok_web",
      browser_language: browser.browserLanguage,
      browser_name: "Mozilla",
      browser_online: "true",
      browser_platform: browser.platform,
      channel: "tiktok_web",
      cookie_enabled: "true",
      count: String(normalizePageSize(context.pageSize)),
      cursor: cursor || "0",
      data_collection_enabled: "true",
      device_platform: "web_pc",
      focus_state: "true",
      from_page: "user",
      history_len: "3",
      is_fullscreen: "false",
      is_page_visible: "true",
      language: browser.language,
      os: browser.os,
      priority_region: browser.region,
      referer: "",
      region: browser.region,
      root_referer: browser.rootReferer,
      screen_height: browser.screenHeight,
      screen_width: browser.screenWidth,
      tz_name: browser.timezone,
      user_is_login: browser.userIsLogin ? "true" : "false",
      webcast_language: browser.language
    });
    if (browser.browserVersion) params.set("browser_version", browser.browserVersion);
    if (includeClientABVersions && browser.clientABVersions) {
      params.set("clientABVersions", browser.clientABVersions);
    }
    if (browser.verifyFp) params.set("verifyFp", browser.verifyFp);
    const deviceId = optionalExactId(context.deviceId);
    const odinId = optionalExactId(context.odinId);
    if (deviceId) params.set("device_id", deviceId);
    if (odinId) params.set("odinId", odinId);
    return params;
  }

  function finalizeRequestUrl(url) {
    // The captured TikTok page requests use URLSearchParams' lexicographic
    // ordering for neutral keys. Keep that ordering before the page signer
    // appends its own fields; changing the query string can change the input
    // to a signature even when every parameter value is identical.
    url.searchParams.sort();
    return url.toString();
  }

  function buildListUrl(context, kind, cursor, collection) {
    const params = baseParams(context, cursor, kind !== "collections");
    let path;
    if (kind === "collections") {
      path = COLLECTIONS_PATH;
      params.set("secUid", validateSecUid(context.secUid));
      params.set("appId", "1988");
      params.set("coverFormat", "2");
      params.set("needPinnedItemIds", "true");
      params.set("post_item_list_request_type", "0");
      params.set("publicOnly", "false");
    } else if (kind === "favorites") {
      path = FAVORITES_PATH;
      params.set("secUid", validateSecUid(context.secUid));
      params.set("coverFormat", "2");
      params.set("needPinnedItemIds", "true");
      params.set("post_item_list_request_type", "0");
    } else if (kind === "collectionItems") {
      const id = collectionId(collection);
      if (!id) throw new CaptureError("В ответе коллекций есть элемент без ID", "INVALID_COLLECTION");
      path = COLLECTION_ITEMS_PATH;
      params.set("collectionId", id);
      params.set("sourceType", "113");
      params.set("count", String(Math.min(
        normalizePageSize(context.pageSize),
        COLLECTION_ITEM_PAGE_SIZE
      )));
    } else {
      throw new CaptureError("Неизвестный тип TikTok-списка", "INVALID_LIST");
    }
    const url = new URL(path, ORIGIN);
    url.search = params.toString();
    return finalizeRequestUrl(url);
  }

  function responseStatus(payload, strict) {
    if (!isRecord(payload)) throw new CaptureError("TikTok вернул некорректный JSON", "INVALID_JSON");
    const keys = ["statusCode", "status_code"].filter((key) => hasField(payload, key));
    if (strict && keys.length === 0) {
      throw new CaptureError("TikTok ответ не содержит expected statusCode", "MISSING_ENVELOPE");
    }
    const statuses = keys.map((key) => {
      const raw = payload[key];
      if ((typeof raw === "number" && (!Number.isSafeInteger(raw) || raw < 0)) || !/^\d+$/.test(String(raw))) {
        throw new CaptureError("TikTok вернул некорректный статус", "INVALID_STATUS");
      }
      return String(raw);
    });
    const nonzero = statuses.find((status) => status !== "0");
    if (nonzero) {
      const fields = keys.length > 1
        ? ` (${keys.map((key, index) => `${key}=${statuses[index].slice(0, 30)}`).join(", ")})`
        : "";
      const error = new CaptureError(`TikTok вернул статус ${nonzero.slice(0, 30)}${fields}`, "TIKTOK_STATUS");
      error.apiStatus = nonzero.slice(0, 30);
      throw error;
    }
    if (keys.length > 1 && new Set(statuses).size !== 1) {
      throw new CaptureError("TikTok вернул conflicting status fields", "AMBIGUOUS_RESPONSE");
    }
    const status = statuses[0] || "";
    const errorValue = payload.errors;
    const hasErrors = Array.isArray(errorValue)
      ? errorValue.length > 0
      : errorValue !== undefined && errorValue !== null && errorValue !== "" &&
        errorValue !== false && errorValue !== 0;
    if (hasErrors) {
      throw new CaptureError("TikTok вернул ошибку в успешном envelope", "AMBIGUOUS_RESPONSE");
    }
    if (hasField(payload, "status")) {
      const envelopeStatus = String(payload.status).toLowerCase();
      if (!["success", "ok", "0", "true"].includes(envelopeStatus)) {
        throw new CaptureError("TikTok вернул неоднозначный status", "AMBIGUOUS_RESPONSE");
      }
    }
    for (const key of ["statusMsg", "status_msg"]) {
      if (hasField(payload, key)) {
        const message = String(payload[key]).trim();
        if (message && !/^(?:success|ok)$/i.test(message)) {
          throw new CaptureError("TikTok вернул сообщение об ошибке в успешном envelope", "AMBIGUOUS_RESPONSE");
        }
      }
    }
    return status;
  }

  function parseBoolean(value) {
    if (value === true || value === 1 || value === "1" || value === "true") return true;
    if (value === false || value === 0 || value === "0" || value === "false") return false;
    return null;
  }

  function parseListPage(payload, kind, options) {
    const strict = options === true || Boolean(options && options.strict);
    if (!isRecord(payload)) throw new CaptureError("TikTok вернул некорректный JSON", "INVALID_JSON");
    responseStatus(payload, strict);

    const listKeys = kind === "collections"
      ? ["collectionList", "collection_list", "collections"]
      : ["itemList", "item_list", "aweme_list"];
    const presentLists = listKeys.filter((key) => hasField(payload, key));
    if (strict && presentLists.length === 0) {
      throw new CaptureError("TikTok ответ не содержит expected list envelope", "MISSING_ENVELOPE");
    }
    if (presentLists.length > 1) {
      const serialized = presentLists.map((key) => {
        if (!Array.isArray(payload[key])) throw new CaptureError("TikTok вернул conflicting list fields", "AMBIGUOUS_RESPONSE");
        return JSON.stringify(payload[key]);
      });
      if (new Set(serialized).size !== 1) {
        throw new CaptureError("TikTok вернул conflicting list fields", "AMBIGUOUS_RESPONSE");
      }
    }
    const list = presentLists.length ? payload[presentLists[0]] : firstValue(
      ...listKeys.map((key) => payload[key])
    );
    if (!Array.isArray(list)) throw new CaptureError("TikTok вернул неизвестную структуру списка", "UNKNOWN_LIST");

    const paginationKeys = ["hasMore", "has_more"].filter((key) => hasField(payload, key));
    if (strict && paginationKeys.length === 0) {
      throw new CaptureError("TikTok не указал признак следующей страницы", "UNKNOWN_PAGINATION");
    }
    if (paginationKeys.length > 1) {
      const values = paginationKeys.map((key) => parseBoolean(payload[key]));
      if (values.some((value) => value === null) || new Set(values).size !== 1) {
        throw new CaptureError("TikTok вернул conflicting pagination fields", "AMBIGUOUS_PAGINATION");
      }
    }
    const rawHasMore = paginationKeys.length ? payload[paginationKeys[0]] : firstValue(payload.hasMore, payload.has_more);
    const hasMore = parseBoolean(rawHasMore);
    if (hasMore === null) throw new CaptureError("TikTok не указал признак следующей страницы", "UNKNOWN_PAGINATION");

    const rawCursor = firstValue(payload.cursor);
    let cursor = "";
    if (typeof rawCursor === "number" && Number.isSafeInteger(rawCursor) && rawCursor >= 0) cursor = String(rawCursor);
    else if (typeof rawCursor === "string") cursor = rawCursor;
    else if (rawCursor !== "") {
      if (strict) throw new CaptureError("TikTok вернул некорректный cursor", "INVALID_CURSOR");
    }
    if (strict && hasMore && !cursor) {
      throw new CaptureError("TikTok не вернул cursor для следующей страницы", "UNKNOWN_PAGINATION");
    }

    const totalKeys = ["total", "totalCount", "total_count", "itemCount", "item_count"]
      .filter((key) => hasField(payload, key));
    let total = "";
    if (totalKeys.length > 0) {
      const values = totalKeys.map((key) => String(payload[key]));
      if (strict && (new Set(values).size !== 1 || totalKeys.length > 1 && values.some((value) => !/^\d+$/.test(value)))) {
        throw new CaptureError("TikTok вернул conflicting total fields", "AMBIGUOUS_RESPONSE");
      }
      const rawTotal = payload[totalKeys[0]];
      total = exactId(rawTotal);
      if (strict && !total) throw new CaptureError("TikTok вернул некорректный total", "INVALID_TOTAL");
    }
    return { items: list, hasMore, cursor, total };
  }

  function responseContentType(response) {
    return rawResponseHeader(response && response.headers, "content-type");
  }

  async function fetchJson(fetchImpl, url, onResponse, strict, signal, retryOptions) {
    const options = retryOptions || {};
    const requestedAttempts = Number(options.getAttempts);
    const attempts = Number.isFinite(requestedAttempts) && requestedAttempts >= 1
      ? Math.floor(requestedAttempts)
      : DEFAULT_GET_ATTEMPTS;
    const requestedDelay = Number(options.retryDelayMs);
    const baseDelay = Number.isFinite(requestedDelay) && requestedDelay >= 0
      ? requestedDelay
      : DEFAULT_RETRY_DELAY_MS;
    const requestedMaxDelay = Number(options.maxRetryDelayMs);
    const maxDelay = Number.isFinite(requestedMaxDelay) && requestedMaxDelay >= 0
      ? requestedMaxDelay
      : MAX_RETRY_DELAY_MS;
    const sleepImpl = options.sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (signal && signal.aborted) throw new CaptureError("Сбор отменён", "CANCELLED");
      let response;
      let text = "";
      let fetchError = null;
      let readError = null;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          credentials: "include",
          cache: "no-store",
          signal,
          headers: { accept: "application/json, text/plain, */*" },
          // The capture content script records this response explicitly. The
          // marker prevents the fetch hook from recording it a second time.
          __unsaverCaptureSkipHook: true
        });
      } catch (error) {
        fetchError = error;
      }
      if (!fetchError) {
        try {
          text = await response.text();
        } catch (error) {
          readError = error;
        }
      }
      const ok = response && (typeof response.ok === "boolean"
        ? response.ok
        : response.status >= 200 && response.status < 300);
      let payload;
      let invalidJson = false;
      if (!fetchError && !readError && ok && text.trim()) {
        try {
          payload = parseJsonPreservingIds(text.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, ""));
        } catch (_) {
          invalidJson = true;
        }
      }
      const retryable = Boolean(fetchError || readError || (response && response.status === 429) ||
        (ok && (!text.trim() || invalidJson)));
      if (retryable && attempt < attempts) {
        if (signal && signal.aborted) throw new CaptureError("Сбор отменён", "CANCELLED");
        const exponentialDelay = Math.min(maxDelay, baseDelay * (2 ** (attempt - 1)));
        const retryAfter = Number(rawResponseHeader(response && response.headers, "retry-after"));
        const delay = Number.isFinite(retryAfter) && retryAfter >= 0
          ? Math.min(maxDelay, Math.max(exponentialDelay, retryAfter * 1000))
          : exponentialDelay;
        if (delay > 0) {
          try {
            await sleepImpl(delay);
          } catch (_) {
            if (signal && signal.aborted) throw new CaptureError("Сбор отменён", "CANCELLED");
          }
        }
        continue;
      }

      // Only the final response is recorded. Intermediate throttling responses
      // must not make an eventually complete capture look corrupt.
      if (response && typeof onResponse === "function") {
        try {
          onResponse({
            url,
            method: "GET",
            status: response.status,
            contentType: responseContentType(response),
            headers: { accept: "application/json, text/plain, */*" },
            responseHeaders: response.headers,
            body: text,
            bodyOmitted: !text.trim(),
            requestBody: ""
          });
        } catch (_) {
          // A diagnostics callback must never interrupt the API walk.
        }
      }
      if (fetchError) {
        if (signal && signal.aborted) throw new CaptureError("Сбор отменён", "CANCELLED");
        throw new CaptureError("Не удалось связаться с TikTok", "NETWORK_ERROR");
      }
      if (readError) throw new CaptureError("Не удалось прочитать ответ TikTok", "RESPONSE_ERROR");
      if (!ok) throw new CaptureError(`TikTok вернул HTTP ${response.status}`, "HTTP_ERROR");
      validateResponseErrorCode(response.headers, strict);
      if (!text.trim()) throw new CaptureError("TikTok вернул пустой ответ", "EMPTY_RESPONSE");
      if (invalidJson) throw new CaptureError("TikTok вернул не JSON", "INVALID_JSON");
      return payload;
    }
    throw new CaptureError("TikTok вернул пустой ответ", "EMPTY_RESPONSE");
  }

  function idSet(values, label) {
    const list = values instanceof Set ? Array.from(values) : values;
    if (!Array.isArray(list)) {
      throw new CaptureError(`${label} must be an array or Set`, "INVALID_ID_SET");
    }
    const result = new Set();
    for (const value of list) {
      let id = exactId(value);
      if (!id && isRecord(value)) {
        id = label === "collectionIds" ? strictCollectionId(value) : strictItemId(value);
      }
      if (!id) throw new CaptureError(`${label} contains an invalid or rounded ID`, "INVALID_ID");
      result.add(id);
    }
    return result;
  }

  function selectIdsOutsideCollections(savedIds, collectionIds) {
    const saved = idSet(savedIds, "savedIds");
    const collected = idSet(collectionIds, "collectionIds");
    return Array.from(saved).filter((id) => !collected.has(id));
  }

  // Best-effort removal may skip a failed collection read and use the IDs that
  // were actually returned. Keep unknown programmer errors fail-closed, and
  // never swallow cancellation or profile/account failures.
  const BEST_EFFORT_COLLECTION_ERRORS = new Set([
    "INCOMPLETE_COLLECTION",
    "INCOMPLETE_COLLECTION_LIST",
    "MISSING_ENVELOPE",
    "UNKNOWN_LIST",
    "UNKNOWN_PAGINATION",
    "AMBIGUOUS_PAGINATION",
    "INVALID_CURSOR",
    "INVALID_TOTAL",
    "AMBIGUOUS_TOTAL",
    "EMPTY_PAGE",
    "PAGINATION_STALLED",
    "CURSOR_LOOP",
    "TOO_MANY_PAGES",
    "TIKTOK_STATUS",
    "TIKTOK_HEADER_ERROR",
    "HTTP_ERROR",
    "NETWORK_ERROR",
    "RESPONSE_ERROR",
    "EMPTY_RESPONSE",
    "INVALID_JSON",
    "INVALID_STATUS",
    "AMBIGUOUS_RESPONSE",
    "INVALID_ITEM",
    "AMBIGUOUS_ITEM",
    "INVALID_COLLECTION",
    "AMBIGUOUS_COLLECTION",
    "INVALID_COLLECTION_TOTAL",
    "INVALID_LIST"
  ]);

  function isBestEffortCollectionError(error) {
    return Boolean(error && BEST_EFFORT_COLLECTION_ERRORS.has(error.code));
  }

  // Delete-all can use the favorites IDs returned before a structural
  // envelope/pagination problem. Explicit TikTok status/HTTP errors and
  // ambiguous item IDs remain fail-closed.
  const BEST_EFFORT_FAVORITES_ERRORS = new Set([
    "INCOMPLETE_FAVORITES",
    "MISSING_ENVELOPE",
    "UNKNOWN_LIST",
    "UNKNOWN_PAGINATION",
    "AMBIGUOUS_PAGINATION",
    "INVALID_CURSOR",
    "INVALID_TOTAL",
    "AMBIGUOUS_TOTAL",
    "EMPTY_PAGE",
    "PAGINATION_STALLED",
    "CURSOR_LOOP",
    "TOO_MANY_PAGES"
  ]);

  function isBestEffortFavoritesError(error) {
    return Boolean(error && BEST_EFFORT_FAVORITES_ERRORS.has(error.code));
  }

  async function collectLists(options) {
    const settings = options || {};
    const strict = settings.strict === true;
    const bestEffort = settings.bestEffort === true;
    const favoritesOnly = settings.favoritesOnly === true;
    const favoritesCandidateLimit = normalizeRemovalCount(settings.favoritesCandidateLimit);
    const fetchImpl = settings.fetchImpl || ((...args) => globalThis.fetch(...args));
    const context = settings.context ? { ...settings.context } : extractContext(
      settings.document || (typeof document !== "undefined" ? document : null),
      settings.cookieString,
      { location: settings.location }
    );
    validateSecUid(context.secUid);
    if (strict) assertOwnProfile(context, settings.location);
    context.pageSize = normalizePageSize(context.pageSize || settings.pageSize);
    const errors = [];
    const savedIds = new Set();
    const collectionIds = new Set();
    const collectionItemIds = new Set();
    const collectionTotals = new Map();
    const summary = {
      favoritesPages: 0,
      collectionListPages: 0,
      collectionItemPages: 0,
      collections: 0,
      favorites: 0,
      favoritesTotal: "",
      favoritesComplete: false,
      favoritesLimitReached: false,
      favoritesStopped: false
    };

    function pageLimit(total) {
      const requested = Number(settings.maxPages);
      if (settings.maxPages !== undefined && Number.isFinite(requested) && requested > 0) {
        return Math.max(1, Math.floor(requested));
      }
      // A non-empty page must contribute at least one new ID (checked below).
      // Thus a declared total gives a safe, data-derived bound even when the
      // server returns fewer items per page than requested. Keep a separate
      // high bound for responses without a usable total.
      if (total && /^\d+$/.test(total)) {
        const numericTotal = Number(total);
        if (Number.isSafeInteger(numericTotal) && numericTotal >= 0 &&
            numericTotal < Number.MAX_SAFE_INTEGER) {
          return numericTotal + 1;
        }
      }
      return DEFAULT_MAX_PAGES;
    }

    async function walk(kind, collection) {
      const items = [];
      const seenCursors = new Set(["0"]);
      const seenItemIds = new Set();
      let cursor = "0";
      let pages = 0;
      let total = "";
      let maxPages = pageLimit(total);
      while (pages < maxPages) {
        if (settings.shouldStop && settings.shouldStop()) return { items, pages, total, stopped: true };
        if (settings.signal && settings.signal.aborted) throw new CaptureError("Сбор отменён", "CANCELLED");
        const payload = await fetchJson(
          fetchImpl,
          buildListUrl(context, kind, cursor, collection),
          settings.onResponse,
          strict,
          settings.signal,
          settings
        );
        if (settings.shouldStop && settings.shouldStop()) return { items, pages, total, stopped: true };
        const page = parseListPage(payload, kind, { strict });
        if (page.total) {
          if (total && total !== page.total) {
            throw new CaptureError("TikTok вернул conflicting totals across pages", "AMBIGUOUS_TOTAL");
          }
          total = page.total;
          maxPages = pageLimit(total);
          if (kind === "favorites") summary.favoritesTotal = page.total;
        }

        // Validate IDs while walking as well as in readIds. Besides rejecting
        // ambiguous strict responses early, this lets us distinguish a new
        // page from a server that keeps returning the same items with a new
        // cursor. Non-strict captures still report INVALID_ITEM in readIds.
        const pageIds = page.items.map((item) => {
          if (strict) return kind === "collections" ? strictCollectionId(item) : strictItemId(item);
          return kind === "collections" ? collectionId(item) : itemId(item);
        });
        const idsValid = pageIds.every((id) => Boolean(id));
        if (page.hasMore) {
          if (page.items.length === 0) {
            throw new CaptureError("TikTok вернул пустую страницу с hasMore=true", "EMPTY_PAGE");
          }
          if (idsValid && pageIds.every((id) => seenItemIds.has(id))) {
            throw new CaptureError("TikTok повторяет items без прогресса пагинации", "PAGINATION_STALLED");
          }
        }
        for (const id of pageIds) {
          if (id) seenItemIds.add(id);
        }
        // A later collection page can be malformed or incomplete. In
        // best-effort mode retain IDs from earlier pages immediately instead
        // of losing the whole collection when walk() throws.
        if (bestEffort && kind === "collectionItems") {
          for (const id of pageIds) {
            if (id) collectionItemIds.add(id);
          }
        }
        let favoriteItems = page.items;
        let favoriteIds = pageIds;
        let favoriteLimitReached = false;
        if (kind === "favorites" && favoritesCandidateLimit > 0) {
          // A page can contain more IDs than the remaining trial allowance.
          // Validate the whole response above, but only retain the first N
          // unique Saved IDs for selection, confirmation and removal.
          favoriteItems = [];
          favoriteIds = [];
          for (let index = 0; index < page.items.length; index += 1) {
            const id = pageIds[index];
            if (savedIds.size >= favoritesCandidateLimit) {
              favoriteLimitReached = page.hasMore || pageIds.slice(index).some(
                (candidate) => candidate && !savedIds.has(candidate)
              );
              break;
            }
            if (id && !savedIds.has(id)) {
              savedIds.add(id);
              favoriteItems.push(page.items[index]);
              favoriteIds.push(id);
            }
          }
          if (!favoriteLimitReached && savedIds.size >= favoritesCandidateLimit && page.hasMore) {
            favoriteLimitReached = true;
          }
        }
        items.push(...favoriteItems);
        pages += 1;
        if (kind === "favorites") {
          if (favoritesCandidateLimit === 0) {
            for (const id of pageIds) {
              if (id) savedIds.add(id);
            }
          }
          summary.favoritesPages = pages;
          summary.favorites = savedIds.size;
          if (page.total) summary.favoritesTotal = page.total;
        }
        if (kind === "favorites" && settings.onFavoritesPage) {
          await settings.onFavoritesPage({
            ids: favoriteIds.filter(Boolean),
            savedIds: Array.from(savedIds),
            collectionIds: Array.from(collectionIds),
            collectionUnionIds: Array.from(collectionItemIds),
            collectionErrors: errors.map((error) => ({
              code: error.code || "CAPTURE_ERROR",
              message: error.message || "Ошибка сбора коллекций"
            })),
            pages,
            hasMore: page.hasMore,
            cursor: page.cursor,
            total: page.total || total
          });
        }
        if (kind === "favorites" && favoriteLimitReached) {
          // The trial is bounded by Saved API IDs before the collection
          // filter, exactly as the streaming selector does.
          summary.favoritesLimitReached = true;
          return { items, pages, total, limitReached: true };
        }
        if (settings.onProgress) settings.onProgress({
          kind,
          pages,
          count: items.length,
          streaming: kind === "favorites" && Boolean(settings.onFavoritesPage)
        });
        if (!page.hasMore) return { items, pages, total };
        if (!page.cursor || seenCursors.has(page.cursor)) {
          throw new CaptureError("TikTok вернул повторяющийся курсор", "CURSOR_LOOP");
        }
        seenCursors.add(page.cursor);
        cursor = page.cursor;
      }
      throw new CaptureError("Слишком много страниц TikTok", "TOO_MANY_PAGES");
    }

    let collections = [];
    try {
      // Delete-all mode never requests collection endpoints. An empty synthetic
      // page keeps the normal summary shape without doing any collection work.
      const page = favoritesOnly
        ? { items: [], pages: 0, total: "" }
        : await walk("collections");
      summary.collectionListPages = page.pages;
      if (strict && page.total && page.total !== String(new Set(page.items.map((item) => strictCollectionId(item))).size)) {
        const error = new CaptureError("Список коллекций прочитан неполностью", "INCOMPLETE_COLLECTION_LIST");
        if (!bestEffort) throw error;
        // Best-effort removal deliberately uses the IDs that were returned.
        // Keep the warning in the report instead of blocking every POST.
        errors.push(error);
      }
      const seen = new Set();
      for (const collection of page.items) {
        const id = strict ? strictCollectionId(collection) : collectionId(collection);
        if (!id) throw new CaptureError("В списке коллекций есть элемент без ID", "INVALID_COLLECTION");
        const total = strict ? collectionTotal(collection) : exactId(collection && collection.total);
        if (strict && collectionTotals.has(id) && collectionTotals.get(id) !== total) {
          throw new CaptureError("TikTok вернул conflicting collection totals", "AMBIGUOUS_COLLECTION");
        }
        if (strict) collectionTotals.set(id, total);
        if (!seen.has(id)) {
          seen.add(id);
          collectionIds.add(id);
          collections.push(collection);
        }
      }
      summary.collections = collections.length;
    } catch (error) {
      if (strict && (!bestEffort || !isBestEffortCollectionError(error))) throw error;
      errors.push(error);
    }

    const readIds = (items) => {
      const ids = new Set();
      for (const item of items) {
        const id = strict ? strictItemId(item) : itemId(item);
        if (!id) throw new CaptureError("В списке TikTok есть элемент без точного ID", "INVALID_ITEM");
        ids.add(id);
      }
      return ids;
    };

    for (let index = 0; index < collections.length; index += 1) {
      const collection = collections[index];
      try {
        const page = await walk("collectionItems", collection);
        summary.collectionItemPages += page.pages;
        const ids = readIds(page.items);
        // Retain every valid ID returned by the server, even when its declared
        // total is missing or inconsistent. Best-effort removal intentionally
        // accepts the risk that an omitted item belongs to a collection.
        for (const id of ids) collectionItemIds.add(id);
        const metadataTotal = strict ? collectionTotal(collection) : exactId(collection && collection.total);
        if (strict && metadataTotal && page.total && metadataTotal !== page.total) {
          throw new CaptureError("TikTok вернул conflicting collection totals", "AMBIGUOUS_TOTAL");
        }
        const expected = metadataTotal || page.total;
        if (strict && !expected) {
          const error = new CaptureError(`Не удалось подтвердить полный union коллекции ${index + 1}`, "INCOMPLETE_COLLECTION");
          if (!bestEffort) throw error;
          errors.push(error);
        }
        if (expected && expected !== String(ids.size)) {
          const error = new CaptureError(
            `Коллекция ${index + 1}: получено ${ids.size} из ${expected} элементов; пагинация завершена, но union неполный`,
            "INCOMPLETE_COLLECTION"
          );
          if (!bestEffort) throw error;
          errors.push(error);
        }
      } catch (error) {
        if (strict && (!bestEffort || !isBestEffortCollectionError(error))) throw error;
        errors.push(error);
      }
    }

    try {
      const page = await walk("favorites");
      summary.favoritesPages = page.pages;
      if (page.total) summary.favoritesTotal = page.total;
      const ids = readIds(page.items);
      for (const id of ids) savedIds.add(id);
      summary.favorites = savedIds.size;
      summary.favoritesStopped = page.stopped === true;
      // A bounded quick test or a stopped streaming worker is intentionally
      // partial; do not turn its cursor/total into a second enumeration error.
      if (!page.stopped && !page.limitReached && page.total && page.total !== String(ids.size)) {
        throw new CaptureError(`Список избранного прочитан неполностью: получено ${ids.size} из ${page.total}`, "INCOMPLETE_FAVORITES");
      }
      summary.favoritesComplete = !page.stopped && !page.limitReached;
    } catch (error) {
      if (strict && (!bestEffort || !favoritesOnly || !isBestEffortFavoritesError(error))) {
        throw error;
      }
      errors.push(error);
    }

    const complete = errors.length === 0 && !summary.favoritesLimitReached && !summary.favoritesStopped;
    const boundedQuick = summary.favoritesLimitReached && errors.length === 0 && !summary.favoritesStopped;
    return {
      complete,
      ...summary,
      savedIds: Array.from(savedIds),
      collectionIds: Array.from(collectionIds),
      collectionItemIds: Array.from(collectionItemIds),
      collectionUnionIds: Array.from(collectionItemIds),
      idsToUnsave: complete || bestEffort || boundedQuick
        ? (favoritesOnly ? Array.from(savedIds) : selectIdsOutsideCollections(savedIds, collectionItemIds))
        : [],
      errors: errors.map((error) => ({
        code: error.code || "CAPTURE_ERROR",
        message: error.message || "Ошибка сбора"
      }))
    };
  }

  async function enumerateForUnsave(options) {
    const settings = options || {};
    // Removal is best-effort by default at the user's request. Callers that
    // need the old fail-closed behavior can pass bestEffort:false.
    const bestEffort = settings.bestEffort !== false;
    const favoritesOnly = settings.favoritesOnly === true;
    const quickLimit = normalizeRemovalCount(settings.removeLast);
    if (quickLimit > 0 &&
        (normalizeRemovalCount(settings.keepFirst) > 0 || normalizeRemovalCount(settings.keepLast) > 0)) {
      throw new CaptureError("В пробном режиме оба диапазона оставляемых постов должны быть равны нулю", "INVALID_RANGE");
    }
    const result = await collectLists({
      ...settings,
      strict: true,
      bestEffort,
      favoritesOnly,
      favoritesCandidateLimit: settings.favoritesCandidateLimit || quickLimit
    });
    const boundedQuick = result.favoritesLimitReached && result.errors.length === 0 && !result.favoritesStopped;
    if (!result.complete && !bestEffort && !boundedQuick) {
      throw new CaptureError("Полный union коллекций не получен; удаление запрещено", "INCOMPLETE_ENUMERATION");
    }
    const selection = {
      removeLast: quickLimit,
      keepFirst: normalizeRemovalCount(settings.keepFirst),
      keepLast: normalizeRemovalCount(settings.keepLast)
    };
    const selectedSavedIds = selectIdsForRemoval(result.savedIds, selection);
    return {
      ...result,
      ...selection,
      idsToUnsave: favoritesOnly
        ? selectedSavedIds
        : selectIdsOutsideCollections(selectedSavedIds, result.collectionItemIds)
    };
  }

  function buildUnsaveUrl(context, value) {
    const id = exactId(value);
    if (!id) throw new CaptureError("Не найден точный item ID для удаления", "INVALID_ITEM");
    if (!context) throw new CaptureError("Не найден secUid текущего аккаунта", "NO_ACCOUNT");

    // The successful page-request capture contains the same browser metadata
    // as list requests, but no list pagination or verifyFp. Sending only the
    // four IDs makes the request look different to TikTok's page signer and
    // can produce a non-confirmation even when the item is still saved.
    const browserParams = baseParams(context, "0", false);
    browserParams.delete("count");
    browserParams.delete("cursor");
    browserParams.delete("verifyFp");
    const params = new URLSearchParams();
    const webIdLastTime = browserParams.get("WebIdLastTime");
    if (webIdLastTime) params.set("WebIdLastTime", webIdLastTime);
    // The recorded TikTok request and the page prototype both use action=2.
    // Do not substitute an older README's action=0 without a new capture.
    params.set("action", "2");
    for (const [key, val] of browserParams) {
      if (key !== "WebIdLastTime") params.append(key, val);
    }
    params.set("itemId", id);
    params.set("secUid", validateSecUid(context.secUid));
    const url = new URL(UNSAVE_PATH, ORIGIN);
    url.search = params.toString();
    return finalizeRequestUrl(url);
  }

  function validateUnsaveResponse(payload, headers) {
    // An HTTP 200 with an empty/body-less or unknown JSON response is not
    // success. TikTok's removal endpoint must explicitly confirm status 0;
    // a conflicting bd-tt-error-code header makes the answer ambiguous.
    responseStatus(payload, true);
    validateResponseErrorCode(headers, true);
    if (Object.prototype.hasOwnProperty.call(payload, "extra")) {
      if (!isRecord(payload.extra)) {
        throw new CaptureError("TikTok вернул неоднозначный extra envelope", "AMBIGUOUS_RESPONSE");
      }
      if (Object.prototype.hasOwnProperty.call(payload.extra, "fatal_item_ids")) {
        const fatal = payload.extra.fatal_item_ids;
        if (!Array.isArray(fatal)) {
          throw new CaptureError("TikTok вернул некорректный fatal_item_ids", "AMBIGUOUS_RESPONSE");
        }
        if (fatal.length > 0) {
          const error = new CaptureError(`TikTok вернул fatal_item_ids: ${fatal.length}`, "TIKTOK_STATUS");
          error.apiStatus = "FATAL_ITEM";
          throw error;
        }
      }
    }
    return payload;
  }

  async function postUnsave(fetchImpl, context, id, options) {
    const settings = options || {};
    const url = buildUnsaveUrl(context, id);
    // Match the page's own collect request. In particular, do not add a
    // non-standard fetch-init marker here: TikTok's SDK may inspect the init
    // object while deciding whether and how to sign the request.
    const headers = {
      accept: "*/*",
      "content-type": "application/x-www-form-urlencoded"
    };
    if (typeof context.csrfToken === "string" && context.csrfToken) headers["tt-csrf-token"] = context.csrfToken;
    const request = {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: ""
    };
    if (settings.signal) request.signal = settings.signal;
    let response;
    try {
      response = await fetchImpl(url, request);
    } catch (_) {
      if (settings.signal && settings.signal.aborted) {
        throw new CaptureError("Удаление отменено", "CANCELLED");
      }
      throw new CaptureError("Не удалось связаться с TikTok", "NETWORK_ERROR");
    }

    let text;
    try {
      text = await response.text();
    } catch (_) {
      throw new CaptureError("Не удалось прочитать ответ TikTok", "RESPONSE_ERROR");
    }
    if (typeof settings.onResponse === "function") {
      try {
        settings.onResponse({
          url,
          method: "POST",
          status: response.status,
          contentType: responseContentType(response),
          headers,
          responseHeaders: response.headers,
          body: text,
          bodyOmitted: !text.trim(),
          requestBody: ""
        });
      } catch (_) {
        // Diagnostics must never turn a confirmed operation into a retry.
      }
    }
    const ok = typeof response.ok === "boolean"
      ? response.ok
      : response.status >= 200 && response.status < 300;
    if (!ok) throw new CaptureError(`TikTok вернул HTTP ${response.status}`, "HTTP_ERROR");
    if (!text.trim()) throw new CaptureError("TikTok вернул пустой ответ на удаление", "EMPTY_RESPONSE");
    let payload;
    try {
      payload = parseJsonPreservingIds(text.replace(/^\s*for\s*\(\s*;;\s*\)\s*;/, ""));
    } catch (_) {
      throw new CaptureError("TikTok вернул не JSON на удаление", "INVALID_JSON");
    }
    return validateUnsaveResponse(payload, response.headers);
  }

  async function removeStreaming(options, context) {
    const settings = options || {};
    const fetchImpl = settings.fetchImpl || ((...args) => globalThis.fetch(...args));
    const favoritesOnly = settings.favoritesOnly === true;
    const quickLimit = normalizeRemovalCount(settings.removeLast);
    if (normalizeRemovalCount(settings.keepFirst) > 0 || normalizeRemovalCount(settings.keepLast) > 0) {
      throw new CaptureError("Retention требует полного списка; используйте обычный removal", "INVALID_RANGE");
    }
    if (!context) {
      context = settings.context ? { ...settings.context } : extractContext(
        settings.document || (typeof document !== "undefined" ? document : null),
        settings.cookieString,
        { location: settings.location }
      );
    } else {
      context = { ...context };
    }
    if (!context.csrfToken) {
      context.csrfToken = readCookie("tt_csrf_token", settings.cookieString) ||
        readCookie("csrftoken", settings.cookieString);
    }
    const delayMs = settings.delayMs === undefined ? 500 : Number(settings.delayMs);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new CaptureError("Некорректная пауза между удалениями", "INVALID_DELAY");
    }
    const boundedDelay = Math.min(60000, Math.round(delayMs));
    const sleepImpl = settings.sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = settings.now || Date.now;
    const externalSignal = settings.signal;
    const controller = new AbortController();
    const requestSettings = { ...settings, context, signal: controller.signal };
    const queue = [];
    const scheduledIds = new Set();
    let worker = null;
    let terminalError = null;
    let stopped = false;
    let indexingDone = false;
    let wakeWorker = null;
    const queueWaiters = new Set();
    let confirmed = false;
    let confirmationPromise = null;
    let unsaved = 0;
    let scheduled = 0;
    let lastRequestAt = null;
    let latestEnumeration = null;

    const assertCurrentProfile = () => {
      if (settings.location) assertOwnProfile(context, settings.location);
    };
    const cancelledError = () => new CaptureError("Удаление отменено", "CANCELLED");
    const wake = () => {
      if (!wakeWorker) return;
      const resolve = wakeWorker;
      wakeWorker = null;
      resolve();
    };
    const notifyQueueWaiters = () => {
      for (const resolve of queueWaiters) resolve();
      queueWaiters.clear();
    };
    const fail = (error) => {
      if (!terminalError) terminalError = error || new CaptureError("Неизвестная ошибка удаления", "CAPTURE_ERROR");
      stopped = true;
      indexingDone = true;
      queue.length = 0;
      wake();
      notifyQueueWaiters();
      if (!controller.signal.aborted) controller.abort();
    };
    const onExternalAbort = () => fail(cancelledError());
    if (externalSignal && externalSignal.aborted) onExternalAbort();
    else if (externalSignal && typeof externalSignal.addEventListener === "function") {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const notify = (update) => {
      if (typeof settings.onProgress !== "function") return;
      try { settings.onProgress(update); } catch (_) { /* diagnostics are not an API operation */ }
    };
    const attachProgress = (error) => {
      if (error && (typeof error === "object" || typeof error === "function")) {
        error.unsaved = unsaved;
        error.remaining = Math.max(0, scheduled - unsaved);
        error.indexed = latestEnumeration ? latestEnumeration.savedIds.length : 0;
        error.total = latestEnumeration ? latestEnumeration.savedIds.length : 0;
      }
      return error;
    };
    const pace = async () => {
      if (lastRequestAt !== null && boundedDelay > 0) {
        const wait = Math.max(0, boundedDelay - (now() - lastRequestAt));
        if (wait > 0) await sleepImpl(wait);
      }
    };

    function startWorker() {
      if (worker || stopped) return worker;
      // Keep one worker alive while favorites is being indexed. A worker that
      // exits whenever the queue is momentarily empty would strand IDs from a
      // later page: schedule() would see the old, already-resolved promise.
      worker = (async () => {
        while (!stopped) {
          if (queue.length === 0) {
            if (indexingDone) return;
            await new Promise((resolve) => { wakeWorker = resolve; });
            wakeWorker = null;
            continue;
          }
          assertCurrentProfile();
          if (externalSignal && externalSignal.aborted) throw cancelledError();
          const id = queue.shift();
          notifyQueueWaiters();
          await pace();
          assertCurrentProfile();
          if (externalSignal && externalSignal.aborted) throw cancelledError();
          if (stopped) return;
          lastRequestAt = now();
          await postUnsave(fetchImpl, context, id, requestSettings);
          unsaved += 1;
          notify({
            stage: "unsaving",
            current: unsaved,
            total: scheduled,
            unsaved,
            remaining: Math.max(0, scheduled - unsaved),
            indexed: latestEnumeration ? latestEnumeration.savedIds.length : 0
          });
        }
      })().catch((error) => fail(error));
      return worker;
    }

    function schedule(ids) {
      if (stopped || terminalError) return;
      for (const id of ids) {
        if (scheduledIds.has(id)) continue;
        scheduledIds.add(id);
        queue.push(id);
        scheduled += 1;
      }
      if (queue.length > 0) {
        startWorker();
        wake();
      }
    }

    async function waitForQueueDrain() {
      while (!stopped && queue.length > 100) {
        await new Promise((resolve) => queueWaiters.add(resolve));
      }
    }

    function enumerationFor(update, ids) {
      const collectionErrors = update.collectionErrors || [];
      return {
        complete: false,
        partial: true,
        streaming: true,
        indexing: true,
        favoritesPages: update.pages,
        favorites: update.savedIds.length,
        favoritesTotal: update.total || "",
        favoritesComplete: false,
        savedIds: update.savedIds.slice(),
        collectionUnionIds: update.collectionUnionIds.slice(),
        collectionItemIds: update.collectionUnionIds.slice(),
        collectionIds: (update.collectionIds || []).slice(),
        collectionComplete: collectionErrors.length === 0,
        idsToUnsave: ids.slice(),
        errors: collectionErrors.slice(),
        removeLast: quickLimit,
        keepFirst: 0,
        keepLast: 0,
        limit: quickLimit,
        bounded: quickLimit > 0,
        mode: quickLimit > 0 ? "recent" : "ranges"
      };
    }

    async function ensureConfirmed(update, ids) {
      if (confirmed || ids.length === 0 || terminalError) return;
      if (!confirmationPromise) {
        confirmationPromise = (async () => {
          const enumeration = enumerationFor(update, ids);
          let approved = settings.confirm;
          if (typeof approved === "function") approved = await approved(enumeration);
          assertCurrentProfile();
          if (externalSignal && externalSignal.aborted) throw cancelledError();
          if (approved !== true) {
            throw new CaptureError("Подтверждение удаления не получено; ничего не удалено", "CONFIRMATION_REQUIRED");
          }
          confirmed = true;
        })();
      }
      await confirmationPromise;
    }

    async function onFavoritesPage(update) {
      if (stopped || terminalError) return;
      latestEnumeration = update;
      // Quick mode is bounded by the first N Saved API IDs, before the
      // collection filter. Thus a trial can never drift into later pages.
      const saved = quickLimit > 0 ? update.savedIds.slice(0, quickLimit) : update.savedIds;
      const ids = favoritesOnly
        ? saved
        : saved.filter((id) => !update.collectionUnionIds.includes(id));
      // A trial confirms the actual bounded selection, not a smaller first
      // page. Until enough Saved IDs (or the terminal page) are available,
      // keep indexing without sending a POST.
      if (quickLimit > 0 && update.savedIds.length < quickLimit && update.hasMore) return;
      await ensureConfirmed(update, ids);
      if (stopped || terminalError) return;
      schedule(ids);
      // Keep memory bounded if POST is much slower than GET. The first page
      // still overlaps with the next GET; only a large backlog applies
      // backpressure. Wait for queue space, not for the whole worker: the
      // persistent worker intentionally remains alive between GET pages.
      if (queue.length > 100) await waitForQueueDrain();
    }

    try {
      const enumeration = await collectLists({
        ...requestSettings,
        strict: true,
        bestEffort: settings.bestEffort !== false,
        favoritesOnly,
        favoritesCandidateLimit: quickLimit,
        onFavoritesPage
      });
      latestEnumeration = {
        ...enumeration,
        collectionErrors: enumeration.errors || []
      };
      indexingDone = true;
      wake();
      notifyQueueWaiters();
      await worker;
      if (terminalError) throw terminalError;
      if (scheduled !== unsaved || queue.length > 0) {
        throw new CaptureError("Не все подтверждённые удаления завершены", "INCOMPLETE_REMOVAL");
      }
      if (enumeration.favoritesStopped && !quickLimit) {
        throw new CaptureError("Индексирование прервано; удаление остановлено", "INCOMPLETE_ENUMERATION");
      }
      const ids = Array.from(scheduledIds);
      const result = {
        ...enumeration,
        complete: enumeration.complete === true,
        partial: enumeration.complete !== true,
        streaming: true,
        indexing: false,
        idsToUnsave: ids,
        removeLast: quickLimit,
        keepFirst: 0,
        keepLast: 0,
        mode: quickLimit > 0 ? "recent" : "ranges",
        limit: quickLimit || 0,
        unsaved,
        skipped: 0,
        remaining: Math.max(0, scheduled - unsaved),
        remove: ids.length,
        kept: Math.max(0, enumeration.savedIds.length - ids.length),
        total: enumeration.savedIds.length
      };
      notify({ stage: "selected", total: result.total, remove: result.remove, kept: result.kept });
      return result;
    } catch (error) {
      if (!terminalError) fail(error);
      await worker;
      throw attachProgress(terminalError || error);
    } finally {
      if (externalSignal && typeof externalSignal.removeEventListener === "function") {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  async function removeOutsideCollections(options) {
    const settings = options || {};
    const quickLimit = normalizeRemovalCount(settings.removeLast);
    const keepFirst = normalizeRemovalCount(settings.keepFirst);
    const keepLast = normalizeRemovalCount(settings.keepLast);
    if (quickLimit > 0 && (keepFirst > 0 || keepLast > 0)) {
      throw new CaptureError("В пробном режиме оба диапазона оставляемых постов должны быть равны нулю", "INVALID_RANGE");
    }
    const fetchImpl = settings.fetchImpl || ((...args) => globalThis.fetch(...args));
    const context = settings.context ? { ...settings.context } : extractContext(
      settings.document || (typeof document !== "undefined" ? document : null),
      settings.cookieString,
      { location: settings.location }
    );
    if (!context.csrfToken) {
      context.csrfToken = readCookie("tt_csrf_token", settings.cookieString) ||
        readCookie("csrftoken", settings.cookieString);
    }
    const assertCurrentProfile = () => {
      if (settings.location) assertOwnProfile(context, settings.location);
    };

    // The UI opts into streaming explicitly. Quick mode is always bounded and
    // streaming; retention needs the complete list before ranges are selected.
    if (quickLimit > 0 ||
        (settings.bestEffort !== false && settings.stream === true && keepFirst === 0 && keepLast === 0)) {
      return removeStreaming({ ...settings, context, removeLast: quickLimit }, context);
    }

    // This completes the GET walk before confirmation and before the first
    // POST. Best-effort mode may use partial collection data, and delete-all
    // may use favorites IDs returned before a structural enumeration error.
    // No POST is sent until the user has explicitly confirmed that risk.
    const enumeration = await enumerateForUnsave({ ...settings, context });
    assertCurrentProfile();
    const selection = { removeLast: quickLimit, keepFirst, keepLast };
    const selectedSavedIds = selectIdsForRemoval(enumeration.savedIds, selection);
    const ids = settings.favoritesOnly
      ? selectedSavedIds
      : selectIdsOutsideCollections(selectedSavedIds, enumeration.collectionItemIds);
    const selectedEnumeration = {
      ...enumeration,
      ...selection,
      mode: quickLimit > 0 ? "recent" : "ranges",
      idsToUnsave: ids.slice(),
      total: enumeration.savedIds.length,
      remove: ids.length,
      kept: Math.max(0, enumeration.savedIds.length - ids.length)
    };
    if (ids.length === 0) {
      return { ...selectedEnumeration, unsaved: 0, skipped: 0, remaining: 0 };
    }

    let approved = settings.confirm;
    if (typeof approved === "function") {
      approved = await approved(selectedEnumeration);
    }
    assertCurrentProfile();
    if (approved !== true) {
      throw new CaptureError("Подтверждение удаления не получено; ничего не удалено", "CONFIRMATION_REQUIRED");
    }

    const delayMs = settings.delayMs === undefined ? 500 : Number(settings.delayMs);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new CaptureError("Некорректная пауза между удалениями", "INVALID_DELAY");
    }
    const boundedDelay = Math.min(60000, Math.round(delayMs));
    const sleepImpl = settings.sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = settings.now || Date.now;
    let lastRequestAt = null;
    let unsaved = 0;

    try {
      for (let index = 0; index < ids.length; index += 1) {
        assertCurrentProfile();
        if (settings.signal && settings.signal.aborted) {
          throw new CaptureError("Удаление отменено", "CANCELLED");
        }
        if (lastRequestAt !== null && boundedDelay > 0) {
          const wait = Math.max(0, boundedDelay - (now() - lastRequestAt));
          if (wait > 0) await sleepImpl(wait);
        }
        assertCurrentProfile();
        if (settings.signal && settings.signal.aborted) {
          throw new CaptureError("Удаление отменено", "CANCELLED");
        }
        lastRequestAt = now();
        await postUnsave(fetchImpl, context, ids[index], settings);
        unsaved += 1;
        if (settings.onProgress) {
          settings.onProgress({
            stage: "unsaving",
            current: index + 1,
            total: ids.length,
            unsaved,
            remaining: ids.length - unsaved
          });
        }
      }
    } catch (error) {
      // Do not retry an ambiguous POST: the server may already have applied
      // it. Report how many confirmed removals happened and stop immediately.
      if (error && (typeof error === "object" || typeof error === "function")) {
        error.unsaved = unsaved;
        error.remaining = ids.length - unsaved;
      }
      throw error;
    }

    return { ...selectedEnumeration, unsaved, skipped: 0, remaining: 0 };
  }

  async function removeAllFavorites(options) {
    return removeOutsideCollections({ ...(options || {}), favoritesOnly: true });
  }

  return {
    ORIGIN,
    FAVORITES_PATH,
    COLLECTIONS_PATH,
    COLLECTION_ITEMS_PATH,
    UNSAVE_PATH,
    RELEVANT_PATHS,
    CaptureError,
    CaptureRecorder,
    extractContext,
    assertOwnProfile,
    readCookie,
    itemId,
    collectionId,
    isRelevantUrl,
    pathOf,
    sanitizeUrl,
    safeResponseHeaders,
    sanitizeEntry,
    sanitizeResponseBody,
    serializeObjectResponse,
    sanitizeRequestBody,
    parseJsonPreservingIds,
    quoteLargeNumericIds,
    parseListPage,
    buildListUrl,
    buildUnsaveUrl,
    validateUnsaveResponse,
    collectLists,
    enumerateForUnsave,
    removeOutsideCollections,
    removeAllFavorites,
    removeStreaming,
    selectIdsOutsideCollections,
    selectIdsToUnsave,
    selectIdsForRemoval,
    normalizeRemovalCount,
    strictItemId,
    strictCollectionId,
    normalizePageSize,
    MAX_REMOVAL_COUNT
  };
});
