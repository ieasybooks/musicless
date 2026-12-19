// The script speed check (Safari's Enhanced Security mode) on a clock the test sets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./sandbox.mjs";

// Each loop is timed by two readings of the clock, `step` ms apart.
function speed(step) {
  let now = 0;
  const performance = { now: () => (now += step / 2) };
  const reads = () => now;
  return { ...load("script-speed.js", { performance }), reads };
}

test("a loop that takes the interpreter's time is slow", () => {
  assert.equal(speed(60).scriptsRunSlowly(), true);
});

test("a loop at JIT speed is not slow, even on an older or busier device", () => {
  assert.equal(speed(3).scriptsRunSlowly(), false);
  assert.equal(speed(15).scriptsRunSlowly(), false);
});

test("the loop is timed once per page", () => {
  const { scriptsRunSlowly, reads } = speed(60);
  scriptsRunSlowly();
  const after = reads();
  assert.equal(scriptsRunSlowly(), true);
  assert.equal(reads(), after, "the answer is kept");
});
