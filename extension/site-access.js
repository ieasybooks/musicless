// Safari asks before an extension may run on a website, even for the sites its
// manifest names, and starts every site at "Ask". Turning Musicless on in Safari
// therefore also asks for YouTube: one Safari prompt covers every YouTube site,
// so nobody has to allow each one in Settings. Other browsers grant the sites
// on install and are not asked again.
import { settings } from "./settings.js";

export const IN_SAFARI = chrome.runtime.getURL("").startsWith("safari-web-extension:");

// The sites the content scripts run on (manifest.json).
const SITES = [...new Set(chrome.runtime.getManifest().content_scripts.flatMap((entry) => entry.matches))];

// Whether Musicless may run on every YouTube site. Always true outside Safari.
export async function hasSiteAccess() {
  return !IN_SAFARI || chrome.permissions.contains({ origins: SITES }).catch(() => false);
}

// Shows Safari's prompt. Call it straight from a click, before anything is
// awaited: Safari only prompts during the click. Resolves true when every site
// is allowed: Safari can answer yes while one is still at Ask in its settings.
export async function requestSiteAccess() {
  if (!IN_SAFARI) return true;
  await chrome.permissions.request({ origins: SITES }).catch(() => {});
  return hasSiteAccess();
}

// Setup and the popup use the same button. Consent survives a denied Safari
// prompt, so retrying just the permission never needs another storage write.
export function onAccept(complete) {
  const button = document.getElementById("accept");
  const error = document.getElementById("consentError");
  button.addEventListener("click", async () => {
    if (button.ariaDisabled === "true") return;
    const allowed = requestSiteAccess(); // still inside the click
    button.ariaDisabled = "true";
    error.hidden = true;
    let access;
    try {
      if (!settings.consented) {
        await chrome.storage.sync.set({ consented: true });
        settings.consented = true; // the storage event can arrive after a permission retry
      }
      access = await allowed;
    } catch {
      error.hidden = false;
      return;
    } finally {
      button.ariaDisabled = "false";
    }
    complete(access);
  });
}

// Calls back when the user allows or removes a site, here or in Safari Settings.
// Settings changes made while this page was hidden are read when it shows again.
export function onSiteAccessChanged(callback) {
  if (!IN_SAFARI) return;
  const check = () => hasSiteAccess().then(callback);
  chrome.permissions.onAdded?.addListener(check);
  chrome.permissions.onRemoved?.addListener(check);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") check();
  });
  window.addEventListener("focus", check);
}
