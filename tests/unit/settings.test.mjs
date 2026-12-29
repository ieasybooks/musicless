import { test } from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

function storage() {
  let changed, finish, fail;
  let reads = 0;
  const mirror = load("settings.js", { chrome: { storage: {
    onChanged: { addListener: (listener) => { changed = listener; } },
    sync: { get: () => { reads++; return new Promise((resolve, reject) => { finish = resolve; fail = reject; }); } },
  } } });
  return {
    ...mirror,
    reads: () => reads,
    change: (values, area = "sync") => changed(values, area),
    finish: (values) => finish(values), fail: () => fail(new Error("Extension context invalidated")),
  };
}

test("importing settings does not access storage; consumers share one initial read", async () => {
  const s = storage();
  assert.equal(s.reads(), 0);
  const first = s.loadSettings(), second = s.loadSettings();
  assert.equal(s.reads(), 1);
  s.finish({ consented: true, autoStart: false });
  assert.equal(await first, await second);
  assert.deepEqual(plain(s.settings), { autoStart: false, consented: true });
});

test("a newer consent change wins over an older initial storage read", async () => {
  const s = storage();
  const loading = s.loadSettings();
  s.change({ consented: { newValue: true } });
  s.finish({ consented: false, autoStart: false });
  await loading;
  assert.deepEqual(plain(s.settings), { consented: true, autoStart: false });
});

test("listeners hear changes only after the first read, which includes earlier ones", async () => {
  const s = storage(), seen = [];
  s.onSettingsChanged(value => seen.push(plain(value)));
  const loading = s.loadSettings();
  s.change({ autoStart: { newValue: false } });
  assert.equal(seen.length, 0, "a half-read state (consent still at its default) must not be announced");
  s.finish({ consented: true, autoStart: true });
  assert.deepEqual(plain(await loading), { autoStart: false, consented: true });
  s.change({ autoStart: { newValue: true } });
  assert.deepEqual(seen, [{ autoStart: true, consented: true }]);
});

test("deleting a setting during initialization restores its default, not the old value", async () => {
  const s = storage();
  const loading = s.loadSettings();
  s.change({ consented: {} });
  s.finish({ consented: true, autoStart: false });
  await loading;
  assert.equal(s.settings.consented, false);
});

test("sync changes notify subscribers; unrelated storage and unsubscribed listeners do not", async () => {
  const s = storage(), seen = [];
  const stop = s.onSettingsChanged(value => seen.push(plain(value)));
  const loading = s.loadSettings(); s.finish({}); await loading;
  s.change({ consented: { newValue: true } }, "session");
  s.change({ videoTab: { newValue: {} } });
  assert.equal(seen.length, 0);
  s.change({ autoStart: { newValue: false } });
  stop();
  s.change({ consented: { newValue: true } });
  assert.deepEqual(seen, [{ autoStart: false, consented: false }]);
  assert.equal(s.settings.consented, true);
});

test("unavailable storage leaves consent off, or preserves a value already observed", async () => {
  for (const observed of [false, true]) {
    const s = storage();
    const loading = s.loadSettings();
    if (observed) s.change({ consented: { newValue: true } });
    s.fail(); await loading;
    assert.equal(s.settings.consented, observed);
  }
});

test("a failed popup save restores the saved switch and hint, then lets the user retry", async () => {
  const elements = new Map(), writes = [];
  const el = id => {
    if (!elements.has(id)) elements.set(id, {
      hidden: true,
      setAttribute(name, value) { this[name] = value; },
      addEventListener(event, handler) { this[event] = handler; },
    });
    return elements.get(id);
  };
  let changed;
  load("popup.js", {
    document: { documentElement: { lang: "en" }, getElementById: el, querySelector: el },
    localizePage() {}, localizeWithGlyph(node, key) { node.key = key; }, t: key => key,
    hasSiteAccess: async () => true, onAccept() {},
    loadSettings: async () => ({ consented: true, autoStart: true }),
    onSettingsChanged: fn => { changed = fn; },
    chrome: { storage: { sync: { set: ({ autoStart }) => new Promise((resolve, reject) => {
      writes.push({ autoStart, resolve, reject });
    }) } } },
  });
  await flush();
  const toggle = el("autoStart");
  const save = () => { toggle.checked = !toggle.checked; return toggle.change(); };
  const failed = save();
  assert.equal(writes[0].autoStart, false);
  let blocked = false;
  toggle.click({ preventDefault() { blocked = true; } });
  assert.equal(blocked, true, "a second click waits for the first write");
  writes[0].reject(new Error("write refused"));
  await failed;
  assert.equal(toggle.ariaDisabled, "false");
  assert.equal(toggle.checked, true);
  assert.equal(el("oneVideo").key, "popup_default_on");
  assert.equal(el("saveError").hidden, false);

  const retry = save();
  writes[1].resolve();
  await retry;
  assert.equal(toggle.checked, false);
  assert.equal(el("oneVideo").key, "popup_one_video");
  assert.equal(el("saveError").hidden, true);

  const again = save();
  writes[2].reject(new Error("quota exceeded"));
  await again;
  assert.equal(toggle.checked, false, "the successful retry is now the saved value");
  changed({ autoStart: true });
  assert.equal(toggle.checked, true, "a change in another popup reaches this one too");
  assert.equal(el("oneVideo").key, "popup_default_on");

  const pending = save();
  changed({ autoStart: false }); // this write reached storage
  changed({ autoStart: true }); // another popup changed it again before the promise resolved
  writes[3].resolve();
  await pending;
  assert.equal(toggle.checked, true, "a late success must not overwrite a newer saved value");
  assert.equal(el("oneVideo").key, "popup_default_on");
});
