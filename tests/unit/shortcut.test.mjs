import { test } from "node:test";
import assert from "node:assert/strict";
import { load, plain } from "./sandbox.mjs";

function setupStorage() {
  let changed;
  let stored = {};
  const mod = load("shortcut.js", {
    chrome: {
      storage: {
        onChanged: { addListener: (listener) => { changed = listener; } },
        sync: {
          get: async (defaults) => ({ ...defaults, ...stored }),
          set: async (values) => {
            const diff = {};
            for (const [k, v] of Object.entries(values)) {
              diff[k] = { oldValue: stored[k], newValue: v };
              stored[k] = v;
            }
            changed?.(diff, "sync");
          },
        },
      },
    },
  });
  return { ...mod, change: (values, area = "sync") => changed(values, area), setStored: (v) => { stored = v; } };
}

test("default shortcut is Alt+M and matches regardless of keyboard layout via event.code", () => {
  const s = setupStorage();
  assert.deepEqual(plain(s.DEFAULT_SHORTCUT), {
    code: "KeyM",
    altKey: true,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
  });
  assert.equal(s.formatShortcut(s.DEFAULT_SHORTCUT), "Alt+M");
  assert.equal(s.matchesShortcut({ code: "KeyM", altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false }), true);
  assert.equal(s.matchesShortcut({ code: "KeyM", altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, repeat: true }), false);
  assert.equal(s.matchesShortcut({ code: "KeyM", altKey: false, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false }), false);
  assert.equal(s.matchesShortcut({ code: "KeyM", altKey: true, ctrlKey: true, shiftKey: false, metaKey: false, repeat: false }), false);
});

test("shortcutFromEvent requires a modifier and ignores pure modifier key presses", () => {
  const s = setupStorage();
  assert.equal(s.shortcutFromEvent({ code: "KeyM", altKey: false, ctrlKey: false, shiftKey: false, metaKey: false }), null);
  assert.equal(s.shortcutFromEvent({ code: "AltLeft", altKey: true, ctrlKey: false, shiftKey: false, metaKey: false }), null);
  assert.equal(s.shortcutFromEvent({ code: "ControlRight", altKey: false, ctrlKey: true, shiftKey: false, metaKey: false }), null);
  assert.deepEqual(
    plain(s.shortcutFromEvent({ code: "KeyG", altKey: false, ctrlKey: true, shiftKey: true, metaKey: false })),
    { code: "KeyG", altKey: false, ctrlKey: true, shiftKey: true, metaKey: false },
  );
});

test("formatShortcut formats modifiers, keys, and disabled state", () => {
  const s = setupStorage();
  assert.equal(s.formatShortcut(null, "معطّل"), "معطّل");
  assert.equal(s.formatShortcut({ code: "Digit5", ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }), "Ctrl+Shift+5");
  assert.equal(s.formatShortcut({ code: "Space", ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }), "Alt+Space");
});

test("loadShortcut, saveShortcut, and onShortcutChanged persist and notify", async () => {
  const s = setupStorage();
  const seen = [];
  const stop = s.onShortcutChanged((next) => seen.push(next === null ? null : plain(next)));

  const initial = await s.loadShortcut();
  assert.deepEqual(plain(initial), plain(s.DEFAULT_SHORTCUT));

  const custom = { code: "KeyK", altKey: false, ctrlKey: true, shiftKey: true, metaKey: false };
  await s.saveShortcut(custom);
  assert.deepEqual(plain(s.getShortcut()), custom);
  assert.deepEqual(seen, [custom]);

  await s.saveShortcut(null);
  assert.equal(s.getShortcut(), null);
  assert.deepEqual(seen, [custom, null]);

  stop();
  s.change({ videoToggleShortcut: { newValue: s.DEFAULT_SHORTCUT } });
  assert.equal(seen.length, 2);
});
