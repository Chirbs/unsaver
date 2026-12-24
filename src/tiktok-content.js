(() => {
  "use strict";

  const Core = globalThis.TikTokCaptureCore;
  if (!Core || globalThis.__unsaverTikTokCaptureLoaded) return;
  globalThis.__unsaverTikTokCaptureLoaded = true;

  const PANEL_ID = "unsaver-tiktok-capture-panel";
  const SETTINGS_MESSAGE = "unsaver-tiktok-settings";
  const recorder = new Core.CaptureRecorder({ enabled: false });
  const state = {
    busy: false,
    starting: false,
    complete: false,
    requireRemoval: true,
    requireCollections: true,
    errors: [],
    lastResult: null,
    controller: null,
    panel: null,
    dismissedPath: "",
    settings: { keepFirst: 0, keepLast: 0, removeLast: 0 },
    settingsReady: null,
    settingsReadyTimer: null,
    resolveSettingsReady: null,
    settingsReadyPending: false
  };

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function updatePanelInputs() {
    if (!state.panel) return;
    state.panel.keepFirstInput.value = String(state.settings.keepFirst);
    state.panel.keepLastInput.value = String(state.settings.keepLast);
    state.panel.removeLastInput.value = String(state.settings.removeLast);
  }

  function readCountInput(input, label) {
    const raw = String(input.value).trim();
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < 0 || value > Core.MAX_REMOVAL_COUNT) {
      throw new Error(`${label}: укажите целое число от 0 до ${Core.MAX_REMOVAL_COUNT}`);
    }
    return value;
  }

  function readPanelSettings() {
    if (!state.panel) return { ...state.settings };
    try {
      const settings = {
        keepFirst: readCountInput(state.panel.keepFirstInput, "TikTok keepFirst"),
        keepLast: readCountInput(state.panel.keepLastInput, "TikTok keepLast"),
        removeLast: readCountInput(state.panel.removeLastInput, "TikTok пробный режим")
      };
      if (settings.removeLast > 0 && (settings.keepFirst > 0 || settings.keepLast > 0)) {
        throw new Error("Для TikTok пробного режима оба диапазона оставляемых постов должны быть 0");
      }
      state.settings = settings;
      return { ...settings };
    } catch (error) {
      setStatus(error.message, true);
      return null;
    }
  }

  function postSettingsMessage(message) {
    try {
      const origin = typeof location !== "undefined" && location.origin && location.origin !== "null"
        ? location.origin
        : "*";
      window.postMessage({ source: SETTINGS_MESSAGE, ...message }, origin);
    } catch (_) {
      // The isolated-world bridge is optional; panel-local settings still work.
    }
  }

  function finishSettingsLoad() {
    if (!state.settingsReadyPending) return;
    state.settingsReadyPending = false;
    if (state.settingsReadyTimer) clearTimeout(state.settingsReadyTimer);
    state.settingsReadyTimer = null;
    const resolve = state.resolveSettingsReady;
    state.resolveSettingsReady = null;
    if (resolve) resolve();
  }

  function normalizeSettings(values) {
    if (!values || typeof values !== "object") return null;
    const settings = {};
    for (const [key, storedKey] of [
      ["keepFirst", "tiktokKeepFirst"],
      ["keepLast", "tiktokKeepLast"],
      ["removeLast", "tiktokRemoveLast"]
    ]) {
      const value = Number(values[storedKey]);
      if (!Number.isInteger(value) || value < 0) return null;
      settings[key] = Math.min(Core.MAX_REMOVAL_COUNT, value);
    }
    return settings;
  }

  function applyStoredSettings(values) {
    const settings = normalizeSettings(values);
    if (!settings || state.busy) return false;
    state.settings = settings;
    updatePanelInputs();
    return true;
  }

  function handleSettingsMessage(event) {
    if (event.origin && event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.source !== SETTINGS_MESSAGE || data.kind !== "settings") return;
    if (applyStoredSettings(data.settings)) finishSettingsLoad();
  }

  function persistSettings() {
    const settings = {
      tiktokKeepFirst: state.settings.keepFirst,
      tiktokKeepLast: state.settings.keepLast,
      tiktokRemoveLast: state.settings.removeLast
    };
    if (globalThis.chrome && chrome.storage && chrome.storage.local) {
      try {
        const result = chrome.storage.local.set(settings);
        if (result && result.catch) result.catch(() => {});
      } catch (_) {
        // Keep the in-memory panel value if storage is temporarily unavailable.
      }
      return;
    }
    postSettingsMessage({ kind: "save", settings });
  }

  async function loadSettings() {
    if (globalThis.chrome && chrome.storage && chrome.storage.local) {
      try {
        const stored = await chrome.storage.local.get({
          tiktokKeepFirst: 0,
          tiktokKeepLast: 0,
          tiktokRemoveLast: 0
        });
        applyStoredSettings(stored);
      } catch (_) {
        // Defaults remain usable if storage is temporarily unavailable.
      }
      finishSettingsLoad();
      return;
    }
    // MAIN-world content scripts do not expose chrome.storage. The companion
    // isolated script answers this request and pushes later storage changes.
    postSettingsMessage({ kind: "request" });
  }

  function setStatus(text, isError) {
    if (!state.panel) return;
    state.panel.status.textContent = text;
    state.panel.status.classList.toggle("unsaver-tiktok-error", Boolean(isError));
  }

  function updateButtons() {
    if (!state.panel) return;
    const locked = state.busy || state.starting;
    state.panel.downloadButton.disabled = state.starting || recorder.entries.length === 0;
    state.panel.startButton.disabled = locked;
    state.panel.manualButton.disabled = locked;
    state.panel.deleteButton.disabled = locked;
    state.panel.deleteAllButton.disabled = locked;
    for (const input of [state.panel.keepFirstInput, state.panel.keepLastInput, state.panel.removeLastInput]) {
      input.disabled = locked;
    }
  }

  function requestUrl(input, init) {
    try {
      if (typeof input === "string") return input;
      if (input && typeof input.url === "string") return input.url;
      if (input instanceof URL) return input.toString();
    } catch (_) {
      // The recorder will ignore an invalid URL.
    }
    return init && init.url ? String(init.url) : "";
  }

  function requestMethod(input, init) {
    const method = init && init.method
      ? init.method
      : (input && input.method ? input.method : "GET");
    return String(method || "GET").toUpperCase();
  }

  function requestHeaders(input, init) {
    try {
      if (init && init.headers) return init.headers;
      if (input && input.headers) return input.headers;
    } catch (_) {
      // Header getters are diagnostics only.
    }
    return null;
  }

  async function captureRequestBody(input, init) {
    if (init && init.body !== undefined) return init.body;
    if (input && typeof input === "object" && typeof input.clone === "function" &&
        String(input.method || "GET").toUpperCase() !== "GET") {
      try {
        return await input.clone().text();
      } catch (_) {
        return "";
      }
    }
    return "";
  }

  function recordResponse(url, method, response, body, headers, requestBody, bodyOmitted) {
    if (!recorder.enabled || recorder.captureHostRequests === false || !Core.isRelevantUrl(url)) return;
    let contentType = "";
    try {
      contentType = response && response.headers && response.headers.get
        ? response.headers.get("content-type") || ""
        : "";
    } catch (_) {
      // A missing content type does not prevent capturing the body.
    }
    try {
      recorder.add({
        url,
        method,
        status: response ? response.status : 0,
        contentType,
        body: body || "",
        bodyOmitted: Boolean(bodyOmitted),
        headers,
        responseHeaders: response && response.headers,
        requestBody
      });
    } catch (_) {
      // A diagnostics failure must not replace the host page's response.
    }
    try {
      updateButtons();
    } catch (_) {
      // The host page must not be affected by panel state errors.
    }
  }

  function installFetchHook() {
    if (typeof window.fetch !== "function" || window.fetch.__unsaverTikTokCaptureHook) return;
    const original = window.fetch;
    const wrapped = function (input, init) {
      const url = requestUrl(input, init);
      const method = requestMethod(input, init);
      const relevant = recorder.enabled && recorder.captureHostRequests !== false &&
        Core.isRelevantUrl(url) && !(init && init.__unsaverCaptureSkipHook);
      if (!relevant) {
        // Automatic capture and removal already record their own responses.
        // Return the page/SDK fetch and its Promise unchanged in that case;
        // an extra async wrapper can interfere with TikTok's signer.
        return original.apply(this, arguments);
      }

      const receiver = this;
      const args = arguments;
      return (async () => {
        let capturedRequestBody = "";
        try {
          capturedRequestBody = await captureRequestBody(input, init);
        } catch (_) {
          // Request metadata is optional; never block the original fetch.
        }

        let response;
        try {
          response = await original.apply(receiver, args);
        } catch (error) {
          try {
            recordResponse(url, method, null, "", requestHeaders(input, init), capturedRequestBody, true);
          } catch (_) {
            // Preserve the original network error.
          }
          throw error;
        }

        try {
          let body = "";
          let bodyOmitted = false;
          try {
            body = await response.clone().text();
          } catch (_) {
            // Keep the original response even if its clone cannot be read.
            bodyOmitted = true;
          }
          if (!body) bodyOmitted = true;
          recordResponse(
            url,
            method,
            response,
            body,
            requestHeaders(input, init),
            capturedRequestBody,
            bodyOmitted
          );
        } catch (_) {
          // Capture is best-effort and must never replace a successful response.
        }
        return response;
      })();
    };
    wrapped.__unsaverTikTokCaptureHook = true;
    try {
      window.fetch = wrapped;
    } catch (_) {
      // Some hardened pages disallow replacing fetch; manual DevTools export
      // remains possible, and the panel will report that no entries arrived.
    }
  }

  function installXhrHook() {
    if (typeof XMLHttpRequest === "undefined" || XMLHttpRequest.prototype.__unsaverTikTokCaptureHook) return;
    const prototype = XMLHttpRequest.prototype;
    const originalOpen = prototype.open;
    const originalSend = prototype.send;

    prototype.open = function (method, url) {
      this.__unsaverTikTokRequest = {
        method: String(method || "GET").toUpperCase(),
        url: String(url || "")
      };
      if (!this.__unsaverTikTokLoadHook) {
        this.__unsaverTikTokLoadHook = true;
        this.addEventListener("load", () => {
          const info = this.__unsaverTikTokRequest || {};
          if (!recorder.enabled || recorder.captureHostRequests === false || !Core.isRelevantUrl(info.url)) return;
          let body = "";
          let bodyOmitted = false;
          try {
            body = this.responseText || "";
          } catch (_) {
            // responseText is unavailable for some responseType values.
          }
          let contentType = "";
          let errorCode = "";
          try {
            contentType = this.getResponseHeader("content-type") || "";
            errorCode = this.getResponseHeader("bd-tt-error-code") || "";
          } catch (_) {
            // Ignore header access errors.
          }
          if (!body && typeof this.response === "string") {
            body = this.response;
          } else if (!body && this.response && typeof this.response === "object") {
            const responseType = String(this.responseType || "");
            if (responseType && responseType !== "text" && responseType !== "json") {
              // Blob, ArrayBuffer and Document responses are not JSON API bodies.
              bodyOmitted = true;
            } else if (typeof Core.serializeObjectResponse === "function") {
              const serialized = Core.serializeObjectResponse(this.response);
              body = serialized.body;
              bodyOmitted = serialized.bodyOmitted;
            } else {
              bodyOmitted = true;
            }
          }
          if (!body) bodyOmitted = true;
          try {
            recorder.add({
              url: info.url,
              method: info.method,
              status: this.status,
              contentType,
              body,
              bodyOmitted,
              responseHeaders: { "bd-tt-error-code": errorCode },
              requestBody: this.__unsaverTikTokRequestBody
            });
          } catch (_) {
            // Do not interfere with the page's XHR lifecycle.
          }
          try {
            updateButtons();
          } catch (_) {
            // Panel diagnostics must not affect the XHR lifecycle.
          }
        });
      }
      return originalOpen.apply(this, arguments);
    };

    prototype.send = function (body) {
      this.__unsaverTikTokRequestBody = body;
      return originalSend.apply(this, arguments);
    };

    prototype.__unsaverTikTokCaptureHook = true;
  }

  function makeButton(text, className) {
    const button = element("button", text, className);
    button.type = "button";
    return button;
  }

  function makeNumberInput(id, value) {
    const input = element("input", undefined, "unsaver-tiktok-count-input");
    input.id = id;
    input.type = "number";
    input.min = "0";
    input.max = String(Core.MAX_REMOVAL_COUNT);
    input.step = "1";
    input.value = String(value);
    input.inputMode = "numeric";
    return input;
  }

  function removePanel() {
    if (state.panel && state.panel.host) state.panel.host.remove();
    state.panel = null;
  }

  function createPanel() {
    if (state.panel || !document.body) return;
    const host = element("div");
    host.id = PANEL_ID;
    const box = element("section", undefined, "unsaver-tiktok-box");
    box.setAttribute("aria-label", "Unsaver TikTok capture");

    const header = element("div", undefined, "unsaver-tiktok-header");
    header.append(
      element("strong", "Unsaver", "unsaver-tiktok-title"),
      element("span", "TikTok · сбор ответов", "unsaver-tiktok-subtitle")
    );

    const keepSettings = element("div", undefined, "unsaver-tiktok-keep-settings");
    keepSettings.append(element("span", "TikTok: оставить в Saved", "unsaver-tiktok-keep-title"));
    const keepFirstLabel = element("label", "keepFirst — конец Saved API", "unsaver-tiktok-count-label");
    keepFirstLabel.htmlFor = "unsaver-tiktok-keep-first";
    const keepFirstInput = makeNumberInput("unsaver-tiktok-keep-first", state.settings.keepFirst);
    const keepFirstRow = element("div", undefined, "unsaver-tiktok-count-row");
    keepFirstRow.append(keepFirstLabel, keepFirstInput);
    const keepLastLabel = element("label", "keepLast — начало Saved API", "unsaver-tiktok-count-label");
    keepLastLabel.htmlFor = "unsaver-tiktok-keep-last";
    const keepLastInput = makeNumberInput("unsaver-tiktok-keep-last", state.settings.keepLast);
    const keepLastRow = element("div", undefined, "unsaver-tiktok-count-row");
    keepLastRow.append(keepLastLabel, keepLastInput);
    keepSettings.append(keepFirstRow, keepLastRow);

    const quickSettings = element("div", undefined, "unsaver-tiktok-quick-settings");
    const quickLabel = element("label", "Пробный режим: удалить только первые", "unsaver-tiktok-count-label");
    quickLabel.htmlFor = "unsaver-tiktok-remove-last";
    const removeLastInput = makeNumberInput("unsaver-tiktok-remove-last", state.settings.removeLast);
    const quickRow = element("div", undefined, "unsaver-tiktok-count-row");
    quickRow.append(quickLabel, removeLastInput);
    quickSettings.append(quickRow);
    quickSettings.append(element(
      "p",
      "0 — обычный режим. Например, 5 ограничит запуск пятью первыми ID в порядке Saved API. Для пробного режима оба диапазона должны быть 0.",
      "unsaver-tiktok-note"
    ));

    const status = element(
      "p",
      "Нажмите «Собрать списки» для capture, «Удалить всё (кроме коллекций)» для best-effort удаления или «Удалить вообще всё» для удаления всех saved ID без проверки коллекций.",
      "unsaver-tiktok-status"
    );
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    const actions = element("div", undefined, "unsaver-tiktok-actions");
    const startButton = makeButton("Собрать списки", "unsaver-tiktok-primary");
    const deleteButton = makeButton("Удалить всё (кроме коллекций)", "unsaver-tiktok-danger");
    const deleteAllButton = makeButton("Удалить вообще всё", "unsaver-tiktok-danger");
    const manualButton = makeButton("Ручная запись", "unsaver-tiktok-secondary");
    const downloadButton = makeButton("Скачать JSON", "unsaver-tiktok-secondary");
    const hideButton = makeButton("Скрыть", "unsaver-tiktok-secondary");
    downloadButton.disabled = true;
    actions.append(startButton, deleteButton, deleteAllButton, manualButton, downloadButton, hideButton);

    const instructions = element("ol", undefined, "unsaver-tiktok-instructions");
    for (const text of [
      "Откройте свой профиль TikTok, не чужой.",
      "Нажмите «Собрать списки» и подождите: расширение само проходит все страницы favorites и коллекций. Ручной скролл не нужен. Кнопка делает только GET-запросы и не удаляет посты.",
      "«Ручная запись» доступна только как запасной вариант при явной ошибке TikTok. Если automatic-сбор неполный, JSON останется с complete:false; не выдавайте его за полный.",
      "«Удалить всё (кроме коллекций)» исключает известные ID из коллекций. При разрешённой best-effort ошибке чтения коллекций непроверенные видео могут быть удалены даже если они в коллекции; другое предупреждение требует подтверждения.",
      "При обычном удалении favorites индексируются страница за страницей, а подтверждённые POST отправляются сразу, без ожидания всего списка. Пробный режим останавливает индексирование после нужного числа ID; диапазоны оставляемых постов применяются к полному списку.",
      "«Удалить вообще всё» читает только favorites и удаляет все полученные saved ID без запросов к коллекциям и без их исключения. Если список неполный, будет отдельное предупреждение: непрочитанные посты могут остаться. Оба действия требуют подтверждения; неудачный POST останавливает следующие удаления без повтора.",
      "Нажмите «Скачать JSON» и пришлите полученный файл. Cookie и токены в него не попадут."
    ]) {
      instructions.append(element("li", text));
    }

    const note = element(
      "p",
      "«Собрать списки» не вызывает /api/item/collect/ и ничего не удаляет. Обе кнопки удаления требуют подтверждения. Best-effort может пропускать ошибки чтения коллекций и удалять видео из коллекций; сами коллекции не удаляются. Явные ошибки TikTok и неудачный POST останавливают операцию без повтора. В delete-all неполный favorites требует отдельного предупреждения; без подтверждения POST не выполняется. Частичный JSON тоже можно прислать.",
      "unsaver-tiktok-note"
    );

    box.append(header, keepSettings, quickSettings, status, actions, instructions, note);
    host.append(box);
    document.body.append(host);
    state.panel = {
      host,
      status,
      startButton,
      deleteButton,
      deleteAllButton,
      manualButton,
      downloadButton,
      hideButton,
      keepFirstInput,
      keepLastInput,
      removeLastInput
    };
    updateButtons();
    updatePanelInputs();

    startButton.addEventListener("click", startAutomatic);
    deleteButton.addEventListener("click", () => startRemoval("outside"));
    deleteAllButton.addEventListener("click", () => startRemoval("all"));
    manualButton.addEventListener("click", startManual);
    downloadButton.addEventListener("click", downloadReport);
    for (const input of [keepFirstInput, keepLastInput, removeLastInput]) {
      input.addEventListener("change", () => {
        if (readPanelSettings()) persistSettings();
      });
    }
    hideButton.addEventListener("click", () => {
      if (state.busy || state.starting) {
        setStatus("Дождитесь текущего запроса или перезагрузите страницу.", true);
        return;
      }
      state.dismissedPath = location.pathname;
      removePanel();
    });
  }

  async function waitForSettingsBeforeStart() {
    if (state.busy || state.starting) return false;
    state.starting = true;
    updateButtons();
    try {
      if (state.settingsReady) {
        try { await state.settingsReady; } catch (_) { /* use panel defaults */ }
      }
    } finally {
      state.starting = false;
      updateButtons();
    }
    return true;
  }

  function startManual() {
    if (state.busy || state.starting) return;
    if (state.controller) state.controller.abort();
    recorder.clear();
    recorder.enabled = true;
    recorder.captureHostRequests = true;
    state.complete = false;
    state.requireRemoval = false;
    state.requireCollections = true;
    state.errors = [];
    state.lastResult = null;
    setStatus("Ручная запись включена. Откройте TikTok: Favorites → Posts/Collections, все папки включая Download. Для removal нажмите закладку одного тестового поста.");
    updateButtons();
  }

  async function startAutomatic() {
    if (state.busy || state.starting) return;
    if (!(await waitForSettingsBeforeStart())) return;
    if (state.busy || state.starting) return;
    if (state.controller) state.controller.abort();
    recorder.clear();
    recorder.enabled = true;
    // Only responses from our sequential GET walk belong to this run. TikTok's
    // own page requests can otherwise duplicate pages and evict earlier ones.
    recorder.captureHostRequests = false;
    state.complete = false;
    state.requireRemoval = false;
    state.requireCollections = true;
    state.errors = [];
    state.lastResult = null;
    state.busy = true;
    state.controller = new AbortController();
    const controller = state.controller;
    setStatus("Собираю список коллекций, содержимое каждой коллекции и избранное…");
    updateButtons();

    try {
      const result = await Core.collectLists({
        // Resolve fetch for every request. TikTok may install its signing
        // wrapper after this panel starts; binding the old function would
        // bypass that wrapper and send an unsigned API request.
        fetchImpl: (...args) => window.fetch(...args),
        document,
        location,
        signal: controller.signal,
        onResponse: (entry) => {
          if (state.controller !== controller) return;
          recorder.add(entry);
          updateButtons();
        },
        onProgress: (update) => {
          if (state.busy && state.controller === controller) {
            const label = update.kind === "collections"
              ? "коллекции"
              : (update.kind === "collectionItems" ? "содержимое коллекций" : "избранное");
            setStatus(`Читаю ${label}: страница ${update.pages}, элементов ${update.count}…`);
          }
        }
      });
      if (state.controller !== controller) return;
      state.lastResult = result;
      state.complete = result.complete;
      state.errors = result.errors || [];
      if (result.complete) {
        setStatus(`Списки собраны автоматически: коллекций ${result.collections}, страниц избранного ${result.favoritesPages}, видео ${result.favorites}${result.favoritesTotal ? ` из ${result.favoritesTotal}` : ""}. Ничего не удалено и POST не отправлялся. Можно скачать JSON.`);
      } else {
        setStatus(`Automatic-сбор частичный: коллекций ${result.collections}, избранное ${result.favorites}${result.favoritesTotal ? ` из ${result.favoritesTotal}` : ""} (${result.favoritesPages} стр.), ошибок ${state.errors.length}. JSON будет с complete:false; ничего не удалено. Пришлите его для диагностики.`);
      }
    } catch (error) {
      if (state.controller !== controller) return;
      const message = error && error.name === "CaptureError" && error.code === "CANCELLED"
        ? "Сбор отменён."
        : `Автоматический сбор не удался: ${error && error.message ? error.message : "неизвестная ошибка"}. Ничего не удалено; частичный JSON можно прислать для диагностики.`;
      state.errors = [{ code: error && error.code ? error.code : "CAPTURE_ERROR", message }];
      setStatus(message, true);
    } finally {
      if (state.controller === controller) {
        state.busy = false;
        state.controller = null;
        updateButtons();
      }
    }
  }

  async function startRemoval(mode) {
    const deleteAll = mode === "all";
    if (state.busy || state.starting) return;
    if (!(await waitForSettingsBeforeStart())) return;
    if (state.busy || state.starting) return;
    const removalSettings = readPanelSettings();
    if (!removalSettings) return;
    if (state.controller) state.controller.abort();
    recorder.clear();
    recorder.enabled = true;
    recorder.captureHostRequests = false;
    state.complete = false;
    state.requireRemoval = true;
    state.requireCollections = !deleteAll;
    state.errors = [];
    state.lastResult = null;
    state.busy = true;
    state.controller = new AbortController();
    const controller = state.controller;
    const quick = removalSettings.removeLast > 0;
    const retention = removalSettings.keepFirst > 0 || removalSettings.keepLast > 0;
    setStatus(quick
      ? `Пробный режим: индексирую не более ${removalSettings.removeLast} Saved ID. POST будет отправлен после подтверждения точного ограничения.`
      : retention
        ? "Собираю полный Saved-список для диапазонов оставляемых постов. POST будет отправлен только после подтверждения."
        : deleteAll
          ? "Индексирую только favorites и начну удаление сразу после подтверждения, не дожидаясь последних страниц. Коллекции не проверяются."
          : "Сначала проверяю коллекции, затем индексирую favorites и начну удаление сразу после подтверждения.");
    updateButtons();

    try {
      const remove = deleteAll ? Core.removeAllFavorites : Core.removeOutsideCollections;
      const result = await remove({
        // Do not capture the pre-SDK fetch function here. The page can install
        // its request signer while enumeration or confirmation is in progress.
        fetchImpl: (...args) => window.fetch(...args),
        bestEffort: true,
        document,
        location,
        signal: controller.signal,
        delayMs: 500,
        stream: true,
        keepFirst: removalSettings.keepFirst,
        keepLast: removalSettings.keepLast,
        removeLast: removalSettings.removeLast,
        onResponse: (entry) => {
          if (state.controller !== controller) return;
          recorder.add(entry);
          updateButtons();
        },
        onProgress: (update) => {
          if (state.controller !== controller) return;
          if (update.kind) {
            const label = update.kind === "collections"
              ? "коллекции"
              : (update.kind === "collectionItems" ? "содержимое коллекций" : "избранное");
            setStatus(update.streaming
              ? `Индексирую ${label}: страница ${update.pages}, элементов ${update.count}; удаление идёт параллельно…`
              : `Проверяю ${label}: страница ${update.pages}, элементов ${update.count}…`);
          } else if (update.stage === "unsaving") {
            setStatus(`Подтверждено удалений: ${update.unsaved}; в очереди/осталось ${update.remaining}${update.indexed ? `; проиндексировано ${update.indexed}` : ""}…`);
          }
        },
        confirm: async (enumeration) => {
          if (state.controller !== controller) return false;
          const count = enumeration.idsToUnsave.length;
          if (enumeration.streaming === true) {
            const quick = enumeration.removeLast > 0;
            const collectionWarning = !deleteAll && (enumeration.collectionComplete === false ||
              (enumeration.errors || []).length > 0);
            const modeText = quick
              ? `Пробный режим: лимит ${enumeration.removeLast} Saved ID; сейчас кандидатов: ${count}, проиндексировано Saved ID: ${enumeration.savedIds.length}. Индексирование остановится после достижения ограничения; остальной список не будет прочитан.`
              : `Сейчас найдено кандидатов: ${count}; проиндексировано Saved ID: ${enumeration.savedIds.length}. Подтверждаете параллельный режим: по мере индексации следующих страниц будут удаляться все найденные кандидаты, а не только эти ${count}.`;
            return window.confirm(
              `${modeText}\n\n` +
              (deleteAll
                ? "Коллекции не проверяются, ID из коллекций не исключаются. Сами коллекции не удаляются.\n\n"
                : "Известные ID из коллекций исключаются. " +
                  (collectionWarning
                    ? "Union коллекций неполный: некоторые видео могут быть удалены даже если они в коллекции.\n\n"
                    : "Коллекции проверены до начала потокового favorites.\n\n")) +
              (quick ? "" : "Если индексирование завершится неполным ответом TikTok, будут удалены только уже проиндексированные ID; непрочитанные посты могут остаться.\n\n") +
              "Это изменит ваш аккаунт TikTok и не может быть отменено расширением. При неудачном или неопределённом POST следующие POST остановятся без автоматического повтора. Продолжить?"
            );
          }
          const retentionText = (enumeration.keepFirst > 0 || enumeration.keepLast > 0)
            ? `Диапазоны оставляемых постов: keepFirst (конец Saved API) ${enumeration.keepFirst || 0}, keepLast (начало Saved API) ${enumeration.keepLast || 0}.\n\n`
            : "";
          if (deleteAll) {
            const incomplete = enumeration.complete !== true;
            const partialWarning = incomplete
              ? `Внимание: список избранного прочитан неполностью${enumeration.favoritesTotal ? ` (${enumeration.savedIds.length} из ${enumeration.favoritesTotal})` : ""}. Будут удалены только ${count} уже полученных saved ID; остальные посты могут остаться.\n\n`
              : "";
            return window.confirm(
              retentionText +
              (incomplete
                ? `Будут удалены все полученные saved ID: ${count}.\n\n`
                : `Будут удалены ВСЕ сохранённые посты: ${count}.\n\n`) +
              partialWarning +
              "Коллекции не проверяются, ID из коллекций не исключаются. Видео, входящие в коллекции, также будут удалены из избранного. Сами коллекции не удаляются. Это изменит ваш аккаунт TikTok и не может быть отменено расширением.\n\n" +
              "При неудачном POST следующие удаления остановятся без повтора. Продолжить?"
            );
          }
          const incomplete = enumeration.complete !== true;
          return window.confirm(
            retentionText +
            (incomplete
              ? "Сбор коллекций неполный. Best-effort обходит ошибку только после вашего подтверждения.\n\n"
              : "Полный union коллекций получен.\n\n") +
            `Saved ID: ${enumeration.savedIds.length}; известных ID в коллекциях: ${enumeration.collectionUnionIds.length}; для удаления: ${count}.\n\n` +
            "Известные ID из коллекций исключаются из списка удаления. " +
            (incomplete
              ? "Если union неполный, видео, отсутствующие в полученных данных, могут быть удалены даже если они в коллекции. "
              : "Будут удалены сохранённые посты, отсутствующие во всех коллекциях, включая private и Download. ") +
            "Сами коллекции не удаляются. Это изменит ваш аккаунт TikTok и не может быть отменено расширением.\n\n" +
            "При неудачном POST следующие удаления остановятся без повтора. Продолжить?"
          );
        }
      });
      if (state.controller !== controller) return;
      state.lastResult = result;
      const errors = result.errors || [];
      const quickResult = result.removeLast > 0;
      const warnings = errors.length > 0 || (!quickResult && result.complete !== true);
      state.complete = result.complete === true;
      state.errors = errors;
      if (quickResult && errors.length === 0) {
        const boundReached = result.favoritesLimitReached === true;
        setStatus(`Пробный режим завершён: подтверждено удаление ${result.unsaved} из не более ${result.removeLast}. Индексировано ${result.total}; ${boundReached ? "остальные страницы не запрашивались после ограничения." : "достигнут конец доступного списка до ограничения."}`);
      } else if (warnings) {
        setStatus(
          `Best-effort завершён с предупреждениями: подтверждено удаление ${result.unsaved}. ` +
          (deleteAll
            ? "Коллекции не проверялись; неполный или ошибочный ответ мог оставить часть избранного."
            : "Неполные данные могут затронуть видео в коллекциях."),
          true
        );
      } else if (result.unsaved === 0) {
        setStatus(deleteAll
          ? `Кандидатов для удаления нет. Оставлено ${result.kept || 0}; ничего не удалено.`
          : `Сбор завершён; кандидатов для удаления нет. Оставлено ${result.kept || 0}; ничего не удалено.`);
      } else {
        setStatus(deleteAll
          ? `Готово: удалено ${result.unsaved} сохранённых постов. Оставлено ${result.kept || 0}. Коллекции не проверялись.`
          : `Готово: подтверждено удаление ${result.unsaved} публикаций. Оставлено ${result.kept || 0}. Известные коллекционные посты не тронуты.`);
      }
    } catch (error) {
      if (state.controller !== controller) return;
      const code = error && error.code ? error.code : "CAPTURE_ERROR";
      const confirmed = error && typeof error.unsaved === "number" ? error.unsaved : 0;
      state.errors = [{ code, message: error && error.message ? error.message : "Ошибка удаления" }];
      if (code === "CONFIRMATION_REQUIRED") {
        setStatus("Удаление не подтверждено; POST не выполнялся.", true);
      } else if (code === "CANCELLED") {
        setStatus(`Остановлено. Подтверждено удалений: ${confirmed}.`, true);
      } else if (code === "TIKTOK_STATUS" && error && String(error.apiStatus) === "10204") {
        setStatus(`TikTok вернул 10204. Это не подтверждённое удаление; причина не установлена. Подтверждено удалений: ${confirmed}. Повторных POST не выполняется — скачайте JSON для проверки запроса.`, true);
      } else {
        setStatus(`Остановлено: ${error && error.message ? error.message : "неизвестная ошибка"}. Подтверждено удалений: ${confirmed}. Повторных POST не выполняется.`, true);
      }
    } finally {
      if (state.controller === controller) {
        state.busy = false;
        state.controller = null;
        updateButtons();
      }
    }
  }

  function downloadReport() {
    if (recorder.entries.length === 0) {
      setStatus("Пока нет записанных ответов. Сначала включите запись.", true);
      return;
    }
    try {
      const report = recorder.getReport({
        complete: state.complete,
        errors: state.errors,
        requireRemoval: state.requireRemoval,
        requireCollections: state.requireCollections,
        enumeration: state.lastResult
      });
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `unsaver-tiktok-capture-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      link.style.display = "none";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(`Файл сохранён (${recorder.entries.length} записей, ${report.complete ? "complete:true" : "complete:false"}). Пришлите его здесь; cookie и токены уже удалены.`);
    } catch (error) {
      setStatus(`Не удалось сохранить JSON: ${error && error.message ? error.message : "ошибка"}`, true);
    }
  }

  function shouldShowPanel() {
    if (location.hostname !== "www.tiktok.com") return false;
    if (state.dismissedPath === location.pathname) return false;
    return location.pathname !== "/login" && !location.pathname.startsWith("/login/");
  }

  function syncPanel() {
    if (shouldShowPanel()) {
      state.dismissedPath = "";
      createPanel();
    } else if (state.panel && !state.busy && !state.starting) {
      removePanel();
    }
  }

  window.addEventListener("message", handleSettingsMessage);
  state.settingsReady = new Promise((resolve) => { state.resolveSettingsReady = resolve; });
  state.settingsReadyPending = true;
  state.settingsReadyTimer = setTimeout(finishSettingsLoad, 250);
  loadSettings();
  installFetchHook();
  installXhrHook();
  syncPanel();
  setInterval(syncPanel, 1000);
})();
