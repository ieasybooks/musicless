// One AudioContext for every video on the page. Browsers create it suspended
// until the page may play sound (a user gesture, or the site's autoplay
// allowance); it is resumed on the next gesture or playback.

let context = null;
const graphs = new WeakMap(); // media element -> its routing

export const IN_FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");
export const IN_SAFARI = chrome.runtime.getURL("").startsWith("safari-web-extension:");

// Firefox stops a copy of Musicless that is removed or updated without a word
// to it, while what it set up in the page plays on (docs/how-it-works.md,
// Browser quirks). So in Firefox all of a routed video's sound passes a gain,
// its leash, that closes LEASH_SECONDS ahead unless the running copy renews
// it. Each copy leaves the leash on the video in the page's world, where the
// next copy finds it, routes the video too, and closes that leash at once,
// and where the page's capture script sees which videos Musicless routed.
const LEASH_SECONDS = 3;
const FADE_SECONDS = 0.05;
const LEASH_KEY = "musiclessLeash"; // capture.js reads it too

// On iOS Safari, "playback" keeps Web Audio playing even when the hardware
// silent switch is on or the video element is momentarily held.
function setAudioSession(type) {
  if (!IN_SAFARI || !("audioSession" in navigator) || navigator.audioSession.type === type) return;
  try {
    navigator.audioSession.type = type;
  } catch {
    // Ignore if the browser disallows changing the audio session type.
  }
}

// While the session type is "playback", WebKit neither interrupts Web Audio nor
// gives up the audio session when iOS suspends the page. iOS takes the session
// anyway, and a page that comes back believing it still has it never asks for
// it again: every AudioContext then says "running" while its clock stands
// still, or moves without a sound. So what is paused in the background, or
// plays its original sound there, lets go of both first, and resumeAudio()
// takes them back.
let released = false;
export function releaseSafariAudio(asleep) {
  if (!IN_SAFARI || released || !context || context.state !== "running") return;
  if (!needsSafariAudio(asleep)) letGo(context);
}

function needsSafariAudio(asleep) {
  for (const video of document.querySelectorAll("video")) {
    // Another video still plays through it, or waits to (playback-intent.js).
    if (graphs.get(video)?.silenced && (!video.paused || (video !== asleep && video.dataset.musiclessPlaybackHeld === "1"))) return true;
  }
  return false;
}

// A tap to reveal the controls can flush a few milliseconds of old audio
// from a suspended device. Once released, wait for actual playback demand.
function resumeOnGesture() {
  if (!released || needsSafariAudio()) resumeAudio();
}

function letGo(ctx) {
  released = true;
  setAudioSession("auto");
  return ctx.suspend().catch(() => {});
}

// The same for a context found frozen, with the videos it plays paused: WebKit
// gives up the audio session only once nothing plays. The context is kept the
// first time, as a new one may need a click to start.
const ANSWER_MS = 500; // a broken audio device may never answer
const answered = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ANSWER_MS))]);
export async function restartSafariAudio({ fresh = false } = {}) {
  if (!IN_SAFARI || !context) return;
  const ctx = context;
  await answered(letGo(ctx));
  if (ctx !== context) return;
  if (fresh) refreshSafariAudio();
  await resumeAudio();
}

function bindSafariOutput(graph, ctx) {
  const level = graph.output ? graph.output.gain.value : 1;
  graph.output?.disconnect();
  const output = ctx.createGain();
  output.gain.value = level;
  output.connect(ctx.destination);
  graph.ctx = ctx;
  graph.output = output;
}

export function audioContext() {
  if (!context) {
    setAudioSession("playback");
    context = new AudioContext({ latencyHint: "playback" });
    for (const type of ["pointerdown", "keydown", "touchend"]) {
      window.addEventListener(type, resumeOnGesture, { capture: true, passive: true });
    }
  }
  return context;
}

// On iOS Safari, switching away to another tab that plays audio can leave this
// tab's AudioContext interrupted or silently detached from CoreAudio even after
// resume(). Because Safari skips createMediaElementSource(), we can close the
// stale AudioContext and rebind every routed video's output gain to a fresh one.
export function refreshSafariAudio() {
  if (!IN_SAFARI || !context) return context;
  released = false;
  setAudioSession("playback");
  let next;
  try {
    next = new AudioContext({ latencyHint: "playback" });
  } catch {
    return context;
  }
  const previous = context;
  context = next;
  for (const video of document.querySelectorAll("video")) {
    const graph = graphs.get(video);
    if (graph) bindSafariOutput(graph, next);
  }
  previous.close().catch(() => {});
  next.resume().catch(() => {});
  return next;
}

// Logical user mute state: in Safari, native video.muted stays true while
// Musicless silences original audio, so safari-silence.js mirrors the user's
// mute state to dataset.musiclessUserMuted.
export function isMuted(video) {
  if (IN_SAFARI && video.dataset.musiclessUserMuted !== undefined) {
    return video.dataset.musiclessUserMuted === "1";
  }
  return video.muted;
}

export function setOriginalAudible(graph, audible) {
  if (!graph) return;
  if (graph.original) {
    graph.original.gain.value = audible ? 1 : 0;
    return;
  }
  // Safari native silence: the content script runs in the isolated world, so
  // setting video.muted drives the real native mute state directly (even on a
  // detached element) while safari-silence.js shadows video.muted for the page.
  const { video } = graph;
  if (!audible) {
    if (!graph.silenced) {
      video.dataset.musiclessUserMuted ??= video.muted ? "1" : "0";
      graph.silenced = true;
    }
    video.dataset.musiclessNativeSilence = "1";
    if (!video.muted) video.muted = true;
  } else if (graph.silenced) {
    const userMuted = video.dataset.musiclessUserMuted === "1";
    delete video.dataset.musiclessNativeSilence;
    delete video.dataset.musiclessUserMuted;
    video.muted = userMuted;
    graph.silenced = false;
  }
}

export function originalGain(graph) {
  if (!graph) return null;
  return graph.original ? graph.original.gain.value : (graph.silenced ? 0 : 1);
}

// Safari routing has no createMediaElementSource(), so a disposed video's
// route can be cleanly undone and released from the cache.
export function releaseRoute(video) {
  const graph = graphs.get(video);
  if (!graph) return;
  setOriginalAudible(graph, true);
  if (!IN_SAFARI) return;
  graph.output.disconnect();
  graphs.delete(video);
}

// Suspended (no gesture yet) or interrupted (another app took the audio device).
// Safari callers wait for a response only as long as the device normally needs.
export function resumeAudio() {
  if (!context) return;
  if (IN_SAFARI && context.state === "interrupted") {
    const previous = context;
    if (refreshSafariAudio() !== previous) return;
  }
  if (released || context.state === "suspended" || context.state === "interrupted") {
    released = false; // also while it is still being suspended: WebKit does one after the other
    setAudioSession("playback");
    const pending = context.resume().catch(() => {});
    return IN_SAFARI ? answered(pending) : pending;
  }
}

// Route a media element through Web Audio: its own track goes through
// `original` (muted to silence it) and separated audio plays through `output`.
// The page's volume and mute still apply to the element; `output` follows them.
//
// In Safari, WebKit's MediaSource / ManagedMediaSource pipeline ignores
// createMediaElementSource(), so we skip it and silence the element natively
// while safari-silence.js shadows `muted` in the page world.
export function routeElement(video) {
  let graph = graphs.get(video);
  if (graph) {
    if (IN_SAFARI && graph.ctx !== context) bindSafariOutput(graph, audioContext());
    return graph;
  }
  const ctx = audioContext();
  if (IN_SAFARI) {
    graph = { ctx, video, element: null, original: null, output: null, leash: null, silenced: false };
    bindSafariOutput(graph, ctx);
    graphs.set(video, graph);
    return graph;
  }
  const element = ctx.createMediaElementSource(video);
  const original = ctx.createGain();
  const output = ctx.createGain();
  const leash = IN_FIREFOX ? ctx.createGain() : null;
  leash?.connect(ctx.destination);
  const out = leash ?? ctx.destination;
  element.connect(original).connect(out);
  output.connect(out);
  graph = { ctx, element, original, output, leash };
  graphs.set(video, graph);
  if (IN_FIREFOX) {
    renewLeash(graph);
    leaveLeash(video, leash);
    // Timers run seldom in a background tab: playing must not wait for one.
    video.addEventListener("play", () => renewLeash(graph));
    // Once a playing video is routed, Firefox plays its own sound about
    // 130 ms ahead of its picture until the next seek, as heard after Restore
    // original sound. A seek to where it already is keeps the two together.
    if (!video.paused && !video.seeking && video.currentTime > 0) video.currentTime = video.currentTime;
  }
  return graph;
}

// Firefox: route a video an earlier copy of Musicless routed, so its sound
// carries on through this copy, and close that copy's leash. Its own sound
// plays until Musicless is turned on for it.
export function adopt(video) {
  const earlier = !graphs.has(video) && leashLeftOn(video);
  if (!earlier) return;
  try {
    routeElement(video);
  } catch {
    return; // Nothing else can carry its sound: the earlier copy's plays until its leash closes.
  }
  try {
    closeLeashIn(earlier, 0, earlier.gain.value);
  } catch {
    // It closes by itself within LEASH_SECONDS.
  }
}

// Firefox: renew the leash of each video this copy routed, whether or not
// Musicless is on for it.
export function renewLeashes() {
  for (const video of document.querySelectorAll("video")) {
    const graph = graphs.get(video);
    if (graph) renewLeash(graph);
  }
}

const renewLeash = (graph) => closeLeashIn(graph.leash, LEASH_SECONDS);

// The leash stays at `level` for `seconds` more, then fades out.
function closeLeashIn(leash, seconds, level = 1) {
  const { gain, context } = leash;
  const now = context.currentTime;
  gain.cancelScheduledValues(now);
  gain.setValueAtTime(level, now);
  gain.setValueAtTime(level, now + seconds);
  gain.linearRampToValueAtTime(0, now + seconds + FADE_SECONDS);
}

function leaveLeash(video, leash) {
  try {
    Object.defineProperty(video.wrappedJSObject, LEASH_KEY, { value: leash, configurable: true });
  } catch {
    // A later copy then leaves the video alone: it falls silent once this copy
    // stops, until Musicless is turned on for it.
  }
}

// The leash an earlier copy left on the video, or null. Read as the browser's
// own GainNode, so nothing the page put there runs.
function leashLeftOn(video) {
  if (!IN_FIREFOX) return null;
  try {
    const value = Object.getOwnPropertyDescriptor(video.wrappedJSObject, LEASH_KEY)?.value;
    const leash = value && XPCNativeWrapper(value);
    return leash instanceof GainNode ? leash : null;
  } catch {
    return null;
  }
}
