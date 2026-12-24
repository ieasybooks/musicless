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

// popup.js or welcome.js with access.js, its elements, and a browser that answers `yes`.
async function page(file, { allowed = [], yes = true, sites = manifest.optional_host_permissions, stored = {} } = {}) {
  const permissions = new Set(allowed);
  const element = (props = {}) => Object.assign(new EventTarget(), {
    hidden: true, dataset: {}, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, append() {}, replaceChildren() {}, focus() {},
  }, props);
  const elements = new Map();
  const $ = (id) => elements.get(id) ?? elements.set(id, element()).get(id);
  const changed = [];
  const event = { addListener: (fn) => changed.push(fn) };
  const calls = [];
  const chrome = {
    runtime: { getManifest: () => ({ optional_host_permissions: sites }), getURL: (path) => `chrome-extension://id/${path}` },
    storage: {
      sync: { set: async (values) => { calls.push(["set", plain(values)]); } },
      session: { get: async () => ({}) }, onChanged: { addListener() {} },
    },
    permissions: {
      onAdded: event, onRemoved: event,
      contains: async ({ origins }) => origins.every((origin) => permissions.has(origin)),
      request: async ({ origins }) => {
        calls.push(["request", plain(origins)]);
        if (yes) for (const origin of origins) permissions.add(origin);
        for (const fn of yes ? changed : []) fn();
        return yes;
      },
    },
  };
  load(file, {
    document: { documentElement: element(), getElementById: $, querySelector: () => element() },
    localizePage() {}, localizeWithGlyph() {}, t: (key) => key, onSettingsChanged() {},
    loadSettings: async () => ({ consented: true, autoStart: true, ...stored }), ...load("access.js", { chrome }), chrome,
  });
  await flush();
  return { $, calls, permissions, changed: () => { for (const fn of changed) fn(); return flush(); } };
}
const ALL = manifest.optional_host_permissions;

test("turning Musicless on asks once for every site, on the first-run page and in the popup", async () => {
  for (const file of ["welcome.js", "popup.js"]) for (const yes of [true, false]) {
    const { $, calls } = await page(file, { yes, stored: { consented: false } });
    assert.equal($("consentSites").hidden, false, "said before the choice");
    $("accept").dispatchEvent(new Event("click"));
    await flush();
    // The question comes first, in the click itself; YouTube is on whatever the answer.
    assert.deepEqual(calls, [["request", ALL], ["set", { consented: true }]], file);
  }
});

test("the popup's one switch asks for the sites when turned on, and keeps them when turned off", async () => {
  const { $, calls } = await page("popup.js", { stored: { autoStart: false } });
  for (const on of [true, false]) {
    $("autoStart").checked = on;
    $("autoStart").dispatchEvent(new Event("change"));
    await flush();
  }
  assert.deepEqual(calls, [["set", { autoStart: true }], ["request", ALL], ["set", { autoStart: false }]]);
});

test("one button allows the sites while any is missing, then only says to reload", async () => {
  const { $, calls, permissions, changed } = await page("popup.js", { allowed: [X] });
  assert.equal($("sites").hidden, false);
  assert.equal($("done").hidden, true);
  $("allow").dispatchEvent(new Event("click"));
  await flush();
  assert.deepEqual(calls, [["request", ALL]]);
  assert.deepEqual([$("sites").hidden, $("done").hidden], [true, false]);
  permissions.clear(); // in the browser's settings
  await changed();
  assert.equal($("sites").hidden, false);
  const allowed = await page("popup.js", { allowed: ALL });
  assert.deepEqual([allowed.$("sites").hidden, allowed.$("done").hidden], [true, true]);
});

test("Safari has no such sites: nothing is said or asked", async () => {
  for (const file of ["welcome.js", "popup.js"]) {
    const { $, calls } = await page(file, { sites: null, stored: { consented: false } });
    $("accept").dispatchEvent(new Event("click"));
    await flush();
    assert.deepEqual([$("consentSites").hidden, $("sites").hidden], [true, true]);
    assert.deepEqual(calls, [["set", { consented: true }]]);
  }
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
