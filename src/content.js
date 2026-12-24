(() => {
  "use strict";

  const Core = globalThis.InstagramUnsaverCore;
  if (!Core || globalThis.__unsaverContentLoaded) return;
  globalThis.__unsaverContentLoaded = true;

  const PANEL_ID = "unsaver-panel";
  let panel = null;
  let client = null;
  let running = false;
  let delayMs = Core.DEFAULT_DELAY_MS;
  let keepFirst = 0;
  let keepLast = 0;
  let panelDismissed = false;
  let lastPath = location.pathname;
  let settingsReady = null;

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

  function updatePanelInputs() {
    if (!panel || running) return;
    panel.keepFirstInput.value = String(keepFirst);
    panel.keepLastInput.value = String(keepLast);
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
    if (!panel) return { keepFirst, keepLast };
    try {
      const first = readCountInput(panel.keepFirstInput, "Первые");
      const last = readCountInput(panel.keepLastInput, "Последние");
      keepFirst = first;
      keepLast = last;
      return { keepFirst, keepLast };
    } catch (error) {
      setStatus(error.message, true);
      return null;
    }
  }

  function persistKeepSettings() {
    if (!globalThis.chrome || !chrome.storage || !chrome.storage.local) return;
    try {
      const result = chrome.storage.local.set({ keepFirst, keepLast });
      if (result && result.catch) result.catch(() => {});
    } catch (_) {
      // Settings still apply to this panel when storage is unavailable.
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

    const firstLabel = makeElement("label", "Первые", "unsaver-count-label");
    firstLabel.htmlFor = "unsaver-keep-first";
    const firstInput = makeNumberInput("unsaver-keep-first", keepFirst);
    const firstRow = makeElement("div", undefined, "unsaver-count-row");
    firstRow.append(firstLabel, firstInput);

    const lastLabel = makeElement("label", "Последние", "unsaver-count-label");
    lastLabel.htmlFor = "unsaver-keep-last";
    const lastInput = makeNumberInput("unsaver-keep-last", keepLast);
    const lastRow = makeElement("div", undefined, "unsaver-count-row");
    lastRow.append(lastLabel, lastInput);

    keepSettings.append(firstRow, lastRow);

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
    actions.append(startButton, hideButton);

    const note = makeElement(
      "p",
      "0 — не оставлять. Порядок — как в списке Instagram. При пересечении диапазонов останутся все публикации. Пауза настраивается через значок расширения.",
      "unsaver-note"
    );

    box.append(header, keepSettings, status, progress, actions, note);
    host.append(box);
    document.body.append(host);

    panel = {
      host,
      box,
      status,
      progress,
      startButton,
      hideButton,
      keepFirstInput: firstInput,
      keepLastInput: lastInput
    };

    const savePanelSettings = () => {
      const settings = readPanelKeepSettings();
      if (settings) persistKeepSettings();
    };
    firstInput.addEventListener("change", savePanelSettings);
    lastInput.addEventListener("change", savePanelSettings);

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

      const confirmed = window.confirm(
        "Будут удалены сохранённые публикации, кроме указанных диапазонов.\n\n" +
        `Первые: ${keepFirst}; последние: ${keepLast} (0 — не оставлять).\n` +
        "Если диапазоны пересекаются, останутся все публикации.\n\n" +
        "Это не удалит оригинальные публикации. Расширение не сможет отменить массовое действие."
      );
      if (!confirmed) return;

      persistKeepSettings();
      let currentClient;
      try {
        currentClient = new Core.UnsaverClient({
          delayMs,
          keepFirst,
          keepLast,
          getCsrfToken: () => Core.readCookie("csrftoken")
        });
      } catch (error) {
        setStatus(`Ошибка: ${error.message}`, true);
        return;
      }

      client = currentClient;
      running = true;
      startButton.textContent = "Отменить";
      hideButton.disabled = true;
      firstInput.disabled = true;
      lastInput.disabled = true;
      progress.hidden = false;
      setStatus("Проверяю сессию и получаю список…");

      const report = (update) => {
        if (!panel || client !== currentClient) return;
        if (update.stage === "listing") {
          progress.textContent = `Получен список: ${update.count} публикаций (страница ${update.page})`;
        } else if (update.stage === "selected") {
          progress.textContent = `Оставлено по настройкам: ${update.kept}; для удаления: ${update.remove}`;
        } else if (update.stage === "unsaving") {
          progress.textContent = `Обработано ${update.current} из ${update.total}; удалено: ${update.unsaved}; пропущено: ${update.skipped}`;
        }
      };

      try {
        const result = await currentClient.run(report);
        if (client !== currentClient) return;
        if (result.total === 0) {
          setStatus("Сохранённых публикаций не найдено. Обновите страницу.");
        } else if (result.remove === 0) {
          setStatus(`Ничего не удалено: выбранные диапазоны оставляют все ${result.kept} публикаций.`);
        } else {
          setStatus(`Готово: удалено ${result.unsaved}, оставлено ${result.kept}, пропущено ${result.skipped}. Обновите страницу.`);
        }
        progress.textContent = `Всего: ${result.total}; для удаления: ${result.remove}; оставлено: ${result.kept}`;
      } catch (error) {
        if (client !== currentClient) return;
        if (error && error.name === "CancelledError") {
          setStatus("Остановлено. Уже выполненные удаления нельзя отменить этой кнопкой.");
        } else {
          setStatus(`Ошибка: ${error && error.message ? error.message : "неизвестная ошибка"}`, true);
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
          }
        }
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
        keepLast: 0
      });
      delayMs = Core.normalizeDelay(stored.delayMs);
      keepFirst = Core.normalizeCount(stored.keepFirst);
      keepLast = Core.normalizeCount(stored.keepLast);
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
      if (changes.delayMs) delayMs = Core.normalizeDelay(changes.delayMs.newValue);
      if (changes.keepFirst) keepFirst = Core.normalizeCount(changes.keepFirst.newValue);
      if (changes.keepLast) keepLast = Core.normalizeCount(changes.keepLast.newValue);
      updatePanelInputs();
    });
  }

  syncPanel();
  setInterval(syncPanel, 500);
})();
