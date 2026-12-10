// background.js loads a tab again when its video's page finds itself in
// Safari's Enhanced Security mode (session.js): once per tab, and not at all
// once a reload did not help. No browser runs here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

const WATCH = "https://m.youtube.com/watch?v=abc";

function background() {
  let onMessage, now = 1_000_000;
  const session = {}, loads = [];
  load("background.js", {
    chrome: {
      runtime: {
        getURL: (file) => `safari-web-extension://id/${file}`, getManifest: () => ({ content_scripts: [] }),
        onInstalled: { addListener() {} }, onMessage: { addListener: (fn) => { onMessage = fn; } },
      },
      permissions: { contains: async () => true },
      storage: {
        sync: { get: async () => ({ consented: true }) },
        session: {
          get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, session[key]])),
          set: async (values) => Object.assign(session, structuredClone(values)),
        },
      },
      tabs: {
        onCreated: { addListener() {} },
        query: async () => [],
        update: async (id, { url }) => { loads.push([id, url]); },
      },
    },
    setTimeout: (fn, ms, ...args) => setImmediate(fn, ...args), clearTimeout: clearImmediate,
    Date: { now: () => now },
    URL,
  });
  return {
    // A content script's message; the answer it gets.
    async ask({ tab = 7, frameId = 0, from = WATCH, url = `${WATCH}&t=75s` } = {}) {
      let answer;
      const async = onMessage({ type: "leave-enhanced-security", url }, { tab: { id: tab, url: from }, frameId, url: from }, (value) => { answer = value; });
      assert.equal(async, true, "answered later");
      await flush(10);
      return answer;
    },
    advance(ms) { now += ms; },
    loads, session,
  };
}

test("a video's page in Enhanced Security mode has its tab loaded again where it was, once", async () => {
  const env = background();
  await flush(10);
  assert.equal(await env.ask(), true);
  assert.deepEqual(plain(env.loads), [[7, `${WATCH}&t=75s`]]);

  assert.equal(await env.ask({ tab: 8 }), true, "another tab has its own reload");
  assert.equal(env.loads.length, 2);

  env.advance(6 * 60 * 1000);
  assert.equal(await env.ask(), true, "a later link opened in the same tab is a new case");
  assert.equal(env.loads.length, 3);
});

test("a page still that slow after its reload turns the reloads off for the Safari session", async () => {
  const env = background();
  await flush(10);
  assert.equal(await env.ask(), true);
  env.advance(20_000);
  assert.equal(await env.ask(), false, "the reload did not help: the page offers Reload page");
  assert.equal(await env.ask({ tab: 9 }), false, "nor will it help in another tab");
  assert.equal(env.loads.length, 1);
  assert.equal(env.session.guardedStays, true);
});

test("only a top page asks, and only for an address on its own site", async () => {
  const env = background();
  await flush(10);
  assert.equal(await env.ask({ frameId: 3, from: "https://www.youtube-nocookie.com/embed/abc", url: "https://www.youtube-nocookie.com/embed/abc" }), false, "an embedded player");
  assert.equal(await env.ask({ url: "https://example.com/" }), false);
  assert.equal(await env.ask({ url: "not an address" }), false);
  assert.deepEqual(env.loads, []);
});
