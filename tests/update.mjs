// Updates an older release of Musicless to this one while a video is open.
// Firefox adds the new copy to the open page, where it must take over from the
// older one; Chrome leaves the older copy without its extension, and it must
// fail closed until the page is reloaded. (local.mjs also updates, but to the
// same version, so it cannot see messages that changed between versions.)
//
// Usage: node update.mjs <folder of an unzipped older release> [media dir]
//   (build_media.py synthetic first)
//   CHROME, FIREFOX, MUSICLESS_EXTENSION, PORT, REPORT: as in local.mjs
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  analyze, clickButton, dump, FIREFOX, gotoExtensionPage, HEARD_DB, launch, newPage, outletPeaks, prepareTestExtension, Report, SILENT_DB, sleep,
  updateHearingStoppedCopy, waitFor, WORK,
} from "./harness.mjs";
import { serve } from "./serve.mjs";

const FROM = process.argv[2];
if (!FROM) throw new Error("Usage: node update.mjs <folder of an unzipped older release> [media dir]");
const TO = process.env.MUSICLESS_EXTENSION ?? fileURLToPath(new URL("../extension/", import.meta.url));
const MEDIA = process.argv[3] ?? `${WORK}/media`;
const versionOf = (dir) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).version;
const label = `${versionOf(FROM)} to ${versionOf(TO)}`;
const report = new Report(process.env.REPORT ?? "update");
const server = await serve(MEDIA, Number(process.env.PORT ?? 0));
const isOn = (s) => (s.status === "on" && !s.holding && s.ahead >= 12) || s.status === "failed";
const play = (page) => page.evaluate(() => { document.querySelector("video").play().catch(() => {}); });

// The installed version and the user's settings.
async function installed(browser, extensionId) {
  const page = await newPage(browser);
  await gotoExtensionPage(page, extensionId, "popup.html");
  const data = await page.evaluate(async () => ({ version: chrome.runtime.getManifest().version, settings: await chrome.storage.sync.get() }));
  await page.close();
  return data;
}

// Music gone, voice kept, no gaps.
async function listen(page, name) {
  const a = analyze(await dump(page, 11), name, { source: `${MEDIA}/synth/webm-opus/audio.webm` });
  return { good: a.played_s > 5 && a.media_dropouts === 0 && a.media_silent_gaps === 0 && a.media_env_corr >= 0.8 && a.music_left_db <= -15, a };
}

// `prepare` puts the video in the state to update in.
async function scenario(name, prepare = () => {}) {
  const title = `${label}, ${name}`;
  let browser;
  try {
    const old = await launch({ extensionPath: FROM });
    browser = old.browser;
    const page = await newPage(browser);
    await page.goto(`http://127.0.0.1:${server.address().port}/player.html?media=synth&variant=webm-opus`);
    await page.waitForFunction("window.playerReady === true", { timeout: 30000 });
    await play(page);
    await waitFor(page, isOn, { timeout: 60000, label: "the older copy" });
    await prepare(page);
    const before = await installed(browser, old.extensionId);

    rmSync(old.extensionDir, { recursive: true, force: true });
    mkdirSync(old.extensionDir);
    prepareTestExtension(old.extensionDir, TO);
    await page.evaluate(() => { window.__sameDocument = true; });
    // How the older copy ended.
    let end;
    if (FIREFOX) {
      end = await updateHearingStoppedCopy(browser, page, old.extensionDir);
    } else {
      await browser.installExtension(old.extensionDir);
      const { failure, panel } = await waitFor(page, (s) => s.status === "failed", { timeout: 15000, label: "failure after the update" });
      end = { reason: failure.reason, dialog: !!panel, paused_at_once: await page.evaluate(() => document.querySelector("video").paused) };
      await page.reload();
      await page.waitForFunction("window.playerReady === true", { timeout: 30000 });
      await play(page);
    }
    const state = await waitFor(page, isOn, { timeout: 60000, label: "the new copy" });
    await sleep(13000);
    if (FIREFOX) [end.older_db, end.new_db] = await outletPeaks(page, 12);
    const { good, a } = await listen(page, `update-${name.replaceAll(" ", "-")}`);
    const after = await installed(browser, old.extensionId);
    const parts = await page.evaluate(() => ({
      buttons: document.querySelectorAll(".musicless-btn").length, frames: document.querySelectorAll('iframe[src*="/separator.html"]').length,
      paused: document.querySelector("video").paused, same_document: window.__sameDocument === true,
    }));
    const settingsKept = Object.entries(before.settings).every(([key, value]) => isDeepStrictEqual(after.settings[key], value));
    report.record(title, before.version === versionOf(FROM) && after.version === versionOf(TO) && settingsKept &&
      state.status === "on" && parts.buttons === 1 && parts.frames === 1 && !parts.paused && good &&
      (FIREFOX ? parts.same_document && end.stopped_at_once_db <= SILENT_DB && end.older_db <= SILENT_DB && end.new_db >= HEARD_DB
        : end.reason === "updated" && end.dialog && end.paused_at_once),
      { settings_kept: settingsKept, status: state.status, ...end, ...parts, ...a });
  } catch (error) {
    report.record(title, false, { error: error.message.slice(0, 500) });
  } finally {
    await browser?.close();
  }
}

await scenario("while the video plays");
if (FIREFOX) {
  await scenario("while Musicless is off for the video", async (page) => {
    await clickButton(page);
    await waitFor(page, (s) => s.status === "off", { timeout: 10000, label: "off" });
    await sleep(1500);
  });
  // A hold ends too soon to update during, so the mark it leaves stands in for it (see local.mjs).
  await scenario("while Musicless holds the video", async (page) => {
    await page.evaluate(() => document.querySelector("video").pause());
    await sleep(300); // the copy has seen the pause
    await page.evaluate(() => { document.querySelector("video").dataset.musiclessPlaybackHeld = "1"; });
  });
}
report.save();
server.close();
process.exit(report.summary().failed ? 1 : 0);
