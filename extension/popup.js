// Toolbar popup: one-time consent, then the default for every video the user opens.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { loadSettings } from "./settings.js";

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

// X and Facebook: the switch is the browser's own permission for the site, so
// it also follows a change made in the browser's settings. background.js adds
// or removes the content scripts (the popup may close under the browser's
// question). Safari's manifest has no such sites.
const optional = chrome.runtime.getManifest().optional_host_permissions ?? [];
const sites = [...document.querySelectorAll("[data-site]")].map((box) => ({
  box, origins: optional.filter((origin) => `.${new URL(origin.replace("*", "")).hostname}`.endsWith(`.${box.dataset.site}`)),
}));
// On while any of the site's addresses is allowed: the scripts run there, and
// the switch is the way to stop them.
async function renderSites() {
  for (const { box, origins } of sites) {
    const allowed = await Promise.all(origins.map((origin) => chrome.permissions.contains({ origins: [origin] })));
    box.checked = allowed.includes(true);
  }
}
if (optional.length) {
  $("sites").hidden = false;
  renderSites();
  chrome.permissions.onAdded.addListener(renderSites);
  chrome.permissions.onRemoved.addListener(renderSites);
  for (const { box, origins } of sites) {
    // The question needs the click itself: nothing may be awaited before it.
    box.addEventListener("change", () => {
      const asked = box.checked ? chrome.permissions.request({ origins }) : chrome.permissions.remove({ origins });
      asked.catch(() => {}).then(renderSites);
    });
  }
}
