// Toolbar popup: one-time consent, then the default for every video the user opens.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { loadSettings } from "./settings.js";
import { formatShortcut, getShortcut, loadShortcut, onShortcutChanged, saveShortcut, shortcutFromEvent } from "./shortcut.js";

const $ = (id) => document.getElementById(id);
localizePage();
$("help").href = t("link_help_url");
$("privacy").href = t("link_privacy_url");

// The logo in the catalog's language: Arabic has its own, with «بلا موسيقى».
const logo = document.querySelector(".popup-header img");
if (document.documentElement.lang === "ar") {
  document.querySelector(".popup-header source").srcset = "icons/musicless-logo-ar-paper.svg";
  logo.src = "icons/musicless-logo-ar-ink.svg";
}
logo.alt = t("extension_name");

function show(consented) {
  $("consent").hidden = consented;
  $("settings").hidden = !consented;
}

// The switch sets the default for every video the user opens. The player button changes one video.
function hint() {
  const on = $("autoStart").checked;
  localizeWithGlyph($("oneVideo"), on ? "popup_default_on" : "popup_one_video", { on });
  $("autoStart").setAttribute("aria-describedby", "oneVideo");
}

// `consented` stays false until the user turns Musicless on, here or on the first-run page.
function render(stored) {
  $("autoStart").checked = stored.autoStart;
  hint();
  show(stored.consented);
}
loadSettings().then(render);
$("accept").addEventListener("click", async () => {
  await chrome.storage.sync.set({ consented: true });
  $("done").hidden = false;
  show(true);
  $("autoStart").focus();
});
$("autoStart").addEventListener("change", () => {
  hint();
  chrome.storage.sync.set({ autoStart: $("autoStart").checked });
});

const shortcutBtn = $("shortcutBtn");
let recording = false;

function renderShortcut(shortcut) {
  if (recording) return;
  shortcutBtn.textContent = formatShortcut(shortcut, t("popup_shortcut_off"));
  shortcutBtn.dataset.off = shortcut ? "false" : "true";
  shortcutBtn.dataset.recording = "false";
}

function stopRecording() {
  if (!recording) return;
  recording = false;
  document.removeEventListener("keydown", onRecordKeydown, true);
  renderShortcut(getShortcut());
}

async function onRecordKeydown(event) {
  if (!recording) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.code === "Escape") {
    stopRecording();
    return;
  }
  if ((event.code === "Backspace" || event.code === "Delete") &&
      !event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
    stopRecording();
    await saveShortcut(null);
    renderShortcut(null);
    return;
  }
  const next = shortcutFromEvent(event);
  if (!next) return;
  stopRecording();
  await saveShortcut(next);
  renderShortcut(next);
}

shortcutBtn.addEventListener("click", () => {
  if (recording) {
    stopRecording();
    return;
  }
  recording = true;
  shortcutBtn.textContent = t("popup_shortcut_recording");
  shortcutBtn.dataset.recording = "true";
  shortcutBtn.dataset.off = "false";
  document.addEventListener("keydown", onRecordKeydown, true);
});
shortcutBtn.addEventListener("blur", stopRecording);

onShortcutChanged(renderShortcut);
loadShortcut().then(renderShortcut);
