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
  const RATE_WINDOW_MS = 5 * 60 * 1000;
  const MAX_REQUESTS_PER_WINDOW = 180;
  const MAX_BACKOFF_MS = 5 * 60 * 1000;
  const PAGE_SIZE = 50;
  const MAX_PAGES = 1000;
  const MAX_KEEP_COUNT = 1000000;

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

  function normalizeCount(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return 0;
    return Math.min(MAX_KEEP_COUNT, Math.floor(number));
  }

  function selectIdsToUnsave(ids, keepFirst, keepLast) {
    const list = Array.isArray(ids) ? ids : [];
    const first = normalizeCount(keepFirst);
    const last = normalizeCount(keepLast);

    // The ranges are allowed to overlap. If together they cover the list,
    // keeping everything is safer than deleting an arbitrary middle item.
    if (first + last >= list.length) return [];
    return list.slice(first, list.length - last);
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

  function idString(value) {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string" && value.trim()) return value.trim();
    return "";
  }

  function extractMediaId(item) {
    if (!item || typeof item !== "object") return idString(item);

    if (typeof item.media === "string" || typeof item.media === "number") {
      return idString(item.media);
    }

    const candidates = [item.media, item.node, item.media_item, item];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      for (const key of ["pk", "media_id", "mediaId", "id"]) {
        const id = idString(candidate[key]);
        if (id) return id;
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
      this.delayMs = normalizeDelay(settings.delayMs === undefined ? DEFAULT_DELAY_MS : settings.delayMs);
      this.keepFirst = normalizeCount(settings.keepFirst === undefined ? 0 : settings.keepFirst);
      this.keepLast = normalizeCount(settings.keepLast === undefined ? 0 : settings.keepLast);
      this.windowMs = settings.windowMs || RATE_WINDOW_MS;
      this.maxRequestsPerWindow = settings.maxRequestsPerWindow || MAX_REQUESTS_PER_WINDOW;
      this.sleepImpl = settings.sleepImpl || null;
      this.now = settings.now || Date.now;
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

    async pace() {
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
          wait = Math.max(wait, this.delayMs - (now - this.lastRequestAt));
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
      let lastError = null;

      for (let attempt = 0; attempt < 4; attempt += 1) {
        this.throwIfCancelled();
        await this.pace();

        let response;
        try {
          response = await this.fetchImpl(BASE_URL + path, {
            method,
            credentials: "include",
            cache: "no-store",
            headers: this.headers(method),
            body: method === "GET" ? undefined : (settings.body || "")
          });
        } catch (error) {
          throw new UnsaverError(`Не удалось связаться с Instagram: ${error.message}`);
        }

        const status = response.status;
        if (status === 429) {
          lastError = new UnsaverError("Instagram ограничил частоту запросов (HTTP 429)", 429);
          if (attempt >= 3) throw lastError;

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

        const text = await response.text();
        if (!text) return {};

        let data;
        try {
          data = JSON.parse(text);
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

    async listAll(onProgress) {
      const ids = [];
      const seenIds = new Set();
      const seenCursors = new Set();
      let cursor = "";

      for (let page = 0; page < MAX_PAGES; page += 1) {
        this.throwIfCancelled();
        const query = `page_size=${PAGE_SIZE}${cursor ? `&max_id=${encodeURIComponent(cursor)}` : ""}`;
        const payload = await this.request(`/api/v1/feed/saved/posts/?${query}`, {
          method: "GET",
          expectJson: true
        });
        const parsed = parseSavedPage(payload);

        for (const item of parsed.items) {
          const id = extractMediaId(item);
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            ids.push(id);
          }
        }

        if (onProgress) {
          onProgress({ stage: "listing", page: page + 1, count: ids.length });
        }

        if (!parsed.hasMore) return ids;
        if (!parsed.nextMaxId) {
          throw new UnsaverError("Instagram не вернул курсор для следующей страницы списка");
        }
        if (seenCursors.has(parsed.nextMaxId)) {
          throw new UnsaverError("Instagram вернул повторяющийся курсор пагинации");
        }

        seenCursors.add(parsed.nextMaxId);
        cursor = parsed.nextMaxId;
      }

      throw new UnsaverError("Список сохранённых публикаций слишком большой или пагинация не завершается");
    }

    async run(onProgress) {
      this.throwIfCancelled();
      if (!this.getCsrfToken()) {
        throw new UnsaverError("Не найден csrftoken. Обновите Instagram и убедитесь, что вы вошли в аккаунт");
      }

      const ids = await this.listAll(onProgress);
      const idsToUnsave = selectIdsToUnsave(ids, this.keepFirst, this.keepLast);
      const kept = ids.length - idsToUnsave.length;

      if (onProgress) {
        onProgress({
          stage: "selected",
          total: ids.length,
          remove: idsToUnsave.length,
          kept
        });
      }

      let unsaved = 0;
      let skipped = 0;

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
          await this.request(`/api/v1/web/save/${encodeURIComponent(id)}/unsave/`, {
            method: "POST",
            body: "",
            expectJson: false
          });
          unsaved += 1;
        } catch (error) {
          // An item can disappear between listing and unsaving. Count that separately.
          if (error.status === 404) {
            skipped += 1;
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
        throw new UnsaverError("Instagram вернул HTTP 404 для всех выбранных публикаций. Проверьте, что API не изменился");
      }

      return {
        total: ids.length,
        remove: idsToUnsave.length,
        kept,
        unsaved,
        skipped
      };
    }
  }

  return {
    APP_ID,
    BASE_URL,
    DEFAULT_DELAY_MS,
    MAX_KEEP_COUNT,
    MAX_REQUESTS_PER_WINDOW,
    RATE_WINDOW_MS,
    CancelledError,
    UnsaverError,
    UnsaverClient,
    extractMediaId,
    normalizeCount,
    normalizeDelay,
    parseRetryAfter,
    parseSavedPage,
    readCookie,
    selectIdsToUnsave
  };
});
