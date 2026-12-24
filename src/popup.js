(() => {
  "use strict";

  const Core = globalThis.InstagramUnsaverCore;
  const delayInput = document.getElementById("delay");
  const keepFirstInput = document.getElementById("keep-first");
  const keepLastInput = document.getElementById("keep-last");
  const saveButton = document.getElementById("save");
  const status = document.getElementById("settings-status");

  if (!Core || !delayInput || !keepFirstInput || !keepLastInput || !saveButton || !status) return;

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
    return {
      delayMs: readDelay(),
      keepFirst: readCount(keepFirstInput, "Первые"),
      keepLast: readCount(keepLastInput, "Последние")
    };
  }

  async function load() {
    try {
      const stored = await chrome.storage.local.get({
        delayMs: Core.DEFAULT_DELAY_MS,
        keepFirst: 0,
        keepLast: 0
      });
      delayInput.value = String(Core.normalizeDelay(stored.delayMs));
      keepFirstInput.value = String(Core.normalizeCount(stored.keepFirst));
      keepLastInput.value = String(Core.normalizeCount(stored.keepLast));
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
      keepFirstInput.value = String(settings.keepFirst);
      keepLastInput.value = String(settings.keepLast);
      showStatus("Сохранено. Откройте или обновите вкладку Instagram.");
    } catch (error) {
      showStatus(error.message || "Не удалось сохранить настройки", true);
    } finally {
      saveButton.disabled = false;
    }
  });

  for (const input of [delayInput, keepFirstInput, keepLastInput]) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") saveButton.click();
    });
  }

  load();
})();
