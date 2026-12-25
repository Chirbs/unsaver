(() => {
  "use strict";

  const Core = globalThis.InstagramUnsaverCore;
  const Diagnostics = globalThis.InstagramUnsaverDiagnostics;
  if (!Core || globalThis.__unsaverContentLoaded) return;
  globalThis.__unsaverContentLoaded = true;

  const PANEL_ID = "unsaver-panel";
  const BAR_ID = "unsaver-select-bar";
  const TILE_SELECTOR = 'a[href*="/p/"],a[href*="/reel/"],a[href*="/tv/"]';
  const OVERLAY_READY = typeof MutationObserver === "function" &&
    typeof document.querySelectorAll === "function";

  let panel = null;
  let bar = null;
  let client = null;
  let running = false;
  let delayMs = Core.DEFAULT_DELAY_MS;
  let listDelayMs = Core.DEFAULT_LIST_DELAY_MS;
  let fastMode = false;
  let keepFirst = 0;
  let keepLast = 0;
  let removeLast = 0;
  let panelDismissed = false;
  let lastPath = location.pathname;
  let settingsReady = null;
  let activeDiagnostics = null;
  let lastDiagnosticsReport = null;

  // In-page selection state (shortcodes of marked tiles).
  const selection = new Set();
  const deletedCodes = new Set();
  const checkButtons = new Set();
  let seenAnchors = new Set();
  let observer = null;
  let scanTimer = null;

  function isSavedPostsPage() {
    return /^\/[^/]+\/saved(?:\/all-posts)?\/?$/.test(location.pathname);
  }

  function el(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function makeNumberInput(id, value) {
    const input = document.createElement("input");
    input.id = id;
    input.type = "number";
    input.min = "0";
    input.max = String(Core.MAX_KEEP_COUNT);
    input.step = "1";
    input.value = String(value);
    input.inputMode = "numeric";
    input.className = "unsaver-count-input";
    return input;
  }

  function setStatus(text, isError) {
    if (!panel) return;
    panel.status.textContent = text;
    panel.status.className = "unsaver-status" + (isError ? " unsaver-status-error" : "");
  }

  function describeKeptRanges(settings, total) {
    if (!settings || total <= 0) return "";
    const oldest = Math.min(settings.keepFirst, total);
    const newest = Math.min(settings.keepLast, total);
    const overlap = Math.max(0, oldest + newest - total);
    const parts = [];
    if (oldest > 0) parts.push(`первые добавленные: ${oldest}`);
    if (newest > 0) parts.push(`последние добавленные: ${newest}`);
    if (parts.length === 0) return "";
    const overlapNote = overlap > 0 ? `, пересечение: ${overlap}` : "";
    return ` (${parts.join(", ")}${overlapNote})`;
  }

  function updatePanelInputs() {
    if (!panel || running) return;
    panel.keepFirstInput.value = String(keepFirst);
    panel.keepLastInput.value = String(keepLast);
    panel.removeLastInput.value = String(removeLast);
    if (panel.fastInput) panel.fastInput.checked = fastMode;
  }

  function readCountInput(input, label) {
    const raw = String(input.value).trim();
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < 0 || value > Core.MAX_KEEP_COUNT) {
      throw new Error(`${label}: укажите целое число от 0 до ${Core.MAX_KEEP_COUNT}`);
    }
    return value;
  }

  function readPanelKeepSettings() {
    if (!panel) return { keepFirst, keepLast, removeLast };
    try {
      const first = readCountInput(panel.keepFirstInput, "Первые добавленные");
      const last = readCountInput(panel.keepLastInput, "Последние добавленные");
      const recent = readCountInput(panel.removeLastInput, "Быстрый тест");
      keepFirst = first;
      keepLast = last;
      removeLast = recent;
      return { keepFirst, keepLast, removeLast };
    } catch (error) {
      setStatus(error.message, true);
      return null;
    }
  }

  function persistKeepSettings() {
    if (!globalThis.chrome || !chrome.storage || !chrome.storage.local) return;
    try {
      const result = chrome.storage.local.set({ keepFirst, keepLast, removeLast, fastMode, delayMs, listDelayMs });
      if (result && result.catch) result.catch(() => {});
    } catch (_) {
      // Settings still apply to this panel when storage is unavailable.
    }
  }

  function updateDiagnosticsButton() {
    if (panel) panel.diagnosticsButton.disabled = !(activeDiagnostics || lastDiagnosticsReport);
  }

  function extensionVersion() {
    try {
      return globalThis.chrome && chrome.runtime && chrome.runtime.getManifest
        ? chrome.runtime.getManifest().version
        : "unknown";
    } catch (_) {
      return "unknown";
    }
  }

  function exportDiagnostics() {
    const base = activeDiagnostics ? activeDiagnostics.getReport() : lastDiagnosticsReport;
    if (!base) {
      setStatus("Сначала запустите операцию — тогда появится диагностика.", true);
      return;
    }

    try {
      if (typeof Blob === "undefined" || typeof URL === "undefined" ||
          typeof URL.createObjectURL !== "function") {
        throw new Error("скачивание недоступно в этом окружении");
      }
      const report = {
        ...base,
        extensionVersion: extensionVersion(),
        exportedAt: new Date().toISOString(),
        settings: {
          delayMs,
          listDelayMs,
          fastMode,
          keepFirst,
          keepLast,
          removeLast
        }
      };
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `unsaver-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      link.style.display = "none";
      document.body.append(link);
      link.click();
      link.remove();
      if (typeof URL.revokeObjectURL === "function") {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setStatus("Диагностика сохранена в JSON-файл.");
    } catch (error) {
      setStatus(`Не удалось сохранить диагностику: ${error.message}`, true);
    }
  }

  function removePanel() {
    if (panel && panel.host) panel.host.remove();
    panel = null;
  }

  function setBusy(busy) {
    if (!panel) return;
    panel.startButton.disabled = busy;
    panel.selectButton.disabled = busy;
    panel.keepFirstInput.disabled = busy;
    panel.keepLastInput.disabled = busy;
    panel.removeLastInput.disabled = busy;
    panel.fastInput.disabled = busy;
    panel.cancelButton.hidden = !busy;
    panel.progress.hidden = false;
    updateBar();
  }

  function buildClientOptions(runDiagnostics) {
    const options = {
      fastMode,
      keepFirst,
      keepLast,
      removeLast,
      diagnostics: runDiagnostics,
      getCsrfToken: () => Core.readCookie("csrftoken")
    };
    if (!fastMode) {
      // In fast mode the client picks its own FAST defaults when these are omitted.
      options.delayMs = Core.normalizeDelay(delayMs);
      options.listDelayMs = Core.normalizeListDelay(listDelayMs);
    }
    return options;
  }

  function makeRunDiagnostics() {
    return Diagnostics && Diagnostics.DiagnosticsCollector
      ? new Diagnostics.DiagnosticsCollector()
      : null;
  }

  function reportError(error, runDiagnostics) {
    if (runDiagnostics) runDiagnostics.addError(error);
    const confirmed = error && typeof error.unsaved === "number" ? error.unsaved : null;
    const skipped = error && typeof error.skipped === "number" ? error.skipped : 0;
    const total = error && typeof error.total === "number" ? error.total : null;
    const kept = error && typeof error.kept === "number" ? error.kept : 0;
    const notConfirmed = error && typeof error.notConfirmed === "number"
      ? error.notConfirmed
      : (confirmed === null || total === null
        ? null
        : Math.max(0, total - confirmed - skipped - kept));
    const detail = confirmed === null
      ? ""
      : ` Подтверждено удалено: ${confirmed}; пропущено: ${skipped}; не подтверждено: ${notConfirmed === null ? "?" : notConfirmed}.`;
    if (error && error.name === "CancelledError") {
      setStatus(`Остановлено. Уже выполненные удаления нельзя отменить этой кнопкой.${detail}`);
    } else {
      setStatus(`Ошибка: ${error && error.message ? error.message : "неизвестная ошибка"}.${detail}`, true);
    }
  }

  function finishRun(currentClient, runDiagnostics) {
    if (client === currentClient) {
      running = false;
      client = null;
      if (panel) {
        panel.startButton.disabled = false;
        panel.selectButton.disabled = false;
        panel.keepFirstInput.disabled = false;
        panel.keepLastInput.disabled = false;
        panel.removeLastInput.disabled = false;
        panel.fastInput.disabled = false;
        panel.cancelButton.hidden = true;
      }
    }
    if (runDiagnostics) {
      lastDiagnosticsReport = runDiagnostics.getReport();
      if (activeDiagnostics === runDiagnostics) activeDiagnostics = null;
    }
    updateDiagnosticsButton();
    updateBar();
  }

  function createPanel() {
    if (panel || !document.body) return;

    const host = document.createElement("div");
    host.id = PANEL_ID;
    host.setAttribute("data-unsaver-panel", "true");

    const card = el("section", undefined, "unsaver-card");
    card.setAttribute("aria-label", "Unsaver for Instagram");

    const header = el("div", undefined, "unsaver-header");
    const badge = el("span", "U", "unsaver-badge");
    badge.setAttribute("aria-hidden", "true");
    const title = el("strong", "Unsaver", "unsaver-title");
    const subtitle = el("span", "Instagram", "unsaver-subtitle");
    const collapseButton = el("button", "▾", "unsaver-collapse");
    collapseButton.type = "button";
    collapseButton.setAttribute("aria-expanded", "true");
    collapseButton.setAttribute("aria-label", "Свернуть панель Unsaver");
    header.append(badge, title, subtitle, collapseButton);

    const body = el("div", undefined, "unsaver-body");
    collapseButton.addEventListener("click", () => {
      const collapsed = !body.hidden;
      body.hidden = collapsed;
      collapseButton.textContent = collapsed ? "▸" : "▾";
      collapseButton.setAttribute("aria-expanded", collapsed ? "false" : "true");
      collapseButton.setAttribute("aria-label", collapsed ? "Развернуть панель Unsaver" : "Свернуть панель Unsaver");
    });

    const status = el("p", "Выберите, сколько публикаций оставить, и нажмите кнопку.", "unsaver-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    const progress = el("div", "", "unsaver-progress");
    progress.hidden = true;
    progress.setAttribute("aria-live", "polite");

    const cta = el("div", undefined, "unsaver-cta");
    const startButton = el("button", "Удалить сохранённые", "unsaver-primary");
    startButton.type = "button";
    const selectButton = el("button", "Выбрать посты", "unsaver-secondary");
    selectButton.type = "button";
    selectButton.title = "Отмечайте публикации галочками прямо на странице сохранённого";
    cta.append(startButton, selectButton);

    const details = el("details", undefined, "unsaver-settings");
    const summary = el("summary", "Настройки", "unsaver-settings-summary");
    const fieldset = el("fieldset", undefined, "unsaver-fieldset");
    fieldset.append(el("legend", "Оставить в Saved", "unsaver-legend"));

    const firstLabel = el("label", "Первые добавленные", "unsaver-count-label");
    firstLabel.htmlFor = "unsaver-keep-first";
    const firstInput = makeNumberInput("unsaver-keep-first", keepFirst);
    const firstRow = el("div", undefined, "unsaver-count-row");
    firstRow.append(firstLabel, firstInput);

    const lastLabel = el("label", "Последние добавленные", "unsaver-count-label");
    lastLabel.htmlFor = "unsaver-keep-last";
    const lastInput = makeNumberInput("unsaver-keep-last", keepLast);
    const lastRow = el("div", undefined, "unsaver-count-row");
    lastRow.append(lastLabel, lastInput);

    const quickLabel = el("label", "Быстрый тест: последние", "unsaver-count-label");
    quickLabel.htmlFor = "unsaver-remove-last";
    const recentInput = makeNumberInput("unsaver-remove-last", removeLast);
    recentInput.placeholder = "5";
    recentInput.title = "0 — обычный режим; 5 — удалить до 5 ID первой страницы Saved в API-порядке";
    const quickRow = el("div", undefined, "unsaver-count-row");
    quickRow.append(quickLabel, recentInput);

    fieldset.append(firstRow, lastRow, quickRow);

    const fastRow = el("label", undefined, "unsaver-fast-row");
    const fastInput = document.createElement("input");
    fastInput.type = "checkbox";
    fastInput.id = "unsaver-fast-mode";
    fastInput.checked = fastMode;
    fastRow.append(
      fastInput,
      el("span", "Быстрый режим: 250 мс, лимит 600 запросов/5 минут", "unsaver-fast-label")
    );
    fastRow.title = "Экспериментально. Запросы последовательные; при HTTP 429 работа останавливается. Гарантии отсутствия бана нет.";

    const settingsHint = el(
      "p",
      "0 — не оставлять. «Первые добавленные» — oldest-saved, «Последние добавленные» — newest-saved. Быстрый тест: 0 — выключено; 5 — только до 5 ID первой страницы.",
      "unsaver-note"
    );
    details.append(summary, fieldset, fastRow, settingsHint);

    const actions = el("div", undefined, "unsaver-actions");
    const cancelButton = el("button", "Отменить", "unsaver-secondary");
    cancelButton.type = "button";
    cancelButton.hidden = true;
    const diagnosticsButton = el("button", "Диагностика JSON", "unsaver-secondary");
    diagnosticsButton.type = "button";
    diagnosticsButton.disabled = true;
    diagnosticsButton.title = "Скачать очищенный JSON-отчёт";
    actions.append(cancelButton, diagnosticsButton);

    const note = el(
      "p",
      "Unsave идёт в API-порядке Saved; при newest-saved это newest first. Это не удалит оригинальные публикации, и массовое действие нельзя отменить.",
      "unsaver-note"
    );

    body.append(status, progress, cta, details, actions, note);
    card.append(header, body);
    host.append(card);
    document.body.append(host);

    panel = {
      host,
      card,
      status,
      progress,
      startButton,
      selectButton,
      cancelButton,
      diagnosticsButton,
      keepFirstInput: firstInput,
      keepLastInput: lastInput,
      removeLastInput: recentInput,
      fastInput
    };

    updateDiagnosticsButton();

    const savePanelSettings = () => {
      const settings = readPanelKeepSettings();
      if (settings) persistKeepSettings();
    };
    firstInput.addEventListener("change", savePanelSettings);
    lastInput.addEventListener("change", savePanelSettings);
    recentInput.addEventListener("change", savePanelSettings);
    fastInput.addEventListener("change", () => {
      if (running) {
        fastInput.checked = fastMode;
        return;
      }
      fastMode = fastInput.checked;
      if (fastMode) {
        delayMs = Core.FAST_DELAY_MS;
        listDelayMs = Core.FAST_LIST_DELAY_MS;
      } else {
        delayMs = Core.normalizeDelay(delayMs === Core.FAST_DELAY_MS ? Core.DEFAULT_DELAY_MS : delayMs);
        listDelayMs = Core.DEFAULT_LIST_DELAY_MS;
      }
      persistKeepSettings();
      setStatus(fastMode
        ? "Быстрый режим включён: 250 мс, лимит 600 запросов/5 минут. При 429 работа остановится."
        : "Обычный режим восстановлен.");
    });

    diagnosticsButton.addEventListener("click", exportDiagnostics);

    cancelButton.addEventListener("click", () => {
      if (running && client) {
        client.cancel();
        setStatus("Останавливаю после текущего запроса…");
      }
    });

    selectButton.addEventListener("click", () => {
      if (running) return;
      ensureBar();
      scanTiles();
      setStatus("Отмечайте публикации галочками на странице, затем нажмите «Удалить» в нижней панели.");
    });

    startButton.addEventListener("click", async () => {
      if (running) return;

      // Wait for saved values before reading the inputs: the defaults must not
      // accidentally turn into "remove everything" during initial page load.
      if (settingsReady) await settingsReady;
      if (running) return;
      const settings = readPanelKeepSettings();
      if (!settings) return;
      const quickLimit = settings.removeLast;
      const quick = quickLimit > 0;
      if (quick && (keepFirst > 0 || keepLast > 0)) {
        setStatus("Для быстрого теста установите оба диапазона «Первые добавленные» и «Последние добавленные» в 0.", true);
        return;
      }

      const confirmation = quick
        ? `Быстрый тест: будут удалены только до ${quickLimit} последних сохранённых публикаций. Берутся первые ${quickLimit} элементов выдачи Instagram в API-порядке; остальной список не загружается. Для newest-saved это удалит newest saves первыми.\n\n` +
          "Это не удалит оригинальные публикации. Расширение не сможет отменить удаление."
        : "Будут удалены сохранённые публикации, кроме указанных диапазонов.\n\n" +
          `Первые добавленные (oldest-saved): ${keepFirst}; последние добавленные (newest-saved): ${keepLast} (0 — не оставлять).\n` +
          "Unsave будет отправляться в API-порядке Saved; при newest-saved это newest first.\n" +
          "Если оба поля ненулевые, останутся оба диапазона; их сумма может быть больше второго числа. Если диапазоны пересекаются, останется их union.\n\n" +
          "Это не удалит оригинальные публикации. Расширение не сможет отменить массовое действие.";
      const confirmed = window.confirm(
        (fastMode ? "Быстрый режим: 250 мс, лимит 600 запросов/5 минут; при HTTP 429 работа остановится. Гарантии отсутствия бана нет.\n\n" : "") + confirmation
      );
      if (!confirmed) return;

      persistKeepSettings();
      const runDiagnostics = makeRunDiagnostics();
      let currentClient;
      try {
        currentClient = new Core.UnsaverClient(buildClientOptions(runDiagnostics));
      } catch (error) {
        setStatus(`Ошибка: ${error.message}`, true);
        return;
      }

      activeDiagnostics = runDiagnostics;
      lastDiagnosticsReport = null;
      updateDiagnosticsButton();
      client = currentClient;
      running = true;
      setBusy(true);
      setStatus(quick ? "Проверяю сессию и получаю только последние публикации…" : "Проверяю сессию и получаю список…");

      const report = (update) => {
        if (!panel || client !== currentClient) return;
        if (update.stage === "listing") {
          progress.textContent = quick
            ? `Для быстрого теста получено: ${update.count} публикаций (страница ${update.page})`
            : `Получен список: ${update.count} публикаций (страница ${update.page})`;
        } else if (update.stage === "selected") {
          const rangesCoverAll = !quick && update.total > 0 &&
            settings.keepFirst + settings.keepLast >= update.total;
          progress.textContent = quick
            ? `Для удаления: ${update.remove}; остальной список не загружался`
            : `Оставлено по настройкам: ${update.kept}; для удаления: ${update.remove}` +
              describeKeptRanges(settings, update.total) +
              (rangesCoverAll
                ? ` Диапазоны покрывают весь загруженный список (${update.total}); останутся все ${update.total}.`
                : "");
        } else if (update.stage === "unsaving") {
          progress.textContent = `Обработано ${update.current} из ${update.total}; удалено: ${update.unsaved}; пропущено: ${update.skipped}`;
        }
      };

      try {
        const result = await currentClient.run(report);
        if (client !== currentClient) return;
        if (result.total === 0) {
          setStatus(quick
            ? "В первой странице не найдено ID. Остальной список не загружался."
            : "Сохранённых публикаций не найдено. Обновите страницу.");
        } else if (result.remove === 0) {
          const rangesCoverAll = !quick && result.total > 0 &&
            settings.keepFirst + settings.keepLast >= result.total;
          setStatus(rangesCoverAll
            ? `Ничего не удалено: диапазоны покрывают весь загруженный список (${result.total}); останутся все ${result.kept} публикаций. Уменьшите одно из значений.`
            : `Ничего не удалено: выбранные диапазоны оставляют все ${result.kept} публикаций.`);
        } else if (quick) {
          setStatus(`Быстрый тест завершён: загружено ${result.total} из ${result.limit}; удалено ${result.unsaved}, пропущено ${result.skipped}. Остальной список не запрашивался. Обновите страницу.`);
        } else {
          const skippedNote = result.skipped > 0
            ? " Проверьте диагностику и оба диапазона оставляемых публикаций."
            : "";
          setStatus(`Завершено: удалено ${result.unsaved}, оставлено ${result.kept}, пропущено ${result.skipped}.${describeKeptRanges(settings, result.total)}${skippedNote} Обновите страницу.`);
        }
        progress.textContent = quick
          ? `Загружено для проверки: ${result.total}; для удаления: ${result.remove}; удалено: ${result.unsaved}`
          : `Всего: ${result.total}; для удаления: ${result.remove}; оставлено: ${result.kept}; не подтверждено: ${result.remove - result.unsaved - result.skipped}`;
      } catch (error) {
        if (client !== currentClient) return;
        reportError(error, runDiagnostics);
      } finally {
        finishRun(currentClient, runDiagnostics);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // In-page selection overlay: checkboxes on saved-post tiles + bottom bar.
  // ---------------------------------------------------------------------------

  function shortcodeFromHref(href) {
    if (!href) return "";
    const match = String(href).match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]{4,})/);
    return match ? match[1] : "";
  }

  function anchorHref(anchor) {
    if (anchor.getAttribute) {
      const value = anchor.getAttribute("href");
      if (value) return value;
    }
    return anchor.href || "";
  }

  function anchorHost(anchor) {
    return anchor.parentElement || anchor.parentNode || null;
  }

  function syncCheckButton(check, code) {
    check.setAttribute("aria-checked", selection.has(code) ? "true" : "false");
    check.className = "unsaver-check" + (selection.has(code) ? " unsaver-check-on" : "");
  }

  function toggleCode(code, check) {
    if (selection.has(code)) selection.delete(code);
    else selection.add(code);
    if (check) syncCheckButton(check, code);
    updateBar();
  }

  function scanTiles() {
    if (!OVERLAY_READY || !isSavedPostsPage() || !document.body) return;
    let anchors;
    try {
      anchors = document.querySelectorAll(TILE_SELECTOR);
    } catch (_) {
      return;
    }
    if (!anchors) return;
    for (let index = 0; index < anchors.length; index += 1) {
      const anchor = anchors[index];
      const code = shortcodeFromHref(anchorHref(anchor));
      if (!code) continue;
      const host = anchorHost(anchor);
      if (!host) continue;
      if (deletedCodes.has(code)) {
        host.style.display = "none";
        continue;
      }
      if (seenAnchors.has(anchor)) continue;
      seenAnchors.add(anchor);
      if (!host.style.position) host.style.position = "relative";

      const check = el("button", "", "unsaver-check");
      check.__unsaverCode = code;
      check.type = "button";
      check.setAttribute("role", "checkbox");
      check.setAttribute("aria-label", "Выбрать публикацию для удаления");
      syncCheckButton(check, code);
      check.addEventListener("click", (event) => {
        if (event && event.preventDefault) event.preventDefault();
        if (event && event.stopPropagation) event.stopPropagation();
        toggleCode(code, check);
      });
      host.append(check);
      checkButtons.add(check);
    }
  }

  function removeChecks() {
    for (const check of checkButtons) {
      if (check.remove) check.remove();
    }
    checkButtons.clear();
    seenAnchors = new Set();
  }

  function updateBar() {
    if (!bar) return;
    const count = selection.size;
    bar.count.textContent = `Выбрано: ${count}`;
    bar.deleteButton.textContent = `Удалить (${count})`;
    bar.deleteButton.disabled = running || count === 0;
    bar.allButton.disabled = running;
    bar.clearButton.disabled = running || count === 0;
    bar.cancelButton.hidden = !running;
  }

  function ensureBar() {
    if (bar || !document.body) return;
    bar = el("div", undefined, "unsaver-select-bar");
    bar.id = BAR_ID;
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Выбор публикаций для удаления");

    const count = el("span", "Выбрано: 0", "unsaver-select-count");
    count.setAttribute("aria-live", "polite");
    const allButton = el("button", "Все", "unsaver-bar-btn");
    allButton.type = "button";
    const clearButton = el("button", "Снять выбор", "unsaver-bar-btn");
    clearButton.type = "button";
    const deleteButton = el("button", "Удалить (0)", "unsaver-bar-btn unsaver-bar-danger");
    deleteButton.type = "button";
    const cancelButton = el("button", "Отменить", "unsaver-bar-btn");
    cancelButton.type = "button";
    cancelButton.hidden = true;

    allButton.addEventListener("click", () => {
      if (running) return;
      if (!OVERLAY_READY) return;
      let anchors;
      try {
        anchors = document.querySelectorAll(TILE_SELECTOR);
      } catch (_) {
        return;
      }
      if (!anchors) return;
      for (let index = 0; index < anchors.length; index += 1) {
        const code = shortcodeFromHref(anchorHref(anchors[index]));
        if (code && !deletedCodes.has(code)) selection.add(code);
      }
      for (const check of checkButtons) {
        // Re-derive each check's code from its stored marker.
        const code = check.__unsaverCode;
        if (code) syncCheckButton(check, code);
      }
      updateBar();
    });

    clearButton.addEventListener("click", () => {
      if (running) return;
      selection.clear();
      for (const check of checkButtons) {
        const code = check.__unsaverCode;
        if (code) syncCheckButton(check, code);
      }
      updateBar();
    });

    deleteButton.addEventListener("click", () => {
      deleteSelected();
    });

    cancelButton.addEventListener("click", () => {
      if (running && client) {
        client.cancel();
        setStatus("Останавливаю после текущего запроса…");
      }
    });

    bar.append(count, allButton, clearButton, deleteButton, cancelButton);
    document.body.append(bar);
    bar.count = count;
    bar.allButton = allButton;
    bar.clearButton = clearButton;
    bar.deleteButton = deleteButton;
    bar.cancelButton = cancelButton;
    updateBar();
  }

  function removeBar() {
    if (bar && bar.remove) bar.remove();
    bar = null;
  }

  function scheduleScan() {
    if (scanTimer !== null && typeof clearTimeout === "function") clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanTiles();
    }, 150);
  }

  function startOverlay() {
    if (!OVERLAY_READY || observer) return;
    if (typeof MutationObserver !== "function" || !document.body) return;
    observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.body, { childList: true, subtree: true });
    scanTiles();
  }

  function stopOverlay() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (scanTimer !== null && typeof clearTimeout === "function") clearTimeout(scanTimer);
    scanTimer = null;
    removeChecks();
    removeBar();
    selection.clear();
    deletedCodes.clear();
  }

  function collectPageCodeMap() {
    const map = new Map();
    if (typeof document.querySelectorAll !== "function") return map;
    let scripts;
    try {
      scripts = document.querySelectorAll('script[type="application/json"]');
    } catch (_) {
      return map;
    }
    if (!scripts) return map;
    let budget = 100000;
    const walk = (node) => {
      if (budget <= 0 || !node || typeof node !== "object") return;
      budget -= 1;
      if (Array.isArray(node)) {
        for (const value of node) walk(value);
        return;
      }
      try {
        const id = Core.extractMediaId ? Core.extractMediaId(node) : "";
        const code = Core.extractMediaCode ? Core.extractMediaCode(node) : "";
        if (id && code && !map.has(code)) map.set(code, id);
      } catch (_) {
        // A malformed node must not break the whole walk.
      }
      for (const key of Object.keys(node)) walk(node[key]);
    };
    for (let index = 0; index < scripts.length; index += 1) {
      const text = scripts[index].textContent;
      if (!text) continue;
      try {
        walk(JSON.parse(text));
      } catch (_) {
        // Non-JSON script bodies are ignored.
      }
      if (budget <= 0) break;
    }
    return map;
  }

  async function deleteSelected() {
    if (running) return;
    if (selection.size === 0) {
      setStatus("Сначала отметьте публикации галочками.", true);
      return;
    }
    const codes = Array.from(selection);
    const confirmed = window.confirm(
      `Будут удалены выбранные публикации: ${codes.length}.\n\n` +
      "Это не удалит оригинальные публикации. Расширение не сможет отменить удаление."
    );
    if (!confirmed) return;

    persistKeepSettings();
    const runDiagnostics = makeRunDiagnostics();
    let currentClient;
    try {
      currentClient = new Core.UnsaverClient(buildClientOptions(runDiagnostics));
    } catch (error) {
      setStatus(`Ошибка: ${error.message}`, true);
      return;
    }

    activeDiagnostics = runDiagnostics;
    lastDiagnosticsReport = null;
    updateDiagnosticsButton();
    client = currentClient;
    running = true;
    setBusy(true);
    setStatus("Сопоставляю выбранные публикации с ID…");

    const report = (update) => {
      if (!panel || client !== currentClient) return;
      if (update.stage === "listing") {
        progressText(`Получен список: ${update.count} публикаций (страница ${update.page})`);
      } else if (update.stage === "selected") {
        progressText(`Для удаления: ${update.remove}`);
      } else if (update.stage === "unsaving") {
        progressText(`Обработано ${update.current} из ${update.total}; удалено: ${update.unsaved}; пропущено: ${update.skipped}`);
      }
    };

    function progressText(text) {
      if (panel) panel.progress.textContent = text;
    }

    try {
      const pageMap = collectPageCodeMap();
      const apiMap = new Map();
      if (currentClient && typeof currentClient.listMedia === "function") {
        const entries = await currentClient.listMedia((update) => {
          if (update && update.stage === "listing") {
            progressText(`Получен список: ${update.count} публикаций (страница ${update.page})`);
          }
        });
        for (const entry of entries || []) {
          if (entry && entry.code && entry.id) apiMap.set(entry.code, entry.id);
        }
      }
      // API data wins over the page snapshot when both know a shortcode.
      const merged = new Map(pageMap);
      for (const [code, id] of apiMap) merged.set(code, id);

      const ids = [];
      const unresolved = [];
      for (const code of codes) {
        const id = merged.get(code);
        if (id) ids.push(id);
        else unresolved.push(code);
      }

      if (ids.length === 0) {
        setStatus("Не удалось сопоставить выбранные публикации с ID. Обновите страницу и попробуйте снова.", true);
        return;
      }

      const result = await currentClient.unsaveMany(ids, report);
      if (client !== currentClient) return;
      const notConfirmed = result.remove - result.unsaved - result.skipped;
      if (notConfirmed === 0) {
        for (const code of codes) {
          if (unresolved.indexOf(code) === -1) {
            deletedCodes.add(code);
            selection.delete(code);
          }
        }
        scanTiles();
        setStatus(`Удалено выбранных публикаций: ${result.unsaved}, пропущено: ${result.skipped}. Обновите страницу.`);
      } else {
        setStatus(`Удалено: ${result.unsaved}; не подтверждено: ${notConfirmed}. Выбор сохранён — проверьте и повторите.`, true);
      }
      if (unresolved.length > 0) {
        setStatus(`Не удалось сопоставить: ${unresolved.length}. Остальные отмечены для повторной попытки.`, true);
      }
      updateBar();
    } catch (error) {
      if (client !== currentClient) return;
      reportError(error, runDiagnostics);
    } finally {
      finishRun(currentClient, runDiagnostics);
    }
  }

  async function loadSettings() {
    if (!globalThis.chrome || !chrome.storage || !chrome.storage.local) return;
    try {
      const stored = await chrome.storage.local.get({
        delayMs: Core.DEFAULT_DELAY_MS,
        keepFirst: 0,
        keepLast: 0,
        removeLast: 0,
        fastMode: false,
        listDelayMs: Core.DEFAULT_LIST_DELAY_MS
      });
      fastMode = stored.fastMode === true;
      delayMs = fastMode ? Core.FAST_DELAY_MS : Core.normalizeDelay(stored.delayMs);
      listDelayMs = fastMode ? Core.FAST_LIST_DELAY_MS : Core.normalizeListDelay(stored.listDelayMs);
      keepFirst = Core.normalizeCount(stored.keepFirst);
      keepLast = Core.normalizeCount(stored.keepLast);
      removeLast = Core.normalizeCount(stored.removeLast);
      updatePanelInputs();
    } catch (_) {
      // Defaults remain usable if storage is temporarily unavailable.
    }
  }

  function sync() {
    const pathChanged = location.pathname !== lastPath;
    lastPath = location.pathname;
    if (pathChanged) panelDismissed = false;

    if (isSavedPostsPage()) {
      if (!panelDismissed) createPanel();
      startOverlay();
      return;
    }

    panelDismissed = false;
    stopOverlay();
    if (panel && !running) {
      removePanel();
    } else if (panel && running && client) {
      // Do not keep modifying an account after the user leaves the saved page.
      client.cancel();
    }
  }

  settingsReady = loadSettings();
  if (globalThis.chrome && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      // Each tab owns its running client. A settings write from another tab
      // must not reconfigure or cancel this tab's active operation.
      if (running) return;
      const fastModeChanged = Boolean(changes.fastMode);
      if (changes.fastMode) fastMode = changes.fastMode.newValue === true;
      if (changes.delayMs || changes.fastMode || changes.listDelayMs) {
        delayMs = fastMode
          ? Core.FAST_DELAY_MS
          : Core.normalizeDelay(changes.delayMs
            ? changes.delayMs.newValue
            : (fastModeChanged ? Core.DEFAULT_DELAY_MS : delayMs));
        listDelayMs = fastMode
          ? Core.FAST_LIST_DELAY_MS
          : Core.normalizeListDelay(changes.listDelayMs
            ? changes.listDelayMs.newValue
            : (fastModeChanged ? Core.DEFAULT_LIST_DELAY_MS : listDelayMs));
      }
      if (changes.keepFirst) keepFirst = Core.normalizeCount(changes.keepFirst.newValue);
      if (changes.keepLast) keepLast = Core.normalizeCount(changes.keepLast.newValue);
      if (changes.removeLast) removeLast = Core.normalizeCount(changes.removeLast.newValue);
      updatePanelInputs();
    });
  }

  sync();
  setInterval(sync, 500);
})();
