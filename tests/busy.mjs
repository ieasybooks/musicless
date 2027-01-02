// Starts on a busy page: seeks while the page's own scripts block its main
// thread for 220 ms at a time, as YouTube's do on a slow computer, and checks
// that the voice starts in time with the picture. While a page is busy,
// Firefox's audio clock stays at an old reading; Musicless once scheduled by
// it, and the voice came 0.2 s late for up to 12 s.
//
// Usage: node busy.mjs [media dir]   (build_media.py synthetic first)
//   ROUNDS=6   browsers to open, each with eight starts (about 2 minutes)
//   CHROME, FIREFOX, MUSICLESS_EXTENSION, PORT, REPORT: as in local.mjs
import { analyze, dump, FIREFOX, LAG_LIMIT_MS, LAG_SPREAD_LIMIT_MS, launch, newPage, Report, sleep, waitFor, WORK } from "./harness.mjs";
import { serve } from "./serve.mjs";

const MEDIA = process.argv[2] ?? `${WORK}/media`;
const ROUNDS = Number(process.env.ROUNDS ?? 6);
const SEEKS = [25, 62, 98, 134, 170, 40, 110, 150]; // into new audio, far apart
// A late start now and then is known (see docs/testing.md); a broken clock check made over a quarter late.
const LATE_LIMIT = 0.1;
const report = new Report(process.env.REPORT ?? "busy");
const server = await serve(MEDIA, Number(process.env.PORT ?? 0));
const recordings = [];
const failed = [];

for (let round = 1; round <= ROUNDS; round++) {
  const { browser } = await launch();
  const page = await newPage(browser);
  await page.goto(`http://127.0.0.1:${server.address().port}/player.html?media=synth&variant=webm-opus`);
  await page.waitForFunction("window.playerReady === true", { timeout: 30000 });
  await page.evaluate(() => {
    window.busyUntil = 0;
    setInterval(() => {
      if (performance.now() > window.busyUntil) return;
      const end = performance.now() + 220;
      while (performance.now() < end);
    }, 240);
    document.querySelector("video").play().catch(() => {});
  });
  await waitFor(page, (s) => s.status === "on" && !s.holding && s.ahead > 0, { timeout: 60000, label: "first audio" });
  await sleep(3000);
  for (const to of SEEKS) {
    const name = `busy-${round}-seek${to}`;
    try {
      await page.evaluate((to) => {
        window.busyUntil = performance.now() + 7000;
        document.querySelector("video").currentTime = to;
      }, to);
      await page.waitForFunction((to) => document.querySelector("video").currentTime > to + 13, { timeout: 60000, polling: 100 }, to);
      recordings.push({ name, recording: await dump(page, 13) });
    } catch (error) {
      failed.push({ name, error: error.message.slice(0, 200) });
    }
  }
  console.log(`round ${round}/${ROUNDS}: ${recordings.length} starts recorded`);
  await browser.close();
}
server.close();

// Only now: the analysis needs the processors, which would slow the playback down.
const late = [];
for (const { name, recording } of recordings) {
  const { lag_ms, lag_spread_ms } = analyze(recording, name);
  if (lag_ms == null || Math.abs(lag_ms) > LAG_LIMIT_MS || lag_spread_ms > LAG_SPREAD_LIMIT_MS) late.push({ name, lag_ms, lag_spread_ms });
}
report.record(`starts on a busy page, ${FIREFOX ? "Firefox" : "Chrome"}: in time with the picture`,
  recordings.length > 0 && failed.length === 0 && late.length <= recordings.length * LATE_LIMIT,
  { starts: recordings.length, late: late.length, which: late, failed });
report.save();
process.exit(report.summary().failed ? 1 : 0);
