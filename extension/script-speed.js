// Safari opens a link from another app (Messages, Mail, the Musicless app's
// "Continue in Safari") in its Enhanced Security mode, which runs scripts
// without a JIT. Musicless cannot remove music in time there, but the page
// leaves that mode when the user loads it again. A loop that a JIT runs in
// about 3 ms on an iPhone 16 takes about 60 ms there, so it tells the two
// apart without depending much on the device. Measured once per page, and
// only when it is needed.
const SLOW_LOOP_MS = 20;
let slow = null;
let sink = 0; // the loop's result, kept so that the loop is not dropped

export function scriptsRunSlowly() {
  if (slow === null) {
    let best = Infinity;
    let x = 1;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      for (let i = 0; i < 2e6; i++) x = (Math.imul(x, 1664525) + 1013904223) | 0;
      best = Math.min(best, performance.now() - start);
    }
    sink ^= x;
    slow = best > SLOW_LOOP_MS;
  }
  return slow;
}
