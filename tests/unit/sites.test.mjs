// X and Facebook: the manifest's optional sites, the content scripts
// background.js registers for the ones the user allowed, and the player found
// around a video on pages without player markup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { flush, load, plain } from "./sandbox.mjs";

const manifest = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
const X = "https://x.com/*";
const FACEBOOK = manifest.optional_host_permissions.filter((site) => site.includes("facebook.com"));

test("the sites are optional: no site is added to the ones asked for at install", () => {
  assert.deepEqual(manifest.optional_host_permissions, [X, ...FACEBOOK]);
  assert.ok(!("host_permissions" in manifest));
  for (const { matches } of manifest.content_scripts) assert.ok(matches.every((match) => /youtube/.test(match)));
  const frames = manifest.web_accessible_resources.filter(({ resources }) => resources.includes("separator.html")).flatMap(({ matches }) => matches);
  for (const site of manifest.optional_host_permissions) assert.ok(frames.includes(site), `${site} may load the hidden frame`);
});

// background.js with a browser that keeps registered scripts and permissions.
function browser({ allowed = [], registered = [], firefox = false, tabs = [] } = {}) {
  const permissions = new Set(allowed);
  const scripts = new Map(registered.map((script) => [script.id, script]));
  const calls = [];
  const events = {};
  const injected = [];
  const base = firefox ? "moz-extension://id/" : "chrome-extension://id/";
  // As Firefox gives it: files as full addresses, and null for what is absent.
  const given = !firefox ? manifest : { ...manifest, content_scripts: manifest.content_scripts.map((script) => (
    { ...script, js: script.js.map((file) => base + file), css: script.css?.map((file) => base + file) ?? null })) };
  const event = (name) => ({ addListener: (fn) => { (events[name] ??= []).push(fn); } });
  load("background.js", {
    chrome: {
      runtime: { getManifest: () => given, getURL: (file) => base + file, onInstalled: event("installed"), onStartup: event("startup"), onMessage: event("message") },
      tabs: { query: async () => tabs },
      permissions: { getAll: async () => ({ origins: [...permissions] }), contains: async ({ origins }) => origins.every((origin) => permissions.has(origin)), onAdded: event("added"), onRemoved: event("removed") },
      scripting: {
        insertCSS: async ({ target, files }) => { injected.push([target.tabId, plain(target.frameIds), plain(files)]); },
        executeScript: async ({ target, files, world, func }) => {
          if (func) return tabs.find(({ id }) => id === target.tabId).frames.map((result, frameId) => ({ frameId, result }));
          injected.push([target.tabId, plain(target.frameIds), plain(files), world]);
        },
        getRegisteredContentScripts: async () => [...scripts.values()],
        registerContentScripts: async (added) => {
          calls.push("register");
          for (const script of added) {
            if (scripts.has(script.id)) throw new Error(`Duplicate script ID '${script.id}'`);
            scripts.set(script.id, plain(script));
          }
        },
        updateContentScripts: async (known) => {
          calls.push("update");
          for (const script of known) scripts.set(script.id, plain(script));
        },
        unregisterContentScripts: async (filter) => {
          calls.push("unregister");
          for (const id of filter?.ids ?? [...scripts.keys()]) scripts.delete(id);
        },
      },
      storage: { local: { get: async () => ({ engineToken: "kept" }) } },
    },
  });
  return {
    permissions, scripts, calls, injected,
    async fire(name) {
      for (const fn of events[name]) fn({ reason: "update" });
      await flush();
    },
  };
}

test("an allowed site gets the manifest's own content scripts, in both worlds", async () => {
  const env = browser({ allowed: [X] });
  await env.fire("added");
  const [page, content] = [...env.scripts.values()];
  assert.deepEqual(page, { id: "site-0", matches: [X], js: ["capture.js", "intent.js"], css: [], world: "MAIN", runAt: "document_start", allFrames: true, persistAcrossSessions: true });
  const firefox = browser({ allowed: [X], firefox: true });
  await firefox.fire("added");
  assert.deepEqual([...firefox.scripts.values()], [page, content], "Firefox takes paths, not the addresses it gives");
  assert.deepEqual(content, { id: "site-1", matches: [X], js: ["content.bundle.js"], css: ["content.css"], world: "ISOLATED", runAt: "document_start", allFrames: true, persistAcrossSessions: true });
});

test("the registered sites follow the permissions, also after an update of the extension", async () => {
  const env = browser();
  await env.fire("installed");
  assert.deepEqual(env.calls, [], "nothing allowed, nothing registered");
  env.permissions.add(X);
  await env.fire("added");
  for (const site of FACEBOOK) env.permissions.add(site);
  await env.fire("added");
  assert.deepEqual(env.calls, ["register", "update"], "changed in place");
  assert.deepEqual(env.scripts.get("site-1").matches, [X, ...FACEBOOK]);
  env.permissions.delete(X);
  await env.fire("removed");
  assert.deepEqual(env.scripts.get("site-0").matches, FACEBOOK);
  env.scripts.clear(); // Chrome forgets them on an update
  await env.fire("installed");
  assert.equal(env.scripts.size, 2);
  env.permissions.clear();
  await env.fire("removed");
  assert.equal(env.scripts.size, 0);
});

test("a script that an earlier version registered and this one has not is removed", async () => {
  const env = browser({ allowed: [X], registered: [{ id: "site-0" }, { id: "site-9" }] });
  await env.fire("installed");
  assert.deepEqual([...env.scripts.keys()], ["site-0", "site-1"]);
});

// popup.js with its elements and a browser that asks nothing.
async function popup(allowed) {
  const permissions = new Set(allowed);
  const element = (props = {}) => Object.assign(new EventTarget(), { hidden: true, dataset: {}, classList: { toggle() {} }, setAttribute() {}, append() {}, replaceChildren() {} }, props);
  const elements = new Map();
  const boxes = ["x.com", "facebook.com"].map((site) => element({ dataset: { site }, checked: false }));
  const nothing = { addListener() {} };
  const asked = [];
  load("popup.js", {
    document: {
      documentElement: element(), body: element(), createElement: () => element(),
      getElementById: (id) => elements.get(id) ?? elements.set(id, element()).get(id),
      querySelectorAll: (selector) => (selector === "[data-site]" ? boxes : []), querySelector: () => element(),
    },
    URL, localizePage() {}, localizeWithGlyph() {}, t: (key) => key, loadSettings: async () => ({ consented: true, autoStart: true }),
    chrome: {
      runtime: { getManifest: () => manifest, getURL: (file) => file },
      storage: { sync: { set: async () => {}, get: async () => ({}) } },
      permissions: {
        onAdded: nothing, onRemoved: nothing,
        contains: async ({ origins }) => origins.every((origin) => permissions.has(origin)),
        request: async ({ origins }) => { asked.push(["request", plain(origins)]); for (const origin of origins) permissions.add(origin); return true; },
        remove: async ({ origins }) => { asked.push(["remove", plain(origins)]); for (const origin of origins) permissions.delete(origin); return true; },
      },
    },
  });
  await flush();
  return { boxes, asked, section: elements.get("sites") };
}

test("a switch in the popup asks for its site, and gives all of it back", async () => {
  const { boxes: [x, facebook], asked, section } = await popup([]);
  assert.equal(section.hidden, false);
  assert.deepEqual([x.checked, facebook.checked], [false, false]);
  facebook.checked = true;
  facebook.dispatchEvent(new Event("change"));
  await flush();
  assert.deepEqual([x.checked, facebook.checked], [false, true]);
  facebook.checked = false;
  facebook.dispatchEvent(new Event("change"));
  await flush();
  assert.equal(facebook.checked, false);
  assert.deepEqual(asked, [["request", FACEBOOK], ["remove", FACEBOOK]]);
});

test("a site allowed only in part still shows as on: its scripts run there", async () => {
  const { boxes: [, facebook] } = await popup([FACEBOOK[0]]);
  assert.equal(facebook.checked, true);
});

test("an update in Firefox goes on in the open pages where the old version ran; Chrome's old copy handles its own", async () => {
  const tabs = [{ id: 1, frames: [true, false, true] }, { id: 2, frames: [false] }];
  const chrome = browser({ allowed: [X], tabs });
  await chrome.fire("installed");
  assert.deepEqual(chrome.injected, []);
  const firefox = browser({ allowed: [X], tabs, firefox: true });
  await firefox.fire("installed");
  assert.deepEqual(firefox.injected, [
    [1, [0, 2], ["capture.js", "intent.js"], "MAIN"],
    [1, [0, 2], ["content.css"]],
    [1, [0, 2], ["content.bundle.js"], "ISOLATED"],
  ]);
});

test("changes at once are applied one after the other", async () => {
  const env = browser({ allowed: [X] });
  await Promise.all([env.fire("installed"), env.fire("startup"), env.fire("added")]);
  assert.deepEqual(env.calls, ["register", "update", "update"]);
});

// Elements as boxes, the innermost first; each one's parent is the next.
function chain(...boxes) {
  const body = {};
  const elements = boxes.map(([left, top, width, height]) => ({ getBoundingClientRect: () => ({ left, top, width, height }) }));
  elements.forEach((element, at) => { element.parentElement = elements[at + 1] ?? body; });
  const document = { body, fullscreenElement: null };
  const { wholePlayer } = load("sites.js", { location: { hostname: "x.com" }, document });
  return { elements, document, wholePlayer };
}

test("the player is the outermost element of the video's size", () => {
  const { elements, wholePlayer } = chain([10, 20, 444, 789], [10, 20, 444, 789], [10, 20, 444, 0], [10, 20, 444, 789], [10, 20, 516, 789], [10, 20, 444, 789]);
  assert.equal(wholePlayer(elements[0]), elements[3], "past the element without height, not past a larger one");
  const moved = chain([10, 20, 400, 300], [60, 20, 400, 300]);
  assert.equal(moved.wholePlayer(moved.elements[0]), moved.elements[0], "the same size somewhere else is another thing");
});

test("a fullscreen player stays inside the fullscreen element", () => {
  const { elements, document, wholePlayer } = chain([0, 0, 1470, 956], [0, 0, 1470, 956], [0, 0, 1470, 956]);
  document.fullscreenElement = elements[1];
  assert.equal(wholePlayer(elements[0]), elements[1]);
});

test("the content script tells X and Facebook from other sites", () => {
  const on = (hostname) => load("sites.js", { location: { hostname } }).ON_SOCIAL_SITE;
  for (const hostname of ["x.com", "www.facebook.com", "m.facebook.com"]) assert.equal(on(hostname), true);
  for (const hostname of ["www.youtube.com", "netflix.com", "notfacebook.com", "127.0.0.1"]) assert.equal(on(hostname), false);
});

test("the button goes below the site's own buttons in its corner, not below its click layer", () => {
  const { clearance } = load("sites.js", { location: { hostname: "www.facebook.com" } });
  const at = (left, top, width, height) => ({ getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }) });
  const own = { contains: (element) => element === own, ...at(1058, 8, 40, 40) };
  const down = (controls, player = at(0, 0, 1106, 622)) =>
    clearance({ ...player, querySelectorAll: () => [own, ...controls] }, own.getBoundingClientRect(), own);
  assert.equal(down([]), 0);
  assert.equal(down([at(0, 0, 1106, 622)]), 0, "the layer over the whole player");
  assert.equal(down([at(8, 8, 44, 44), at(1054, 560, 44, 44)]), 0, "buttons in other corners");
  assert.equal(down([at(1054, 8, 0, 0)]), 0, "a hidden one");
  assert.equal(down([at(1054, 8, 44, 44)]), 52, "Facebook's search button");
  assert.equal(down([at(1054, 60, 44, 44), at(1054, 8, 44, 44)]), 104, "and the one under it");
  assert.equal(down([at(1054, 8, 44, 44)], at(0, 0, 1106, 120)), 0, "a player with no room below");
});
