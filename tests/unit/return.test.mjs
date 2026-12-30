// Return-to-video coordination, without running audio or navigating a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

function returning(videos, { beforeBack, path = "/watch?v=test", requester = videos.at(-1) } = {}) {
  const events = [], scheduled = [];
  const location = {
    hostname: "www.youtube.com", pathname: path.split("?")[0], href: `https://www.youtube.com${path}`,
    replace: (url) => events.push(["navigate", url]), reload: () => events.push(["reload"]),
  };
  const navigation = load("navigation.js", { URL, location });
  let receive, seeked;
  const { controllers, openWelcome } = load("main.js", {
    CaptureBus: class {}, Engine: class {}, ...navigation, URL, location, onSettingsChanged() {},
    loadSettings: () => ({ finally() {} }), // do not start DOM scanning or the playback timers
    chrome: { runtime: { sendMessage: async () => {}, onMessage: { addListener: (handler) => { receive = handler; } } } },
    document: { addEventListener(type, fn) { if (type === "seeked") seeked = fn; } },
    setTimeout: (fn) => scheduled.push(fn),
  }, { expose: ["controllers", "openWelcome"] });
  for (const video of videos) controllers.set(video, { video });
  if (requester) openWelcome(requester);
  beforeBack?.(location, () => seeked({ target: requester }));
  receive({ type: "reload" }, {}, (reply) => events.push(["reply", reply]));
  return { events, scheduled, location };
}

const video = (visible = true, currentTime = 75.6) => ({
  currentTime, muted: true, readyState: 4, duration: 200, closest: () => null, src: "blob:video", currentSrc: "blob:video",
  getBoundingClientRect: () => ({ width: visible ? 640 : 0, height: visible ? 360 : 0 }),
});

test("returning queues a position-preserving reload before missed capture is discovered on a muted video", () => {
  const { events, scheduled } = returning([video()]);
  assert.equal(scheduled.length, 1);
  assert.deepEqual(events, [["reply", true]], "the acknowledgment reaches setup before navigation");
  scheduled[0]();
  assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test&t=75s"]);
});

test("returning to a video that YouTube emptied in its hidden tab reloads where it was when setup opened", () => {
  const player = video(true, 42.3);
  const { events, scheduled } = returning([player], {
    beforeBack: () => Object.assign(player, { currentTime: 0, src: "", duration: NaN, readyState: 0 }),
  });
  scheduled[0]();
  assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test&t=42s"]);
});

test("Back keeps the saved position while a replacement loads, even after acknowledging", () => {
  for (const readyState of [0, 1, 2, 3, 4]) for (const early of [true, false]) {
    const player = video();
    const replace = () => Object.assign(player, { src: "blob:new", currentTime: 0, readyState, duration: readyState ? 200 : NaN });
    const { events, scheduled } = returning([player], { beforeBack: early ? replace : undefined });
    if (!early) replace();
    scheduled[0]();
    assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test&t=75s"]);
  }
});

test("a real rewind or a restored clock on a replacement wins over the saved position", () => {
  for (const time of [0, 28.3]) {
    const player = video();
    const { events, scheduled } = returning([player], { beforeBack(location, seeked) {
      location.href += "&t=35s";
      player.src = "blob:new";
      player.currentTime = time;
      if (!time) seeked();
    } });
    scheduled[0]();
    assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test" + (time ? "&t=28s" : "")]);
  }
});

test("Back never takes the watch position from an ad", () => {
  for (const ad of ["ad-showing", "ad-interrupting"]) {
    const player = video();
    const { events, scheduled } = returning([player], { beforeBack() {
      player.currentTime = 3;
      player.closest = selector => selector.includes("." + ad) ? player : null;
    } });
    scheduled[0]();
    assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test&t=75s"]);
  }
});

test("Back leaves a different preview in the same home page player alone", () => {
  for (const source of ["src", "currentSrc", "srcObject"]) {
    const player = video();
    if (source !== "src") player.src = "";
    if (source === "srcObject") player.srcObject = {};
    const { events, scheduled } = returning([player], { path: "/", beforeBack() {
      player[source] = source === "srcObject" ? {} : "blob:preview2";
    } });
    assert.deepEqual(events, [["reply", false]], source);
    assert.equal(scheduled.length, 0);
  }
});

test("Back recognizes a live video by its path even if Safari emptied the player", () => {
  const player = video();
  const { events, scheduled } = returning([player], { path: "/live/abc", beforeBack() {
    player.src = player.currentSrc = "";
  } });
  assert.deepEqual(events, [["reply", true]]);
  scheduled[0]();
  assert.deepEqual(events[1], ["reload"]);
});

test("Back follows the requesting player, even with another visible video", () => {
  const { events, scheduled } = returning([video(), video(true, 12.6)]);
  scheduled[0]();
  assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test&t=12s"]);
  const hidden = returning([video(), video(false)]);
  assert.deepEqual(hidden.events, [["reply", false]]);
});

test("a rewind to zero wins over the old setup position and URL time", () => {
  const player = video();
  const { events, scheduled } = returning([player], { beforeBack(location) {
    location.href += "&t=35s";
    player.currentTime = 0;
  } });
  scheduled[0]();
  assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test"]);
});

test("Back never reloads a new watch video in the same document, even after acknowledging", () => {
  const navigate = location => { location.href = "https://www.youtube.com/watch?v=second"; };
  const early = returning([video()], { beforeBack: navigate });
  assert.deepEqual(early.events, [["reply", false]]);
  assert.equal(early.scheduled.length, 0);
  const late = returning([video()]);
  navigate(late.location);
  late.scheduled[0]();
  assert.deepEqual(late.events, [["reply", true]]);
});

test("returning ignores hidden players and does not claim a reload when no visible video remains", () => {
  for (const videos of [[], [video(false)]]) {
    const { events, scheduled } = returning(videos);
    assert.deepEqual(events, [["reply", false]]);
    assert.equal(scheduled.length, 0);
  }
  const { scheduled } = returning([video(false), video()]);
  assert.equal(scheduled.length, 1);
});

test("setup remembers the requesting frame and document as well as its tab", async () => {
  let receive, stored, active;
  load("background.js", {
    chrome: {
      runtime: {
        getURL: (file) => `chrome-extension://test/${file}`,
        onInstalled: { addListener() {} }, onMessage: { addListener: (fn) => { receive = fn; } },
      },
      storage: { session: { set: async (value) => { stored = plain(value); } } },
      tabs: { query: async () => [{ id: 99 }], update: async id => { active = id; } },
    },
  });
  receive({ type: "open-welcome" }, { tab: { id: 7 }, frameId: 12, documentId: "source-document" });
  await flush();
  assert.equal(active, 99, "reuse setup even when the Android windows API is absent");
  assert.deepEqual(stored, { videoTab: { id: 7, frameId: 12, documentId: "source-document" } });
});

// The welcome page opened from a video's button: tab 7, frame 12, document "doc-1".
async function fromVideo(base, { read, getTab, self = { id: 99, windowId: 1 } } = {}) {
  const key = base.startsWith("safari-web-extension:") ? `videoTab:${self.windowId}:${!!self.incognito}` : "videoTab";
  let changed;
  const handlers = {}, elements = new Map(), sent = [], activated = [], forgotten = [], closed = [];
  let reachable = true, open = true;
  const el = (id) => ({
    id, hidden: false, textContent: "", href: "", classList: { toggle() {} },
    removeAttribute() {}, focus() {},
    addEventListener(type, fn) { if (type === "click") handlers[id] = fn; },
  });
  const document = {
    documentElement: { classList: { add() {} } },
    getElementById: (id) => elements.get(id) ?? elements.set(id, el(id)).get(id),
    querySelector: () => el("q"),
    querySelectorAll: () => [],
  };
  load("welcome.js", {
    document,
    localizePage() {}, localizeWithGlyph() {}, t: (k) => k,
    IN_SAFARI: base.startsWith("safari-web-extension:"),
    hasSiteAccess: async () => true, onAccept: fn => { handlers.accept = () => fn(true); }, onSiteAccessChanged() {},
    loadSettings: async () => ({ consented: false, autoStart: true }),
    onSettingsChanged() {},
    chrome: {
      runtime: { getURL: (file) => base + file },
      storage: {
        sync: { set: async () => {} },
        session: { get: read ?? (async () => ({ [key]: { id: 7, frameId: 12, documentId: "doc-1" } })), remove: async (key) => { forgotten.push(key); } },
        onChanged: { addListener(fn) { changed = fn; } },
      },
      tabs: {
        get: getTab ?? (async id => ({ id, windowId: self.windowId, incognito: self.incognito })),
        update: async (id) => {
          if (!open) throw new Error("no such tab");
          activated.push(id);
          return { id, windowId: 1 };
        },
        getCurrent: async () => self,
        remove: async (id) => { closed.push(id); },
        sendMessage: async (tabId, message, options) => {
          sent.push({ tabId, message: plain(message), options: plain(options) });
          if (!reachable) throw new Error("no such document");
          return true;
        },
      },
    },
  });
  await flush();
  return {
    handlers, elements, sent, activated, forgotten, closed,
    request: (newValue, name = key) => changed({ [name]: { newValue } }, "session"),
    moveOn: () => { reachable = false; }, closeTab: () => { reachable = open = false; },
  };
}

test("a moved Safari Welcome returns to the new window's requester", async () => {
  const self = { id: 99, windowId: 1 };
  const targets = { "videoTab:1:false": { id: 7, frameId: 12, documentId: "doc-1" } };
  const page = await fromVideo("safari-web-extension://test/", {
    self, read: async () => targets, getTab: async id => ({ id, windowId: id === 7 ? 1 : 2 }),
  });
  self.windowId = 2;
  targets["videoTab:2:false"] = { id: 8, frameId: 0, documentId: "doc-2" };
  page.request(targets["videoTab:2:false"], "videoTab:2:false");
  await flush();
  await page.handlers.back();
  assert.deepEqual(page.sent.map(m => m.tabId), [8]);
  assert.deepEqual(page.activated, [8]);
  assert.deepEqual(page.forgotten, ["videoTab:2:false"]);
});

test("Back in Safari never reloads or selects a tab in a different window", async () => {
  for (const move of ["welcome", "requester"]) {
    const self = { id: 99, windowId: 1 };
    const video = { id: 7, windowId: 1 };
    const page = await fromVideo("safari-web-extension://test/", { self, getTab: async () => video });
    (move === "welcome" ? self : video).windowId = 2;
    await page.handlers.back();
    assert.deepEqual(page.sent, [], move);
    assert.deepEqual(page.activated, [], move);
    assert.deepEqual(page.closed, [], move);
    assert.equal(page.elements.get("back").hidden, true);
  }
});

test("Back in Safari ignores requests from another window or browsing mode", async () => {
  const page = await fromVideo("safari-web-extension://test/", {
    self: { id: 99, windowId: 4, incognito: true },
    read: async key => ({ [key]: { id: 7, frameId: 12, documentId: "doc-1" } }),
  });
  page.request({ id: 8, frameId: 0, documentId: "doc-2" }, "videoTab:4:false");
  page.request(undefined, "videoTab:3:true");
  await page.handlers.back();
  assert.deepEqual(page.activated, [7]);
  assert.deepEqual(page.forgotten, ["videoTab:4:true"]);
});

test("setup opened from a video returns to its tab, whatever that shows now, and closes", async () => {
  for (const base of ["chrome-extension://test/", "safari-web-extension://test/"]) {
    const page = await fromVideo(base);
    await page.handlers.accept();
    assert.deepEqual(page.activated, [], "turning Musicless on stays on the page, which says what to expect");
    assert.equal(page.elements.get("back").hidden, false);
    await page.handlers.back();
    assert.deepEqual(page.activated, [7], base);
    assert.deepEqual(page.closed, [99]);

    const moved = await fromVideo(base);
    moved.moveOn();
    await moved.handlers.back();
    assert.deepEqual(moved.activated, [7], "the tab was loaded again, or shows another page");
    assert.deepEqual(moved.closed, [99]);

    const gone = await fromVideo(base);
    gone.closeTab();
    await gone.handlers.back();
    assert.deepEqual(gone.forgotten, [base.startsWith("safari") ? "videoTab:1:false" : "videoTab"], "the way back is no longer offered");
    assert.deepEqual(gone.closed, [], "and setup stays, to offer YouTube");
  }
});

test("welcome Back sends only documentId on Safari and both frameId and documentId elsewhere", async () => {
  for (const [base, expected] of [
    ["chrome-extension://test/", { frameId: 12, documentId: "doc-1" }],
    ["safari-web-extension://test/", { documentId: "doc-1" }],
  ]) {
    const page = await fromVideo(base);
    await page.handlers.back();
    assert.deepEqual(page.sent, [{ tabId: 7, message: { type: "reload" }, options: expected }], base);
    assert.deepEqual(page.activated, [7]);
  }
});

test("Back keeps the latest requesting video even if the first tab lookup succeeds or fails late", async () => {
  for (const closed of [false, true]) {
    let finish;
    const page = await fromVideo("chrome-extension://test/", {
      getTab: id => new Promise((resolve, reject) => {
        finish = () => closed ? reject(new Error("tab closed")) : resolve({ id });
      }),
    });
    page.request({ id: 8, frameId: 3, documentId: "doc-2" });
    finish();
    await flush();
    assert.equal(page.elements.get("back").hidden, false);
    await page.handlers.back();
    assert.deepEqual(page.sent, [{ tabId: 8, message: { type: "reload" }, options: { frameId: 3, documentId: "doc-2" } }]);
    assert.deepEqual(page.activated, [8]);
  }
});

test("removing a return target during the initial read leaves setup offering YouTube", async () => {
  let finish;
  const page = await fromVideo("safari-web-extension://test/", {
    read: () => new Promise(resolve => { finish = resolve; }),
  });
  page.request(undefined);
  finish({ "videoTab:1:false": { id: 7, frameId: 12, documentId: "doc-1" } });
  await flush();
  assert.equal(page.elements.get("back").hidden, true);
  assert.equal(page.elements.get("open").hidden, false);
});

test("a new setup request during Back survives the previous video's reply", async () => {
  const page = await fromVideo("chrome-extension://test/");
  const first = page.handlers.back();
  page.request({ id: 8, frameId: 3, documentId: "doc-2" });
  await first;
  assert.deepEqual(page.forgotten, []);
  assert.deepEqual(page.activated, []);
  assert.deepEqual(page.closed, []);
  await page.handlers.back();
  assert.deepEqual(page.activated, [8]);
  assert.deepEqual(page.forgotten, ["videoTab"]);
  assert.deepEqual(page.closed, [99]);
});
