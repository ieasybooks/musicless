// background.js loads a tab again when its video's page finds itself in
// Safari's Enhanced Security mode (session.js), once per tab in a few minutes.
// No browser runs here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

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
        reload: async (id) => { loads.push(id); },
      },
    },
    setTimeout: (fn, ms, ...args) => setImmediate(fn, ...args), clearTimeout: clearImmediate,
    Date: { now: () => now },
  });
  return {
    // A content script's message; the answer it gets.
    async ask({ tab = 7, frameId = 0, asked } = {}) {
      let answer;
      const async = onMessage({ type: "leave-enhanced-security", asked }, { tab: { id: tab }, frameId }, (value) => { answer = value; });
      assert.equal(async, true, "answered later");
      await flush(10);
      return answer;
    },
    advance(ms) { now += ms; },
    loads,
  };
}

test("a video's page in Enhanced Security mode has its tab loaded again, once in a few minutes", async () => {
  const env = background();
  await flush(10);
  assert.equal(await env.ask(), true);
  assert.deepEqual(plain(env.loads), [7]);

  env.advance(20_000);
  assert.equal(await env.ask(), false, "the reload did not help: the page offers Reload page");
  assert.equal(await env.ask({ tab: 9, asked: true }), true);
  assert.equal(await env.ask({ tab: 9, asked: true }), true, "which always loads it again");
  assert.equal(await env.ask({ tab: 8 }), true, "another tab has its own reload");
  assert.deepEqual(plain(env.loads), [7, 9, 9, 8]);

  env.advance(6 * 60 * 1000);
  assert.equal(await env.ask(), true, "a later link opened in the same tab is a new case");
  assert.deepEqual(plain(env.loads), [7, 9, 9, 8, 7]);
});

test("a player embedded in another site has that site's page loaded again only by its Reload page", async () => {
  const env = background();
  await flush(10);
  assert.equal(await env.ask({ frameId: 3 }), false);
  assert.deepEqual(plain(env.loads), []);
  assert.equal(await env.ask({ frameId: 3, asked: true }), true);
  assert.deepEqual(plain(env.loads), [7]);
});
