// Opens the welcome page: once on install, and when the button on a video asks
// for it before the first run ("Turn on Musicless"), focusing the page if it is
// already open. The tab and document that asked are kept for the way back.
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

// Safari asks the user to allow each website, so Musicless is ready there only
// once it is turned on and allowed on YouTube (site-access.js; this background
// page is a classic script in Safari, so it cannot import it).
const IN_SAFARI = chrome.runtime.getURL("").startsWith("safari-web-extension:");
async function readyInSafari() {
  const { consented } = await chrome.storage.sync.get({ consented: false });
  if (!consented) return false;
  const origins = [...new Set(chrome.runtime.getManifest().content_scripts.flatMap((entry) => entry.matches))];
  return chrome.permissions.contains({ origins }).catch(() => false);
}

// Safari: until Musicless is ready, the welcome page comes forward when the
// user opens a tab (the companion app's "Continue in Safari" opens YouTube in
// one, where Musicless cannot run yet), and when Safari starts this page: an
// iPhone can turn the extension on while Safari is closed, and Safari then
// opens with the app's tab already there and no install event. A user who puts
// setup off is asked less and less: not again for a minute, then two, four and
// so on, up to an hour, until Safari quits. Only a tab starts that wait: with
// Safari open, this page starts as the extension is turned on, right before the
// app's tab. A tab that opens while the welcome page is in front (Safari opens a
// window for it when none is open), or from it (its privacy link), leaves it there.
const NUDGE_AGAIN_MS = 60 * 1000;
const NUDGE_LIMIT_MS = 60 * 60 * 1000;
async function nudge(tab) {
  const { nudgeAfter = 0, nudgeWait = NUDGE_AGAIN_MS } = await chrome.storage.session.get(["nudgeAfter", "nudgeWait"]);
  if (Date.now() < nudgeAfter || await readyInSafari()) return;
  // Only the extension's own pages are looked up: asking Safari about a
  // YouTube tab would make it ask the user for YouTube.
  const welcome = await chrome.tabs.query({ url: chrome.runtime.getURL("welcome.html") });
  const inFront = ({ id, active, windowId }) =>
    id === tab?.id || id === tab?.openerTabId || (active && (!tab || windowId === tab.windowId));
  if (welcome.some(inFront)) return;
  await openWelcome();
  if (tab) await chrome.storage.session.set({ nudgeAfter: Date.now() + nudgeWait, nudgeWait: Math.min(nudgeWait * 2, NUDGE_LIMIT_MS) });
}
// A new tab gets its address a moment later, and a starting Safari its window.
// Tabs that open together, or that woke this page, count once.
let nudging;
function nudgeSoon(tab) {
  clearTimeout(nudging);
  nudging = setTimeout(() => nudge(tab).catch(() => {}), 1000);
}
if (IN_SAFARI) {
  nudgeSoon();
  chrome.tabs.onCreated.addListener(nudgeSoon);
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  // Seed the handshake token on install/update so content scripts can read it
  // from storage without waking an idle background script.
  engineToken().catch(() => {});
  // Safari does not define chrome.runtime.OnInstalledReason, only the string.
  if (reason === "install") welcomeOnInstall().catch(() => {});
});

// Safari also reports an install when it loads the extension again with its
// settings kept (each launch of a development build of the app makes it do so).
// Once Musicless is ready, the page would only say so, and stays closed.
async function welcomeOnInstall() {
  if (!IN_SAFARI || !await readyInSafari()) await openWelcome();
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

// Safari opens a link from another app in Enhanced Security mode, where
// Musicless is too slow to work (script-speed.js); a video's page that finds
// itself there asks to be loaded again (session.js), and a load asked for here
// leaves that mode. Once per tab in a few minutes: a page still that slow after
// it will not be helped by more (Lockdown Mode slows every page), and offers
// Reload page. An embedded player's tab is another site's, and is left alone.
const RELOADED_RECENTLY_MS = 5 * 60 * 1000;
async function leaveEnhancedSecurity({ tab, frameId }) {
  const key = `leftEnhancedSecurity:${tab.id}`;
  const { [key]: last = 0 } = await chrome.storage.session.get(key);
  if (frameId !== 0 || Date.now() - last < RELOADED_RECENTLY_MS) return false;
  await chrome.storage.session.set({ [key]: Date.now() });
  // After the answer, which the page would not get once it is gone.
  setTimeout(() => chrome.tabs.reload(tab.id).catch(() => {}));
  return true;
}

// Only the extension's own scripts can send these (pages cannot reach it).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "leave-enhanced-security") {
    leaveEnhancedSecurity(sender).then(sendResponse, () => sendResponse(false));
    return true;
  }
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
