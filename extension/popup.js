// Toolbar popup: one-time consent, then the default for every video the user opens.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { askForSites, SITES, sitesAllowed } from "./access.js";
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

// The switch sets the default for every video the user opens, on every site. The player button changes one video.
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
  askForSites();
  await chrome.storage.sync.set({ consented: true });
  $("done").hidden = false;
  show(true);
  $("autoStart").focus();
});
$("autoStart").addEventListener("change", () => {
  hint();
  chrome.storage.sync.set({ autoStart: $("autoStart").checked });
  if ($("autoStart").checked) askForSites();
});

// X and Facebook come with the switch. A browser where they are not allowed yet
// (Musicless was on before it had them, or the user said no) gets one button.
let missing = false;
async function renderSites() {
  const allowed = await sitesAllowed();
  $("sites").hidden = allowed;
  if (allowed && missing) $("done").hidden = false; // their open pages need a reload
  missing = !allowed;
}
renderSites();
if (SITES.length) {
  $("consentSites").hidden = false;
  $("allow").addEventListener("click", askForSites);
  chrome.permissions.onAdded.addListener(renderSites);
  chrome.permissions.onRemoved.addListener(renderSites);
}
