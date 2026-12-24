(() => {
  "use strict";

  const Core = globalThis.InstagramUnsaverCore;
  const delayInput = document.getElementById("delay");
  const fastModeInput = document.getElementById("fast-mode");
  const keepFirstInput = document.getElementById("keep-first");
  const keepLastInput = document.getElementById("keep-last");
  const removeLastInput = document.getElementById("remove-last");
  const tiktokKeepFirstInput = document.getElementById("tiktok-keep-first");
  const tiktokKeepLastInput = document.getElementById("tiktok-keep-last");
  const tiktokRemoveLastInput = document.getElementById("tiktok-remove-last");
  const hasTiktokSettings = Boolean(tiktokKeepFirstInput && tiktokKeepLastInput && tiktokRemoveLastInput);
  const saveButton = document.getElementById("save");
  const status = document.getElementById("settings-status");

  if (!Core || !delayInput || !fastModeInput || !keepFirstInput || !keepLastInput || !removeLastInput || !saveButton || !status) return;

  function showStatus(message, isError) {
    status.textContent = message;
    status.classList.toggle("error", Boolean(isError));
  }

  function readDelay() {
    const value = Number(delayInput.value);
    if (!Number.isFinite(value) || value < 500 || value > 10000) {
      throw new Error("Укажите паузу от 500 до 10000 мс");
    }
    return Math.round(value);
  }

  function readCount(input, label) {
    const raw = String(input.value).trim();
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < 0 || value > Core.MAX_KEEP_COUNT) {
      throw new Error(`${label}: укажите целое число от 0 до ${Core.MAX_KEEP_COUNT}`);
    }
    return value;
  }

  function readSettings() {
    const fastMode = fastModeInput.checked;
    const settings = {
      delayMs: fastMode ? Core.FAST_DELAY_MS : readDelay(),
      keepFirst: readCount(keepFirstInput, "Первые добавленные"),
      keepLast: readCount(keepLastInput, "Последние добавленные"),
      removeLast: readCount(removeLastInput, "Быстрый тест"),
      fastMode,
      listDelayMs: fastMode ? Core.FAST_LIST_DELAY_MS : Core.DEFAULT_LIST_DELAY_MS
    };
    if (settings.removeLast > 0 && (settings.keepFirst > 0 || settings.keepLast > 0)) {
      throw new Error("Для быстрого теста установите оба диапазона «Первые добавленные» и «Последние добавленные» в 0");
    }
    if (hasTiktokSettings) {
      settings.tiktokKeepFirst = readCount(tiktokKeepFirstInput, "TikTok keepFirst");
      settings.tiktokKeepLast = readCount(tiktokKeepLastInput, "TikTok keepLast");
      settings.tiktokRemoveLast = readCount(tiktokRemoveLastInput, "TikTok: пробный режим");
      if (settings.tiktokRemoveLast > 0 &&
          (settings.tiktokKeepFirst > 0 || settings.tiktokKeepLast > 0)) {
        throw new Error("Для TikTok пробного режима оба диапазона должны быть 0");
      }
    }
    return settings;
  }

  function syncFastMode() {
    const fast = fastModeInput.checked;
    delayInput.disabled = fast;
    if (fast) delayInput.value = String(Core.FAST_DELAY_MS);
    else if (delayInput.value === String(Core.FAST_DELAY_MS)) delayInput.value = String(Core.DEFAULT_DELAY_MS);
  }

  async function load() {
    try {
      const stored = await chrome.storage.local.get({
        delayMs: Core.DEFAULT_DELAY_MS,
        keepFirst: 0,
        keepLast: 0,
        removeLast: 0,
        fastMode: false,
        tiktokKeepFirst: 0,
        tiktokKeepLast: 0,
        tiktokRemoveLast: 0
      });
      fastModeInput.checked = stored.fastMode === true;
      delayInput.value = String(fastModeInput.checked
        ? Core.FAST_DELAY_MS
        : Core.normalizeDelay(stored.delayMs));
      keepFirstInput.value = String(Core.normalizeCount(stored.keepFirst));
      keepLastInput.value = String(Core.normalizeCount(stored.keepLast));
      removeLastInput.value = String(Core.normalizeCount(stored.removeLast));
      if (hasTiktokSettings) {
        tiktokKeepFirstInput.value = String(Core.normalizeCount(stored.tiktokKeepFirst));
        tiktokKeepLastInput.value = String(Core.normalizeCount(stored.tiktokKeepLast));
        tiktokRemoveLastInput.value = String(Core.normalizeCount(stored.tiktokRemoveLast));
      }
      syncFastMode();
    } catch (_) {
      showStatus("Не удалось прочитать настройки", true);
    }
  }

  saveButton.addEventListener("click", async () => {
    try {
      const settings = readSettings();
      saveButton.disabled = true;
      await chrome.storage.local.set(settings);
      delayInput.value = String(settings.delayMs);
      fastModeInput.checked = settings.fastMode;
      keepFirstInput.value = String(settings.keepFirst);
      keepLastInput.value = String(settings.keepLast);
      removeLastInput.value = String(settings.removeLast);
      if (hasTiktokSettings) {
        tiktokKeepFirstInput.value = String(settings.tiktokKeepFirst);
        tiktokKeepLastInput.value = String(settings.tiktokKeepLast);
        tiktokRemoveLastInput.value = String(settings.tiktokRemoveLast);
      }
      syncFastMode();
      showStatus(settings.fastMode
        ? "Сохранено. Быстрый режим Instagram включён: 250 мс, лимит 600 запросов/5 минут. Обновите открытую вкладку."
        : "Сохранено. Обновите открытую вкладку Instagram или TikTok.");
    } catch (error) {
      showStatus(error.message || "Не удалось сохранить настройки", true);
    } finally {
      saveButton.disabled = false;
    }
  });

  fastModeInput.addEventListener("change", syncFastMode);
  for (const input of [delayInput, keepFirstInput, keepLastInput, removeLastInput,
    ...(hasTiktokSettings ? [tiktokKeepFirstInput, tiktokKeepLastInput, tiktokRemoveLastInput] : [])]) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") saveButton.click();
    });
  }

  load();
})();
