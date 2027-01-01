// One video's music removal. The element's audio is routed through Web Audio
// so its original track can be silenced without touching the page's own
// volume or mute; the captured audio goes to the engine; separated chunks are
// scheduled against the video's clock.
//
// When Musicless cannot remove the music it fails closed: the original track
// stays silent and the video pauses until the user chooses Try again (or
// Reload page) or Play original sound. While a chunk is not ready yet, the video is
// held (paused) rather than played with music.
//
// Until the user turns Musicless on (settings.consented), a session only shows
// "setup": it reads no audio and leaves the video alone.

import { IN_FIREFOX, IN_SAFARI, isMuted, originalGain, releaseRoute, releaseSafariAudio, restartSafariAudio, resumeAudio, routeElement, setOriginalAudible } from "./audio.js";
import { chunkIndex, chunkStart, OVERLAP_SAMPLES, RATE } from "./grid.js";
import { createFailure } from "./failures.js";
import { reloadPage, videoTime } from "./navigation.js";
import { PlaybackIntent } from "./playback-intent.js";
import { scriptsRunSlowly } from "./script-speed.js";
import { StretchedPlayback } from "./stretch.js";

// Chunks kept ready ahead of the playhead, and kept behind it for going back:
// at most AHEAD + BEHIND + 2 chunks of 4 MiB each.
const AHEAD = 4;
const BEHIND = 4;
const TICK_MS = 250;
const DRIFT_LIMIT = 0.045; // correct after two consecutive readings beyond this
const DRIFT_STEADY = 0.015; // correct a persistent smaller offset too
const DRIFT_SAMPLES = 8;
const CORRECTION_SECONDS = 10; // at most 45 ms over 10 s, or 0.45% at normal speed
// After a seek or speed change Safari's picture can stop twice, even
// with a full buffer. Give it time to settle before measuring the loss.
const SETTLE_SECONDS = 0.45;
const TRANSITION_SECONDS = 1.25;
const RECOVERY_SECONDS = 3;
const MAX_SLOWDOWN = 0.06;
const HOLD_LIMIT_MS = 30000;
const GUARDED_MS = 4000; // Safari: still no audio this long into a hold, check for Enhanced Security mode
const LEAVE_GUARDED_MS = 5000; // a reload asked for to leave it that has not come: offer the button
const UNKNOWN_SOURCE_MS = 2000;
const RESTORE_RETRY_MS = 1500; // a buffered seek normally finishes before Play
const RESUME_PROGRESS = 0.024; // seconds of progress, past the brief 17–21 ms starts seen on iPhone
const FADE_IN_SECONDS = 0.01;
const SCHEDULE_LEAD = 0.010; // seconds of headroom when starting a voice
const STALL_MS = 400; // playing, but the clock has not moved for this long
const BUSY_MS = 30; // a check this late means the page kept the main thread busy
const FRESH_CLOCK_MS = 100; // then the audio clock is up to date well within this
const FROZEN_CTX_MS = 1000; // Safari: running AudioContext whose clock never moved while video advanced
const MAX_AUDIO_RESTARTS = 2; // fail closed if restarted contexts stay frozen
// Safari's ManagedMediaSource lets the player load up to 30 s ahead, then not
// again until less than 10 s is left: less than a whole window. A video held for
// the rest of one would never get it, so near the end of the audio it has, the
// worker may make a chunk from the part that is there (tab-worker.js).
const SHORT_LEAD = 4;
const SHORT_HOLD_MS = 2000; // a video that is held gets this long to load the whole window
// Paused, ended or muted this long: let the engine go. Shorter on Safari,
// where each tab owns a dedicated model worker (~250-340 MiB).
const SLEEP_MS = IN_SAFARI ? 30 * 1000 : 2 * 60 * 1000;
const HIDDEN_SLEEP_MS = 5 * 1000;
const AUDIO_START_MS = 3000; // after the user's click, the sound starts well within this
const FADE_SECONDS = 0.004; // time constant of the fade when playback stops
const OVERLAP_SECONDS = OVERLAP_SAMPLES / RATE;
// Added to a page that was already open (allowed on its site from Safari's own
// menu, say) rather than as it loaded: its videos' audio went by unseen.
const ADDED_LATE = document.readyState !== "loading";
// Time-stretched audio (speeds other than 1) is made this far ahead of the
// context's clock: timers run at least once a second even in background tabs.
const STRETCH_AHEAD = 2.5;
const STRETCH_FIRST = 0.75; // made at once when it starts: well past the next tick

// Test diagnostics, only in the test harness's copy of the extension: it marks
// its manifest, which no page can change.
export const DEBUG = (() => {
  try {
    return chrome.runtime.getManifest().musicless_test === true;
  } catch {
    return false;
  }
})();

// Media attached as an object (a worker's Media Source, a stream) has no URL:
// give each object a stable name so a change is still a new source.
const objectNames = new WeakMap();
let objectCount = 0;
function sourceOf(video) {
  const url = video.currentSrc || video.src;
  if (url || !video.srcObject) return url || "";
  if (!objectNames.has(video.srcObject)) objectNames.set(video.srcObject, `object:${++objectCount}`);
  return objectNames.get(video.srcObject);
}

// Ads share the address of the watch page. Only match its main player.
function watchId(video) {
  if (location.pathname !== "/watch") return null;
  const player = video.closest("#movie_player");
  if (!player || player.classList.contains("ad-showing") || player.classList.contains("ad-interrupting")) return null;
  return new URL(location.href).searchParams.get("v");
}

function containsTime(ranges, time) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= time && time < ranges.end(i)) return true;
  }
  return false;
}

// During a small sync correction the anchor is the point where we return
// to normal speed. On each side the two clocks are related by a fixed rate.
function mediaAt(anchor, time) {
  const rate = anchor.correction && time < anchor.ctx ? anchor.correction : anchor.rate;
  return anchor.media + (time - anchor.ctx) * rate;
}

function contextAt(anchor, media) {
  const rate = anchor.correction && media < anchor.media ? anchor.correction : anchor.rate;
  return anchor.ctx + (media - anchor.media) / rate;
}

export class Session {
  constructor(video, { capture, engine, settings, onChange = () => {} }) {
    this.video = video;
    this.capture = capture;
    this.engine = engine;
    this.settings = settings;
    this.onChange = onChange;
    this.on = false; // Musicless wanted for the current source
    this.failure = null; // while failed closed: createFailure()'s record (failures.js)
    this.status = "off";
    this.graph = null;
    this.bus = null; // gain node of the current playback run, faded out on stop
    this.fadeInStart = null; // first scheduled voice on this bus
    this.chunks = new Map(); // k -> { buffer, validFrom, cut, print }
    this.unchecked = new Set(); // chunks kept from an earlier worker, until the current one checked them
    this.sources = new Map(); // k -> AudioBufferSourceNode, or a StretchedPlayback (stretch.js)
    this.requested = null; // the last request sent to the worker
    this.anchor = null;
    this.buffering = null; // Firefox: wait for media to move from this position
    this.sourceUrl = null;
    this.hiddenChoice = null; // a Safari watch video may lose its source while away
    this.streamId = null; // the captured stream
    this.workerId = null; // the worker's copy of it, while attached
    this.attached = false;
    this.asleep = false; // let the engine go while paused; wakes on play, seek or unmute
    this.unknownSince = null;
    this.idleSince = null;
    this.engineLosses = 0;
    this.holdStarted = 0;
    this.blockedClick = null; // when the user clicked to start the sound, while it has not started
    this.lastClock = -1;
    this.lastClockChange = 0;
    this.ctxClock = null; // { context, time, at, media } for Safari frozen-clock detection
    this.pendingSeek = false; // Safari has not started the voice at the new position yet
    this.restoreSeek = null; // the player's initial seek on a restored Safari watch video
    this.resumeClock = null; // after hidden source disposal, verify the clock before letting video advance
    this.pictureWait = null; // then wait for the picture before starting the voice
    this.audioRestarts = 0;
    this.restarting = false; // waiting for Safari's audio device to start
    this.leavingGuarded = null; // pending request to leave Enhanced Security mode
    this.ticks = 0;
    this.stats = { holds: 0, resyncs: 0, made: 0, timings: [], drift: [], firstAudioMs: null };
    this.events = [];
    this.disposed = false;
    this.intent = new PlaybackIntent(video, (playing) => {
      // Resume in the Play gesture itself, before the queued native event.
      if (playing && IN_SAFARI) this.resumeForPlay();
      if (playing) this.preparePlayback();
      this.tick();
    });

    this.listeners = [];
    const on = (type, handler) => {
      video.addEventListener(type, handler);
      this.listeners.push([type, handler]);
    };
    on("seeking", () => {
      const seek = this.restoreSeek;
      if (seek && seek.target === undefined) {
        // Only the player's paused seek right after metadata, never a later scrub.
        if (video.paused && !this.intent.wantsPlay && performance.now() - seek.loaded < 1000) {
          seek.target = video.currentTime;
        } else {
          this.restoreSeek = null;
        }
      }
      this.pendingSeek = false;
      this.cancelPictureWait();
      this.stopAll();
      this.requested = null; // the current chunk is needed from the new position
      this.wake();
    });
    on("seeked", () => {
      const restored = this.restoreSeek;
      this.restoreSeek = null;
      // A restored seek may finish after Play. Check the picture now,
      // before the next 250 ms tick can miss the beginning of a word.
      if (restored && this.resumeClock && this.intent.wantsPlay) return this.tick();
      // The picture can stall on the first Play even if the user paused
      // while waiting for speech. Keep the correction separate from Play intent.
      this.pendingSeek = IN_SAFARI && this.attached && !this.resumeClock;
      this.preparePlayback();
      this.resync();
    });
    on("playing", () => {
      // A seek can finish buffering before its speech is ready. Hold now
      // instead of letting the picture advance until the next 250 ms tick.
      if (this.attached && !video.paused && this.bufferedAhead() === 0) return this.tick();
      // Play can already have scheduled the first word. A second start a
      // few ms later mixes two offsets during the fade. Waiting clears the
      // anchor, so genuine buffering still starts a new voice.
      if (IN_SAFARI && this.anchor && this.anchor.context === this.graph.ctx &&
          this.anchor.rate === video.playbackRate && !video.paused) return;
      this.resync();
    });
    on("play", () => {
      if (!IN_SAFARI) resumeAudio();
      else if (this.intent.wantsPlay) this.resumeForPlay();
      this.wake();
    });
    on("pause", () => {
      if (video.paused && !this.intent.held) { // ignore a queued pause from our hold
        this.restoreSeek = null;
        this.cancelPictureWait();
      }
      // A pause queued by our hold can arrive after playback resumed.
      if (video.paused || !this.buffering) this.stopAll();
    });
    on("ratechange", () => this.resync({ transition: true }));
    on("waiting", () => this.stopAll({ buffering: true })); // the video is buffering: its clock stops
    on("timeupdate", () => {
      if (this.pictureWait?.moving()) this.resync();
      if (video.currentTime !== this.lastClock) this.noteClock();
      if (this.buffering && video.readyState >= 3 && video.currentTime !== this.buffering.media) this.resync();
    });
    on("volumechange", () => {
      this.applyVolume();
      this.wake();
    });
    on("loadstart", () => this.checkSource());
    // A reset element fires no pause event: stop what was scheduled at once.
    const emptied = () => {
      // A direct swap can be a restored video or the next playlist item.
      // Keep the latest choice until metadata identifies the replacement.
      const choice = this.hiddenChoice;
      if (choice?.stage === "hidden") {
        if (this.on || this.settings.autoStart) {
          choice.on = this.on;
          choice.stage = "emptied";
          // The page can request the next video before emptied is delivered.
          const freshPlay = this.intent.playSource === video.src;
          if (!freshPlay && (!video.src || this.intent.held || (!document.hidden && video.paused))) this.intent.cancel();
        } else {
          this.hiddenChoice = null;
        }
      }
      this.stopAll();
      this.checkSource();
      // No stream remains to reach the usual background sleep timer. Give up
      // the device now, before iOS can detach it from a "running" context.
      if (IN_SAFARI && !video.src && document.hidden && this.on && this.graph) {
        releaseSafariAudio(video);
        this.resumeClock = {};
      }
    };
    on("emptied", emptied);
    on("abort", () => this.stopAll());
    on("encrypted", () => this.fail("protected"));
    // YouTube can remove src and lose duration during visibilitychange, before
    // the event reaches document's bubble listeners. Remember the choice first.
    const rememberChoice = () => {
      if (document.hidden && this.sourceUrl && !this.hiddenChoice) {
        // Even with default On, the discarded source can leave a play request
        // that a touch to reveal the controls would otherwise release.
        const id = this.settings.consented && watchId(video);
        if (id && this.sourceUrl.startsWith("blob:") && !video.ended && Number.isFinite(video.duration) && video.duration > 0) {
          this.hiddenChoice = { id, url: this.sourceUrl, duration: video.duration, stage: "hidden" };
        }
      }
    };
    this.onHide = () => {
      if (document.hidden) this.restoreSeek = null;
      rememberChoice();
    };
    // WebKit pauses muted videos on hide and can restart them on return.
    // Restore user intent only while the same source is still present.
    this.onVisibility = () => {
      if (this.hiddenChoice) {
        if (this.hiddenChoice.stage !== "hidden") return;
        // Cancel a pending hold before a capture update can release it.
        if (!video.src && !Number.isFinite(video.duration)) return emptied();
        if (video.src !== this.hiddenChoice.url) return;
      }
      if (video.dataset.musiclessNativeSilence === "1" && !isMuted(video) && video.volume > 0) this.intent.restore();
    };
    if (IN_SAFARI) {
      window.addEventListener("visibilitychange", this.onHide, true);
      document.addEventListener("visibilitychange", this.onVisibility);
      // A playlist item can start and be discarded without a visibility change.
      on("playing", rememberChoice);
      on("ended", () => { this.hiddenChoice = null; });
      const identify = (event) => {
        const choice = this.hiddenChoice;
        if (choice?.stage !== "loading" || sourceOf(video) !== this.sourceUrl) return;
        if (event.type !== "loadedmetadata" && !choice.waitingForDuration) return;
        const sameId = choice.id === watchId(video);
        // WebKit can report Infinity at metadata for a finite video. Give it
        // until canplay to supply the length before treating it as live.
        if (sameId && !Number.isFinite(video.duration) && event.type !== "canplay") {
          choice.waitingForDuration = true;
          return;
        }
        this.hiddenChoice = null;
        const same = sameId && Math.abs(video.duration - choice.duration) < 0.1;
        const remove = same ? choice.on : this.settings.autoStart;
        // Keep an error's Play request for the explicit "Play original sound"
        // action only. A mismatched duration isn't permission to start playback.
        if (this.failure ? !remove : sameId) this.intent.cancel();
        if (same && choice.on && this.resumeClock && !this.failure) this.restoreSeek = { id: choice.id, loaded: performance.now() };
        if (!remove) this.turnOff();
        else if (!same && this.intent.wantsPlay) {
          this.resumeForPlay();
          this.wake();
        } else this.update();
      };
      on("loadedmetadata", identify);
      on("durationchange", identify);
      on("canplay", identify);
    }
    capture.watch(this);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.checkSource();
  }

  // ---- what the button calls -------------------------------------------------

  get restoringChoice() {
    return this.hiddenChoice?.stage === "hidden" ? null : this.hiddenChoice;
  }

  toggle() {
    if (!this.settings.consented) return; // the button opens the welcome page instead
    if (this.status === "blocked") {
      resumeAudio(); // the click itself lets the page play sound again
      this.blockedClick ??= performance.now();
      this.wake();
      return;
    }
    if (this.failure) return;
    if (this.restoringChoice) {
      this.hiddenChoice.on = !this.hiddenChoice.on;
      this.update();
      return;
    }
    if (this.on) this.turnOff();
    else this.turnOn();
  }

  turnOn() {
    if (this.restoringChoice) this.hiddenChoice = null;
    resumeAudio();
    this.on = true;
    this.failure = null;
    this.startSource();
    this.tick();
  }

  turnOff() {
    if (this.restoringChoice) this.hiddenChoice = null;
    this.on = false;
    this.failure = null;
    this.stopProcessing();
    setOriginalAudible(this.graph, true);
    this.intent.release(); // resumes playback if the user wanted it
    this.update();
  }

  retry() {
    if (this.failure?.reason === "guarded" || this.failure?.reason === "guarded_manual") {
      // The whole tab is in that mode, also around an embedded player: the
      // background page loads all of it again.
      chrome.runtime.sendMessage({ type: "leave-enhanced-security", asked: true }).catch(() => {});
      return;
    }
    if (this.failure?.action === "reload") {
      reloadPage(videoTime(this.video));
      return;
    }
    this.failure = null;
    this.startSource();
    this.tick();
  }

  // The user turned Musicless on, or off again (the welcome page, the popup).
  consentChanged() {
    this.hiddenChoice = null;
    this.failure = null;
    if (this.settings.consented) {
      if (this.on && this.sourceUrl) this.startSource();
    } else {
      this.stopProcessing();
      setOriginalAudible(this.graph, true);
      this.intent.release();
    }
    this.tick();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    for (const [type, handler] of this.listeners) this.video.removeEventListener(type, handler);
    if (IN_SAFARI) {
      window.removeEventListener("visibilitychange", this.onHide, true);
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    this.capture.unwatch(this);
    this.stopProcessing();
    releaseRoute(this.video);
    this.graph = null;
    this.intent.dispose(); // removing the player must not restart it off the page
  }

  // ---- sources ----------------------------------------------------------------

  // Follow the element's current Media Source: a new one is a new video or an ad.
  checkSource() {
    if (this.disposed) return;
    const choice = this.restoringChoice;
    const current = sourceOf(this.video);
    // iPhone can still report the discarded blob in currentSrc at emptied.
    // Waiting for its capture to reopen would cause a false reload dialog.
    const url = choice && current === choice.url && this.video.src !== current ? "" : current;
    if (url !== this.sourceUrl) {
      if (choice?.stage === "emptied") {
        // A Play between sources belongs to the first replacement only.
        if (this.intent.playSource === "") this.intent.playSource = url;
      } else if (IN_SAFARI && this.intent.held && this.intent.playSource !== this.video.src) {
        this.intent.cancel();
      }
      this.stopProcessing();
      this.sourceUrl = url;
      this.failure = null; // a failure belonged to the previous source
      this.stats.firstAudioMs = null;
      if (!url && choice) choice.stage = "emptied";
      if (url) {
        // YouTube can replace a source again before metadata arrives.
        // Verify the latest replacement before allowing the original sound.
        if (choice && url.startsWith("blob:") && choice.id === watchId(this.video)) {
          choice.stage = "loading";
          choice.url = url;
          choice.waitingForDuration = false;
        } else {
          this.hiddenChoice = null;
        }
        this.on = this.settings.autoStart || !!this.hiddenChoice;
      }
      if (this.on && url) {
        this.startSource();
        // Play can arrive between sources, before the new playlist ID.
        if (choice && !this.hiddenChoice && this.intent.wantsPlay) this.resumeForPlay();
      } else if (this.graph && !this.on) setOriginalAudible(this.graph, true);
    } else if (this.on && !this.failure && !this.streamId && url) {
      this.streamId = this.capture.streamFor(url);
      if (this.streamId) this.unknownSince = null;
    }
    this.tick();
  }

  startSource() {
    this.stopProcessing();
    this.holdStarted = performance.now(); // a hold carried over from before gets a fresh deadline
    this.blockedClick = null;
    this.engineLosses = 0;
    this.audioRestarts = 0;
    const url = this.sourceUrl;
    this.stats.started = performance.now();
    if (!url || !this.settings.consented) return; // nothing loaded yet, or nothing may be read yet
    if (!url.startsWith("blob:")) {
      // A plain file or a media object: nothing was captured, and routing a
      // cross-origin file through Web Audio could silence it for good. Hold it instead.
      this.fail("source");
      return;
    }
    try {
      this.graph = routeElement(this.video);
    } catch (error) {
      this.fail("audio", error.message);
      return;
    }
    setOriginalAudible(this.graph, false);
    this.applyVolume();
    this.streamId = this.capture.streamFor(url);
    this.unknownSince = this.streamId ? null : performance.now();
  }

  // Stop separating (the stream, scheduled audio and chunks); keeps on/off and routing.
  stopProcessing() {
    this.leavingGuarded = null;
    this.pendingSeek = false;
    this.restoreSeek = null;
    this.cancelPictureWait();
    this.detach();
    this.stopAll();
    this.chunks.clear();
    this.requested = null;
    this.streamId = null;
    this.unknownSince = null;
    this.idleSince = null;
    this.asleep = false;
  }

  wake() {
    this.asleep = false;
    this.idleSince = null;
    this.tick();
  }

  // A new worker gets the captured audio again. Chunks kept from before (a
  // sleep, a lost engine) are not played until it has checked that their audio
  // is still the same.
  attach() {
    if (this.attached || !this.streamId) return;
    this.attached = true;
    this.idleSince = null;
    if (this.intent.held) this.holdStarted = performance.now();
    this.requested = null; // forces a fresh request list
    // A new worker must confirm where the audio ends before assuming silence again.
    for (const [k, { short, buffer }] of this.chunks) if (short || !buffer) this.chunks.delete(k);
    this.unchecked = new Set(this.chunks.keys());
    this.workerId = this.engine.attach(this);
    this.capture.subscribe(this.streamId, this);
  }

  detach() {
    if (!this.attached) return;
    this.attached = false;
    this.engine.detach(this.workerId);
    this.workerId = null;
    this.capture.unsubscribe(this.streamId);
  }

  // One message per entry: a single cross-process message transferring many
  // buffers (a replay can hold ~170) can hang the page in Chrome.
  onEntries(streamId, entries, replay) {
    if (!this.attached || streamId !== this.streamId) return;
    if (replay?.missed) {
      // Its audio went by before Musicless was turned on: only a reload can read it.
      this.fail("missed");
      return;
    }
    for (const entry of entries) {
      this.engine.post({ type: "entries", streamId: this.workerId, entries: [entry] }, entry.bytes ? [entry.bytes.buffer] : []);
    }
    if (replay) this.engine.post({ type: "replayed", streamId: this.workerId }); // now it can check what it was told the page has
  }

  // The player closed this Media Source. A new one usually follows with a new
  // URL (checkSource); if the element keeps this URL, a stream that reopens
  // under it is attached (it may be there already: one that reopened while
  // this session slept), and without one the session fails closed.
  onCaptureClosed(streamId) {
    if (streamId !== this.streamId) return;
    this.stopProcessing();
    this.streamId = this.capture.streamFor(this.sourceUrl);
    this.unknownSince = this.streamId ? null : performance.now();
    this.tick();
  }

  onEngine(message) {
    if (message.type === "chunk") {
      if (this.attached) this.addChunk(message);
    } else if (message.type === "checked") {
      for (const k of message.chunks) this.unchecked.delete(k);
      this.tick();
    } else if (message.type === "changed") {
      // Their audio changed (the player switched audio tracks, say): they are
      // made again, and the video holds rather than play the old voice meanwhile.
      for (const k of message.chunks) this.chunks.delete(k);
      if (message.chunks.some((k) => this.sources.has(k))) this.stopAll(); // not a moment more of the old audio
      this.requested = null;
      this.tick();
    } else if (message.type === "unsupported") {
      this.fail(message.reason === "protected" ? "protected" : "codec", message.message);
    } else if (message.type === "error") {
      this.fail("error", message.message);
    } else if (message.type === "stats") {
      this.workerStats = message;
    }
  }

  // The engine's worker is gone (its frame was removed, it crashed, or the
  // model failed): attach to a new one once, then fail closed.
  onEngineLost() {
    if (!this.attached) return;
    this.attached = false;
    this.workerId = null;
    this.capture.unsubscribe(this.streamId); // subscribing again replays the audio to the new worker
    if (++this.engineLosses > 1) this.fail("engine");
    else this.tick();
  }

  fail(reason, detail) {
    if (!this.on || !this.settings.consented || this.failure || this.disposed) return;
    this.failure = createFailure(reason, detail);
    this.stopProcessing();
    setOriginalAudible(this.graph, false);
    this.intent.hold(); // keep the music from playing until the user decides
    this.trace({ e: "fail", reason, detail });
    this.update();
  }

  // ---- playback ---------------------------------------------------------------

  addChunk(message) {
    const partial = IN_SAFARI && this.chunks.get(message.k)?.short && this.sources.get(message.k);
    const ctx = this.graph.ctx;
    let buffer = null;
    if (!message.silent) {
      buffer = ctx.createBuffer(2, message.left.length, RATE);
      buffer.copyToChannel(message.left, 0);
      buffer.copyToChannel(message.right, 1);
      this.stats.made++;
      if (DEBUG) {
        this.stats.timings.push({ k: message.k, ...message.timing });
        if (this.stats.timings.length > 40) this.stats.timings.shift();
      }
    }
    this.chunks.set(message.k, { buffer, validFrom: message.validFrom, cut: message.cut, print: message.print, short: !!message.short });
    this.unchecked.delete(message.k);
    if (partial && this.anchor?.context === ctx && (this.anchor.rate === 1 || this.anchor.recovering) &&
        !this.video.paused && !this.video.seeking && this.video.readyState >= 3) {
      // Extending a short Safari chunk must not reset a correction in progress.
      // If it is already playing, switch at the new source's first sample.
      this.sources.delete(message.k);
      const when = this.schedule(message.k);
      if (when !== undefined && when <= ctx.currentTime + SCHEDULE_LEAD) partial.stop(when);
      else {
        partial.stop();
        partial.disconnect();
      }
    } else if (this.sources.has(message.k) || (this.anchor && this.anchor.context !== ctx)) {
      this.resync();
    } else if (this.anchor) {
      this.schedule(message.k);
    }
    this.tick();
  }

  applyVolume() {
    if (this.graph) this.graph.output.gain.value = isMuted(this.video) ? 0 : this.video.volume;
  }

  trace(event) {
    if (!DEBUG) return;
    this.events.push({ ctx: +(this.graph?.ctx.currentTime ?? 0).toFixed(3), media: +this.video.currentTime.toFixed(3), ...event });
    if (this.events.length > 120) this.events.shift();
  }

  // Firefox can freeze the picture before the voice finishes the word.
  // Only the first chunk can still be late by the measured start delay.
  bufferingEnd(context, now, stopAt) {
    const { anchor, buffering } = this;
    if (!buffering || anchor?.rate !== 1 || anchor.context !== context) return null;
    const behind = contextAt(anchor, buffering.media) - now;
    const delay = chunkIndex(buffering.media) === anchor.startChunk ? anchor.startDelay : undefined;
    if (behind <= FADE_SECONDS ||
        now - (anchor.started ?? anchor.ctx) < SCHEDULE_LEAD + FADE_IN_SECONDS) return null;

    const gap = behind + (delay ?? 0);
    // A single jump at the stop is not evidence of missing speech. Only
    // keep a short remainder if the voice was already running behind.
    if (delay !== undefined && gap > DRIFT_LIMIT && gap <= 2 * DRIFT_LIMIT &&
        this.recentDrift.some(d => d > DRIFT_STEADY)) {
      buffering.tail = buffering.media - mediaAt(anchor, now + DRIFT_LIMIT - delay);
    } else if (behind > DRIFT_LIMIT) return null;
    return Math.min(now + gap, delay === undefined ? stopAt : now + DRIFT_LIMIT);
  }

  // Stop everything scheduled, with a few milliseconds of fade instead of a click.
  stopAll({ keepClock = false, buffering = false } = {}) {
    const wait = this.buffering;
    wait?.cancel?.();
    this.buffering = null;
    if (buffering && IN_FIREFOX && (this.anchor || wait) && !this.video.paused && !this.video.seeking) {
      const media = this.video.currentTime;
      this.buffering = { media, tail: wait?.media === media ? wait.tail : 0 };
    }
    if (this.sources.size) this.fadeOut(this.bus, this.sources);
    this.bus = null;
    this.sources.clear();
    this.anchor = null;
    if (!keepClock) this.ctxClock = null;
  }

  fadeIn(bus, start) {
    this.fadeInStart = start;
    bus.gain.setValueAtTime(0, start);
    bus.gain.linearRampToValueAtTime(1, start + FADE_IN_SECONDS);
  }

  fadeOut(bus, sources, replacement) {
    this.trace({ e: "stop", n: sources.size });
    const busCtx = bus.context;
    if (busCtx.state === "closed") return;
    const now = busCtx.currentTime;
    let stopAt = now + 8 * FADE_SECONDS;
    if (replacement) {
      const start = now + SCHEDULE_LEAD;
      const end = start + FADE_IN_SECONDS;
      bus.gain.setValueAtTime(1, start);
      bus.gain.linearRampToValueAtTime(0, end);
      this.fadeIn(replacement, start);
    } else if (now <= this.fadeInStart) {
      stopAt = now; // a voice still waiting to start must never sound
    } else {
      // A pending ramp can bring the old voice back to full volume after
      // a stop. Shorten it to the level reached now, then fade from there.
      const level = (now - this.fadeInStart) / FADE_IN_SECONDS;
      if (level < 1) {
        bus.gain.cancelScheduledValues(now);
        bus.gain.linearRampToValueAtTime(level, now);
      }
      const end = level < 1 ? null : this.bufferingEnd(busCtx, now, stopAt);
      if (end !== null) {
        stopAt = Math.max(stopAt, end);
        bus.gain.setValueAtTime(1, end - FADE_SECONDS);
        bus.gain.linearRampToValueAtTime(0, end);
      } else {
        bus.gain.setTargetAtTime(0, now, FADE_SECONDS);
      }
    }
    for (const source of sources.values()) {
      try {
        source.stop(stopAt);
      } catch {
        // already stopped
      }
    }
    setTimeout(() => bus.disconnect(), 200);
  }

  // The playhead last moved now: a resumed video is not still "stalled".
  noteClock() {
    this.lastClock = this.video.currentTime;
    this.lastClockChange = performance.now();
  }

  // Firefox can still be frozen after Play, a seek or a hold. Remember
  // the position before scheduling speech, including for cached audio.
  preparePlayback() {
    const video = this.video;
    if (IN_FIREFOX && this.attached && !video.paused && !video.seeking && !this.buffering && !this.anchor) {
      this.buffering = { media: video.currentTime };
    }
  }

  // Firefox may start a source a block late even when start() was on time.
  // A ramp scheduled in the same task counts down on the audio clock. Its
  // first rendered sample tells us how late the voice started. This signal
  // goes only to its own analyser, never to the output.
  measureStart(anchor) {
    const { context, ctx: when } = anchor;
    anchor.startChunk = chunkIndex(anchor.media);
    const meter = context.createAnalyser();
    meter.fftSize = 8192;
    const marker = context.createConstantSource();
    marker.offset.setValueAtTime(DRIFT_LIMIT, when);
    marker.offset.linearRampToValueAtTime(0, when + DRIFT_LIMIT);
    marker.connect(meter);
    marker.onended = () => {
      marker.disconnect();
      if (this.anchor !== anchor) return;
      const samples = new Float32Array(meter.fftSize);
      meter.getFloatTimeDomainData(samples);
      if (samples[0] !== 0) return; // the meter may have lost the start
      const first = samples.find(value => value > 0);
      // A measured zero is different from an incomplete recording.
      if (first) anchor.startDelay = Math.max(0, DRIFT_LIMIT - first);
    };
    marker.start(when);
    marker.stop(when + DRIFT_LIMIT);
  }

  // Firefox can fire playing before the video clock or audio resumes.
  // The element's audio can return a frame before currentTime moves. Listen
  // for it without sending it to the speakers. Silence uses the clock instead.
  waitForPlayback(wait) {
    const { ctx, element } = this.graph;
    const meter = ctx.createAnalyser();
    meter.fftSize = 1024;
    const samples = new Float32Array(meter.fftSize);
    element.connect(meter);
    this.noteClock();
    // While the page's own code keeps the main thread busy, Firefox leaves the
    // audio clock where it was. Its first update afterwards can still carry the
    // old time; the second is current. A voice scheduled on the old time starts
    // late and stays late until the next chunk, so wait for both updates. A page
    // that is busy again and again waits no more than three times, and a hidden
    // one, whose timers are always late, not at all. An event or a tick can run
    // before this timer, so resync asks too.
    let checked = performance.now();
    let stale = null;
    let waits = 0;
    wait.clockIsStale = () => {
      const now = performance.now();
      const late = now - checked > BUSY_MS;
      checked = now;
      if (late && !document.hidden && waits++ < 3) stale = { time: ctx.currentTime, updates: 0, until: now + FRESH_CLOCK_MS };
      else if (stale && ctx.currentTime !== stale.time) {
        stale.time = ctx.currentTime;
        stale.updates++;
      }
      if (stale && (document.hidden || stale.updates >= 2 || now >= stale.until)) stale = null;
      return stale !== null;
    };
    const timer = setInterval(() => {
      if (wait.clockIsStale()) return;
      meter.getFloatTimeDomainData(samples);
      if (this.video.currentTime !== wait.media || samples.some((sample) => sample !== 0)) {
        this.resync({ soundReturned: true });
      } else if (performance.now() - this.lastClockChange > STALL_MS) {
        this.stopAll({ buffering: true }); // still frozen: leave it to timeupdate
      }
    }, 8);
    wait.cancel = () => {
      clearInterval(timer);
      element.disconnect(meter);
    };
  }

  resync({ soundReturned = false, transition = false } = {}) {
    const video = this.video;
    const wait = this.buffering;
    if (wait && this.attached && !soundReturned && !video.paused && !video.seeking) {
      if (video.currentTime === wait.media) {
        if (!wait.cancel && video.readyState >= 3) this.waitForPlayback(wait);
        return;
      }
      if (wait.clockIsStale?.()) return; // the check above starts the voice
    }
    this.stopAll({ keepClock: true });
    if (!this.on || this.failure || !this.attached || video.paused || video.seeking || video.readyState < 3) return;
    if (this.resumeClock) return; // a queued playing event can also precede the audio check
    const restored = !!this.pictureWait;
    if (restored) {
      if (!this.pictureWait.moving()) return;
      this.cancelPictureWait();
    }
    this.noteClock();
    if (DEBUG) this.stats.resyncs++;
    this.driftStrikes = 0;
    this.recentDrift = [];
    this.trace({ e: "resync", rate: video.playbackRate });
    // The first frame already took the scheduling lead. Start immediately
    // and include the preceding 10 ms so we keep the beginning of the word.
    const rate = video.playbackRate;
    // Firefox can report the first frame just before the audio. Reserve
    // the usual scheduling lead in real time, without skipping any of
    // the word at the frozen position. A later frame uses the live clock.
    const resume = wait && video.playbackRate === 1 && video.currentTime >= wait.media &&
      video.currentTime - wait.media <= DRIFT_STEADY;
    // Start a retained tail immediately. Allow for any movement since
    // the stop and leave room for the audio device to start.
    const tail = resume && wait.tail
      ? Math.min(wait.tail, DRIFT_LIMIT - SCHEDULE_LEAD - (video.currentTime - wait.media)) : 0;
    const playhead = resume ? wait.media - tail : video.currentTime;
    const media = restored ? playhead - SCHEDULE_LEAD * rate : playhead;
    const context = this.graph.ctx;
    const now = context.currentTime;
    this.anchor = { context, ctx: now + (resume && !tail ? SCHEDULE_LEAD : 0), media, rate };
    if (IN_SAFARI && (transition || this.pendingSeek)) this.anchor.transitionStart = now;
    this.scheduleFrom(media, restored || tail > 0);
    if (resume && this.sources.has(chunkIndex(media))) this.measureStart(this.anchor);
  }

  // The audio clock runs while SoundTouch prepares the first slices. Keep
  // the current voice playing until its replacement is queued, then fade
  // both on the same clock. Starting the fade before that can leave a gap.
  correctTransition(now, expected) {
    const { bus, sources, anchor } = this;
    const { context, rate } = anchor;
    const picture = this.video.currentTime;
    const next = context.createGain();
    next.gain.value = 0;
    next.connect(this.graph.output);
    this.bus = next;
    this.fadeInStart = null;
    this.sources = new Map();
    this.recentDrift = [];
    this.anchor = {
      context, rate, recovering: true,
      correction: rate + (picture - expected) / RECOVERY_SECONDS,
      ctx: now + RECOVERY_SECONDS,
      media: picture + rate * RECOVERY_SECONDS,
    };
    try {
      this.scheduleFrom(expected);
    } finally {
      this.fadeOut(bus, sources, this.bus);
    }
  }

  scheduleFrom(media, restored = false) {
    const k = chunkIndex(media);
    // Inside a crossfade the previous chunk's tail is still audible.
    for (let i = chunkIndex(Math.max(0, media - OVERLAP_SECONDS)); i <= k + 2; i++) this.schedule(i, restored);
  }

  schedule(k, restored = false) {
    const chunk = this.chunks.get(k);
    if (!chunk?.buffer || this.unchecked.has(k) || this.sources.has(k) || !this.anchor || this.anchor.context !== this.graph.ctx) return;
    // Only chunks around the playhead; later ones are scheduled as playback nears them.
    const time = restored ? this.anchor.media : this.video.currentTime;
    if (k < chunkIndex(Math.max(0, time - OVERLAP_SECONDS)) || k > chunkIndex(time) + 2) return;
    const { rate, correction } = this.anchor;
    const ctx = this.graph.ctx;
    const now = ctx.currentTime + (restored ? 0 : SCHEDULE_LEAD);
    // Before validFrom the chunk holds no captured audio: it starts there.
    const start = Math.max(chunk.validFrom, chunkStart(k));
    let when = contextAt(this.anchor, start);
    let offset = start - chunkStart(k);
    if (when < now) {
      offset = Math.max(offset, mediaAt(this.anchor, now) - chunkStart(k));
      when = now;
    }
    if (offset >= chunk.buffer.duration) return;
    // Preserve pitch during recovery, even when returning to 1×.
    const recovering = this.anchor.recovering && when < this.anchor.ctx;
    const stretched = (rate !== 1 || recovering) && this.video.preservesPitch !== false;
    if (stretched && when > now + STRETCH_AHEAD) return; // made when playback nears it (tick)
    if (!this.bus) {
      // Each playback run fades in, so re-anchoring crossfades instead of cutting.
      this.bus = ctx.createGain();
      this.bus.gain.value = 0;
      this.fadeIn(this.bus, when);
      this.bus.connect(this.graph.output);
    } else if (when < this.fadeInStart) {
      // After a rewind, the next chunk may have been ready before this one.
      this.bus.gain.cancelScheduledValues(when);
      this.fadeIn(this.bus, when);
    }
    let source;
    if (stretched) {
      // Made from where playback is, a slice at a time: the first slices now.
      try {
        source = new StretchedPlayback(chunk.buffer, offset, rate, when, this.bus,
          recovering ? { tempo: correction, until: this.anchor.ctx } : null);
        source.fill(now + STRETCH_FIRST);
      } catch (error) {
        this.fail("error", `speed change failed: ${error.message}`);
        return;
      }
    } else {
      source = ctx.createBufferSource();
      source.buffer = chunk.buffer;
      if (correction && when < this.anchor.ctx) {
        source.playbackRate.value = correction;
        source.playbackRate.setValueAtTime(rate, this.anchor.ctx);
      } else source.playbackRate.value = rate;
      source.connect(this.bus);
      source.start(when, offset);
    }
    this.trace({ e: "start", k, in: +(when - ctx.currentTime).toFixed(3), offset: +offset.toFixed(3), dur: +chunk.buffer.duration.toFixed(3), rate, stretched, valid: chunk.validFrom });
    this.sources.set(k, source);
    source.onended = () => {
      if (this.sources.get(k) === source) this.sources.delete(k);
    };
    if (DEBUG && this.stats.firstAudioMs === null) this.stats.firstAudioMs = performance.now() - this.stats.started;
    return when;
  }

  // Firefox reports the playhead in steps. A single late reading can be
  // much farther off than the typical offset that triggered the correction.
  steadyDrift() {
    const readings = [...this.recentDrift].sort((a, b) => a - b);
    const mid = Math.floor(readings.length / 2);
    return readings.length % 2 ? readings[mid] : (readings[mid - 1] + readings[mid]) / 2;
  }

  // A small jump in either direction repeats or drops part of a word. Keep
  // the active voice running and bring it gradually back to the picture.
  correctDrift(now, expected, drift) {
    const correction = 1 + drift / CORRECTION_SECONDS;
    const end = now + CORRECTION_SECONDS;
    this.anchor.started ??= this.anchor.ctx;
    this.anchor.ctx = end;
    this.anchor.media = expected + drift + CORRECTION_SECONDS;
    this.anchor.correction = correction;
    this.anchor.recovering = false;
    for (const [k, source] of [...this.sources]) {
      if (chunkStart(k) > expected + SCHEDULE_LEAD) {
        // Its start time was set on the old clock. Leave playing chunks alone.
        this.unschedule(k);
        this.schedule(k);
      } else {
        source.playbackRate.setValueAtTime(correction, now);
        source.playbackRate.setValueAtTime(1, end);
      }
    }
    this.recentDrift = [];
    this.trace({ e: "adjust", rate: correction });
  }

  // Make time-stretched audio up to STRETCH_AHEAD past the context's clock.
  fillStretched() {
    try {
      for (const source of this.sources.values()) source.fill?.(this.graph.ctx.currentTime + STRETCH_AHEAD);
    } catch (error) {
      this.fail("error", `speed change failed: ${error.message}`);
    }
  }

  unschedule(k) {
    const source = this.sources.get(k);
    if (!source) return;
    try {
      source.stop();
    } catch {
      // already ended
    }
    source.disconnect();
    this.sources.delete(k);
  }

  // Whether chunk k has audio from `time` on (one made after a seek starts late).
  covers(k, time) {
    const chunk = this.chunks.get(k);
    return !!chunk && chunk.validFrom <= time + 0.05;
  }

  playable(k, time) {
    return this.covers(k, time) && !this.unchecked.has(k);
  }

  hold() {
    if (!this.intent.held) {
      this.holdStarted = performance.now();
      if (DEBUG) this.stats.holds++;
      this.trace({ e: "hold" });
    }
    this.intent.hold();
  }

  // Safari: the background page loads the page again, once per tab (background.js).
  leaveGuarded() {
    // A fresh page starts with the default. Never bring back music by reloading
    // a video the user turned removal on for.
    if (!this.settings.autoStart) return this.fail("guarded_manual");
    const request = { started: performance.now() };
    this.leavingGuarded = request;
    this.trace({ e: "guarded" });
    chrome.runtime.sendMessage({ type: "leave-enhanced-security" }).catch(() => false).then((reloading) => {
      if (this.leavingGuarded === request && !reloading && !this.stats.made) this.fail("guarded");
    });
  }

  cancelPictureWait() {
    if (this.pictureWait) clearInterval(this.pictureWait.timer);
    this.pictureWait = null;
  }

  // Safari can send playing before the restored picture moves. Starting
  // speech then puts it ahead, so the next drift correction repeats it.
  // Check promptly for the first frame, then rely on timeupdate on a stall.
  waitForPicture() {
    const video = this.video;
    const from = video.currentTime;
    const moving = () => video.currentTime >= from + RESUME_PROGRESS * video.playbackRate;
    const since = performance.now();
    const timer = setInterval(() => {
      if (performance.now() - since >= STALL_MS) clearInterval(timer);
      if (moving()) this.resync();
    }, 4);
    this.pictureWait = { moving, timer };
  }

  // On iPhone the restored video can stay at HAVE_METADATA, seeking
  // forever inside a full buffer. Once the user has started playback and
  // the voice is ready, retry the exact position once. Never skip ahead.
  checkRestoreSeek(ready) {
    const { video, restoreSeek: seek } = this;
    const time = video.currentTime;
    if (!video.seeking || time !== seek.target || video.ended || document.hidden ||
        video.src !== this.sourceUrl || sourceOf(video) !== this.sourceUrl || watchId(video) !== seek.id) {
      this.restoreSeek = null;
      return;
    }
    if (!ready || video.paused || video.readyState !== 1 ||
        !containsTime(video.buffered, time) || !containsTime(video.seekable, time)) {
      seek.since = null;
      return;
    }
    const now = performance.now();
    seek.since ??= now;
    if (now - seek.since < (seek.retried ? AUDIO_START_MS : RESTORE_RETRY_MS)) return;
    if (!seek.retried) {
      seek.retried = true;
      seek.since = now;
      try {
        video.currentTime = time;
        return;
      } catch {
        // A rejected seek needs the same user-controlled recovery.
      }
    }
    this.fail("audio", "the restored video did not finish seeking");
  }

  // Play can arrive while Safari still has the audio device suspended.
  // Don't offer a second Play button while the first request is pending.
  resumeForPlay() {
    if (!this.on || !this.settings.consented || this.failure || this.restoringChoice || this.restarting) return;
    const pending = resumeAudio();
    if (pending) this.waitForAudio(pending);
  }

  waitForAudio(pending) {
    this.restarting = true;
    pending.then(() => {
      this.restarting = false;
      this.tick();
    });
  }

  // Safari: the video waits while its frozen AudioContext starts again.
  restartAudio() {
    if (this.audioRestarts >= MAX_AUDIO_RESTARTS) {
      this.fail("audio", "the audio clock stopped");
      return;
    }
    this.audioRestarts++;
    this.ctxClock = null;
    this.hold();
    this.waitForAudio(restartSafariAudio({ fresh: this.audioRestarts > 1 }));
    this.update();
  }

  bufferedAhead() {
    const time = this.video.currentTime;
    let k = chunkIndex(time);
    if (!this.playable(k, time)) return 0;
    while (this.playable(k + 1, chunkStart(k + 1))) k++;
    return chunkStart(k + 1) - time;
  }

  tick() {
    if (this.disposed) return;
    // A playlist can request Play before its watch ID changes. Hold that
    // request until metadata, then discard it only for the restored video.
    const choice = this.restoringChoice;
    if (choice && this.intent.wantsPlay && !this.failure && (!this.video.src || choice.id === watchId(this.video))) {
      this.hold();
      if (!this.video.src || !this.sourceUrl) return; // Play arrived before loadstart
    }
    if (this.on && this.settings.consented && !this.failure && !chrome.runtime?.id) this.fail("updated");
    if (IN_SAFARI && this.on && this.settings.consented && this.graph &&
        this.video.dataset.musiclessNativeSilence !== "1") {
      setOriginalAudible(this.graph, false);
    }
    if (!this.on || !this.settings.consented || this.failure) {
      if ((!this.on || !this.settings.consented) && this.intent.held) this.intent.release();
      if (document.hidden) releaseSafariAudio(this.video); // iOS may suspend the page from here on
      this.update();
      return;
    }
    const video = this.video;
    // Work only while the video can be heard; a paused one is prepared ahead of play.
    const audible = !isMuted(video) && video.volume > 0;
    if (!this.streamId) {
      // No source at all (between videos): nothing can play, so nothing to hold.
      // A source whose audio is not (or no longer) captured is held meanwhile.
      if (!this.sourceUrl) {
        if (this.intent.held) this.intent.release();
      } else if (this.intent.wantsPlay && !video.ended && audible && (video.readyState >= 3 || this.intent.held)) {
        this.hold();
      }
      if (this.unknownSince && performance.now() - this.unknownSince > UNKNOWN_SOURCE_MS) this.fail(ADDED_LATE ? "missed" : "uncaptured");
      this.update();
      return;
    }

    if (!this.attached) {
      if (this.asleep && this.intent.held && !document.hidden) {
        this.asleep = false;
      } else if (!audible || video.ended || this.asleep) {
        if (this.intent.held && (!this.asleep || !audible || video.ended)) this.intent.release();
        if (document.hidden && this.asleep) releaseSafariAudio(video); // asleep before it was hidden
        this.update();
        return;
      }
      this.attach();
    } else if (video.paused || video.ended || !audible || (IN_SAFARI && document.hidden && this.graph.ctx.state !== "running")) {
      this.idleSince ??= performance.now();
      const hiddenBlocked = IN_SAFARI && document.hidden && this.graph.ctx.state !== "running";
      const limit = IN_SAFARI && document.hidden ? HIDDEN_SLEEP_MS : SLEEP_MS;
      if (performance.now() - this.idleSince > limit && (!this.intent.held || hiddenBlocked)) {
        this.detach();
        this.asleep = true;
        if (document.hidden) releaseSafariAudio(video); // iOS may suspend the page from here on
        this.update();
        return;
      }
    } else {
      this.idleSince = null;
    }

    if (DEBUG && ++this.ticks % 8 === 0) this.engine.post({ type: "stats", streamId: this.workerId });
    const time = video.currentTime;
    const k = chunkIndex(time);
    const last = Number.isFinite(video.duration) ? chunkIndex(Math.max(0, video.duration - 0.001)) : Infinity;

    // A chunk made after a seek may start late (from where that playhead was):
    // going back before that, or coming to it from an earlier chunk, needs a redo.
    const forget = [];
    for (const i of this.chunks.keys()) {
      if (i < k - BEHIND || i > k + AHEAD + 1 || (i >= k && !this.covers(i, i === k ? time : chunkStart(i)))) {
        this.chunks.delete(i);
        forget.push(i);
        this.unschedule(i); // not heard yet: it starts later than now
      }
    }
    // Ask for the current chunk first (from the playhead), then the ones ahead.
    const want = [];
    for (let i = k; i <= Math.min(k + AHEAD, last); i++) {
      const chunk = this.chunks.get(i);
      if (!chunk || chunk.short) want.push({ k: i, from: i === k ? Math.max(0, time - 0.25) : chunkStart(i) });
    }
    const playing = this.intent.wantsPlay && !video.ended;
    // Where the audio made so far ends. Near it, a video that is held there goes
    // on asking for the part that is there; held elsewhere, it waits first.
    const end = want.length ? this.chunks.get(want[0].k)?.cut ?? chunkStart(want[0].k) : Infinity;
    const short = IN_SAFARI && playing && ((time < end && time > end - SHORT_LEAD) ||
      (this.intent.held && performance.now() - this.holdStarted > SHORT_HOLD_MS));
    const key = want.map((w) => w.k).join();
    const asked = this.requested;
    if (!asked || forget.length || key !== asked.key || playing !== asked.playing || short !== asked.short || !Object.is(video.duration, asked.duration) ||
        Math.abs(time - asked.time) > 30) {
      this.requested = { key, playing, short, time, duration: video.duration };
      const have = [...this.chunks].filter(([, chunk]) => !chunk.short).map(([i, { cut, print }]) => ({ k: i, cut, print }));
      this.engine.post({ type: "want", streamId: this.workerId, chunks: want, forget, have, duration: video.duration, playing, short, position: time });
    }

    // Hold the video rather than play music while the audio it needs is missing,
    // or while the browser keeps the audio from playing (until a click).
    // A held video waits for a few seconds of audio, not to be held again at once.
    if (IN_SAFARI && this.graph.ctx.state === "closed") this.graph = routeElement(video);
    const ctx = this.graph.ctx;
    const running = ctx.state === "running" && !this.restarting;
    // A replacement can already have its voice buffered while the old audio
    // clock is frozen. Require movement after Play and after each restart.
    const clock = choice ? null : this.resumeClock;
    let clockMoved = false;
    if (clock) {
      if (!running || !playing || !audible) {
        clock.context = null;
      } else if (clock.context !== ctx) {
        clock.context = ctx;
        clock.time = ctx.currentTime;
        clock.since = performance.now();
        // A healthy device need not wait for the next 250 ms tick.
        setTimeout(() => { if (this.resumeClock === clock) this.tick(); }, 40);
      } else if (ctx.currentTime > clock.time) {
        clockMoved = true;
        this.audioRestarts = 0;
      } else if (performance.now() - clock.since >= TICK_MS) {
        clock.context = null;
        this.restartAudio();
        return;
      }
    }
    const blocked = !running || (playing && audible && !!clock && !clockMoved);
    // Still no sound after the user's click (an audio device that stays gone,
    // a browser that refuses): fail closed, so the panel offers a way out.
    if (!blocked) this.blockedClick = null;
    else if (this.blockedClick !== null && performance.now() - this.blockedClick > AUDIO_START_MS) {
      this.fail("audio", "the sound did not start after a click");
      return;
    }
    const lead = this.intent.held ? 3 : 0.5;
    const here = this.chunks.get(k);
    const needed = !blocked && this.playable(k, time) && !(here.short && time > here.cut - lead) &&
      (k >= last || time < chunkStart(k + 1) - lead || this.playable(k + 1, chunkStart(k + 1)));
    if (clockMoved && needed && !video.seeking) {
      this.resumeClock = null;
      this.waitForPicture();
    }
    // Chrome only fires ended if the seek to the end finishes while playing.
    // Release during the seek, before play() would rewind an ended video.
    if (choice?.stage === "loading" && playing) this.hold();
    else if (needed || !playing || !audible || (video.seeking && video.duration > 0 && time >= video.duration)) {
      if (this.intent.held) {
        this.intent.release();
        this.preparePlayback();
      }
    } else if (video.readyState >= 3 || this.intent.held || blocked) {
      // A video still buffering is left to the site until it could play.
      this.hold();
    }
    if (this.restoreSeek?.target !== undefined) {
      this.checkRestoreSeek(playing && audible && needed && clockMoved);
      if (this.failure) return;
    }
    if (blocked) this.holdStarted = performance.now(); // waiting for the user, not for Musicless
    // Safari opens a link from another app in Enhanced Security mode, where
    // Musicless is far too slow to make any audio (script-speed.js). A page
    // loaded again leaves that mode, so ask for that at once rather than wait
    // the whole time; when it will not come, offer it as Reload page.
    const waited = this.intent.held ? performance.now() - this.holdStarted : 0;
    if (IN_SAFARI && !this.stats.made && waited > GUARDED_MS && scriptsRunSlowly()) {
      if (this.leavingGuarded === null) this.leaveGuarded();
      else if (performance.now() - this.leavingGuarded.started > LEAVE_GUARDED_MS) this.fail("guarded");
      if (this.failure) return;
    }
    if (waited > HOLD_LIMIT_MS) {
      this.fail("slow");
      return;
    }

    // A video can stall without pausing (network, or the site's own buffering):
    // its clock stops, so our audio must stop too until it moves again. And
    // whatever events did or did not fire, a paused or empty video gets no audio.
    const now = performance.now();
    if (video.currentTime !== this.lastClock) this.noteClock();
    if (video.paused && (this.sources.size || this.buffering)) this.stopAll();
    const stalled = !video.paused && (video.readyState < 3 ||
      (now - this.lastClockChange > STALL_MS && !this.buffering?.cancel)); // waitForPlayback looks for a stall itself
    if (stalled) {
      if (this.sources.size) this.trace({ e: "stall" });
      this.stopAll({ buffering: true });
    } else if (!video.paused && !video.seeking) {
      if (!this.anchor || this.anchor.context !== this.graph.ctx) this.resync();
      else {
        // In iOS Safari, an AudioContext whose hardware unit was detached in a
        // background tab can report state === "running" while its clock stays
        // frozen. Track elapsed wall time independently of the scheduling anchor
        // so drift re-anchoring cannot hide a frozen clock, and cap retries.
        if (IN_SAFARI && this.sources.size && this.graph.ctx.state === "running") {
          const ctxTime = this.graph.ctx.currentTime;
          if (!this.ctxClock || this.ctxClock.context !== this.graph.ctx || this.ctxClock.time !== ctxTime) {
            if (this.ctxClock?.context === this.graph.ctx && ctxTime > this.ctxClock.time) this.audioRestarts = 0;
            this.ctxClock = { context: this.graph.ctx, time: ctxTime, at: now, media: video.currentTime };
          } else if (now - this.ctxClock.at >= FROZEN_CTX_MS && video.currentTime > this.ctxClock.media + 0.25) {
            this.restartAudio();
            return;
          }
        }
        // The drift first: the page holds video.currentTime still within a
        // task while the audio clock moves on, so time spent making audio
        // before reading both would look like drift.
        const ctxTime = this.graph.ctx.currentTime;
        const expected = mediaAt(this.anchor, ctxTime);
        // During a planned slowdown compare the picture with its projected
        // clock. The voice is intentionally ahead until the two meet.
        const target = this.anchor.recovering
          ? this.anchor.media + (ctxTime - this.anchor.ctx) * this.anchor.rate : expected;
        const drift = video.currentTime - target;
        if (DEBUG) {
          this.stats.drift.push(Math.round(drift * 1000));
          if (this.stats.drift.length > 80) this.stats.drift.shift();
        }
        this.driftStrikes = Math.abs(drift) > DRIFT_LIMIT ? (this.driftStrikes ?? 0) + 1 : 0;
        // A steady small offset (e.g. an anchor taken just before the audio
        // device restarted) is corrected too; single jitter spikes are not.
        this.recentDrift = [...(this.recentDrift ?? []), drift].slice(-DRIFT_SAMPLES);
        const consistent = this.recentDrift.every((d) => d > DRIFT_STEADY) ||
          this.recentDrift.every((d) => d < -DRIFT_STEADY);
        const canAdjust = now - (this.steadyAt ?? -Infinity) >= 20000;
        const steady = this.recentDrift.length === DRIFT_SAMPLES && consistent && canAdjust;
        // Two coarse Firefox readings can cross the limit together. Act on
        // the second one, but do not jump if the typical error is still small.
        const large = this.driftStrikes >= 2;
        const offset = (large || steady) && IN_FIREFOX && this.anchor.rate === 1 && consistent
          ? this.steadyDrift() : null;
        const small = offset !== null && Math.abs(offset) <= DRIFT_LIMIT &&
          (!large || this.recentDrift.slice(-2).every(d => Math.abs(d - offset) <= DRIFT_LIMIT));
        const adjusting = this.anchor.correction && ctxTime < this.anchor.ctx;
        const needsSync = steady || (large && !(small && adjusting));
        const age = ctxTime - this.anchor.transitionStart;
        const behind = -drift / this.anchor.rate;
        const recover = this.anchor.transitionStart !== undefined && age <= TRANSITION_SECONDS &&
          behind > 0 && behind <= RECOVERY_SECONDS * MAX_SLOWDOWN;
        if (needsSync && !(recover && age < SETTLE_SECONDS)) {
          this.driftStrikes = 0;
          if (steady || (small && canAdjust)) this.steadyAt = now;
          this.trace({ e: "drift", ms: Math.round(drift * 1000), steady });
          if (small && canAdjust) {
            this.correctDrift(ctxTime, expected, offset);
          } else if (recover && this.sources.size) {
            this.correctTransition(ctxTime, expected);
          } else if (IN_SAFARI && steady && this.anchor.rate === 1 && Math.abs(drift) <= DRIFT_LIMIT &&
                     ![...this.sources.values()].some(source => source.fill)) {
            this.correctDrift(ctxTime, expected, drift);
          } else {
            this.resync();
          }
        } else {
          for (let i = k; i <= k + 2; i++) this.schedule(i);
          this.fillStretched();
        }
      }
    }
    // A queued pause or waiting event can discard the first anchor before the picture moves.
    if (this.pendingSeek && needed && this.anchor && time > this.anchor.media) this.pendingSeek = false;
    this.update();
  }

  // ---- state for the button ---------------------------------------------------

  computeStatus() {
    if (!this.settings.consented) return "setup";
    if (this.failure) return "failed";
    // The replacement is silenced until metadata confirms its identity.
    // Show the saved choice throughout that check, including a manual Off.
    if (this.restoringChoice) return this.hiddenChoice.on ? "on" : "off";
    if (!this.on) return "off";
    const ctx = this.graph?.ctx;
    const { ended, volume } = this.video;
    const muted = isMuted(this.video);
    if (ctx && ctx.state !== "running" && !this.restarting && this.intent.wantsPlay && !ended && !muted && volume > 0) return "blocked";
    if (this.intent.held) return this.stats.made ? "buffering" : "starting";
    return "on";
  }

  update() {
    const status = this.computeStatus();
    if (status !== this.status) {
      this.status = status;
      this.trace({ e: "status", status });
    }
    this.onChange(this);
  }

  snapshot() {
    return {
      status: this.status,
      on: this.restoringChoice?.on ?? this.on,
      failure: this.failure,
      streamId: this.streamId,
      attached: this.attached,
      currentTime: this.video.currentTime,
      ahead: this.bufferedAhead(),
      chunks: [...this.chunks.keys()].sort((a, b) => a - b),
      holding: this.intent.held,
      wantsPlay: this.intent.wantsPlay,
      context: this.graph?.ctx.state ?? null,
      originalGain: originalGain(this.graph),
      outputGain: this.graph?.output.gain.value ?? null,
      model: this.engine.model,
      ...this.stats,
      timings: this.stats.timings.slice(-20),
      worker: this.workerStats ?? null,
      scheduled: [...this.sources.keys()],
      events: this.events.slice(-60),
      stretched: [...this.sources].filter(([, source]) => source.fill).map(([k, source]) => `${k}:${source.rate}`),
    };
  }
}
