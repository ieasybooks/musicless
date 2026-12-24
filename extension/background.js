// Opens the welcome page: once on install, and when the button on a video asks
// for it before the first run ("Turn on Musicless"), focusing the page if it is
// already open. The tab and document that asked are kept for "Back to the video".
// Tabs that were open before need a reload before Musicless can work in them.
async function openWelcome() {
  const url = chrome.runtime.getURL("welcome.html");
  const [tab] = await chrome.tabs.query({ url });
  if (!tab) {
    await chrome.tabs.create({ url });
    return;
  }
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows?.update?.(tab.windowId, { focused: true });
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  // Seed the handshake token on install/update so content scripts can read it
  // from storage without waking an idle background script.
  engineToken().catch(() => {});
  // Safari does not define chrome.runtime.OnInstalledReason, only the string.
  if (reason === "install") openWelcome();
});

// The sites the user may add in the popup (the manifest's optional ones; Safari's
// has none). Their content scripts are the manifest's own, registered for the
// ones allowed now. Chrome forgets registered scripts when the extension is
// updated, and the user can take a site back in the browser's settings, so this
// runs at both.
const { optional_host_permissions: SITES = [], content_scripts = [] } = chrome.runtime.getManifest();
// Firefox gives the manifest's files as full addresses, and takes only paths.
const paths = (files) => (files ?? []).map((file) => file.replace(chrome.runtime.getURL(""), ""));
const SCRIPTS = content_scripts.map(({ js, css, run_at, all_frames, world }) => (
  { js: paths(js), css: paths(css), world: world ?? "ISOLATED", runAt: run_at, allFrames: all_frames }));
let syncing = Promise.resolve();
async function registerSites() {
  const allowed = await Promise.all(SITES.map((site) => chrome.permissions.contains({ origins: [site] })));
  const matches = SITES.filter((_, at) => allowed[at]);
  const registered = (await chrome.scripting.getRegisteredContentScripts()).map(({ id }) => id);
  if (!matches.length) {
    if (registered.length) await chrome.scripting.unregisterContentScripts();
    return;
  }
  const scripts = SCRIPTS.map((script, at) => ({ ...script, id: `site-${at}`, matches, persistAcrossSessions: true }));
  // Updated in place, so a page that loads meanwhile still gets them.
  const known = scripts.filter(({ id }) => registered.includes(id));
  const added = scripts.filter(({ id }) => !registered.includes(id));
  const old = registered.filter((id) => !scripts.some((script) => script.id === id)); // from an earlier version
  if (old.length) await chrome.scripting.unregisterContentScripts({ ids: old });
  if (known.length) await chrome.scripting.updateContentScripts(known);
  if (added.length) await chrome.scripting.registerContentScripts(added);
}
// Firefox runs a new version in the YouTube pages already open, where the old
// one stopped without a word (audio.js), but not in the pages of these sites:
// left alone, they would fall silent and reload, maybe with a post half written.
async function replaceInOpenPages() {
  const { origins } = await chrome.permissions.getAll();
  const url = SITES.filter((site) => origins.includes(site));
  for (const { id: tabId } of url.length ? await chrome.tabs.query({ url }) : []) {
    // Only where the old version ran: added late, it could not read the audio.
    const ran = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true }, world: "MAIN", injectImmediately: true, func: () => window.__musiclessCapture === true,
    }).catch(() => []);
    const frameIds = ran.filter(({ result }) => result).map(({ frameId }) => frameId);
    if (!frameIds.length) continue;
    const target = { tabId, frameIds };
    for (const { js, css, world } of SCRIPTS) {
      if (css.length) await chrome.scripting.insertCSS({ target, files: css }).catch(() => {});
      await chrome.scripting.executeScript({ target, files: js, world, injectImmediately: true }).catch(() => {});
    }
  }
}
function syncSites() {
  syncing = syncing.then(registerSites).catch((error) => console.error("[musicless] could not update the sites", error));
}
if (SITES.length) {
  for (const event of [chrome.runtime.onInstalled, chrome.runtime.onStartup, chrome.permissions.onAdded, chrome.permissions.onRemoved]) {
    event.addListener(syncSites);
  }
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === "update" && chrome.runtime.getURL("").startsWith("moz-extension:")) {
      replaceInOpenPages().catch((error) => console.error("[musicless] could not update open pages", error));
    }
  });
}

// The hidden frame's secret (see engine.js), made here and nowhere else.
// Requests are answered one at a time, so tabs that start together all get
// the one that is stored; a stored one is never replaced.
let tokens = Promise.resolve();
function engineToken() {
  const next = tokens.then(async () => {
    const { engineToken } = await chrome.storage.local.get("engineToken");
    if (engineToken) return engineToken;
    const token = crypto.randomUUID();
    await chrome.storage.local.set({ engineToken: token });
    return token;
  });
  tokens = next.catch(() => {});
  return next;
}

// Only the extension's own scripts can send these (pages cannot reach it).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "open-welcome") {
    const asked = sender.tab ? chrome.storage.session.set({
      videoTab: { id: sender.tab.id, frameId: sender.frameId, documentId: sender.documentId },
    }) : Promise.resolve();
    asked.catch(() => {}).then(openWelcome);
  }
  if (message?.type !== "engine-token") return;
  engineToken().then((token) => sendResponse({ token }), () => sendResponse({}));
  return true; // Chrome keeps sendResponse available for the async reply.
});
