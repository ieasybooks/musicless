# Musicless

A browser extension that removes the music from YouTube videos on the user's device (Chrome, Edge, Brave, Firefox on desktop and Android, Safari on Mac, iPhone and iPad), and a static website in `landing/` that does the same to a user's own file, in the browser. Plain JavaScript, no backend, few dependencies.

Start with [where to make a change](docs/how-it-works.md#where-to-make-a-change) and [which checks to run](docs/testing.md#choosing-checks). Those pages hold the details. This one holds what people and agents have got wrong here.

## Never break these

Ask the owner before any change that would.

- **Nothing leaves the device.** The extension makes no network requests and has one permission (`storage`) plus YouTube's pages. The website never uploads a file or a file name, and loads nothing from third parties. No analytics, accounts or backend. New permissions, sites, requests and dependencies need a yes first.
- **Fail closed.** While removal is on, the original sound never plays by itself. If something goes wrong, the video pauses and the user chooses.
- **Never break YouTube's player.** `extension/capture.js` and `extension/intent.js` run in YouTube's page. Call the browser's own method first, and treat every message from the page as untrusted (`extension/capture-bus.js`).
- **The Firefox add-on ID**, `musicless@ieasybooks`, can never change.

## Every platform, or a reason

The easiest mistake here is to fix something in one browser and break another. The Alt+M hint was written for computers, showed up on iPhones, and cost an extra App Store build.

- For each change, decide: Chrome and Edge, Firefox, Android, Safari on Mac, iPhone and iPad, the website. In the PR, say for each: tested, not affected and why, or not tested.
- Check English and Arabic, mouse and touch.
- Firefox and Safari start, stop and report sound differently from Chrome. Read [Playback](docs/how-it-works.md#playback) before touching timing in `extension/session.js`, and run `tests/busy.mjs` in Firefox after.
- After an update, Firefox runs the new version in pages the older one already touched. Keep the messages, the leash's name and the hold mark working with the last public version ([why](docs/how-it-works.md#browser-quirks-handled)), and check with `tests/update.mjs`.

## Working here

- A new worktree needs `./setup.sh --dev` before any test. It builds `extension/model/` and `extension/vendor/`; never commit them.
- After editing a module that `extension/content.js` imports, run `npm run build` before loading the extension by hand. Packaging and the browser tests rebuild it themselves.
- Other agents may be testing in other worktrees on this computer. Give `local.mjs` its own `PORT` and `landing.mjs` its own `LANDING_TEST_PORT`. `memory.mjs`, `soak.mjs`, `youtube.mjs` and `controls.mjs` use fixed ports, so two worktrees can't run the same one at once. Stop only processes you started.
- Timing results from a busy computer mean nothing. On Linux, read `/proc/pressure/cpu` before you believe a late or broken sound, and run it again when the computer is quiet.
- In T3 Code on Linux, background jobs die with your session, even with `setsid nohup`. Start anything long with `systemd-run --user --collect`. Never overwrite a shell script that is running: write a new file and `mv` it over.
- `tests/.work/` is ignored by Git. Delete large audio and arrays when you finish. A script the next release will need belongs in `tests/`, not there.

## Checking a change

- `cd tests && npm run unit` after any change (half a minute). [The guide](docs/testing.md#choosing-checks) says which browser checks to add.
- **Say "fixed" only after you saw it fail and then pass.** Put both results in the PR, with counts when it fails only sometimes ("16 of 56 before, 1 of 48 after"). Break a new test on purpose once: one that can't fail proves nothing.
- Judge sound by its worst moments and by listening, not by averages alone: averages once hid music that pulsed. The limits in `tests/unit/parity.test.mjs` move only after someone has listened.
- CI makes its test media with Ubuntu 24.04's FFmpeg 6.1.1. Newer versions make different files, so a fixture can pass here and fail there.
- YouTube blocks GitHub's computers, and any computer after many quick visits. If a live test fails, try the same page without the extension before blaming Musicless.

## Words

- People use Musicless because they don't want music. Say "original sound", never "bring back the music".
- Change a text in both `extension/_locales/en/messages.json` and `extension/_locales/ar/messages.json`, and in the table in `docs/translations.md` (a unit test compares them). In Arabic the name is «بلا موسيقى», never Musicless. New Arabic needs a native speaker's review.
- The website's texts (`landing/content.mjs`, `landing/audio/copy.js`, `landing/pages.txt`) change only to wording the owner approved. A change in `pages.txt` also needs `tests/fixtures/landing-pages.txt` and the "Last updated" date in `content.mjs`.

## Pull requests and releases

- Push, open a PR, merge, tag, publish or submit to a store only when asked. Merging to `main` publishes the website.
- Say first what gets slower, waits longer, uses more memory or changes by default, with numbers.
- Keep the change the size of the request. Fix review findings a real user would meet, and decline the rest with a reason.
- Releases follow [docs/release.md](docs/release.md). Stores get the files from the GitHub release, never a zip built by hand.
- If a page here or in `docs/` turns out to be wrong, correct it in the same PR. Add a rule here only after a real mistake.
