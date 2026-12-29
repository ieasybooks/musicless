# Musicless landing page

The static site for `musicless.ieasybooks.com` has English and Arabic pages,
with tabs for the YouTube extension and for removing music from local audio and
video files.

## Local preview

Run these commands from the repository root with Node.js 22 or newer.

```sh
npm ci
npm run build:landing
npm run preview:landing
```

Open `http://localhost:8840/`. It opens in Arabic when the browser's primary
language is Arabic and in English otherwise. Use `/en/` or `/ar/` to preview
a specific language. Set `PORT` to change the preview port.
Open `/en/#files` or `/ar/#files` to go straight to the file tool.
No backend, R2 credentials, or local model build is needed to use the site.

## Editing the page

Edit the English and Arabic text, store links, and YouTube video IDs in
[content.mjs](content.mjs). Rebuild the site to see your changes.
The file tool's copy and FAQ are in [audio/copy.js](audio/copy.js).

The About, Privacy policy, Terms of use and Contact & support pages
(`/en/about`, `/en/privacy`, `/en/terms`, `/en/support` and the same under
`/ar/`) are built from [pages.txt](pages.txt), the approved text, one block per
page and language: line 1 is the title, line 2 the lead paragraph, `## ` starts
a section heading and every other line is a paragraph. Links are
`[label](href)`, and `tab:privacy` links to the privacy policy in the same
language. The privacy policy and terms have separate **Last updated** dates in
[content.mjs](content.mjs). Change their text only to an approved version, and
update `tests/fixtures/landing-pages.txt` to match: the landing tests compare
every page with it word for word.

Each page shows a local poster. Selecting it loads that language's launch video
in YouTube's privacy-enhanced player. The link below opens the video on YouTube.

## Audio and video processing

- MP3 → MP3; M4A containing AAC → M4A containing AAC-LC; MP4 and MOV videos
  with AAC sound → the same container with AAC-LC. Mono/stereo only, up to
  10 minutes, and up to 100 MiB for audio or 1 GiB for video, input sample rates
  8–96 kHz. Output sound is 44.1 kHz, 96 kbps mono or 192 kbps stereo. The model
  preserves speech and singing; separation may leave music or affect voice
  quality. Metadata/artwork are not copied.
- A video's picture is copied packet by packet, never decoded, so it keeps its
  quality, frame times, rotation and HDR colours, and the browser does not have
  to be able to play it (then the preview is sound only). The sound keeps its
  place under the picture. With several soundtracks, the default AAC one is
  kept; the others, subtitles, chapters and Dolby Vision metadata are not.
- A trimmed M4A, MP4 or MOV file can still hold what was cut, hidden from players
  by its edit list. MediaBunny writes only simple edit lists, so
  [audio/edits.js](audio/edits.js) copies the file's own to the download, which
  then plays the same. A cut picture stays hidden inside, as in the original.
  Sound cut from the start or end is left out, and the 10 minutes count only what
  players show. (Firefox ignores cuts at the end or in the middle, in any file.)
- A finished video can be too big for memory, so
  [audio/sink.js](audio/sink.js) writes it to the site's private storage (OPFS).
  [audio/results.js](audio/results.js) deletes it when another file is chosen,
  the run is canceled or fails, or the page closes. If that last step never ran,
  the next visit to the tool deletes it; a Web Lock marks the results of pages
  that are still open. Audio, and videos in browsers or private windows without
  that storage, stay in memory.
- Capability detection runs in the worker: secure context, WebAssembly SIMD,
  WebCodecs audio decoding, and the actual file's decoder configuration. There
  is no browser-name allowlist. M4A with Apple Lossless, multitrack audio files,
  videos without AAC sound, protected/unreadable files and other formats receive
  an explanation.
- File selection inspects the container/codec/duration with MediaBunny and
  decodes the first sound for its real sample rate. Submit lazily registers the
  official MediaBunny MP3 or AAC WASM encoder (a browser's own AAC encoder can
  delay the sound against the picture, WebKit's by 93 ms), and performs a real
  short decode/encode before downloading the model.
- On Android, Chrome asks to use the camera before it opens a file input that
  takes videos, so the button opens `showOpenFilePicker` there instead.
- The website has its own music-removal model, separate from the extension's
  Spleeter: a 47.3 MiB ONNX graph (12M float32 weights, band-split recurrent
  layers) that reads the full-band complex spectrum of a stereo window and
  returns that spectrum without the music. It comes from the existing
  `ieasybooks` R2 bucket via
  `https://files.ieasybooks.com/musicless/models/musicless-<sha256>.onnx`.
  [audio/config.js](audio/config.js) pins its hash and exact size. SHA-256 is
  checked on both network and cached bytes. CacheStorage is best effort;
  eviction, disabled storage and corrupt cache entries trigger a fresh fetch.
  Once a new model is cached, older ones are deleted from the cache.
- The dedicated worker runs it on single-thread ORT WASM with
  [audio/grid.js](audio/grid.js) and [audio/dsp.js](audio/dsp.js): 44.1 kHz,
  ~11.9-second windows on a fixed grid from the start of the file, a centred
  STFT (n_fft 4096, hop 1024, square-root Hann, all 2049 bins) at the audio's
  own level, and a 46 ms crossfade between windows. Mono files are separated as
  identical left and right channels. Each window takes about 3× the CPU time
  Spleeter needs (about 4 s on a mid-range desktop), so a 10-minute file takes
  a few minutes. The tool shows the time left after the first window and keeps
  the screen awake while it works (phones pause hidden pages). Decoding is
  bounded to one window plus resampling margins. Export is incremental; only
  compressed output is retained. A 10-minute, 900 MB video peaks at about 1.1 GB
  of memory for the whole browser.
- Multithreading would need cross-origin isolation headers, which would block
  the home page's YouTube player, and the model's recurrent layers gain little
  from more threads, so the tool stays single-threaded.
- The page starts the encoder workers and relays their messages to the processing
  worker. Firefox can hang when one worker starts another. Cancel stops all
  workers and pending downloads. Completion also stops the workers to release
  WASM memory. Preview and download use local Blob URLs, revoked on reset or
  leaving the page.
- Files and filenames are never sent over the network. Only static tools/model
  assets are fetched. A warm cache does not imply guaranteed offline availability.

## Model publishing

Pass the model file to the script and provide a Cloudflare API token that can
write the `ieasybooks` bucket through the environment. From the sibling
infrastructure repository, the vault supplies Terraform's token for one run:

```sh
mise run vault:run INFRASTRUCTURE_CLOUDFLARE_API_TOKEN=CLOUDFLARE_API_TOKEN -- \
  node ../musicless/tools/upload-model.mjs path/to/model.onnx
```

The script verifies the file against the pinned hash, uploads to the hashed object key with
`Cache-Control: public, max-age=31536000, immutable`, then downloads it to
verify its hash and CORS. It does not deploy the website. Never put tokens in
source files or command arguments.

The sibling infrastructure repository manages the bucket's GET/HEAD CORS and
the narrow `/musicless/models/` cache rule for `files.ieasybooks.com`. Model keys
must remain content-addressed. Update the pin and publish a new key when weights
change, before merging. The deployment checks the pinned model in R2 first. Keep
old model objects for already-open pages.

## Tests

After `./setup.sh --dev` and installing FFmpeg:

```sh
cd tests
npm run unit
cd ..
npm run test:landing
```

The landing suite builds and serves on port 8841 (override with
`LANDING_TEST_PORT`), launches Chrome (`CHROME` can override the executable),
and downloads the actual R2 model. Set `FIREFOX=/path/to/firefox` to run the same
suite in Firefox instead. It uses synthetic audio and video to check real MP3,
AAC M4A, MP4 and MOV downloads, duration/channels, audio agreement with the
Python reference, unchanged pictures with their sound in sync, private storage
and its cleanup, the WASM encoders, Android's file picker, caching, retries,
cancellation, validation, capability gating and English/Arabic responsive
layouts. It also checks the
About, Privacy policy, Terms of use and Contact & support pages against the
approved text, with their links, footer, sitemap entries and layout.
Artifacts stay ignored under `tests/.work/landing`. The site never needs this
test environment.
Set `LANDING_LONG=1` to also process and verify a full 10-minute file.

## Deployment

On Cloudflare Pages, use the repository root as the build root,
`npm ci && npm run build:landing` as the build command, and `dist/landing` as the
output directory. On another static host, publish the contents of that
directory and serve `index.html` for `/`, `/en/`, and `/ar/`, and
`en/privacy.html` and the other pages at `/en/privacy` and so on, without a
redirect.
Serve `.mjs` as JavaScript and `.wasm` as `application/wasm`. HTTPS is required
outside localhost. The build fetches the pinned ORT package with SHA-256
verification if `setup.sh` has not supplied it locally. It does not bundle the
model into Pages or need Python. No cross-origin isolation headers are required
for the single-thread runtime. License texts, upstream sources and codec build
instructions are published in `/licenses/THIRD_PARTY.md` and adjacent files.
