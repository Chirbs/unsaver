(() => {
  "use strict";

  const Core = globalThis.InstagramUnsaverCore;
  const Diagnostics = globalThis.InstagramUnsaverDiagnostics;
  if (!Core || globalThis.__unsaverContentLoaded) return;
  globalThis.__unsaverContentLoaded = true;

  const PANEL_ID = "unsaver-panel";
  let panel = null;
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

  function isSavedPostsPage() {
    return /^\/[^/]+\/saved(?:\/all-posts)?\/?$/.test(location.pathname);
  }

  function makeElement(tag, text, className) {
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
    panel.status.classList.toggle("unsaver-status-error", Boolean(isError));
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
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus("Диагностика сохранена в JSON-файл.");
    } catch (error) {
      setStatus(`Не удалось сохранить диагностику: ${error.message}`, true);
    }
  }

  function removePanel() {
    if (panel && panel.host) panel.host.remove();
    panel = null;
  }

  function createPanel() {
    if (panel || !document.body) return;

    const host = document.createElement("div");
    host.id = PANEL_ID;
    host.setAttribute("data-unsaver-panel", "true");

    const box = makeElement("section", undefined, "unsaver-box");
    box.setAttribute("aria-label", "Unsaver for Instagram");

    const header = makeElement("div", undefined, "unsaver-header");
    header.append(
      makeElement("strong", "Unsaver", "unsaver-title"),
      makeElement("span", "Instagram", "unsaver-subtitle")
    );

    const keepSettings = makeElement("div", undefined, "unsaver-keep-settings");
    keepSettings.append(makeElement("span", "Оставить в Saved:", "unsaver-keep-title"));

    const firstLabel = makeElement("label", "Первые добавленные", "unsaver-count-label");
    firstLabel.htmlFor = "unsaver-keep-first";
    const firstInput = makeNumberInput("unsaver-keep-first", keepFirst);
    const firstRow = makeElement("div", undefined, "unsaver-count-row");
    firstRow.append(firstLabel, firstInput);

    const lastLabel = makeElement("label", "Последние добавленные", "unsaver-count-label");
    lastLabel.htmlFor = "unsaver-keep-last";
    const lastInput = makeNumberInput("unsaver-keep-last", keepLast);
    const lastRow = makeElement("div", undefined, "unsaver-count-row");
    lastRow.append(lastLabel, lastInput);

    keepSettings.append(firstRow, lastRow);

    const quickSettings = makeElement("div", undefined, "unsaver-keep-settings unsaver-quick-settings");
    const quickLabel = makeElement("label", "Быстрый тест: последние", "unsaver-count-label");
    quickLabel.htmlFor = "unsaver-remove-last";
    const recentInput = makeNumberInput("unsaver-remove-last", removeLast);
    recentInput.placeholder = "5";
    recentInput.title = "0 — обычный режим; 5 — удалить до 5 ID первой страницы Saved в API-порядке";
    const quickRow = makeElement("div", undefined, "unsaver-count-row");
    quickRow.append(quickLabel, recentInput);
    quickSettings.append(quickRow);

    const fastRow = makeElement("label", undefined, "unsaver-fast-row");
    const fastInput = document.createElement("input");
    fastInput.type = "checkbox";
    fastInput.id = "unsaver-fast-mode";
    fastInput.checked = fastMode;
    fastRow.append(
      fastInput,
      makeElement("span", "Быстрый режим: 250 мс, лимит 600 запросов/5 минут", "unsaver-fast-label")
    );
    fastRow.title = "Экспериментально. Запросы последовательные; при HTTP 429 работа останавливается. Гарантии отсутствия бана нет.";

    const status = makeElement("p", "Выберите, сколько публикаций оставить, и нажмите кнопку.", "unsaver-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    const progress = makeElement("div", "", "unsaver-progress");
    progress.hidden = true;

    const actions = makeElement("div", undefined, "unsaver-actions");
    const startButton = makeElement("button", "Удалить сохранённые", "unsaver-primary");
    startButton.type = "button";
    const hideButton = makeElement("button", "Скрыть", "unsaver-secondary");
    hideButton.type = "button";
    const diagnosticsButton = makeElement("button", "Диагностика JSON", "unsaver-secondary");
    diagnosticsButton.type = "button";
    diagnosticsButton.disabled = true;
    diagnosticsButton.title = "Скачать очищенный JSON-отчёт";
    actions.append(startButton, diagnosticsButton, hideButton);

    const note = makeElement(
      "p",
      "0 — не оставлять. «Первые добавленные» — oldest-saved, «Последние добавленные» — newest-saved. Unsave идёт в API-порядке Saved; при newest-saved это newest first. Быстрый тест: 0 — выключено; 5 — только до 5 ID первой страницы, без остальных страниц.",
      "unsaver-note"
    );

    box.append(header, keepSettings, quickSettings, fastRow, status, progress, actions, note);
    host.append(box);
    document.body.append(host);

    panel = {
      host,
      box,
      status,
      progress,
      startButton,
      hideButton,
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

    startButton.addEventListener("click", async () => {
      if (running) {
        if (client) client.cancel();
        setStatus("Останавливаю после текущего запроса…");
        return;
      }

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
      let currentClient;
      const runDiagnostics = Diagnostics ? new Diagnostics.DiagnosticsCollector() : null;
      try {
        currentClient = new Core.UnsaverClient({
          fastMode,
          delayMs: fastMode ? Core.FAST_DELAY_MS : delayMs,
          listDelayMs: fastMode ? Core.FAST_LIST_DELAY_MS : listDelayMs,
          maxRequestsPerWindow: fastMode ? Core.FAST_MAX_REQUESTS_PER_WINDOW : undefined,
          keepFirst,
          keepLast,
          removeLast: quickLimit,
          diagnostics: runDiagnostics,
          getCsrfToken: () => Core.readCookie("csrftoken")
        });
      } catch (error) {
        setStatus(`Ошибка: ${error.message}`, true);
        return;
      }

      activeDiagnostics = runDiagnostics;
      lastDiagnosticsReport = null;
      updateDiagnosticsButton();
      client = currentClient;
      running = true;
      startButton.textContent = "Отменить";
      hideButton.disabled = true;
      firstInput.disabled = true;
      lastInput.disabled = true;
      recentInput.disabled = true;
      fastInput.disabled = true;
      progress.hidden = false;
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
        if (runDiagnostics) runDiagnostics.addError(error);
        if (client !== currentClient) return;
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
      } finally {
        if (client === currentClient) {
          running = false;
          client = null;
          if (panel) {
            startButton.textContent = "Удалить сохранённые";
            hideButton.disabled = false;
            firstInput.disabled = false;
            lastInput.disabled = false;
            recentInput.disabled = false;
            fastInput.disabled = false;
          }
        }
        if (runDiagnostics) {
          lastDiagnosticsReport = runDiagnostics.getReport();
          if (activeDiagnostics === runDiagnostics) activeDiagnostics = null;
        }
        updateDiagnosticsButton();
      }
    });

    hideButton.addEventListener("click", () => {
      if (!running) {
        panelDismissed = true;
        removePanel();
      }
    });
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

  function syncPanel() {
    const pathChanged = location.pathname !== lastPath;
    lastPath = location.pathname;
    if (pathChanged) panelDismissed = false;

    if (isSavedPostsPage()) {
      if (!panelDismissed) createPanel();
      return;
    }

    panelDismissed = false;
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

  syncPanel();
  setInterval(syncPanel, 500);
})();
