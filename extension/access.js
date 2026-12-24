// The sites besides YouTube, X and Facebook, for the first-run page and the
// popup: allowed all at once, with the browser's one question. The browser keeps
// the answer; background.js adds the content scripts. Safari's manifest has none.
export const SITES = chrome.runtime.getManifest().optional_host_permissions ?? [];

// Asks for the ones not allowed yet; the browser asks nothing if there are none.
// It needs the user's click itself: call it before awaiting anything. YouTube
// works whatever the answer, so callers do not wait for it.
export function askForSites() {
  if (SITES.length) chrome.permissions.request({ origins: SITES }).catch(() => {});
}

export const sitesAllowed = async () => !SITES.length || chrome.permissions.contains({ origins: SITES });
