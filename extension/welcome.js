// First-run page: the disclosure and the one choice that turns Musicless on,
// then what to expect, where the control is, and the one thing left to do.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { loadSettings, onSettingsChanged } from "./settings.js";
import { IN_SAFARI, hasSiteAccess, onAccept, onSiteAccessChanged } from "./site-access.js";

const $ = (id) => document.getElementById(id);
localizePage();
// Safari draws the page as Apple draws setup screens, like the companion app
// (pages.css), and words it as the second step of setup: the app's first turns
// Musicless on in Safari's settings, and this page finishes it.
if (IN_SAFARI) {
  document.documentElement.classList.add("safari");
  for (const element of document.querySelectorAll("[data-i18n-safari]")) {
    element.textContent = t(element.dataset.i18nSafari);
    element.hidden = false;
  }
}
$("privacy").href = t("link_privacy_url");
const brand = document.querySelector(".brand");
let currentConsent = null;
function hint(on) {
  $("step1Title").textContent = t(on ? "done_step1_title" : "done_step1_off_title");
  $("step3Title").textContent = t(on ? "done_step3_title" : "done_step3_off_title");
  if (on) {
    $("step1Text").textContent = t("done_step1_text");
    localizeWithGlyph($("step3Text"), "done_step3_text", { on: true });
  } else {
    localizeWithGlyph($("step1Text"), "done_step1_off_text");
    $("step3Text").textContent = t("done_step3_off_text");
  }
}

function show(consented) {
  if (consented === currentConsent) return;
  const celebrate = currentConsent === false && consented;
  currentConsent = consented;
  brand.classList.toggle("intact", !consented);
  brand.removeAttribute("hidden"); // SVG has no reflecting .hidden property
  $("setup").classList.toggle("off", consented);
  $("done").classList.toggle("off", !consented);
  document.querySelector("main").classList.toggle("celebrate", celebrate);
  if (celebrate) $("doneHeading").focus();
}

// Musicless is ready once the user turned it on and, in Safari, allowed it on
// YouTube. Until then the page keeps its one button, which does both.
let stored = null;
let access = !IN_SAFARI;
let denied = false; // Safari's prompt was declined
function render() {
  if (!stored) return;
  show(stored.consented && access);
  $("accessHint").hidden = access || denied;
  $("accessDenied").hidden = !denied;
}
function update(settings) {
  stored = settings;
  hint(settings.autoStart);
  render();
}
onSettingsChanged(update);
Promise.all([loadSettings(), hasSiteAccess()]).then(([settings, allowed]) => {
  access = allowed;
  update(settings);
});
onSiteAccessChanged((allowed) => {
  access = allowed;
  if (allowed) denied = false;
  render();
});
onAccept((allowed) => {
  stored = { ...stored, consented: true };
  access = allowed;
  denied = !access;
  render();
});
// Safari: YouTube opens in this tab, not through the link, which on iPhone and
// iPad may open the YouTube app, where Musicless cannot run.
$("open").addEventListener("click", (event) => {
  if (!IN_SAFARI) return;
  event.preventDefault();
  chrome.tabs.update({ url: $("open").href });
});

// Opened from a video's button: return to its tab and ask that same document
// to reload where it was. A different page later in the tab must be left alone.
let videoTab = null;
function offerBack(tab) {
  videoTab = Number.isInteger(tab?.id) && Number.isInteger(tab.frameId) && typeof tab.documentId === "string" ? tab : null;
  $("back").hidden = videoTab === null;
  $("open").hidden = videoTab !== null;
  $("doneText").hidden = videoTab !== null; // the one tab that matters is reloaded by the button
}
const safariKey = tab => tab && `videoTab:${tab.windowId}:${!!tab.incognito}`;
let videoTabKey = "videoTab";
async function watchVideoTab() {
  if (IN_SAFARI) {
    const self = await chrome.tabs.getCurrent();
    if (!self) return;
    videoTabKey = safariKey(self);
  }
  // A request or removal during either initial lookup supersedes its result.
  let changed = false;
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "session") return;
    // A Welcome moved to a different window can be reused there.
    if (IN_SAFARI && !(videoTabKey in changes) && Object.keys(changes).some(key => key.startsWith("videoTab:"))) {
      const key = safariKey(await chrome.tabs.getCurrent());
      if (key && key in changes) videoTabKey = key;
    }
    if (!(videoTabKey in changes)) return;
    changed = true;
    offerBack(changes[videoTabKey].newValue);
  });
  const { [videoTabKey]: tab } = await chrome.storage.session.get(videoTabKey);
  if (changed || !Number.isInteger(tab?.id)) return;
  const open = await chrome.tabs.get(tab.id).catch(() => null);
  if (!changed) offerBack(open && (!IN_SAFARI || safariKey(open) === videoTabKey) ? tab : null);
}
watchVideoTab();

// Either tab may have moved since the request, including during the reload.
async function stillLocal(id) {
  const [self, tab] = await Promise.all([chrome.tabs.getCurrent(), chrome.tabs.get(id).catch(() => null)]);
  return safariKey(self) === videoTabKey && safariKey(tab) === videoTabKey;
}

// The video's document reloads where it was; then its tab comes forward and this
// page closes. A page that has since replaced that document is not reloaded. If
// the tab is gone, this page stays, and offers YouTube instead of the way back.
$("back").addEventListener("click", async () => {
  const target = videoTab;
  if (!target) return;
  const { id, frameId, documentId } = target;
  if (IN_SAFARI && !await stillLocal(id)) {
    if (videoTab === target) offerBack(null);
    return;
  }
  if (videoTab !== target) return;
  // Both IDs matter on Chrome/Firefox: a document alone can still be in the
  // Back/Forward cache. Safari rejects specifying both frameId and documentId.
  const options = IN_SAFARI ? { documentId } : { frameId, documentId };
  await chrome.tabs.sendMessage(id, { type: "reload" }, options).catch(() => {});
  // A different video can request this same page while the first one replies.
  if (videoTab !== target) return;
  offerBack(null);
  await chrome.storage.session.remove(videoTabKey);
  if (IN_SAFARI && !await stillLocal(id)) return;
  if (videoTab) return;
  const tab = await chrome.tabs.update(id, { active: true }).catch(() => null);
  if (!tab || videoTab) return;
  await chrome.windows?.update?.(tab.windowId, { focused: true });
  const self = await chrome.tabs.getCurrent();
  if (self && !videoTab) await chrome.tabs.remove(self.id);
});
