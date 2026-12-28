// Toolbar popup: one-time consent, then the default for every video the user opens.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { loadSettings, onSettingsChanged } from "./settings.js";
import { hasSiteAccess, requestSiteAccess } from "./site-access.js";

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
const toggle = $("autoStart");
let savedDefault;
function showDefault(on) {
  toggle.checked = on;
  localizeWithGlyph($("oneVideo"), on ? "popup_default_on" : "popup_one_video", { on });
  toggle.setAttribute("aria-describedby", "oneVideo");
}

// `consented` stays false until the user turns Musicless on, here or on the first-run page.
// In Safari, Musicless also needs to be allowed on YouTube: the same button asks.
function render(stored, access) {
  savedDefault = stored.autoStart;
  showDefault(savedDefault);
  show(stored.consented && access);
  $("accessHint").hidden = access;
}
Promise.all([loadSettings(), hasSiteAccess()]).then(([stored, access]) => render(stored, access));
$("accept").addEventListener("click", async () => {
  const allowed = requestSiteAccess(); // first: Safari only prompts during the click
  await chrome.storage.sync.set({ consented: true });
  if (!await allowed) {
    $("accessHint").hidden = true;
    $("accessDenied").hidden = false;
    return;
  }
  $("done").hidden = false;
  show(true);
  toggle.focus();
});
onSettingsChanged(({ autoStart }) => {
  if (savedDefault === autoStart) return;
  savedDefault = autoStart;
  showDefault(savedDefault);
});
// Keep keyboard focus on the switch while allowing only one write at a time.
toggle.addEventListener("click", (event) => {
  if (toggle.ariaDisabled === "true") event.preventDefault();
});
toggle.addEventListener("change", async () => {
  const autoStart = toggle.checked;
  toggle.ariaDisabled = "true";
  $("saveError").hidden = true;
  showDefault(autoStart);
  try {
    await chrome.storage.sync.set({ autoStart });
    // Another window may already have changed the default again.
    savedDefault = toggle.checked;
  } catch {
    showDefault(savedDefault);
    $("saveError").hidden = false;
  } finally {
    toggle.ariaDisabled = "false";
  }
});
