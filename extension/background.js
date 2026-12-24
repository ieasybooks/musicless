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
const { optional_host_permissions: SITES = [], content_scripts: SCRIPTS } = chrome.runtime.getManifest();
let syncing = Promise.resolve();
async function registerSites() {
  const allowed = await Promise.all(SITES.map((site) => chrome.permissions.contains({ origins: [site] })));
  const matches = SITES.filter((_, at) => allowed[at]);
  const registered = (await chrome.scripting.getRegisteredContentScripts()).map(({ id }) => id);
  if (!matches.length) {
    if (registered.length) await chrome.scripting.unregisterContentScripts();
    return;
  }
  const scripts = SCRIPTS.map(({ js, css = [], run_at, all_frames, world = "ISOLATED" }, at) => ({
    id: `site-${at}`, matches, js, css, world, runAt: run_at, allFrames: all_frames, persistAcrossSessions: true,
  }));
  // Updated in place, so a page that loads meanwhile still gets them.
  const known = scripts.filter(({ id }) => registered.includes(id));
  const added = scripts.filter(({ id }) => !registered.includes(id));
  const old = registered.filter((id) => !scripts.some((script) => script.id === id)); // from an earlier version
  if (old.length) await chrome.scripting.unregisterContentScripts({ ids: old });
  if (known.length) await chrome.scripting.updateContentScripts(known);
  if (added.length) await chrome.scripting.registerContentScripts(added);
}
function syncSites() {
  syncing = syncing.then(registerSites).catch((error) => console.error("[musicless] could not update the sites", error));
}
if (SITES.length) {
  for (const event of [chrome.runtime.onInstalled, chrome.runtime.onStartup, chrome.permissions.onAdded, chrome.permissions.onRemoved]) {
    event.addListener(syncSites);
  }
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
