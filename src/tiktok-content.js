(() => {
  "use strict";

  const Core = globalThis.TikTokCaptureCore;
  if (!Core || globalThis.__unsaverTikTokCaptureLoaded) return;
  globalThis.__unsaverTikTokCaptureLoaded = true;

  const PANEL_ID = "unsaver-tiktok-capture-panel";
  const recorder = new Core.CaptureRecorder({ enabled: false });
  const state = {
    busy: false,
    complete: false,
    requireRemoval: true,
    requireCollections: true,
    errors: [],
    lastResult: null,
    controller: null,
    panel: null,
    dismissedPath: ""
  };

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function setStatus(text, isError) {
    if (!state.panel) return;
    state.panel.status.textContent = text;
    state.panel.status.classList.toggle("unsaver-tiktok-error", Boolean(isError));
  }

  function updateButtons() {
    if (!state.panel) return;
    state.panel.downloadButton.disabled = recorder.entries.length === 0;
    state.panel.startButton.disabled = state.busy;
    state.panel.manualButton.disabled = state.busy;
    state.panel.deleteButton.disabled = state.busy;
    state.panel.deleteAllButton.disabled = state.busy;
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
    const wrapped = async function (input, init) {
      const url = requestUrl(input, init);
      const method = requestMethod(input, init);
      const relevant = recorder.enabled && recorder.captureHostRequests !== false &&
        Core.isRelevantUrl(url) && !(init && init.__unsaverCaptureSkipHook);
      let capturedRequestBody = "";
      if (relevant) {
        try {
          capturedRequestBody = await captureRequestBody(input, init);
        } catch (_) {
          // Request metadata is optional; never block the original fetch.
        }
      }

      let response;
      try {
        response = await original.apply(this, arguments);
      } catch (error) {
        if (relevant) {
          try {
            recordResponse(url, method, null, "", requestHeaders(input, init), capturedRequestBody, true);
          } catch (_) {
            // Preserve the original network error.
          }
        }
        throw error;
      }

      if (relevant) {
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
      }
      return response;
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
      "«Удалить всё (кроме коллекций)» исключает известные ID из коллекций. Если сбор коллекций неполный или TikTok вернул ошибку при их чтении, расширение пропустит проблему и продолжит best-effort удаление; непроверенные видео могут быть удалены даже если они в коллекции.",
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

    box.append(header, status, actions, instructions, note);
    host.append(box);
    document.body.append(host);
    state.panel = { host, status, startButton, deleteButton, deleteAllButton, manualButton, downloadButton, hideButton };
    updateButtons();

    startButton.addEventListener("click", startAutomatic);
    deleteButton.addEventListener("click", () => startRemoval("outside"));
    deleteAllButton.addEventListener("click", () => startRemoval("all"));
    manualButton.addEventListener("click", startManual);
    downloadButton.addEventListener("click", downloadReport);
    hideButton.addEventListener("click", () => {
      if (state.busy) {
        setStatus("Дождитесь текущего запроса или перезагрузите страницу.", true);
        return;
      }
      state.dismissedPath = location.pathname;
      removePanel();
    });
  }

  function startManual() {
    if (state.busy) return;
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
    if (state.busy) return;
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
        fetchImpl: window.fetch.bind(window),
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
    if (state.busy) return;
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
    setStatus(deleteAll
      ? "Собираю только избранное. Коллекции не проверяются; все полученные saved ID будут удалены после подтверждения."
      : "Сначала проверяю коллекции и избранное. POST будет отправлен только после подтверждения; ошибки сбора будут пропущены в best-effort режиме.");
    updateButtons();

    try {
      const remove = deleteAll ? Core.removeAllFavorites : Core.removeOutsideCollections;
      const result = await remove({
        fetchImpl: window.fetch.bind(window),
        bestEffort: true,
        document,
        location,
        signal: controller.signal,
        delayMs: 500,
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
            setStatus(`Проверяю ${label}: страница ${update.pages}, элементов ${update.count}…`);
          } else if (update.stage === "unsaving") {
            setStatus(`Подтверждено удалений: ${update.unsaved}; осталось ${update.remaining}…`);
          }
        },
        confirm: async (enumeration) => {
          if (state.controller !== controller) return false;
          const count = enumeration.idsToUnsave.length;
          if (deleteAll) {
            const incomplete = enumeration.complete !== true;
            const partialWarning = incomplete
              ? `Внимание: список избранного прочитан неполностью${enumeration.favoritesTotal ? ` (${enumeration.savedIds.length} из ${enumeration.favoritesTotal})` : ""}. Будут удалены только ${count} уже полученных saved ID; остальные посты могут остаться.\n\n`
              : "";
            return window.confirm(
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
      const warnings = result.complete !== true || errors.length > 0;
      state.complete = result.complete === true;
      state.errors = errors;
      if (warnings) {
        setStatus(
          `Best-effort завершён с предупреждениями: подтверждено удаление ${result.unsaved}. ` +
          (deleteAll
            ? "Коллекции не проверялись; неполный или ошибочный ответ мог оставить часть избранного."
            : "Неполные данные могут затронуть видео в коллекциях."),
          true
        );
      } else if (result.unsaved === 0) {
        setStatus(deleteAll
          ? "Избранное пусто; кандидатов для удаления нет. Ничего не удалено."
          : "Полный сбор завершён; кандидатов для удаления нет. Ничего не удалено.");
      } else {
        setStatus(deleteAll
          ? `Готово: удалено ${result.unsaved} сохранённых постов. Коллекции не проверялись.`
          : `Готово: подтверждено удаление ${result.unsaved} публикаций. Известные коллекционные посты не тронуты.`);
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
    } else if (state.panel && !state.busy) {
      removePanel();
    }
  }

  installFetchHook();
  installXhrHook();
  syncPanel();
  setInterval(syncPanel, 1000);
})();
