// Session's lifecycle against stand-ins for the video element, Web Audio, the
// capture bus and the engine, on a clock the test moves.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as grid from "../../extension/grid.js";
import { PlaybackIntent } from "../../extension/playback-intent.js";
import { StretchedPlayback as Stretched } from "../../extension/stretch.js";
import { flush, load, plain } from "./sandbox.mjs";

class Video extends EventTarget {
  constructor(props = {}) {
    super();
    Object.assign(this, {
      currentSrc: "blob:a", src: "blob:a", srcObject: null, currentTime: 8, duration: 200, paused: false, ended: false,
      seeking: false, readyState: 4, volume: 1, muted: false, playbackRate: 1, preservesPitch: true, dataset: {},
    }, props);
  }
  closest() { return null; }
  // Like a browser, the events come after the call returns.
  pause() {
    if (this.paused) return;
    this.paused = true;
    queueMicrotask(() => this.dispatchEvent(new Event("pause")));
  }
  play() {
    if (this.paused) {
      if (this.ended) this.currentTime = 0; // play() after the seek finishes starts the video over
      this.paused = false;
      queueMicrotask(() => this.dispatchEvent(new Event("play")));
    }
    return Promise.resolve();
  }
}

function sessionSandbox({ video: props, settings = {}, streams = { "blob:a": 1 }, StretchedPlayback = Stretched, safari = false, firefox = false, slowScripts = false, reloadsTab = true, document = { hidden: false, readyState: "loading" } } = {}) {
  let now = 1000;
  const intervals = new Set();
  const param = () => ({ value: 1, setTargetAtTime() {}, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
  const started = [];
  const makeContext = () => {
    const c = {
      currentTime: 0, state: "running", sampleRate: 48000,
      createBuffer: (channels, length, rate) => {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          duration: length / rate, length, sampleRate: rate, numberOfChannels: channels,
          copyToChannel(source, channel) { if (ArrayBuffer.isView(source)) data[channel].set(source.subarray(0, length)); },
          copyFromChannel(target, channel, from = 0) { target.set(data[channel].subarray(from, from + target.length)); },
        };
      },
      createGain: () => ({ gain: param(), context: c, connect() {}, disconnect() {} }),
      createConstantSource: () => ({ offset: param(), start() {}, stop() {}, connect() {}, disconnect() {} }),
      createBufferSource: () => {
        const source = {
          context: c,
          playbackRate: { value: 1, events: [], setValueAtTime(value, when) { this.events.push([value, when]); } },
          connect(dest) {
            if (dest?.context && dest.context !== c) throw new Error("InvalidAccessError: mismatched AudioContext");
          },
          disconnect() {},
          stop(when = 0) { this.stopped = when; },
          start: (when, offset) => started.push({ source, when, offset }),
        };
        return source;
      },
    };
    return c;
  };
  let ctx = makeContext();
  const graph = { ctx, original: { gain: param() }, output: { gain: param() }, element: {} };
  const reloads = [];
  const setOriginalAudible = (g, audible) => {
    if (!g) return;
    g.original.gain.value = audible ? 1 : 0;
    if (safari && g.video) {
      if (!audible) {
        if (g.video.dataset.musiclessUserMuted === undefined) g.video.dataset.musiclessUserMuted = g.video.muted ? "1" : "0";
        g.video.dataset.musiclessNativeSilence = "1";
        g.video.muted = true;
      } else {
        const userMuted = g.video.dataset.musiclessUserMuted === "1";
        delete g.video.dataset.musiclessNativeSilence;
        delete g.video.dataset.musiclessUserMuted;
        g.video.muted = userMuted;
      }
    }
  };
  const env = {
    ...grid, PlaybackIntent,
    IN_SAFARI: safari, IN_FIREFOX: firefox,
    isMuted: (v) => (safari && v.dataset.musiclessUserMuted !== undefined ? v.dataset.musiclessUserMuted === "1" : v.muted),
    setOriginalAudible,
    originalGain: (g) => g?.original.gain.value ?? null,
    releaseRoute: (v) => { if (graph.video === v) setOriginalAudible(graph, true); },
    refreshSafariAudio: () => {
      env.refreshed = (env.refreshed ?? 0) + 1;
      graph.ctx.state = "closed";
      ctx = makeContext();
      graph.ctx = ctx;
      return ctx;
    },
    releaseSafariAudio: () => { env.releases = (env.releases ?? 0) + 1; },
    restartSafariAudio: ({ fresh }) => {
      (env.restarts ??= []).push(fresh);
      if (fresh) env.refreshSafariAudio();
      return Promise.resolve();
    },
    settings: { autoStart: true, consented: true, ...settings },
    scriptsRunSlowly: () => {
      env.speedChecks = (env.speedChecks ?? 0) + 1;
      return slowScripts;
    },
    resumeAudio() {
      env.audioRequests = (env.audioRequests ?? 0) + 1;
      if (graph.ctx.state !== "running") return env.audioReady;
    },
    routeElement: (v) => {
      env.routed = (env.routed ?? 0) + 1;
      graph.video = v;
      if (safari && graph.ctx.state === "closed") graph.ctx = ctx;
      return graph;
    },
    performance: { now: () => now },
    chrome: {
      runtime: {
        id: "test", getManifest: () => ({}), getURL: (file) => file,
        // background.js: whether it loads the tab again
        sendMessage: async (message) => { (env.messages ??= []).push(message); return reloadsTab; },
      },
    },
    setInterval(fn) { intervals.add(fn); return fn; },
    clearInterval(fn) { intervals.delete(fn); },
    setTimeout: () => 0,
    location: {
      hostname: "www.youtube.com", pathname: "/watch", href: "https://www.youtube.com/watch?v=abc",
      reload: () => reloads.push("reload"), replace: (url) => reloads.push(String(url)),
    },
    URL,
    t: (key) => key, // i18n.js: failure messages by key
    StretchedPlayback,
    window: new EventTarget(),
    document,
  };
  const page = new EventTarget();
  for (const method of ["addEventListener", "removeEventListener", "dispatchEvent"]) document[method] = page[method].bind(page);
  const { settings: preferences, ...globals } = env;
  Object.assign(globals, load("failures.js", { t: env.t }), load("navigation.js", env));
  const { Session } = load("session.js", globals);
  const capture = {
    urls: new Map(Object.entries(streams)),
    subscribed: new Map(),
    watch() {},
    unwatch() {},
    streamFor(url) { return this.urls.get(url) ?? null; },
    subscribe(streamId, session) { this.subscribed.set(streamId, session); },
    unsubscribe(streamId) { this.subscribed.delete(streamId); },
  };
  const engine = {
    sessions: new Map(),
    posts: [],
    model: null,
    ids: 0,
    attach(session) { this.sessions.set(++this.ids, session); return this.ids; },
    detach(streamId) { this.sessions.delete(streamId); },
    post(message) { this.posts.push(message); },
    wants() { return this.posts.filter((message) => message.type === "want"); },
    // A message from the worker, routed like the engine does.
    deliver(message) { this.sessions.get(message.streamId)?.onEngine(message); },
  };
  const video = new Video(props);
  const session = new Session(video, { capture, engine, settings: preferences });
  return {
    session, video, capture, engine, ctx, graph, env, started, reloads,
    polling() { return [...intervals].some((fn) => fn !== session.timer); },
    advance(ms) { now += ms; },
    poll() { for (const fn of [...intervals]) if (fn !== session.timer) fn(); },
    // Two more checks on time, which bring the audio clock up to date.
    pollOnTime() {
      for (let i = 0; i < 2; i++) {
        now += 8;
        ctx.currentTime += 0.008;
        this.poll();
      }
    },
  };
}

// A separated chunk as the worker sends it.
function chunk(k, validFrom = grid.chunkStart(k)) {
  const samples = { length: grid.WINDOW_SAMPLES }; // only its length is read here
  return { type: "chunk", k, validFrom, cut: Infinity, print: 100 + k, left: samples, right: samples, timing: {} };
}

test("a jump four chunks ahead and back can use the audio already prepared", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 15 } });
  const fill = () => {
    for (const { k } of engine.wants().at(-1).chunks) engine.deliver({ ...chunk(k), streamId: session.workerId });
  };
  const jump = (time) => {
    video.currentTime = time;
    video.dispatchEvent(new Event("seeking"));
    video.dispatchEvent(new Event("seeked"));
    session.tick();
    assert.equal(session.intent.held, false, `no new wait at ${time} s`);
  };
  fill();
  jump(68);
  fill();
  assert.ok(session.chunks.size <= 10);
  jump(16);
});

test("after an uncached seek the picture waits for speech as soon as playback resumes", async () => {
  const { session, video, engine } = sessionSandbox();
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  await flush();
  Object.assign(video, { seeking: true, readyState: 1, currentTime: 150 });
  video.dispatchEvent(new Event("seeking"));
  video.dispatchEvent(new Event("waiting"));
  assert.equal(video.paused, false, "the site can buffer the seek");
  Object.assign(video, { seeking: false, readyState: 4 });
  video.dispatchEvent(new Event("seeked"));
  video.dispatchEvent(new Event("playing"));
  assert.equal(video.paused, true, "held before the next timer tick");
  assert.equal(session.intent.wantsPlay, true);
  engine.deliver({ ...chunk(grid.chunkIndex(150)), streamId: session.workerId });
  await flush();
  assert.equal(video.paused, false);
});

test("a closed stream for the source still playing holds the video, then fails closed", () => {
  const { session, capture, advance } = sessionSandbox();
  assert.equal(session.attached, true);
  capture.urls.delete("blob:a");
  session.onCaptureClosed(1);
  assert.equal(session.streamId, null);
  assert.equal(session.intent.held, true, "held rather than playing on in silence");
  assert.equal(session.status, "starting");
  advance(2500);
  session.tick();
  assert.equal(session.failure?.reason, "uncaptured");
  assert.equal(session.intent.held, true);
});

test("a seek to the end releases the hold while the browser can still finish playback", () => {
  const { session, video } = sessionSandbox();
  assert.equal(session.intent.held, true);
  Object.assign(video, { currentTime: video.duration, seeking: true });
  video.dispatchEvent(new Event("seeking"));
  assert.equal(session.intent.held, false);
  assert.equal(video.paused, false);
  assert.equal(video.currentTime, video.duration);
});

test("a seek that has already ended the held video never starts it over", () => {
  const { session, video } = sessionSandbox();
  assert.equal(session.intent.held, true);
  Object.assign(video, { currentTime: video.duration, ended: true });
  session.tick();
  assert.equal(session.intent.held, false);
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, video.duration);
  assert.equal(session.intent.wantsPlay, false);
});

test("a held video the page takes out does not play on", () => {
  const { session, video } = sessionSandbox();
  assert.equal(session.intent.held, true);
  session.dispose(); // main.js, once the video is not in the page
  assert.equal(video.paused, true);
});

test("the picture plays across a silent last chunk without scheduling sound for it", () => {
  const start = grid.chunkStart(1);
  const { session, video, engine } = sessionSandbox({ video: { currentTime: start - 0.3, duration: start + 0.1 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId, cut: start - 0.1 });
  assert.equal(video.paused, true);
  engine.deliver({ type: "chunk", streamId: session.workerId, k: 1, validFrom: start, cut: start - 0.1, silent: true });
  assert.equal(video.paused, false);
  assert.equal(session.stats.made, 1, "silence is not counted as a model run");
  assert.deepEqual([...session.sources.keys()], [0]);
  video.currentTime = start + 0.05;
  session.tick();
  assert.equal(session.intent.held, false);
  session.onEngineLost();
  assert.equal(session.chunks.has(1), false, "the next worker checks for new audio");
});

test("a stream that reopens under the same URL is attached again", () => {
  const { session, capture, advance } = sessionSandbox();
  capture.urls.delete("blob:a");
  session.onCaptureClosed(1);
  capture.urls.set("blob:a", 7);
  session.checkSource(); // the bus tells every session about a new stream
  assert.equal(session.streamId, 7);
  assert.equal(session.attached, true);
  advance(2500);
  session.tick();
  assert.equal(session.failure, null);
});

test("a stream that closed and reopened under the same URL while the session slept is found again", async () => {
  const { session, video, capture, engine, advance } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  video.pause(); // the user pauses
  await flush();
  session.tick();
  advance(2 * 60 * 1000 + 1000);
  session.tick();
  assert.equal(session.attached, false, "asleep");
  capture.urls.set("blob:a", 7); // stream 1 closed unseen; the player opened 7 under the same URL
  session.checkSource(); // the bus announces it
  video.play();
  await flush();
  assert.equal(session.attached, true);
  session.onCaptureClosed(1); // what capture.js answers to subscribing to the closed stream
  assert.equal(session.streamId, 7);
  assert.equal(session.attached, true);
  assert.equal(capture.subscribed.has(7), true);
  advance(2500);
  session.tick();
  assert.equal(session.failure, null, "not uncaptured");
});

test("a closed stream that is not the session's changes nothing", () => {
  const { session } = sessionSandbox();
  const { workerId } = session;
  session.onCaptureClosed(99);
  assert.equal(session.streamId, 1);
  assert.equal(session.workerId, workerId, "not started again");
  assert.equal(session.attached, true);
});

test("a seek inside the chunk still being made asks for it from the new position", () => {
  const { session, video, engine } = sessionSandbox(); // playing at 8 s, chunk 0 not made yet
  assert.equal(engine.wants().at(-1).chunks[0].from, 7.75);
  video.currentTime = 10;
  video.dispatchEvent(new Event("seeking"));
  session.tick();
  const want = engine.wants().at(-1);
  assert.equal(want.chunks[0].k, 0);
  assert.equal(want.chunks[0].from, 9.75);
});

test("a new source gets a fresh hold deadline", () => {
  const { session, video, capture, advance } = sessionSandbox();
  assert.equal(session.intent.held, true, "held for the first chunk");
  advance(29500);
  session.tick();
  capture.urls.set("blob:b", 3);
  video.currentSrc = video.src = "blob:b";
  session.checkSource();
  advance(1000);
  session.tick();
  assert.equal(session.failure, null, "B is not failed for A's wait");
  advance(30000);
  session.tick();
  assert.equal(session.failure?.reason, "slow");
});

test("Safari: a first chunk that is not there after 4 s in Enhanced Security mode has the tab loaded again", async () => {
  const { session, env, reloads, advance } = sessionSandbox({ safari: true, slowScripts: true, video: { currentTime: 75.6 } });
  assert.equal(session.intent.held, true, "held for the first chunk");
  advance(3500);
  session.tick();
  assert.equal(env.speedChecks ?? 0, 0, "scripts are timed only when the wait is long enough to matter");
  advance(1000);
  session.tick();
  session.tick();
  await flush();
  assert.deepEqual(plain(env.messages), [{ type: "leave-enhanced-security" }], "asked once");
  assert.equal(session.failure, null, "the page waits for its reload");
  assert.equal(reloads.length, 0, "the background page loads it, not the page itself");

  // A reload that never comes: the panel offers it.
  advance(5500);
  session.tick();
  assert.equal(session.failure?.reason, "guarded");
  assert.equal(session.failure.action, "reload");
  assert.equal(env.messages.length, 1);
  session.retry();
  assert.deepEqual(plain(env.messages[1]), { type: "leave-enhanced-security", asked: true }, "Reload page asks for it again");
  assert.equal(reloads.length, 0, "an embedded player's own reload would not leave that mode");
});

test("a refused Safari reload belongs to the source that requested it", async () => {
  const { session, video, env } = sessionSandbox({ safari: true, streams: { "blob:a": 1, "blob:b": 2 }, reloadsTab: false });
  session.leaveGuarded();
  env.settings.autoStart = false;
  video.currentSrc = video.src = "blob:b";
  session.checkSource();
  session.turnOn();
  await flush();
  assert.equal(session.failure, null);
});

test("Safari never automatically reloads a video that would return with its original sound", async () => {
  const w = sessionSandbox({ safari: true, settings: { autoStart: false }, slowScripts: true });
  const { session, video, env } = w;
  session.toggle();
  w.advance(4500);
  session.tick();
  await flush();
  assert.equal(env.messages, undefined);
  assert.equal(session.failure?.message, "failure_guarded_manual");
  assert.equal(session.failure.action, "reload");
  await video.play();
  await flush();
  assert.equal(video.paused, true);
  assert.equal(video.muted, true);
  assert.equal(env.settings.autoStart, false);
  session.retry();
  assert.deepEqual(plain(env.messages), [{ type: "leave-enhanced-security", asked: true }]);
});

test("Safari: in Enhanced Security mode, a tab the background page will not load again fails at once, with Reload page", async () => {
  const { session, env, advance } = sessionSandbox({ safari: true, slowScripts: true, reloadsTab: false });
  advance(4500);
  session.tick();
  await flush();
  assert.equal(env.messages.length, 1);
  assert.equal(session.failure?.reason, "guarded");
  assert.equal(session.failure.action, "reload");
});

test("Safari: a slow first chunk with scripts at full speed waits the whole time, then fails as slow", () => {
  const { session, advance } = sessionSandbox({ safari: true });
  advance(5000);
  session.tick();
  assert.equal(session.failure, null, "an ordinary device that is slow to start is given time");
  advance(26000);
  session.tick();
  assert.equal(session.failure?.reason, "slow");
});

test("Enhanced Security is only looked for in Safari, and only before the first chunk", () => {
  const chrome = sessionSandbox({ slowScripts: true });
  chrome.advance(5000);
  chrome.session.tick();
  assert.equal(chrome.session.failure, null);
  assert.equal(chrome.env.speedChecks ?? 0, 0);

  const { session, video, engine, env, advance } = sessionSandbox({ safari: true, slowScripts: true, video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  video.currentTime = 40; // a seek to audio that is not made yet
  session.tick();
  assert.equal(session.intent.held, true);
  advance(5000);
  session.tick();
  assert.notEqual(session.failure?.reason, "guarded", "audio was made here, so this page is fast enough");
  assert.equal(env.speedChecks ?? 0, 0);
  assert.equal(env.messages, undefined, "no reload asked for");
});

test("a changed duration is passed on to the worker", () => {
  const { session, video, engine } = sessionSandbox({ video: { duration: Infinity } });
  const before = engine.wants().length;
  session.tick();
  assert.equal(engine.wants().length, before, "nothing new to ask");
  video.duration = 500;
  session.tick();
  assert.equal(engine.wants().at(-1).duration, 500);
});

test("a lost engine is joined again once, then the session fails closed", () => {
  const { session, engine, capture } = sessionSandbox();
  assert.equal(session.attached, true);
  engine.sessions.clear();
  session.onEngineLost();
  assert.equal(session.attached, true, "attached to a new engine");
  assert.equal(engine.sessions.get(session.workerId), session);
  assert.equal(capture.subscribed.get(1), session, "subscribed again, so the new worker gets the audio");
  assert.equal(session.failure, null);
  engine.sessions.clear();
  session.onEngineLost();
  assert.equal(session.failure?.reason, "engine");
  assert.equal(session.intent.held, true);
});

test("after Retry, a late error or chunk for the earlier attachment does not reach the session", () => {
  const { session, engine, advance } = sessionSandbox();
  const first = session.workerId;
  advance(31000);
  session.tick();
  assert.equal(session.failure?.reason, "slow");
  session.retry();
  assert.equal(session.failure, null);
  assert.notEqual(session.workerId, first, "the same captured stream gets a new worker id");
  engine.deliver({ type: "error", streamId: first, message: "Separation failed: the earlier job" });
  engine.deliver({ ...chunk(0), streamId: first });
  assert.equal(session.failure, null);
  assert.equal(session.chunks.size, 0);
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  assert.equal(session.chunks.size, 1);
});

// Firefox can fire playing with the picture and the element's own sound
// still frozen. Drive both independently of the Web Audio clock.
function afterStall({ firefox = true, event = true } = {}) {
  const sandbox = sessionSandbox({ firefox });
  const { session, ctx, graph, video, engine, started, advance } = sandbox;
  const meters = new Set();
  let signal = 0;
  ctx.createAnalyser = () => ({ fftSize: 32, getFloatTimeDomainData(samples) { samples[0] = signal; } });
  graph.element.connect = (node) => meters.add(node);
  graph.element.disconnect = (node) => assert.ok(meters.delete(node));
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  if (firefox) {
    assert.equal(started.length, 0, "the hold has only just released");
    signal = 0.1;
    sandbox.poll();
    signal = 0;
  }
  assert.equal(started.length, 1, "one voice when playback starts");
  started.length = 0;
  video.readyState = event ? 2 : 1;
  if (event) video.dispatchEvent(new Event("waiting"));
  advance(2600);
  ctx.currentTime += 2.6;
  session.tick();
  video.readyState = 3;
  video.dispatchEvent(new Event("playing"));
  return { ...sandbox, meters, sound() { signal = 0.1; } };
}

for (const prepared of [true, false]) {
  test(`Firefox waits for actual playback ${prepared ? "after preloading" : "when a hold releases"}`, async () => {
    const sandbox = sessionSandbox({ firefox: true, video: { paused: true, currentTime: 0 } });
    const { session, video, started, ctx, graph, engine, poll, advance } = sandbox;
    let meters = 0;
    let sound = 0;
    ctx.createAnalyser = () => ({ getFloatTimeDomainData(samples) { samples[0] = sound; } });
    graph.element.connect = () => meters++;
    graph.element.disconnect = () => meters--;
    const deliver = () => engine.deliver({ ...chunk(0), streamId: session.workerId });
    if (prepared) deliver();
    await video.play();
    if (!prepared) {
      assert.ok(session.intent.held);
      deliver();
      await flush(); // the queued pause from the hold arrives after release
    }
    assert.equal(video.paused, false);
    video.dispatchEvent(new Event("playing"));
    advance(64);
    ctx.currentTime = 0.064;
    session.tick();
    poll();
    sandbox.pollOnTime();
    assert.equal(started.length, 0);
    assert.equal(meters, 1);
    sound = 0.1;
    poll();
    assert.equal(meters, 0);
    assert.equal(started.length, 1);
    assert.equal(started[0].when, ctx.currentTime + 0.01);
    assert.equal(started[0].offset, 0, "the first audio sample is included");
    assert.equal(graph.original.gain.value, 0);
    video.currentTime = 0.043;
    video.dispatchEvent(new Event("timeupdate"));
    assert.equal(started.length, 1);
  });
}

test("Firefox also waits after seeking into ready audio without a hold", () => {
  const sandbox = afterStall();
  const { session, video, started, ctx, meters, sound, poll, advance } = sandbox;
  sound();
  poll();
  assert.equal(started.length, 1);
  video.seeking = true;
  video.currentTime = 4;
  video.dispatchEvent(new Event("seeking"));
  video.seeking = false;
  video.dispatchEvent(new Event("seeked"));
  video.dispatchEvent(new Event("playing"));
  assert.equal(session.intent.held, false);
  assert.equal(started.length, 1, "the playhead is still stopped");
  assert.equal(meters.size, 1, "seeked and playing share a single check");
  advance(64);
  ctx.currentTime += 0.064;
  poll();
  sandbox.pollOnTime();
  assert.equal(started.length, 2);
  assert.ok(Math.abs(started[1].offset - 4) < 1e-8);
  assert.equal(meters.size, 0);
});

test("Firefox waits for sound after buffering even across ticks, preserving the start of the voice", () => {
  const sandbox = afterStall();
  const { session, video, started, ctx, advance, meters, sound, poll } = sandbox;
  advance(110);
  ctx.currentTime += 0.11;
  session.tick();
  video.dispatchEvent(new Event("playing"));
  poll();
  sandbox.pollOnTime();
  assert.equal(started.length, 0, "no voice ahead of the frozen video");
  assert.equal(meters.size, 1);
  sound();
  poll();
  assert.equal(started.length, 1);
  assert.ok(Math.abs(started[0].offset - video.currentTime) < 1e-8);
  assert.equal(started[0].when, ctx.currentTime + 0.01);
  assert.equal(meters.size, 0);
  video.currentTime += 0.043;
  video.dispatchEvent(new Event("timeupdate"));
  assert.equal(started.length, 1, "no second start on the first video frame");
});

test("Firefox fades at the frozen playhead without extending the stop window", () => {
  const { session, video, ctx, poll, sound, started, meters } = afterStall();
  sound();
  poll();
  ctx.currentTime += 1;
  video.currentTime += 1.032; // the picture stopped 32 ms ahead of the voice
  const fades = [];
  session.bus.gain.linearRampToValueAtTime = (gain, when) => fades.push([gain, when]);
  video.readyState = 2;
  video.dispatchEvent(new Event("waiting"));
  assert.equal(fades.length, 1);
  assert.equal(fades[0][0], 0);
  assert.ok(Math.abs(fades[0][1] - ctx.currentTime - 0.032) < 1e-6);
  assert.ok(started[0].source.stopped <= ctx.currentTime + 0.032);
  ctx.currentTime += 3;
  video.readyState = 3;
  video.dispatchEvent(new Event("playing"));
  poll();
  assert.equal(meters.size, 0);
  assert.equal(started.length, 2);
  assert.ok(Math.abs(started[1].offset - video.currentTime) < 1e-8);
});

// Give the ramp the same late start observed in Firefox. Its first sample
// has already counted down by the time the first buffer enters the graph.
function firefoxStart(delay, { clipped = false } = {}) {
  const run = afterStall();
  const { ctx, started, sound, poll } = run;
  const createMarker = ctx.createConstantSource;
  const marker = createMarker();
  ctx.createConstantSource = () => marker;
  marker.start = when => { marker.when = when; };
  marker.stop = when => { marker.until = when; };
  const meter = ctx.createAnalyser();
  const createAnalyser = ctx.createAnalyser;
  ctx.createAnalyser = () => meter;
  marker.connect = dest => assert.equal(dest, meter);
  marker.disconnect = () => { marker.disconnected = true; };
  meter.getFloatTimeDomainData = samples => {
    samples[clipped ? 0 : 128] = marker.until - marker.when - delay;
  };
  sound();
  poll();
  ctx.createAnalyser = createAnalyser;
  ctx.createConstantSource = createMarker;
  assert.equal(marker.when, started[0].when);
  assert.ok(Math.abs(marker.until - marker.when - 0.045) < 1e-8);
  return { ...run, marker };
}

test("Firefox includes a late start in the fade at the first stall only", () => {
  for (const step of ["first chunk", "later chunk", "incomplete measurement"]) {
    const { session, video, ctx, marker } = firefoxStart(0.011333, { clipped: step === "incomplete measurement" });
    marker.onended();
    assert.ok(marker.disconnected);
    const elapsed = step === "later chunk" ? 5 : 1;
    ctx.currentTime += elapsed;
    video.currentTime += elapsed + 0.010667;
    let end;
    session.bus.gain.linearRampToValueAtTime = (_, when) => { end = when; };
    video.readyState = 2;
    video.dispatchEvent(new Event("waiting"));
    const expected = step === "first chunk" ? 0.032 : 0.020667;
    assert.ok(Math.abs(end - ctx.currentTime - expected) < 1e-7, step);
  }
});

test("only a measured late start can extend a Firefox buffering fade, within the sync limit", () => {
  for (const delay of [0.011333, 0.022]) {
    const { session, video, ctx, marker, started, poll } = firefoxStart(delay);
    marker.onended();
    ctx.currentTime += 1;
    video.currentTime += 1.021333;
    let end;
    session.bus.gain.linearRampToValueAtTime = (_, when) => { end = when; };
    video.readyState = 2;
    video.dispatchEvent(new Event("waiting"));
    assert.ok(Math.abs(end - ctx.currentTime - Math.min(0.031333 + delay, 0.045)) < 1e-7);
    assert.equal(started[0].source.stopped, end);
    ctx.currentTime += 3;
    session.tick();
    video.readyState = 3;
    video.dispatchEvent(new Event("playing"));
    poll();
    assert.equal(started.length, 2);
    assert.ok(Math.abs(started[1].offset - video.currentTime) < 1e-7);
    assert.equal(started[1].when, ctx.currentTime + 0.01);
  }
});

// A Firefox seek starts the voice 10 ms in the future. Take one clock
// reading during playback, then freeze the video at a known offset.
function firefoxBuffer(behind, delay, clipped = false) {
  const run = firefoxStart(delay, { clipped });
  const { session, video, ctx, marker } = run;
  marker.onended();
  ctx.currentTime += 0.25;
  video.currentTime += 0.26;
  session.tick();
  ctx.currentTime += 0.75;
  video.currentTime = session.anchor.media + (ctx.currentTime - session.anchor.ctx) + behind;
  video.readyState = 2;
  video.dispatchEvent(new Event("waiting"));
  return run;
}

test("Firefox can finish 42 ms of speech with a verified on-time start", () => {
  for (const clipped of [true, false]) {
    const { started, ctx } = firefoxBuffer(0.042, 0, clipped);
    const stop = started[0].source.stopped - ctx.currentTime;
    assert.ok(Math.abs(stop - (clipped ? 0.032 : 0.042)) < 1e-7);
  }
});

test("Firefox splits a measured 64 ms gap across a buffering stop without skipping speech", () => {
  const { session, ctx, video, started, poll } = firefoxBuffer(0.052667, 0.011333);
  assert.ok(Math.abs(started[0].source.stopped - ctx.currentTime - 0.045) < 1e-7);
  video.dispatchEvent(new Event("waiting"));
  ctx.currentTime += 3;
  session.tick();
  video.readyState = 3;
  video.dispatchEvent(new Event("playing"));
  poll();
  assert.equal(started.length, 2);
  assert.equal(started[1].when, ctx.currentTime);
  assert.ok(Math.abs(started[1].offset - (video.currentTime - 0.019)) < 1e-7);
  assert.equal(session.buffering, null);
});

test("Firefox bounds the buffering remainder and drops it after a pause, seek or later frame", () => {
  for (const action of ["pause", "seek", "speed", "later frame", "one frame", "too far", "clipped"]) {
    const { session, ctx, video, started, poll } = firefoxBuffer(action === "too far" ? 0.1 : 0.063, 0.022, action === "clipped");
    assert.ok(started[0].source.stopped <= ctx.currentTime + 0.045);
    if (action === "pause" || action === "seek") {
      video.paused = action === "pause";
      video.seeking = action === "seek";
      video.dispatchEvent(new Event(video.paused ? "pause" : "seeking"));
      assert.equal(session.buffering, null);
      continue;
    }
    if (action === "later frame") video.currentTime += 0.02;
    if (action === "one frame") video.currentTime += 0.01;
    if (action === "speed") {
      video.playbackRate = 1.5;
      video.preservesPitch = false;
    }
    ctx.currentTime += 3;
    video.readyState = 3;
    video.dispatchEvent(new Event("playing"));
    poll();
    const lag = video.currentTime - session.anchor.media;
    assert.ok(Math.abs(lag - (action === "one frame" ? 0.035 : 0)) < 1e-7, action);
    assert.equal(started.length, 2);
  }
});

test("a stale Firefox measurement cannot move the next voice", () => {
  const { session, video, marker, poll } = firefoxStart(0.011333);
  video.seeking = true;
  video.dispatchEvent(new Event("seeking"));
  video.currentTime = 4;
  video.seeking = false;
  video.dispatchEvent(new Event("seeked"));
  poll();
  marker.onended();
  assert.ok(marker.disconnected);
  assert.equal(session.anchor.startDelay, undefined);
});

for (const firefox of [false, true]) {
  test(`${firefox ? "Firefox" : "Chrome"} cancels an upcoming voice before it can sound`, () => {
    const { video, ctx, started, sound, poll } = afterStall({ firefox });
    sound();
    poll();
    assert.ok(started[0].when > ctx.currentTime);
    video.pause();
    video.dispatchEvent(new Event("pause"));
    assert.equal(started[0].source.stopped, ctx.currentTime);
  });

  test(`${firefox ? "Firefox" : "Chrome"} stops a voice that is still fading in`, () => {
    const { session, ctx, video, sound, poll } = afterStall({ firefox });
    sound();
    poll();
    const events = [];
    const gain = session.bus.gain;
    gain.cancelScheduledValues = time => events.push(["cancel", time]);
    gain.linearRampToValueAtTime = (level, time) => events.push(["ramp", Math.round(level * 100), time]);
    gain.setTargetAtTime = (target, time) => events.push(["fade", target, time]);
    ctx.currentTime += 0.015;
    video.seeking = true;
    video.dispatchEvent(new Event("seeking"));
    assert.deepEqual(events, [["cancel", ctx.currentTime], ["ramp", 50, ctx.currentTime], ["fade", 0, ctx.currentTime]]);
  });
}

test("rewinding into missing audio moves the fade ahead of the already scheduled next chunk", async () => {
  const { video, session, engine, ctx, started } = sessionSandbox({ video: { currentTime: 15 } });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  await flush();
  Object.assign(video, { seeking: true, readyState: 1, currentTime: 5 });
  video.dispatchEvent(new Event("seeking"));
  Object.assign(video, { seeking: false, readyState: 4 });
  video.dispatchEvent(new Event("seeked"));
  const next = started.at(-1).when;
  assert.ok(next > ctx.currentTime + 6);
  const events = [];
  const gain = session.bus.gain;
  assert.equal(gain.value, 0, "the next chunk must start silent even between sample frames");
  gain.cancelScheduledValues = time => events.push(["cancel", time]);
  gain.setValueAtTime = (level, time) => events.push(["set", level, time]);
  ctx.currentTime += 0.05;
  video.currentTime += 0.05;
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  const { source, when } = started.at(-1);
  assert.ok(when < next);
  assert.deepEqual(events, [["cancel", when], ["set", 0, when]]);
  ctx.currentTime++;
  video.pause();
  await flush();
  assert.ok(source.stopped > ctx.currentTime, "active speech fades out on pause");
});

test("Chrome ignores a single clock spike after a seek even if one came before it", () => {
  const { session, ctx, video, advance, engine } = sessionSandbox({ video: { currentTime: 2 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  const tick = (time) => {
    advance(250);
    ctx.currentTime += 0.25;
    video.currentTime = time;
    session.tick();
  };
  tick(2.32); // 70 ms ahead
  video.seeking = true;
  video.currentTime = 6;
  video.dispatchEvent(new Event("seeking"));
  video.seeking = false;
  video.dispatchEvent(new Event("seeked"));
  const voice = session.sources.get(0);
  assert.ok(voice);
  tick(6.32);
  assert.equal(session.sources.get(0), voice, "the first spike after seeking is not persistent drift");
  tick(6.57);
  assert.notEqual(session.sources.get(0), voice, "two fresh readings still correct the drift");
});

test("Firefox never holds a fade open for a pause, a seek or a large clock error", () => {
  for (const action of ["pause", "seek", "large drift", "before start"]) {
    const { session, video, ctx, poll, sound, started } = afterStall();
    sound();
    poll();
    const elapsed = action === "before start" ? 0.005 : 1;
    ctx.currentTime += elapsed;
    video.currentTime += elapsed + (action === "large drift" ? 0.1 : 0.021);
    let fadeAt;
    session.bus.gain.setTargetAtTime = (_, when) => { fadeAt = when; };
    video.paused = action === "pause";
    video.seeking = action === "seek";
    video.dispatchEvent(new Event(video.paused ? "pause" : video.seeking ? "seeking" : "waiting"));
    if (action === "before start") assert.equal(started[0].source.stopped, ctx.currentTime);
    else assert.equal(fadeAt, ctx.currentTime, action);
    assert.ok(started[0].source.stopped <= ctx.currentTime + 0.032);
  }
});

test("Firefox keeps the first samples when the clock moves by a single audio block", () => {
  const { ctx, video, started, poll } = afterStall();
  const frozen = video.currentTime;
  video.currentTime += 512 / 48000;
  poll();
  assert.equal(started.length, 1);
  assert.equal(started[0].when, ctx.currentTime + 0.01);
  assert.ok(Math.abs(started[0].offset - frozen) < 1e-8);
});

test("a silent Firefox video resumes on clock movement even when timers are throttled", () => {
  const { video, started, meters } = afterStall();
  video.dispatchEvent(new Event("timeupdate"));
  assert.equal(started.length, 0);
  video.currentTime += 0.043;
  video.dispatchEvent(new Event("timeupdate"));
  assert.equal(started.length, 1);
  assert.equal(started[0].offset, video.currentTime + 0.01);
  assert.equal(meters.size, 0);
});

test("a Firefox stall detected by a tick also waits and resumes at the new speed", () => {
  const { session, video, started, meters, poll } = afterStall({ event: false });
  video.playbackRate = 1.5;
  video.preservesPitch = false;
  video.dispatchEvent(new Event("ratechange"));
  assert.equal(started.length, 0);
  video.currentTime += 0.064;
  poll();
  assert.equal(started.length, 1);
  assert.equal(started[0].source.playbackRate.value, 1.5);
  assert.equal(meters.size, 0);
  assert.equal(session.graph.original.gain.value, 0);
});

// Firefox leaves the audio clock still while the page keeps the main thread
// busy, and its first update afterwards can carry the old time.
test("Firefox starts at once when a check is no more than 30 ms late", () => {
  const { started, advance, poll, sound } = afterStall();
  sound();
  advance(30);
  poll();
  assert.equal(started.length, 1);
});

for (const busy of [31, 220]) {
  test(`Firefox waits for a current audio clock after the page was busy for ${busy} ms`, () => {
    const { ctx, started, advance, poll, sound, meters } = afterStall();
    const old = ctx.currentTime;
    const step = (time) => {
      advance(8);
      ctx.currentTime = time;
      poll();
    };
    sound();
    advance(busy);
    poll();
    assert.equal(started.length, 0, "the clock has not moved yet");
    step(old + 0.02);
    assert.equal(started.length, 0, "the first update can be old");
    step(old + 0.02);
    assert.equal(started.length, 0);
    step(old + 0.25);
    assert.equal(started.length, 1);
    assert.equal(started[0].when, old + 0.25 + 0.01);
    assert.equal(meters.size, 0);
  });
}

// The event and the tick can come before the check's own timer, or between its runs.
test("Firefox keeps waiting for a current audio clock when the picture moves first", () => {
  for (const timerFirst of [true, false]) {
    const { session, ctx, video, started, advance, poll } = afterStall();
    const old = ctx.currentTime;
    const notify = () => {
      video.dispatchEvent(new Event("timeupdate"));
      session.tick();
    };
    advance(220);
    if (timerFirst) poll();
    video.currentTime += 0.01;
    notify();
    assert.equal(started.length, 0, "the clock has not moved yet");
    advance(8);
    ctx.currentTime = old + 0.02;
    notify();
    assert.equal(started.length, 0, "the first update can be old");
    advance(8);
    ctx.currentTime = old + 0.25;
    poll();
    assert.equal(started.length, 1);
    assert.equal(started[0].when, old + 0.25 + 0.01);
  }
});

test("a Firefox tick leaves a start that is being checked alone", () => {
  // The sound returns 400 ms after the picture stopped, in a busy spell. A tick
  // comes during the wait, or just before the check that would end it.
  for (const end of ["during", "updated", "deadline", "hidden"]) {
    const { session, env, ctx, started, advance, poll, sound, meters } = afterStall();
    for (let i = 0; i < 44; i++) {
      advance(8);
      poll();
    }
    sound();
    advance(48);
    poll();
    assert.equal(started.length, 0);
    for (let i = 0; i < { updated: 1, deadline: 12 }[end]; i++) {
      advance(8);
      if (end === "updated") ctx.currentTime += 0.02;
      poll();
    }
    assert.equal(started.length, 0);
    advance(6);
    if (end !== "deadline") ctx.currentTime += 0.02;
    if (end === "hidden") env.document.hidden = true;
    session.tick();
    assert.equal(meters.size, 1, end);
    for (let i = 0; i < 2; i++) {
      advance(8);
      ctx.currentTime += 0.02;
      poll();
    }
    assert.equal(started.length, 1, end);
    assert.equal(started[0].offset, 8, "from where the picture stands");
  }
});

test("Firefox starts speech even if the page stays busy, the clock stands still or the tab is hidden", () => {
  const busy = afterStall();
  busy.sound();
  for (let i = 1; i <= 4; i++) {
    assert.equal(busy.started.length, 0);
    busy.advance(220);
    busy.ctx.currentTime += 0.22;
    busy.poll();
  }
  assert.equal(busy.started.length, 1);

  const still = afterStall();
  still.sound();
  still.advance(220);
  still.poll();
  for (let i = 0; i < 13; i++) {
    assert.equal(still.started.length, 0);
    still.advance(8);
    still.poll();
  }
  assert.equal(still.started.length, 1);

  const hidden = afterStall();
  hidden.env.document.hidden = true;
  hidden.sound();
  hidden.advance(1000);
  hidden.poll();
  assert.equal(hidden.started.length, 1);

  const hiddenLater = afterStall();
  hiddenLater.sound();
  hiddenLater.advance(220);
  hiddenLater.poll();
  assert.equal(hiddenLater.started.length, 0);
  hiddenLater.env.document.hidden = true;
  hiddenLater.advance(8); // the next check can be a second away
  hiddenLater.poll();
  assert.equal(hiddenLater.started.length, 1);
});

test("Firefox cancels its post-buffer check when playback stops or stays frozen", () => {
  for (const action of ["pause", "seeking", "emptied", "turnOff", "dispose", "frozen"]) {
    const sandbox = afterStall();
    const { session, video, started, meters, poll, sound, advance } = sandbox;
    if (action === "frozen") {
      advance(500);
      poll();
      sandbox.pollOnTime();
    } else if (action === "dispose" || action === "turnOff") session[action]();
    else {
      if (action === "pause") video.paused = true;
      if (action === "seeking") video.seeking = true;
      if (action === "emptied") video.src = video.currentSrc = "";
      video.dispatchEvent(new Event(action));
    }
    assert.equal(meters.size, 0, action);
    sound();
    poll();
    assert.equal(started.length, 0, action);
  }
});

// Replay Firefox's stepped clock against the original voice. The last
// reading can be 53 ms off even though the middle of the group is 32 ms.
function firefoxDrift({ fresh = false } = {}) {
  const run = firefoxStart(0.011333);
  const { session, ctx, advance, video, engine, marker } = run;
  marker.onended();
  for (const k of [1, 2]) engine.deliver({ ...chunk(k), streamId: session.workerId });
  // The two chunk deliveries also tick the scheduler. Use a fresh
  // playback clock when replaying a sequence from the very first tick.
  if (fresh) video.dispatchEvent(new Event("playing"));
  const { ctx: start, media } = session.anchor;
  return { ...run, tick(error) {
    advance(250);
    ctx.currentTime += 0.25;
    video.currentTime = media + (ctx.currentTime - start) + error;
    session.tick();
  } };
}

for (const sign of [-1, 1]) {
  test(`Firefox corrects steady drift without a ${sign < 0 ? "repeat" : "skip"} on the last noisy reading`, () => {
    const { session, started, tick, video } = firefoxDrift();
    const voice = session.sources.get(0);
    const next = session.sources.get(1);
    for (const blocks of [2, 3, 3, 4, 2, 3, 4, 5]) tick(sign * blocks * 512 / 48000);
    assert.equal(session.sources.get(0), voice, "keep the current word playing");
    const [[speed, from], [normal, end]] = voice.playbackRate.events;
    assert.equal(normal, 1);
    assert.ok(Math.abs(speed - 1) <= 0.0045);
    assert.ok(Math.abs((speed - 1) * (end - from) - sign * 0.032) < 1e-7);
    assert.ok(next.stopped < end, "the next chunk was scheduled on the old clock");
    const upcoming = started.find(item => item.source === session.sources.get(1));
    const position = video.currentTime - sign * 5 * 512 / 48000;
    assert.ok(Math.abs(position + (upcoming.when - from) * speed - grid.chunkStart(1)) < 1e-7);
    assert.equal(upcoming.source.playbackRate.value, speed);
    assert.deepEqual(upcoming.source.playbackRate.events, [[1, end]]);
    for (let i = 0; i < 42; i++) tick(sign * 0.032);
    assert.ok(Math.abs(session.recentDrift.at(-1)) < 1e-7);
    assert.equal(session.sources.get(1), upcoming.source);
    assert.equal(video.playbackRate, 1);
  });
}

test("Firefox keeps the same voice through paired clock spikes during a small correction", () => {
  for (const sign of [-1, 1]) {
    const { session, tick } = firefoxDrift({ fresh: true });
    const voice = session.sources.get(0);
    // Recorded Firefox playhead errors, in blocks. The first pair is
    // 53 and 64 ms, but the middle reading is only 43 ms.
    const block = sign * 512 / 48000;
    for (const n of [4, 5, 2, 3, 4, 5, 6, 6, 3, 3, 4, 4, 5, 5, 6]) tick(n * block);
    assert.equal(session.sources.get(0), voice);
    assert.equal(voice.playbackRate.events.length, 2, "one correction only");
    const [[speed, start], [normal, end]] = voice.playbackRate.events;
    assert.equal(normal, 1);
    assert.ok(Math.abs((speed - 1) * (end - start) - 4 * block) < 1e-7);
  }
});

test("Firefox restarts for a sudden jump or sustained errors outside the sync limit", () => {
  for (const errors of [[80, 80], [22, 24, 22, 80, 80], [32, 32, 32, 53, 64, 64, 64]]) {
    const { session, tick } = firefoxDrift({ fresh: true });
    const voice = session.sources.get(0);
    for (const ms of errors) tick(ms / 1000);
    assert.notEqual(session.sources.get(0), voice);
    assert.equal(session.anchor.correction, undefined);
  }
});

test("Firefox keeps the buffering fade on the corrected clock and only counts a late start once", () => {
  for (const laterChunk of [false, true]) {
    const { session, video, ctx, tick } = firefoxDrift();
    for (let i = 0; i < 8; i++) tick(0.025);
    const elapsed = laterChunk ? 3 : 0.5;
    ctx.currentTime += elapsed;
    video.currentTime += elapsed * 1.0025;
    let end;
    session.bus.gain.linearRampToValueAtTime = (_, when) => { end = when; };
    video.dispatchEvent(new Event("waiting"));
    const delay = laterChunk ? 0 : 0.011333;
    assert.ok(Math.abs(end - ctx.currentTime - (0.025 / 1.0025 + delay)) < 1e-7);
  }
});

test("Firefox still restarts for two large errors on the same clock, including during a correction", () => {
  for (const correcting of [false, true]) {
    const { session, video, tick } = firefoxDrift();
    if (correcting) {
      for (let i = 0; i < 8; i++) tick(0.025);
    } else {
      tick(0.08);
      video.dispatchEvent(new Event("playing"));
    }
    const voice = session.sources.get(0);
    const error = correcting ? 0.08 : 0;
    tick(error);
    assert.equal(session.sources.get(0), voice, "count only strikes since the last start");
    tick(error);
    assert.notEqual(session.sources.get(0), voice);
    assert.equal(session.anchor.media, video.currentTime);
    assert.equal(session.anchor.correction, undefined);
  }
});

test("Firefox leaves alternating clock noise alone and keeps the selected playback speed", () => {
  const { session, video, ctx, advance, tick } = firefoxDrift();
  const voice = session.sources.get(0);
  for (const reading of [-0.02, 0.02, -0.04, 0.04, -0.053, 0, -0.02, -0.03]) tick(reading);
  assert.equal(session.sources.get(0), voice);
  assert.deepEqual(voice.playbackRate.events, []);
  video.playbackRate = 1.5;
  video.preservesPitch = false;
  video.dispatchEvent(new Event("ratechange"));
  const fast = session.sources.get(0);
  const { ctx: from, media } = session.anchor;
  for (let i = 0; i < 8; i++) {
    advance(100);
    ctx.currentTime += 0.1;
    video.currentTime = media + (ctx.currentTime - from) * 1.5 + 0.02;
    session.tick();
  }
  assert.notEqual(session.sources.get(0), fast);
  assert.equal(session.sources.get(0).playbackRate.value, 1.5);
});

test("other browsers still start the voice on playing after a stall", () => {
  const { started, meters } = afterStall({ firefox: false });
  assert.equal(meters.size, 0);
  assert.equal(started.length, 1);
});

// A speed change at the playhead.
async function speedUp(sandbox, rate = 1.5) {
  sandbox.video.playbackRate = rate;
  sandbox.video.dispatchEvent(new Event("ratechange"));
  await flush();
}

test("a speed change plays the voice stretched from where playback is, at once and at its own pitch", async () => {
  const sandbox = sessionSandbox({ video: { currentTime: 30 } });
  const { session, engine, started } = sandbox;
  const k = grid.chunkIndex(30);
  engine.deliver({ ...chunk(k), streamId: session.workerId });
  session.tick();
  const before = started.length;
  await speedUp(sandbox);
  const playback = session.sources.get(k);
  assert.ok(playback?.fill, "a stretched playback");
  const after = started.slice(before);
  assert.ok(after.length >= 2, "its first slices are made at once");
  assert.ok(after.every(({ source }) => source.playbackRate.value === 1), "no sped-up, higher-pitched stand-in");
  assert.ok(Math.abs(after[0].when - 0.01) < 1e-9, `from now, ${after[0].when}`);
  // From the playhead: what is left of the chunk, at 1.5x.
  const left = grid.WINDOW_SAMPLES - Math.round((30 + 0.01 * 1.5 - grid.chunkStart(k)) * grid.RATE);
  assert.equal(playback.target, Math.ceil(left / 1.5));
  assert.deepEqual(plain(session.snapshot().stretched), [`${k}:1.5`]);
});

test("stretched audio is made as playback nears it, a little each tick", async () => {
  const time = grid.chunkStart(2) + 0.5; // with most of the chunk to come
  const sandbox = sessionSandbox({ video: { currentTime: time } });
  const { session, engine, ctx } = sandbox;
  const k = grid.chunkIndex(time);
  engine.deliver({ ...chunk(k), streamId: session.workerId });
  session.tick();
  await speedUp(sandbox);
  const playback = session.sources.get(k);
  const made = playback.made;
  session.tick();
  assert.ok(playback.next >= 2.5, `made ahead of the clock, to ${playback.next}`);
  assert.ok(playback.made > made);
  ctx.currentTime = 2;
  session.tick();
  assert.ok(playback.next >= 4.5, `and further as the clock moves, to ${playback.next}`);
  assert.ok(playback.next < 4.5 + 0.38, "but not much further");
});

test("a speed change that cannot be stretched fails closed", async () => {
  class StretchedPlayback {
    constructor() { throw new Error("no stretch"); }
  }
  const sandbox = sessionSandbox({ video: { currentTime: 30 }, StretchedPlayback });
  sandbox.engine.deliver({ ...chunk(grid.chunkIndex(30)), streamId: sandbox.session.workerId });
  sandbox.session.tick();
  await speedUp(sandbox);
  assert.equal(sandbox.session.failure?.reason, "error");
});

test("without pitch correction the chunk plays sped up, as the page's own audio would", async () => {
  const sandbox = sessionSandbox({ video: { currentTime: 30, preservesPitch: false } });
  const { session, engine, started } = sandbox;
  const k = grid.chunkIndex(30);
  engine.deliver({ ...chunk(k), streamId: session.workerId });
  session.tick();
  await speedUp(sandbox);
  assert.equal(session.sources.get(k).fill, undefined);
  assert.equal(started.at(-1).source.playbackRate.value, 1.5);
});

test("a chunk ahead that starts late (made after a seek) is asked for again, and the video holds before it", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 1 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1, grid.chunkStart(1) + 2), streamId: session.workerId }); // made for a playhead 2 s into it
  session.tick();
  assert.equal(session.chunks.has(1), false, "dropped");
  assert.equal(session.sources.has(1), false, "and not scheduled");
  const want = engine.wants().at(-1);
  assert.deepEqual(plain(want.forget), [1]);
  assert.equal(want.chunks[0].k, 1);
  assert.equal(want.chunks[0].from, grid.chunkStart(1));
  video.currentTime = grid.chunkStart(1) - 0.4;
  session.tick();
  assert.equal(session.intent.held, true, "held before the seam until chunk 1 is whole");
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
});

test("a chunk is scheduled from where its audio starts", () => {
  const { session, engine, started } = sessionSandbox({ video: { currentTime: 30 } });
  const k = grid.chunkIndex(30);
  engine.deliver({ ...chunk(k, 30.04), streamId: session.workerId }); // its audio starts 40 ms after the playhead
  session.tick();
  const first = started.at(-1);
  assert.ok(first, "scheduled");
  assert.ok(Math.abs(first.offset - (30.04 - grid.chunkStart(k))) < 1e-6, `from validFrom, offset ${first.offset}`);
  assert.ok(Math.abs(first.when - 0.04) < 1e-6, `at validFrom on the clock, ${first.when}`);
  engine.deliver({ ...chunk(k + 1), streamId: session.workerId });
  session.tick();
  const next = started.at(-1);
  assert.equal(next.offset, 0, "the next chunk from its start");
  assert.ok(Math.abs(next.when - (grid.chunkStart(k + 1) - 30)) < 1e-6);
});

test("chunks whose audio changed are made again, and the video holds instead of playing the old voice", () => {
  const { session, video, engine, started } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
  assert.equal(started.length >= 2, true);
  engine.deliver({ type: "changed", streamId: session.workerId, chunks: [0, 1] });
  assert.equal(session.chunks.size, 0);
  assert.equal(session.intent.held, true);
  assert.equal(video.paused, true);
  const want = engine.wants().at(-1);
  assert.equal(want.chunks.slice(0, 2).map((c) => c.k).join(), "0,1", "asked for again");
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
});

test("the worker is told which chunks the page has, where they were cut and what they were made from", () => {
  const { session, engine } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), cut: 20, streamId: session.workerId });
  session.tick();
  assert.deepEqual(plain(engine.wants().at(-1).have), [{ k: 0, cut: null, print: 100 }, { k: 1, cut: 20, print: 101 }]); // (Infinity as JSON: null)
});

test("chunks kept from an earlier worker play only once the new one has checked them", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
  engine.sessions.clear();
  session.onEngineLost(); // a new worker, which has not seen the audio yet
  session.onEntries(1, [{ kind: "buffer", bufferId: 2, mime: "audio/webm" }], { missed: false }); // the capture's replay
  assert.deepEqual(engine.posts.slice(-2).map((message) => message.type), ["entries", "replayed"]);
  session.tick();
  assert.equal(session.intent.held, true, "held until they are checked");
  assert.equal(video.paused, true);
  assert.deepEqual(plain(engine.wants().at(-1).have.map((h) => h.k)), [0, 1], "the new worker is told of them");
  engine.deliver({ type: "checked", streamId: session.workerId, chunks: [0] });
  engine.deliver({ type: "changed", streamId: session.workerId, chunks: [1] }); // its audio is not the same
  session.tick();
  assert.equal(session.intent.held, false, "chunk 0 plays");
  assert.equal(session.chunks.has(1), false);
  assert.equal(engine.wants().at(-1).chunks[0].k, 1, "chunk 1 is made again");
});

test("a reload while loading keeps the watch link's timestamp unless a seek is in progress", () => {
  for (const [readyState, seeking, currentTime, expected] of [
    [0, false, 0, "reload"],
    [1, false, 0, "reload"],
    [1, true, 0, "https://www.youtube.com/watch?v=abc"],
    [1, true, 45, "https://www.youtube.com/watch?v=abc&t=45s"],
  ]) {
    const w = sessionSandbox({ video: { readyState, seeking, currentTime } });
    w.env.location.href += "&t=1200s";
    w.session.fail("uncaptured");
    w.session.retry();
    assert.deepEqual(w.reloads, [expected]);
  }
});

test("Retry reloads the page for failures only a reload can help, keeping a watch page's position", () => {
  const watch = sessionSandbox({ video: { currentTime: 75.6 } });
  watch.session.fail("uncaptured");
  assert.equal(watch.session.failure.action, "reload", "what the button says");
  watch.session.retry();
  assert.deepEqual(watch.reloads, ["https://www.youtube.com/watch?v=abc&t=75s"]);
  const embed = sessionSandbox();
  embed.env.location.pathname = "/embed/abc";
  embed.session.fail("engine");
  embed.session.retry();
  assert.deepEqual(embed.reloads, ["reload"]);
  const slow = sessionSandbox();
  slow.session.fail("slow");
  assert.equal(slow.session.failure.action, "retry");
  slow.session.retry();
  assert.deepEqual(slow.reloads, [], "other failures try again in place");
  assert.equal(slow.session.failure, null);
});


test("before consent a session shows setup and leaves the video alone", () => {
  const { session, video, engine, capture, env } = sessionSandbox({ settings: { consented: false } });
  assert.equal(session.status, "setup");
  assert.equal(env.routed ?? 0, 0, "its audio is not routed");
  assert.equal(session.attached, false);
  assert.equal(engine.sessions.size, 0);
  assert.equal(capture.subscribed.size, 0);
  assert.equal(session.intent.held, false);
  assert.equal(video.paused, false);
  video.dispatchEvent(new Event("encrypted"));
  session.toggle();
  assert.equal(session.failure, null);
  assert.equal(session.status, "setup");
});

test("consenting starts the session; withdrawing it stops and gives the original back", () => {
  const { session, env, graph } = sessionSandbox({ settings: { consented: false } });
  env.settings.consented = true;
  session.consentChanged();
  assert.equal(session.attached, true);
  assert.equal(graph.original.gain.value, 0);
  assert.equal(session.status, "starting");
  env.settings.consented = false;
  session.consentChanged();
  assert.equal(session.attached, false);
  assert.equal(graph.original.gain.value, 1);
  assert.equal(session.intent.held, false);
  assert.equal(session.status, "setup");
});

test("a stream whose audio went by before consent holds the video and asks for a reload", () => {
  const { session } = sessionSandbox();
  session.onEntries(1, [{ kind: "buffer", bufferId: 2, mime: "audio/webm" }], { missed: true });
  assert.equal(session.failure?.reason, "missed");
  assert.equal(session.failure.message, "failure_missed");
  assert.equal(session.failure.action, "reload", "the dialog's main action reloads the page");
  assert.equal(session.intent.held, true);
});

test("on a page that was open before Musicless was allowed on it, a video whose audio is unknown asks for a reload", () => {
  const { session, advance } = sessionSandbox({ streams: {}, document: { hidden: false, readyState: "complete" } });
  advance(2500);
  session.tick();
  assert.equal(session.failure?.reason, "missed");
});

test("while the browser keeps the sound from playing, the video is held (not failed) until it can", () => {
  for (const state of ["suspended", "interrupted"]) {
    const { session, video, engine, ctx, advance } = sessionSandbox({ video: { currentTime: 3 } });
    engine.deliver({ ...chunk(0), streamId: session.workerId });
    engine.deliver({ ...chunk(1), streamId: session.workerId });
    session.tick();
    assert.equal(session.intent.held, false);
    ctx.state = state; // no click yet, or another app took the audio device
    session.tick();
    assert.equal(session.intent.held, true, state);
    assert.equal(video.paused, true);
    assert.equal(session.status, "blocked");
    advance(40000);
    session.tick();
    assert.equal(session.failure, null, "waiting for a click is not too slow");
    ctx.state = "running";
    session.tick();
    assert.equal(session.intent.held, false);
    assert.equal(session.status, "on");
  }
});

test("if the sound still cannot start shortly after a click, the session fails closed with a way out", () => {
  const blocked = () => {
    const env = sessionSandbox({ video: { currentTime: 3 } });
    env.engine.deliver({ ...chunk(0), streamId: env.session.workerId });
    env.engine.deliver({ ...chunk(1), streamId: env.session.workerId });
    env.ctx.state = "interrupted";
    env.session.tick();
    assert.equal(env.session.status, "blocked");
    env.session.toggle(); // "Click to start the sound"
    return env;
  };
  const stuck = blocked(); // the context does not start
  stuck.advance(2000);
  stuck.session.tick();
  assert.equal(stuck.session.failure, null, "it gets a moment");
  stuck.advance(1500);
  stuck.session.tick();
  assert.equal(stuck.session.failure?.reason, "audio");
  assert.equal(stuck.session.status, "failed");
  assert.equal(stuck.session.failure.action, "reload", "only a new page gets a new audio context");
  assert.equal(stuck.session.intent.held, true, "still silent and paused until the user chooses");
  const started = blocked(); // the click lets it play
  started.ctx.state = "running";
  started.advance(4000);
  started.session.tick();
  assert.equal(started.session.failure, null);
  assert.equal(started.session.status, "on");
});

for (const autoStart of [true, false]) {
  test(`a player override resets to default ${autoStart} for the next video`, () => {
    const { session, video, capture, graph } = sessionSandbox({ settings: { autoStart } });
    assert.equal(session.on, autoStart);
    session.toggle();
    assert.equal(session.on, !autoStart);
    capture.urls.set("blob:b", 3);
    video.currentSrc = video.src = "blob:b";
    session.checkSource();
    assert.equal(session.on, autoStart);
    assert.equal(graph.original.gain.value, autoStart ? 0 : 1);
    if (!autoStart) {
      assert.equal(session.intent.held, false, "the previous video's processing hold is released");
      assert.equal(session.attached, false);
    }
  });

  test(`changing default to ${!autoStart} leaves this video alone and applies to the next`, () => {
    const { session, video, capture, env } = sessionSandbox({ settings: { autoStart } });
    env.settings.autoStart = !autoStart;
    session.tick();
    assert.equal(session.on, autoStart);
    capture.urls.set("blob:b", 3);
    video.currentSrc = video.src = "blob:b";
    session.checkSource();
    assert.equal(session.on, !autoStart);
  });
}

// Safari can empty a background tab and give the same video a new blob URL.
function backgroundWatch(autoStart, { safari = true, ad = false, path = "/watch", disposeOnHide = false, playing = false, override = true } = {}) {
  const doc = { hidden: false };
  const player = { classList: { contains: name => ad && name === "ad-showing" } };
  const w = sessionSandbox({
    safari, document: doc, settings: { autoStart }, streams: { "blob:a": 1, "blob:b": 2, "blob:c": 3 },
    video: { paused: true, closest: selector => selector === "#movie_player" ? player : null },
  });
  const { session, video, env } = w;
  const navigate = id => Object.assign(env.location, { pathname: path, href: `https://m.youtube.com${path}?v=${id}` });
  navigate("nr5Pj6GQL2o");
  if (override) session.toggle();
  if (playing) {
    if (!override) w.engine.deliver({ ...chunk(0), streamId: session.workerId });
    video.paused = false;
    video.dispatchEvent(new Event("play"));
  }
  doc.hidden = true;
  env.window.dispatchEvent(new Event("visibilitychange"));
  if (disposeOnHide) {
    // On iPhone, YouTube drops src before visibilitychange reaches document's
    // bubble listeners. currentSrc still has the old blob even at emptied.
    video.src = "";
    video.duration = NaN;
    video.readyState = 0;
    video.paused = true;
    w.advance(7);
  }
  doc.dispatchEvent(new Event("visibilitychange"));
  return {
    ...w, navigate,
    show() { doc.hidden = false; doc.dispatchEvent(new Event("visibilitychange")); },
    empty() {
      video.src = video.currentSrc = "";
      video.duration = NaN;
      video.dispatchEvent(new Event("emptied"));
    },
    load(src = "blob:b") {
      video.src = video.currentSrc = src;
      video.dispatchEvent(new Event("loadstart"));
    },
    metadata(duration = 200, showingAd = false) {
      ad = showingAd;
      video.duration = duration;
      video.dispatchEvent(new Event("loadedmetadata"));
    },
  };
}

test("WebKit can replace a paused watch video immediately on return without first clearing src", () => {
  for (const autoStart of [false, true]) {
    const w = backgroundWatch(autoStart);
    w.show();
    Object.assign(w.video, { src: "blob:b", currentSrc: "", duration: NaN, readyState: 0 });
    w.video.dispatchEvent(new Event("emptied"));
    w.load();
    assert.equal(w.video.muted, true);
    w.metadata();
    assert.equal(w.session.on, !autoStart);
    assert.equal(w.video.paused, true);
  }
});

test("returning to the same video drops Play on either side of a direct Safari source swap", async () => {
  for (const before of [true, false]) {
    const w = backgroundWatch(false);
    const { video, session } = w;
    w.show();
    if (before) await video.play();
    Object.assign(video, { src: "blob:b", currentSrc: "", duration: NaN, readyState: 0, paused: true });
    if (!before) await video.play();
    video.dispatchEvent(new Event("emptied"));
    w.load();
    await flush();
    w.metadata();
    assert.equal(session.on, true);
    assert.equal(video.muted, true);
    assert.equal(video.paused, true);
    assert.equal(session.intent.wantsPlay, false);
  }
});

test("a last tap before Safari swaps a paused source wins over the default", () => {
  for (const autoStart of [true, false]) {
    const w = backgroundWatch(autoStart, { override: false });
    w.show();
    w.session.toggle();
    w.video.src = "blob:b";
    w.video.dispatchEvent(new Event("emptied"));
    w.load();
    w.metadata();
    assert.equal(w.session.on, !autoStart);
    assert.equal(w.video.paused, true);
  }
});

test("a hidden video can keep playing, pause and still lose its source", async () => {
  for (const autoStart of [true, false]) {
    const w = backgroundWatch(autoStart);
    if (!autoStart) w.engine.deliver({ ...chunk(0), streamId: w.session.workerId });
    await w.video.play();
    await flush();
    w.video.currentTime++;
    w.video.dispatchEvent(new Event("timeupdate"));
    w.video.pause();
    await flush();
    w.empty();
    w.show();
    w.load();
    w.metadata();
    assert.equal(w.session.on, !autoStart);
    assert.equal(w.video.paused, true);
  }
});

test("only a new playlist Play can replace a held Play before Safari fires emptied", async () => {
  for (const earlyId of [true, false]) for (const fresh of [true, false]) {
    const w = backgroundWatch(false);
    const { video, session } = w;
    await video.play();
    await flush();
    if (fresh) session.fail("codec");
    assert.equal(session.intent.held, true);
    w.show();
    if (earlyId) w.navigate("second");
    Object.assign(video, { src: "blob:b", currentSrc: "", duration: NaN, readyState: 0, paused: true });
    if (fresh) {
      // The page-world bridge reports the new Play before the native events.
      await video.play();
      video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: true } }));
    }
    video.dispatchEvent(new Event("emptied"));
    w.load();
    if (!earlyId) w.navigate("second");
    w.metadata(135);
    await flush();
    assert.equal(session.on, false);
    assert.equal(video.paused, !fresh);
  }
});

test("Safari keeps the choice through consecutive replacements before metadata", async () => {
  for (const autoStart of [false, true]) for (const discard of [false, true]) {
    const w = backgroundWatch(autoStart);
    w.show();
    w.empty();
    w.load();
    if (discard) w.empty();
    w.load("blob:c");
    await w.video.play();
    await flush();
    w.metadata();
    assert.equal(w.session.on, !autoStart);
    assert.equal(w.video.muted, !autoStart);
    assert.equal(w.video.paused, true);
  }
});

test("a playlist item that starts while hidden also drops Play when discarded", async () => {
  const w = backgroundWatch(true, { override: false });
  const { video, session } = w;
  w.empty();
  w.navigate("second");
  w.load();
  w.metadata();
  w.engine.deliver({ ...chunk(0), streamId: session.workerId });
  await video.play();
  await flush();
  video.dispatchEvent(new Event("playing"));
  assert.equal(session.intent.wantsPlay, true);
  video.paused = true;
  w.empty();
  w.show();
  w.load("blob:c");
  w.metadata();
  assert.equal(session.intent.wantsPlay, false);
  assert.equal(video.paused, true);
});

test("a Play after Safari emptied the player waits for a different playlist item", async () => {
  for (const action of ["next", "pause", "same"]) {
    const w = backgroundWatch(false);
    w.empty();
    w.show();
    await w.video.play();
    await flush();
    assert.equal(w.video.paused, true);
    if (action === "pause") w.video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: false } }));
    w.load();
    if (action !== "same") w.navigate("second");
    w.metadata();
    assert.equal(w.video.paused, action !== "next", action);
    assert.equal(w.session.on, action === "same", action);
  }
});

test("a Play between Safari sources only applies to the first replacement", async () => {
  for (const failure of [false, true]) for (const fresh of [false, true]) {
    const w = backgroundWatch(false, { disposeOnHide: true });
    const { video, session } = w;
    w.empty();
    w.show();
    await video.play();
    await flush();
    w.load();
    if (failure) session.fail("codec");
    assert.equal(session.intent.held, true);
    assert.equal(session.intent.wantsPlay, true);

    w.empty();
    if (fresh) {
      await video.play();
      await flush();
    }
    w.load("blob:c");
    w.navigate("second");
    w.metadata(135);
    await flush();
    assert.equal(session.on, false);
    assert.equal(video.paused, !fresh);
    assert.equal(session.intent.wantsPlay, fresh);
  }
});

test("a second Safari swap never starts original audio with the first replacement's Play", async () => {
  const w = backgroundWatch(false, { disposeOnHide: true });
  w.empty();
  w.show();
  w.load();
  await w.video.play();
  await flush();
  assert.equal(w.session.intent.held, true);
  w.load("blob:c");
  w.metadata();
  await flush();
  assert.equal(w.video.paused, true);
  assert.equal(w.session.intent.wantsPlay, false);
});

test("Safari holds a new Play until a late playlist ID identifies the replacement", async () => {
  for (const pause of [false, true]) {
    const w = backgroundWatch(false);
    w.show();
    w.empty();
    w.video.readyState = 0;
    w.load();
    await w.video.play();
    await flush();
    assert.equal(w.video.paused, true);
    if (pause) w.video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: false } }));
    w.navigate("second");
    w.metadata(135);
    assert.equal(w.session.on, false);
    assert.equal(w.video.paused, pause);
  }
});

test("a paused return with an intact source leaves the next video's Play request alone", async () => {
  for (const navigateFirst of [true, false]) {
    const w = backgroundWatch(false);
    w.show();
    if (navigateFirst) w.navigate("second");
    w.empty();
    if (!navigateFirst) w.navigate("second");
    w.video.readyState = 0;
    w.video.src = "blob:b";
    await w.video.play();
    await flush();
    w.load();
    w.metadata(135);
    assert.equal(w.session.on, false);
    assert.equal(w.video.paused, false);
  }
});

test("background playback continues through an empty player before the next watch ID arrives", async () => {
  const w = backgroundWatch(true, { override: false, playing: true });
  const { video, session, graph } = w;
  video.currentTime += 3;
  graph.ctx.currentTime += 3;
  w.advance(3000);
  video.dispatchEvent(new Event("timeupdate"));
  video.paused = true;
  video.readyState = 0;
  w.empty();
  w.load();
  await video.play();
  await flush();
  w.navigate("second");
  w.metadata(135);
  assert.equal(session.intent.wantsPlay, true);
});

test("an immediate background playlist switch can precede the first time update", async () => {
  const w = backgroundWatch(true, { override: false, playing: true });
  const { video, session, engine } = w;
  Object.assign(video, { currentTime: 0, src: "blob:b", currentSrc: "", duration: NaN, readyState: 0, paused: true });
  video.dispatchEvent(new Event("emptied"));
  w.load();
  w.navigate("second");
  w.metadata(135);
  video.readyState = 4;
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  await flush();
  assert.equal(video.paused, false);
  assert.equal(video.muted, true);
});

test("a direct background source change keeps playing when the watch ID changes late", async () => {
  const w = backgroundWatch(true, { override: false, playing: true });
  const { video, session, graph, engine } = w;
  video.currentTime += 3;
  graph.ctx.currentTime += 3;
  w.advance(3000);
  video.dispatchEvent(new Event("timeupdate"));
  session.tick();
  Object.assign(video, { currentTime: 0, src: "blob:b", currentSrc: "", duration: NaN, readyState: 0 });
  video.dispatchEvent(new Event("emptied"));
  w.load();
  w.navigate("second");
  w.metadata(135);
  video.readyState = 4;
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  await flush();
  assert.equal(session.intent.wantsPlay, true);
  assert.equal(video.paused, false);
  assert.equal(session.resumeClock, null);
});

test("Play on an intact Safari video waits for the audio device without asking for another click", async () => {
  for (const ready of [true, false]) {
    const w = backgroundWatch(true, { override: false });
    const { session, video, env, graph, engine } = w;
    w.advance(6000);
    session.tick();
    graph.ctx.state = "suspended";
    w.show();
    let finish;
    env.audioReady = new Promise(resolve => { finish = resolve; });
    const states = [];
    session.onChange = s => states.push(s.status);
    video.play();
    video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: true } }));
    assert.equal(env.audioRequests, 1, "in the Play gesture");
    await flush();
    engine.deliver({ ...chunk(0), streamId: session.workerId });
    assert.equal(env.audioRequests, 1, "the queued play event shares the request");
    assert.equal(video.paused, true);
    assert.ok(!states.includes("blocked"));
    if (ready) graph.ctx.state = "running";
    finish();
    await flush();
    assert.equal(session.status, ready ? "on" : "blocked");
    assert.equal(video.paused, !ready);
  }
});

test("pausing during a Safari audio wake cancels Play", async () => {
  const w = backgroundWatch(true, { override: false });
  const { session, video, graph, engine, env } = w;
  w.show();
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  graph.ctx.state = "suspended";
  let finish;
  env.audioReady = new Promise(resolve => { finish = resolve; });
  await video.play();
  await flush();
  assert.equal(session.intent.held, true);
  video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: false } }));
  graph.ctx.state = "running";
  finish();
  await flush();
  assert.equal(video.paused, true);
  assert.equal(session.intent.wantsPlay, false);
});

test("default On drops the discarded play request before Safari can restore it", async () => {
  const w = backgroundWatch(true, { override: false, playing: true, disposeOnHide: true });
  const { session, video, graph, capture, engine, advance } = w;
  const plays = [];
  video.addEventListener("play", () => plays.push(video.currentSrc));
  video.dispatchEvent(new Event("emptied"));
  capture.urls.delete("blob:a");
  session.onCaptureClosed(1);
  session.checkSource(); // currentSrc still names the discarded source
  await flush();
  advance(20000);
  session.tick();
  assert.equal(session.failure, null, "no hidden reload error");
  assert.deepEqual(plays, [], "visibility did not play the old source");
  assert.equal(session.intent.held, false);
  w.show();
  video.dispatchEvent(new Event("emptied"));
  w.load();
  w.metadata();
  video.readyState = 4;
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  graph.ctx.state = "suspended";
  advance(8000);
  session.tick();
  graph.ctx.state = "running"; // revealing the controls can wake Web Audio
  for (let i = 0; i < 3; i++) {
    advance(250);
    graph.ctx.currentTime += 0.25;
    session.tick();
    await flush();
  }
  assert.deepEqual(plays, []);
  assert.equal(video.paused, true);
  assert.equal(session.intent.wantsPlay, false);
  assert.equal(session.status, "on");
  assert.equal(video.muted, true);
  await video.play();
  await flush();
  graph.ctx.currentTime += 0.05;
  session.tick();
  await flush();
  assert.equal(video.paused, false, "one explicit Play releases the warm-up hold");
});

test("default On still restores background playback when Safari keeps the source", async () => {
  const w = backgroundWatch(true, { override: false, playing: true });
  w.video.paused = true;
  w.show();
  await flush();
  assert.equal(w.video.paused, false);
  assert.equal(w.video.muted, true);
  assert.equal(w.session.intent.wantsPlay, true);
});

for (const autoStart of [true, false]) {
  for (const tab of [false, true]) {
    test(`iPhone loses src during hide, default ${autoStart}, return from ${tab ? "another tab" : "Home"}`, async () => {
      const w = backgroundWatch(autoStart, { disposeOnHide: true, playing: true });
      const { session, video, graph, capture, engine, advance } = w;
      const plays = [];
      video.addEventListener("play", () => plays.push(video.muted));
      assert.equal(video.paused, true, "visibility must not play the discarded source");
      video.dispatchEvent(new Event("emptied"));
      capture.urls.delete("blob:a");
      session.onCaptureClosed(1);
      session.checkSource(); // a capture notification can still see the stale URL
      advance(tab ? 180000 : 60000);
      session.tick();
      assert.equal(session.failure, null, "no reload dialog for a discarded source");
      assert.equal(session.attached, false);
      w.show();
      // Capture can announce the replacement before currentSrc catches up.
      video.src = "blob:b";
      session.checkSource();
      if (tab) video.dispatchEvent(new Event("emptied"));
      w.load();
      await flush();
      assert.deepEqual(plays, [], "no old play request should survive the reset");
      assert.equal(video.muted, true, "silent until metadata identifies the video");
      if (tab) {
        // The player can try to start between loadstart and loadedmetadata.
        await video.play();
        await flush();
        assert.equal(video.paused, true);
        assert.equal(video.muted, true);
      }
      w.metadata();
      video.readyState = 4;
      session.tick();
      await flush();
      assert.equal(session.on, !autoStart);
      assert.equal(graph.original.gain.value, autoStart ? 1 : 0);
      assert.equal(video.paused, true);
      assert.equal(session.intent.held, false);
      assert.equal(session.intent.wantsPlay, false);
      assert.equal(session.failure, null);
      if (session.on) engine.deliver({ ...chunk(0), streamId: session.workerId });
      await video.play();
      await flush();
      graph.ctx.currentTime += 0.05;
      session.tick();
      await flush();
      assert.equal(video.paused, false, "Play works after recovery");
      assert.equal(video.muted, !autoStart);
    });
  }

  test(`Safari restores the same watch video's choice against default ${autoStart} on return`, () => {
    const w = backgroundWatch(autoStart);
    w.empty();
    w.show();
    w.load();
    assert.equal(w.graph.original.gain.value, 0, "no original sound while the new source is unknown");
    w.metadata();
    assert.equal(w.session.on, !autoStart);
    assert.equal(w.graph.original.gain.value, autoStart ? 1 : 0);
    assert.equal(w.video.paused, true);
    w.load("blob:c");
    w.metadata();
    assert.equal(w.session.on, autoStart, "the override was consumed");
  });
}

for (const [scenario, options] of [
  ["a video that finished in the background", { ended: true }],
  ["a different video", { navigate: true }],
  ["navigation during loading", { lateNavigation: true }],
  ["an ad", { showingAd: true }],
  ["a choice made during an ad", { ad: true }],
  ["an embed", { path: "/embed/test" }],
  ["a shorter replacement", { duration: 15 }],
  ["a live replacement", { duration: Infinity }],
  ["a source switch without disposal", { intact: true }],
  ["other browsers", { safari: false }],
]) {
  test(`a source replacement keeps the default for ${scenario}`, () => {
    const w = backgroundWatch(true, options);
    if (options.ended) w.video.dispatchEvent(new Event("ended"));
    if (!options.intact) w.empty();
    if (options.navigate) w.navigate("ZK3O402wf1c");
    w.load();
    if (options.lateNavigation) w.navigate("ZK3O402wf1c");
    w.metadata(options.duration, options.showingAd);
    w.video.dispatchEvent(new Event("canplay"));
    w.show();
    assert.equal(w.session.on, true);
    assert.equal(w.graph.original.gain.value, 0);
  });
}

test("Safari keeps the restored Off indicator while identifying a muted replacement", async () => {
  for (const duration of [200, 42]) {
    const w = backgroundWatch(true, { disposeOnHide: true, playing: true });
    const { session, video, graph } = w;
    w.empty();
    w.show();
    const states = [];
    session.onChange = s => states.push(s.status);
    w.load();
    for (const ms of [103, 172]) {
      w.advance(ms);
      session.tick();
      assert.equal(session.status, "off");
      assert.equal(video.paused, true);
      assert.equal(graph.original.gain.value, 0, "silence until identity is known");
    }
    assert.ok(states.length && states.every(status => status === "off"));
    w.metadata(duration);
    await flush();
    assert.equal(session.status, duration === 200 ? "off" : "on");
    assert.equal(session.on, duration !== 200);
    assert.equal(graph.original.gain.value, duration === 200 ? 1 : 0);
    assert.equal(video.paused, true);
  }
});

test("a tap before the replacement loads is remembered and stays visible through verification", async () => {
  for (const override of [true, false]) {
    const w = backgroundWatch(true, { override, disposeOnHide: true });
    w.empty();
    w.show();
    w.session.toggle();
    assert.equal(w.session.status, override ? "on" : "off");
    assert.equal(w.session.snapshot().on, override);
    w.load();
    assert.equal(w.session.status, override ? "on" : "off");
    await w.video.play();
    await flush();
    assert.equal(w.video.paused, true);
    w.metadata();
    assert.equal(w.session.on, override);
    assert.equal(w.video.paused, true);
  }
});

test("a tap during Safari metadata verification changes the displayed choice without starting playback", async () => {
  for (const autoStart of [true, false]) {
    const w = backgroundWatch(autoStart, { disposeOnHide: true });
    const { session, video, graph } = w;
    w.empty();
    w.show();
    w.load();
    session.toggle();
    assert.equal(session.status, autoStart ? "on" : "off");
    assert.equal(graph.original.gain.value, 0);
    await video.play();
    await flush();
    assert.equal(video.paused, true, "a queued request cannot play the unknown replacement");
    w.metadata();
    assert.equal(session.on, autoStart);
    assert.equal(graph.original.gain.value, autoStart ? 0 : 1);
    assert.equal(video.paused, true);
    assert.equal(session.intent.wantsPlay, false);
  }
});

test("Safari never carries a Play waiting for speech into the next video", async () => {
  for (const fresh of [false, true]) {
    const w = backgroundWatch(false, { disposeOnHide: true });
    const { video, session } = w;
    w.empty();
    w.show();
    w.load();
    w.metadata();
    video.readyState = 4;
    await video.play();
    await flush();
    assert.equal(session.failure, null);
    assert.equal(session.intent.held, true);
    assert.equal(session.intent.wantsPlay, true);

    w.navigate("second");
    if (fresh) {
      video.src = "blob:c";
      await video.play();
      video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: true } }));
    }
    w.load("blob:c");
    w.metadata(135);
    await flush();
    assert.equal(session.on, false);
    assert.equal(video.paused, !fresh);
    assert.equal(session.intent.wantsPlay, fresh);
  }
});

test("Safari never releases an error's Play request into a replacement or automatic fallback", async () => {
  for (const change of ["before metadata", "after metadata", "shorter", "another video"]) {
    const w = backgroundWatch(false, { disposeOnHide: true });
    const { session, video } = w;
    w.empty();
    w.show();
    w.load();
    if (change === "after metadata") w.metadata();
    session.fail("codec");
    await video.play();
    await flush();
    assert.equal(session.intent.wantsPlay, true);
    if (change === "another video") w.navigate("second");
    if (change.endsWith("metadata")) w.load("blob:c");
    w.metadata(change === "shorter" ? 15 : 200);
    await flush();
    assert.equal(video.paused, true, change);
    assert.equal(session.intent.wantsPlay, false, change);
  }
});

test("Safari can report an infinite duration before the restored watch video's real length", async () => {
  for (const autoStart of [false, true]) {
    const w = backgroundWatch(autoStart, { disposeOnHide: true });
    const { session, video } = w;
    w.empty();
    w.show();
    w.load();
    await video.play();
    await flush();
    w.metadata(Infinity);
    assert.equal(video.paused, true);
    assert.equal(video.muted, true);
    video.duration = 200;
    video.dispatchEvent(new Event("durationchange"));
    assert.equal(session.on, !autoStart);
    assert.equal(video.muted, !autoStart);
    assert.equal(video.paused, true);
  }
});

test("Safari remembers Play during a restore error until the user decides about original sound", async () => {
  for (const action of ["before metadata", "after metadata", "cancelled"]) {
    const w = backgroundWatch(false, { disposeOnHide: true });
    const { video, session } = w;
    w.empty();
    w.show();
    w.load();
    session.fail("codec");
    await video.play();
    await flush();
    if (action === "cancelled") video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: false } }));
    if (action !== "before metadata") w.metadata();
    assert.equal(video.paused, true);
    assert.equal(video.muted, true);
    session.turnOff();
    if (action === "before metadata") w.metadata();
    await flush();
    assert.equal(video.paused, action === "cancelled", action);
    assert.equal(video.muted, false);
  }
});

for (const failure of ["missed", "codec"]) {
  test(`Safari keeps playback paused if restoration fails before metadata (${failure})`, async () => {
    const w = backgroundWatch(false, { disposeOnHide: true, playing: true });
    const { video, session, engine } = w;
    w.empty();
    w.show();
    if (failure === "missed") w.capture.urls.delete("blob:b");
    w.load();
    if (failure === "missed") {
      w.advance(2100);
      session.tick();
    } else {
      engine.deliver({ type: "unsupported", reason: "codec", streamId: session.workerId });
    }
    assert.equal(session.failure?.reason, failure);
    if (failure === "missed") session.tick(); // another tick can precede metadata
    assert.equal(session.intent.held, true);
    w.metadata();
    video.readyState = 4;
    await video.play();
    await flush();
    assert.equal(session.status, "failed");
    assert.equal(video.paused, true, "Play alone cannot advance a silent video");
    assert.equal(video.muted, true);
    session.turnOff();
    await flush();
    assert.equal(video.paused, false, "Play original sound still works");
    assert.equal(video.muted, false);
  });
}

test("Safari resumes Web Audio on a restored Play request before the native event, never for a canceled start", async () => {
  const w = backgroundWatch(false, { disposeOnHide: true, playing: true });
  const { video, session, env } = w;
  await flush();
  w.empty();
  w.show();
  w.load();
  const count = env.audioRequests ?? 0;
  await video.play();
  await flush();
  assert.equal(env.audioRequests ?? 0, count, "metadata still pending");
  w.metadata();
  video.paused = false;
  video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: true } }));
  assert.equal(env.audioRequests, count + 1);
  assert.equal(session.intent.wantsPlay, true);
});

// The player's initial seek on a restored blob can still be pending when
// Play is tapped, even though the target has been buffered for 13 seconds.
function pendingHomeSeek(target = 45.970, delay = 6) {
  const w = backgroundWatch(false, { disposeOnHide: true, playing: true });
  const { video, session, graph, advance, engine } = w;
  video.dispatchEvent(new Event("emptied"));
  advance(60825);
  w.show();
  w.load();
  video.readyState = 1;
  w.metadata();
  const writes = [];
  let position = target;
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => position,
    set(value) {
      writes.push(value);
      position = value;
      video.seeking = true;
      queueMicrotask(() => video.dispatchEvent(new Event("seeking")));
    },
  });
  video.buffered = { length: 1, start: () => 44.667, end: () => 69.667 };
  video.seekable = { length: 1, start: () => 0, end: () => video.duration };
  advance(delay);
  video.seeking = true;
  video.dispatchEvent(new Event("seeking"));
  for (const k of [3, 4]) engine.deliver({ ...chunk(k), streamId: session.workerId });
  const tick = (ms) => {
    advance(ms);
    graph.ctx.currentTime += ms / 1000;
    session.tick();
  };
  const play = async () => {
    await video.play();
    await flush();
    tick(40);
    await flush();
  };
  const finish = () => {
    video.seeking = false;
    video.readyState = 4;
    video.dispatchEvent(new Event("seeked"));
  };
  return { ...w, writes, tick, play, finish, move(ms) { position += ms / 1000; } };
}

test("Safari retries a stuck Home seek once at the exact position after Play, then preserves first speech", async () => {
  const { video, session, graph, started, writes, tick, play, finish, move, poll } = pendingHomeSeek();
  tick(13570);
  assert.equal(video.paused, true);
  assert.deepEqual(writes, []);
  await play();
  tick(1250);
  assert.equal(video.paused, false);
  assert.deepEqual(writes, []);
  tick(250);
  await flush();
  assert.deepEqual(writes, [45.970]);
  assert.equal(video.muted, true);
  assert.equal(session.intent.held, false);
  assert.equal(started.length, 0);
  finish();
  video.dispatchEvent(new Event("playing"));
  assert.equal(started.length, 0);
  move(25);
  graph.ctx.currentTime += 0.025;
  poll();
  assert.equal(started.length, 2);
  assert.ok(Math.abs(grid.chunkStart(3) + started[0].offset - 45.985) < 0.001);
  tick(6000);
  assert.equal(session.failure, null);
  assert.deepEqual(writes, [45.970]);
});

test("Safari offers reload without looping or exposing the original when a Home seek never finishes", async () => {
  const { video, session, graph, writes, reloads, tick, play, started } = pendingHomeSeek(45.903);
  tick(13221);
  await play();
  tick(1500);
  await flush();
  tick(2750);
  assert.equal(session.failure, null);
  tick(250);
  await flush();
  tick(26000);
  assert.deepEqual(writes, [45.903]);
  assert.equal(session.failure?.action, "reload");
  assert.equal(video.paused, true);
  assert.equal(video.muted, true);
  assert.equal(graph.original.gain.value, 0);
  assert.equal(started.length, 0);
  assert.deepEqual(reloads, []);
});

test("Safari leaves a completed Home seek and later ordinary seeks alone", async () => {
  for (const complete of [true, false]) {
    const w = pendingHomeSeek(46.205, complete ? 8 : 5000);
    if (complete) {
      w.tick(78);
      w.finish();
      w.video.seeking = true;
      w.video.dispatchEvent(new Event("seeking"));
    }
    await w.play();
    w.tick(2000);
    w.tick(5000);
    assert.deepEqual(w.writes, []);
    assert.equal(w.session.failure, null);
  }
});

test("Safari abandons a pending Home retry when playback, source or target changes", async () => {
  for (const change of [
    w => w.video.pause(),
    w => { w.env.document.hidden = true; w.env.window.dispatchEvent(new Event("visibilitychange")); },
    w => { w.video.volume = 0; },
    w => { w.video.ended = true; },
    w => { w.video.closest = () => null; },
    w => w.navigate("other"),
    w => w.move(100),
    w => { w.video.src = "blob:c"; },
    w => w.load("blob:c"),
    w => w.session.turnOff(),
    w => w.session.dispose(),
  ]) {
    const w = pendingHomeSeek();
    await w.play();
    w.tick(1000);
    change(w);
    await flush();
    w.tick(2500);
    w.tick(5000);
    assert.deepEqual(w.writes, [], String(change));
    assert.equal(w.session.failure, null, String(change));
  }
});

test("Safari leaves network buffering alone and counts only continuous time with a seekable buffer", async () => {
  const w = pendingHomeSeek();
  await w.play();
  w.tick(1250);
  for (const key of ["buffered", "seekable"]) {
    w.video[key].length = 0;
    w.tick(5000);
    w.video[key].length = 1;
    w.tick(250);
    w.tick(1250);
    assert.deepEqual(w.writes, []);
    assert.equal(w.session.failure, null);
  }
  w.tick(250);
  assert.deepEqual(w.writes, [45.970]);
  w.video.pause();
  await flush();
  w.tick(5000);
  assert.equal(w.session.failure, null);
});

test("Safari only retries once playback is ready, even after a delayed clock and a rejected seek", async () => {
  const { video, graph, tick, play, session, reloads } = pendingHomeSeek();
  let attempts = 0;
  Object.defineProperty(video, "currentTime", {
    get: () => 45.970,
    set() { attempts++; throw new Error("seek rejected"); },
  });
  graph.ctx.state = "suspended";
  await play();
  tick(6000);
  assert.equal(attempts, 0);
  assert.equal(session.failure, null);
  graph.ctx.state = "running";
  tick(1);
  tick(40);
  await flush();
  tick(1500);
  assert.equal(attempts, 1);
  assert.equal(session.failure?.action, "reload");
  assert.equal(video.paused, true);
  assert.deepEqual(reloads, []);
});

// Recreate the iPhone timing with ready chunks and an AudioContext that
// reports "running" even when its clock does not advance.
function restoredWatch() {
  const w = backgroundWatch(false, { disposeOnHide: true, playing: true });
  w.video.dispatchEvent(new Event("emptied"));
  w.advance(180000);
  w.show();
  w.load();
  w.video.currentTime = 46.433;
  w.metadata();
  w.video.readyState = 4;
  for (const k of [3, 4]) w.engine.deliver({ ...chunk(k), streamId: w.session.workerId });
  w.advance(8000);
  w.session.tick();
  return w;
}

test("Safari lets go of the audio device when hiding discards the source, before any sleep timer", () => {
  const { env, video } = backgroundWatch(false, { disposeOnHide: true });
  assert.equal(video.paused, true);
  assert.equal(env.releases, 1);
});

test("Safari waits at the recovered position for a moving audio clock, even after a restart resolves", async () => {
  const { session, video, graph, started, env, advance } = restoredWatch();
  await video.play();
  await flush();
  assert.equal(video.paused, true, "a prepared chunk alone is not enough");
  assert.equal(video.muted, true);
  assert.equal(session.intent.held, true);
  assert.equal(session.status, "buffering");
  assert.equal(started.length, 0);
  advance(250);
  session.tick();
  await flush();
  assert.deepEqual(env.restarts, [false]);
  assert.equal(video.paused, true, "resume() may resolve before the clock moves");
  graph.ctx.currentTime += 0.05;
  session.tick();
  await flush();
  assert.equal(video.paused, false, "one Play request is enough");
  assert.equal(session.intent.held, false);
  assert.equal(video.muted, true);
  video.dispatchEvent(new Event("playing"));
  assert.equal(started.length, 0, "playing alone does not advance the picture");
  video.currentTime += 0.025;
  graph.ctx.currentTime += 0.025;
  session.tick();
  assert.ok(Math.abs(grid.chunkStart(3) + started[0].offset - 46.448) < 0.001, "first 15 ms spent confirming progress");
});

async function waitingForPicture() {
  const w = restoredWatch();
  await w.video.play();
  await flush();
  w.graph.ctx.currentTime = 0.05;
  w.session.tick();
  await flush();
  w.video.dispatchEvent(new Event("playing"));
  return w;
}

for (const lag of [43, 54, 74]) {
  test(`Safari does not repeat speech when playing precedes progress by ${lag} ms`, async () => {
    const { session, video, graph, started, advance, poll, polling } = await waitingForPicture();
    const at = video.currentTime;
    const move = (ms, media) => {
      advance(ms);
      graph.ctx.currentTime += ms / 1000;
      video.currentTime += media / 1000;
      poll();
    };
    move(21, 21); // short false start before the picture settles
    move(lag, 0.3);
    move(4, 4);
    assert.ok(started.length, "the voice starts without waiting for the 250 ms tick");
    for (let i = 0; i < 10; i++) {
      move(250, 250);
      session.tick();
    }
    const position = ({ source, offset, when }) => {
      const k = source.buffer === session.chunks.get(3).buffer ? 3 : 4;
      return grid.chunkStart(k) + offset - when;
    };
    const replay = (position(started[0]) - position(started.at(-1))) * 1000;
    assert.ok(Math.abs(replay) < 1, `voice jumped back ${replay.toFixed(1)} ms`);
    assert.ok(started[0].when >= 0.05 + lag / 1000, "speech did not run ahead of the picture");
    assert.ok(grid.chunkStart(3) + started[0].offset - at < 0.02, "first speech preserved");
    assert.equal(polling(), false);
    assert.equal(video.paused, false);
  });
}

test("Safari stops polling a stalled return and starts once when progress arrives", async () => {
  const { video, graph, started, advance, poll, polling } = await waitingForPicture();
  assert.equal(polling(), true);
  advance(500);
  graph.ctx.currentTime += 0.5;
  poll();
  assert.equal(polling(), false);
  assert.equal(started.length, 0);
  video.currentTime += 0.03;
  video.dispatchEvent(new Event("timeupdate"));
  assert.equal(started.length, 2, "the current and next chunk");
  video.dispatchEvent(new Event("playing"));
  assert.equal(started.length, 2, "a queued event must not start them again");
});

test("Safari abandons the picture check on pause, seek, turn off, source change or disposal", async () => {
  for (const stop of [
    ({ video }) => video.pause(),
    ({ video }) => { video.seeking = true; video.dispatchEvent(new Event("seeking")); },
    ({ session }) => session.turnOff(),
    w => w.load("blob:c"),
    ({ session }) => session.dispose(),
  ]) {
    const w = await waitingForPicture();
    assert.equal(w.polling(), true);
    stop(w);
    await flush();
    assert.equal(w.polling(), false);
    w.video.currentTime += 0.1;
    w.poll();
    assert.equal(w.started.length, 0);
  }
});

test("Safari checks the restored picture at the selected speed and still corrects genuine drift", async () => {
  const { video, session, graph, started, advance, poll } = await waitingForPicture();
  video.preservesPitch = false;
  video.playbackRate = 2;
  video.dispatchEvent(new Event("ratechange"));
  video.currentTime += 0.025;
  poll();
  assert.equal(started.length, 0);
  video.currentTime += 0.025;
  poll();
  assert.equal(started[0].source.playbackRate.value, 2);
  const anchor = session.anchor;
  for (let i = 0; i < 2; i++) {
    advance(250);
    graph.ctx.currentTime += 0.25;
    video.currentTime += 0.42;
    session.tick();
  }
  assert.notEqual(session.anchor, anchor);
  assert.equal(session.anchor.media, video.currentTime);
});

test("Safari keeps a user pause during the clock check and does not restart on a later healthy Play", async () => {
  const { video, graph, env, session, advance } = restoredWatch();
  await video.play();
  await flush();
  video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: false } }));
  advance(5000);
  session.tick();
  graph.ctx.currentTime += 0.1;
  session.tick();
  await flush();
  assert.equal(video.paused, true);
  assert.equal(session.intent.held, false);
  assert.equal(env.restarts, undefined);
  await video.play();
  await flush();
  graph.ctx.currentTime += 0.05;
  session.tick();
  await flush();
  assert.equal(video.paused, false);
  assert.equal(env.restarts, undefined);
});

test("Safari needs fresh clock movement after Play even if the context moved while paused", async () => {
  const { video, graph, session, env, advance } = restoredWatch();
  graph.ctx.currentTime += 1;
  await video.play();
  await flush();
  assert.equal(video.paused, true);
  advance(40);
  graph.ctx.currentTime += 0.04;
  session.tick();
  await flush();
  assert.equal(video.paused, false);
  assert.equal(env.restarts, undefined);
  video.pause();
  await flush();
  await video.play();
  await flush();
  assert.equal(video.paused, false, "ordinary pause and play does not repeat this check");
});

test("Safari never lets a restored video run silently through failed audio restarts", async () => {
  const { video, session, env, started, advance } = restoredWatch();
  await video.play();
  await flush();
  for (let i = 0; i < 10 && !session.failure; i++) {
    advance(250);
    session.tick();
    await flush();
    assert.equal(video.paused, true);
    assert.equal(video.muted, true);
  }
  assert.deepEqual(env.restarts, [false, true]);
  assert.equal(session.failure?.reason, "audio");
  assert.equal(started.length, 0);
});

test("a capture update before Safari delivers emptied cannot release an old hold into play", async () => {
  const { video, session, advance } = backgroundWatch(false, { disposeOnHide: true, playing: true });
  const plays = [];
  video.addEventListener("play", () => plays.push(video.muted));
  video.currentSrc = "";
  session.checkSource();
  advance(60000);
  session.tick();
  await flush();
  assert.deepEqual(plays, []);
  assert.equal(video.paused, true);
  assert.equal(session.intent.held, false);
  assert.equal(session.failure, null);
});

test("after visible playback Safari restores the choice only for the same watch video", () => {
  for (const autoStart of [false, true]) for (const same of [true, false]) {
    const w = backgroundWatch(autoStart);
    w.show();
    w.video.paused = false;
    w.video.currentTime++;
    w.video.dispatchEvent(new Event("timeupdate"));
    assert.equal(w.session.on, !autoStart);
    w.empty();
    w.load();
    if (!same) w.navigate("second");
    w.metadata();
    assert.equal(w.session.on, same ? !autoStart : autoStart);
    assert.equal(w.video.muted, w.session.on);
  }
});

test("Safari keeps a manual On choice during recovery but uses default Off for another video", () => {
  const w = backgroundWatch(false);
  w.empty();
  w.load();
  assert.equal(w.graph.original.gain.value, 0);
  w.navigate("ZK3O402wf1c");
  w.metadata();
  assert.equal(w.session.on, false);
  assert.equal(w.graph.original.gain.value, 1);
});

test("a new choice takes priority during recovery", () => {
  const w = backgroundWatch(false);
  w.empty();
  w.load();
  w.session.turnOff();
  w.metadata();
  w.show();
  assert.equal(w.session.on, false);
  assert.equal(w.graph.original.gain.value, 1);
});

test("in Safari, logical user mute drives output gain and hidden paused tabs release the engine and the sound quickly", async () => {
  const doc = { hidden: true };
  const { session, video, graph, engine, env, advance } = sessionSandbox({
    safari: true,
    document: doc,
    video: { currentTime: 3, muted: true, volume: 0.75, dataset: { musiclessUserMuted: "0" } },
  });
  assert.equal(graph.output.gain.value, 0.75, "native muted does not mute separated output when logical user is unmuted");
  assert.equal(session.attached, true);
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  video.pause();
  await flush();
  session.tick();
  advance(6000);
  session.tick();
  assert.equal(session.attached, false, "hidden paused Safari tab sleeps after 5 s");
  assert.equal(env.releases, 1, "and lets go of the sound before iOS can suspend it");
});

test("in Safari, a video that can be heard goes on in a hidden tab, and one paused there stays paused", async () => {
  const doc = { hidden: false };
  const { session, video, engine } = sessionSandbox({ safari: true, document: doc, video: { currentTime: 3 } });
  for (const k of [0, 1]) engine.deliver({ ...chunk(k), streamId: session.workerId });
  await flush();
  // WebKit pauses a muted video as its page is hidden, and plays it again as it shows.
  const setHidden = async (hidden) => {
    if (hidden) video.pause();
    else video.play();
    doc.hidden = hidden;
    doc.dispatchEvent(new Event("visibilitychange"));
    await flush();
  };
  await setHidden(true);
  assert.equal(video.paused, false, "plays on");
  video.pause(); // the user, with the keyboard's media key
  await flush();
  await setHidden(false);
  assert.equal(video.paused, true, "still paused back in the tab");
  video.play();
  await flush();
  video.dataset.musiclessUserMuted = "1";
  await setHidden(true);
  assert.equal(video.paused, true, "one the user muted is left to Safari");
});

test("in Safari, a tab asleep before it was hidden lets go of the sound too", async () => {
  const doc = { hidden: false };
  const { session, video, engine, env, advance } = sessionSandbox({ safari: true, document: doc, video: { currentTime: 3 } });
  for (const k of [0, 1]) engine.deliver({ ...chunk(k), streamId: session.workerId });
  await flush();
  video.pause();
  await flush();
  session.tick();
  advance(31000);
  session.tick();
  assert.equal(session.asleep, true);
  assert.equal(env.releases ?? 0, 0, "nothing is let go of while the page is in front");
  doc.hidden = true;
  session.tick();
  assert.equal(env.releases, 1);
});

test("in Safari, a tab whose video plays its original sound lets go of ours when it is hidden", () => {
  const doc = { hidden: false };
  const { session, env } = sessionSandbox({ safari: true, document: doc });
  session.turnOff();
  session.tick();
  assert.equal(env.releases ?? 0, 0, "nothing is let go of while the page is in front");
  doc.hidden = true;
  session.tick();
  assert.equal(env.releases, 1);
});

test("in Safari, a frozen AudioContext clock restarts at 1x and 0.5x without false positives, and fails closed past the retry cap", async () => {
  for (const rate of [1, 0.5]) {
    const { session, video, graph, engine, env, advance } = sessionSandbox({
      safari: true,
      video: { currentTime: 3, playbackRate: rate, muted: false, volume: 1 },
    });
    engine.deliver({ ...chunk(0), streamId: session.workerId });
    engine.deliver({ ...chunk(1), streamId: session.workerId });
    session.tick();
    assert.equal(session.sources.size > 0, true);

    // Rapid ticks within a single audio buffer must NOT falsely refresh.
    for (let i = 0; i < 4; i++) {
      advance(10);
      video.currentTime += 0.01 * rate;
      session.tick();
    }
    assert.equal(env.refreshed ?? 0, 0, `no false refresh on rapid ticks (${rate}x)`);

    // Sustained 1 s with AudioContext.currentTime stuck at 0 while video plays
    // (including intervening drift resyncs) restarts the context, with the
    // video paused meanwhile.
    for (let i = 0; i < 4; i++) {
      advance(250);
      video.currentTime += 0.25 * rate;
      session.tick();
    }
    assert.deepEqual(env.restarts, [false], `restarted the frozen AudioContext at ${rate}x`);
    assert.equal(video.paused, true, "nothing plays while it restarts");
    assert.notEqual(session.status, "blocked", "and the user is not asked for a click");
    await flush();
    assert.equal(video.paused, false, "the video goes on");
    assert.equal(env.refreshed ?? 0, 0, "on the same context");

    // If it remains frozen, a fresh context is tried once, then it fails closed.
    for (let i = 0; i < 12 && !session.failure; i++) {
      advance(250);
      if (!video.paused) video.currentTime += 0.25 * rate;
      session.tick();
      await flush();
      if (env.restarts.length === 2 && session.anchor) assert.equal(session.anchor.context, graph.ctx, "anchor on the fresh context");
    }
    assert.deepEqual(env.restarts, [false, true], `capped the restarts at ${rate}x`);
    assert.equal(session.failure?.reason, "audio", `failed closed after persistent frozen clock at ${rate}x`);
  }
});

// A short Safari chunk can be scheduled for the next window while we are
// still hearing the previous one. Both should stay on the audio clock.
function safariChunks(time = 46.18) {
  const w = sessionSandbox({ safari: true, video: { paused: true, currentTime: time } });
  const deliver = (k, short = false) => w.engine.deliver({
    ...chunk(k), streamId: w.session.workerId, short, cut: short ? grid.chunkStart(k) + 10 : Infinity,
  });
  const k = grid.chunkIndex(time);
  deliver(k);
  deliver(k + 1, true);
  w.video.paused = false;
  w.video.dispatchEvent(new Event("play"));
  return { ...w, k, deliver };
}

for (const current of [false, true]) {
  test(`finishing the ${current ? "active" : "next"} Safari chunk does not move the voice`, () => {
    const { session, graph, video, started, k, deliver } = safariChunks();
    const anchor = session.anchor;
    const playing = session.sources.get(k);
    const partial = session.sources.get(k + 1);
    graph.ctx.currentTime = current ? 2 : 0.5;
    video.currentTime += graph.ctx.currentTime + 0.011;
    deliver(k + 1);
    assert.equal(session.sources.get(k), playing, "unrelated audio stays scheduled");
    assert.equal(session.anchor, anchor);
    const full = started.at(-1);
    assert.notEqual(full.source, partial);
    assert.ok(Math.abs(grid.chunkStart(k + 1) + full.offset - full.when - anchor.media) < 1e-6);
    assert.ok(partial.stopped <= full.when);
    if (current) assert.equal(partial.stopped, full.when);
    partial.onended();
    assert.equal(session.sources.get(k + 1), full.source);
  });
}

for (const error of [-0.03325, -0.0167, 0.021]) {
  test(`Safari corrects ${error * 1000} ms of persistent drift without jumping`, () => {
    const { session, graph, video, advance, k, deliver, started } = safariChunks(42);
    const first = session.sources.get(k);
    const next = session.sources.get(k + 1);
    const tick = () => {
      advance(250);
      graph.ctx.currentTime += 0.25;
      video.currentTime = 42 + graph.ctx.currentTime + error;
      session.tick();
    };
    for (let i = 0; i < 8; i++) tick();
    assert.equal(session.sources.get(k), first, "no restart in the middle of speech");
    const [[speed, from], [normal, end]] = first.playbackRate.events;
    assert.equal(normal, 1);
    assert.ok(Math.abs(1 - speed) <= 0.005);
    assert.ok(Math.abs((speed - 1) * (end - from) - error) < 1e-6);
    assert.ok(next.stopped < end, "the next chunk is retimed");
    tick();
    deliver(k + 1);
    const full = started.at(-1);
    const boundary = grid.chunkStart(k + 1);
    assert.ok(Math.abs(42 + from + (full.when - from) * speed - boundary) < 1e-6);
    assert.equal(full.source.playbackRate.value, speed);
    assert.deepEqual(full.source.playbackRate.events, [[1, end]]);
    for (let i = 0; i < 44; i++) tick();
    assert.ok(Math.abs(session.recentDrift.at(-1)) < 1e-6);
    assert.equal(session.sources.get(k + 1), full.source);
    assert.equal(video.playbackRate, 1);
  });
}

test("Safari play and playing share one voice even if the picture moves between events", () => {
  const { session, video, graph, started, k } = safariChunks(40.284);
  const first = session.sources.get(k);
  const count = started.length;
  graph.ctx.currentTime += 0.006;
  video.currentTime += 0.027;
  video.dispatchEvent(new Event("playing"));
  assert.equal(session.sources.get(k), first);
  assert.equal(started.length, count);
  video.dispatchEvent(new Event("waiting"));
  assert.equal(session.sources.size, 0);
  video.dispatchEvent(new Event("playing"));
  assert.ok(session.sources.get(k));
  assert.notEqual(session.sources.get(k), first);
});

// On iPhone the picture can still stall after a rewind, even if the user
// paused during processing and waited several seconds before pressing Play.
for (const [pause, stall, firstCheck, hold = 700] of [
  ["queued pause", 76, 100, 30], ["waiting", 76, 100, 200],
  ["automatic", 74, 210], ["automatic", 76, 70],
  ["before seeked", 76, 19], ["before seeked", 91, 123], ["after seeked", 76, 70],
]) {
  test(`Safari keeps the seek correction on a ${stall} ms stall (${pause})`, async () => {
    const { video, session, graph, advance, deliver } = safariChunks(112.6);
    deliver(5); // the next chunk is cached, the one containing 56.2 s is not
    Object.assign(video, { currentTime: 56.2, seeking: true });
    video.dispatchEvent(new Event("seeking"));
    // With a short hold, the browser delivers its pause after release.
    if (pause !== "queued pause") await flush();
    assert.ok(video.paused && session.intent.held);
    const pauseWhileHeld = () => video.dispatchEvent(new CustomEvent("musicless:playback-intent", { detail: { playing: false } }));
    if (pause === "before seeked") pauseWhileHeld();
    video.seeking = false;
    video.dispatchEvent(new Event("seeked"));
    if (pause === "after seeked") pauseWhileHeld();
    advance(hold);
    graph.ctx.currentTime = hold / 1000;
    deliver(4);
    await flush();
    if (pause === "before seeked" || pause === "after seeked") {
      advance(5500);
      graph.ctx.currentTime = 6.2;
      session.tick();
      assert.ok(video.paused && !session.intent.wantsPlay);
      assert.equal(session.sources.size, 0, "silent until Play");
      await video.play();
      await flush();
    }
    if (pause === "waiting") video.dispatchEvent(new Event("waiting"));
    video.dispatchEvent(new Event("playing"));
    assert.equal(video.paused, false);
    const start = graph.ctx.currentTime * 1000;
    const position = () => {
      const { ctx, media, correction, rate } = session.anchor;
      const dt = graph.ctx.currentTime - ctx;
      return media + dt * (dt < 0 && correction ? correction : rate);
    };
    assert.ok(Math.abs(position() - 56.2) < 0.001);
    for (let ms = firstCheck; ms < 4600; ms += 250) {
      advance(ms === firstCheck ? ms : 250);
      graph.ctx.currentTime = (start + ms) / 1000;
      video.currentTime = 56.2 + Math.max(0, ms - stall) / 1000;
      const before = position();
      session.tick();
      assert.ok(Math.abs(position() - before) < 0.001, "speech must not jump back");
    }
    assert.ok(Math.abs(position() - video.currentTime) < 0.005);
    assert.equal(session.pendingSeek, false, "the next Play is no longer a seek");
  });
}

// Samples from the iPhone. The picture can stop a second time, several
// hundred milliseconds after the new speed has taken effect.
for (const [action, rate, samples] of [
  ["seek", 1, [[34, 0], [106, 24.5], [255, 172.9], [507, 425], [757, 675]]],
  ["speed up", 1.5, [[60, 17.5], [203, 230.5], [312, 393.2], [383, 393.2], [519, 574.7], [769, 949.7]]],
  ["slow down", 1, [[33, 16.3], [141, 108.5], [214, 120.7], [250, 145.1], [505, 400.4], [755, 650.4]]],
]) {
  test(`Safari keeps the speech position across a temporary clock stop after ${action}`, () => {
    const start = action === "seek" ? 60 : rate === 1 ? 57.196 : 50.4842;
    const { session, graph, video, advance, k, deliver } = safariChunks(start);
    if (action === "seek") {
      video.seeking = true;
      video.dispatchEvent(new Event("seeking"));
      video.seeking = false;
      video.dispatchEvent(new Event("seeked"));
    } else {
      video.playbackRate = rate;
      video.dispatchEvent(new Event("ratechange"));
    }
    video.dispatchEvent(new Event("playing"));
    const position = () => {
      const { ctx, media, correction } = session.anchor;
      const dt = graph.ctx.currentTime - ctx;
      return media + dt * (dt < 0 && correction ? correction : session.anchor.rate);
    };
    function at(ms, progress) {
      advance(ms - 1000 * graph.ctx.currentTime);
      graph.ctx.currentTime = ms / 1000;
      video.currentTime = start + progress / 1000;
      const before = position();
      session.tick();
      assert.ok(Math.abs(position() - before) < 1e-6, "never replays the speech already heard");
    }
    for (const sample of samples) at(...sample);
    const [end, media] = samples.at(-1);
    assert.ok(session.anchor.correction < rate && session.anchor.correction >= 0.94 * rate);
    assert.ok(session.sources.get(k).fill, "pitch-preserving recovery");
    const beforeUpgrade = position();
    deliver(k + 1);
    assert.ok(Math.abs(position() - beforeUpgrade) < 1e-6, "an extended chunk keeps the clock");
    for (let ms = 250; ms <= 6000; ms += 250) at(end + ms, media + ms * rate);
    assert.ok(Math.abs(position() - video.currentTime) < 0.005);
    assert.ok(graph.ctx.currentTime >= session.anchor.ctx);
    assert.equal(video.playbackRate, rate);
    assert.equal(session.failure, null);
  });
}

for (const delay of [0.012, 0.027, 0.040]) {
  test(`Safari keeps the voice playing while preparing a seek correction for ${delay * 1000} ms`, () => {
    const { session, video, graph: { ctx }, advance, k } = safariChunks(60);
    video.dispatchEvent(new Event("seeked"));
    const old = session.sources.get(k);
    const outgoing = [], incoming = [];
    function observe(bus, fade) {
      bus.gain.setValueAtTime = (value, when) => fade.push([value, when]);
      bus.gain.linearRampToValueAtTime = (value, when) => fade.push([value, when]);
      return bus;
    }
    observe(session.bus, outgoing);
    const makeGain = ctx.createGain;
    ctx.createGain = () => observe(makeGain(), incoming);
    const makeBuffer = ctx.createBuffer;
    let ready;
    ctx.createBuffer = (...args) => {
      if (!ready) {
        ctx.currentTime += delay; // audio continues during the first stretch
        ready = ctx.currentTime;
      }
      return makeBuffer(...args);
    };
    for (const [time, progress] of [[0.299, 0.222], [0.604, 0.526]]) {
      advance((time - ctx.currentTime) * 1000);
      ctx.currentTime = time;
      video.currentTime = 60 + progress;
      session.tick();
    }
    assert.ok(ready && session.sources.get(k).fill);
    const [[, start], [, end]] = outgoing;
    assert.ok(start >= ready, "do not turn down the old voice before the new one is ready");
    assert.ok(end > start && end <= old.stopped);
    assert.deepEqual(outgoing, [[1, start], [0, end]]);
    assert.deepEqual(incoming, [[0, start], [1, end]]);
    assert.equal(session.bus.gain.value, 0, "the new voice starts muted");
    old.onended();
    assert.ok(session.sources.get(k).fill, "the old voice cannot remove the new one");
    assert.ok(Math.abs(session.anchor.media - 63.526) < 1e-6, "meet the original picture clock");
  });
}

test("Safari silences the old voice if preparing a seek correction fails", () => {
  const { session, video, graph: { ctx }, advance, k } = safariChunks(60);
  video.dispatchEvent(new Event("seeked"));
  const old = session.sources.get(k);
  ctx.createBuffer = () => { throw new Error("no buffer"); };
  for (const time of [0.25, 0.5]) {
    advance(250);
    ctx.currentTime = time;
    video.currentTime = 60 + time - 0.08;
    session.tick();
  }
  assert.equal(session.failure?.reason, "error");
  assert.ok(old.stopped && old.stopped <= 0.532);
  assert.equal(session.sources.size, 0);
  assert.equal(session.anchor, null);
});

test("Safari keeps the normal recovery for a long stall or a later loss of sync", () => {
  for (const [delay, loss] of [[0, 0.26], [2, 0.08]]) {
    const { session, video, graph, advance } = safariChunks(42);
    video.dispatchEvent(new Event("seeked"));
    for (const now of [delay + 0.25, delay + 0.5]) {
      advance(250);
      graph.ctx.currentTime = now;
      video.currentTime = 42 + now - loss;
      session.tick();
    }
    assert.equal(session.anchor.media, video.currentTime);
    assert.equal(session.anchor.correction, undefined);
  }
});

test("a pause or another seek stops the Safari recovery immediately", async () => {
  for (const action of ["pause", "seeking"]) {
    const { session, video, graph, advance, k } = safariChunks(42);
    video.dispatchEvent(new Event("seeked"));
    for (const ms of [150, 300, 550]) {
      advance(ms - graph.ctx.currentTime * 1000);
      graph.ctx.currentTime = ms / 1000;
      video.currentTime = 42 + ms / 1000 - (ms < 450 ? 0.06 : 0.10);
      session.tick();
      if (ms < 450) assert.equal(session.anchor.correction, undefined, "let the clock settle");
    }
    const voice = session.sources.get(k);
    assert.ok(voice.fill);
    assert.ok(Math.abs(session.anchor.correction - (1 - 0.10 / 3)) < 1e-6);
    if (action === "pause") await video.pause();
    else {
      video.seeking = true;
      video.dispatchEvent(new Event(action));
    }
    assert.ok(voice.stopped);
    assert.equal(session.sources.size, 0);
    assert.equal(session.anchor, null);
  }
});

test("Safari still corrects a large sync error promptly and ignores an isolated spike", () => {
  const { session, graph, video, advance, k } = safariChunks();
  const first = session.sources.get(k);
  const tick = (error) => {
    advance(250);
    graph.ctx.currentTime += 0.25;
    video.currentTime = 46.18 + graph.ctx.currentTime + error;
    session.tick();
  };
  tick(0.06);
  tick(0);
  tick(-0.06);
  assert.equal(session.sources.get(k), first);
  tick(-0.06);
  assert.notEqual(session.sources.get(k), first);
  assert.equal(session.anchor.media, video.currentTime);
});

test("a pause, seek or speed change during a Safari correction cancels it", async () => {
  for (const action of ["pause", "seek", "speed"]) {
    const { session, video, graph, advance, k } = safariChunks(42);
    for (let i = 1; i <= 8; i++) {
      advance(250);
      graph.ctx.currentTime = i / 4;
      video.currentTime = 42.025 + i / 4;
      session.tick();
    }
    const previous = session.sources.get(k);
    assert.equal(previous.playbackRate.events.length, 2);
    if (action === "speed") {
      video.preservesPitch = false;
      video.playbackRate = 1.5;
      video.dispatchEvent(new Event("ratechange"));
    } else if (action === "seek") {
      video.seeking = true;
      video.dispatchEvent(new Event("seeking"));
      video.currentTime = 45;
      video.seeking = false;
      video.dispatchEvent(new Event("seeked"));
    } else {
      video.pause();
      await flush();
      await video.play();
      await flush();
    }
    assert.ok(previous.stopped < 2.05);
    const current = session.sources.get(k);
    assert.equal(current.playbackRate.value, video.playbackRate);
    assert.deepEqual(current.playbackRate.events, []);
  }
});

test("other browsers and nonstandard speeds retain the usual steady drift correction", () => {
  for (const [safari, rate] of [[false, 1], [true, 1.25]]) {
    const { session, graph, video, engine, advance } = sessionSandbox({
      safari, video: { currentTime: 3, playbackRate: rate, preservesPitch: false },
    });
    engine.deliver({ ...chunk(0), streamId: session.workerId });
    const before = session.sources.get(0);
    for (let i = 1; i <= 8; i++) {
      advance(250);
      graph.ctx.currentTime = i / 4;
      video.currentTime = 3.022 + i * rate / 4;
      session.tick();
    }
    assert.notEqual(session.sources.get(0), before);
    assert.equal(session.anchor.media, video.currentTime);
    assert.equal(session.sources.get(0).playbackRate.value, rate);
  }
});

test("in Safari, a video near the end of its audio takes a short chunk, plays it to its cut, and keeps asking for the whole one", async () => {
  const { session, video, engine, advance } = sessionSandbox({ safari: true, video: { currentTime: 3 } });
  const second = grid.chunkStart(1);
  const deliver = (message) => engine.deliver({ ...message, streamId: session.workerId });
  deliver(chunk(0));
  assert.equal(engine.wants().at(-1).short, false, "chunk 1 has time to load in full");
  const at = (time) => { video.currentTime = time; advance(250); session.tick(); };
  at(second - 3.5);
  assert.equal(engine.wants().at(-1).short, true);
  deliver({ ...chunk(1), short: true, cut: second + 9 });
  assert.equal(engine.wants().at(-1).short, false);
  assert.equal(engine.wants().at(-1).chunks[0].k, 1, "still wanted in full");
  at(second + 1);
  assert.equal(session.intent.held, false);
  at(second + 8.75);
  await flush();
  assert.equal(video.paused, true, "held before the silence past the cut");
  advance(250);
  session.tick();
  assert.equal(engine.wants().at(-1).short, true, "held there, it goes on asking for the part that is there");
  deliver(chunk(1));
  await flush();
  assert.equal(video.paused, false, "the whole chunk plays on");
  assert.notEqual(engine.wants().at(-1).chunks[0].k, 1);
});

test("in Safari, a held video takes a short chunk only once the whole window had time to load; elsewhere never", () => {
  for (const safari of [true, false]) {
    const { session, engine, advance } = sessionSandbox({ safari, video: { currentTime: 3 } });
    session.tick();
    assert.equal(session.intent.held, true);
    assert.equal(engine.wants().some((want) => want.short), false);
    advance(2100);
    session.tick();
    assert.equal(engine.wants().at(-1).short, safari);
  }
});

test("in Safari, a chunk arriving right after AudioContext replacement re-anchors instead of scheduling on the old clock", () => {
  const { session, graph, engine, env, started } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  session.tick();
  graph.ctx.currentTime = 120;
  session.resync();
  assert.equal(session.anchor.ctx, 120);

  // Simulate gesture-triggered refresh between ticks: new ctx starts at 0.
  env.refreshSafariAudio();
  started.length = 0;
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  assert.equal(session.anchor.context, graph.ctx, "re-anchored to fresh context");
  assert.equal(session.anchor.ctx, 0);
  assert.ok(started.every((s) => s.when < 20), "chunks scheduled on the new clock, not minutes ahead");
});

test("in Safari, tick re-asserts native silence if a page script removes the attribute", () => {
  const { session, video } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  assert.equal(video.dataset.musiclessNativeSilence, "1");
  assert.equal(video.muted, true);
  delete video.dataset.musiclessNativeSilence;
  video.muted = false;
  session.tick();
  assert.equal(video.dataset.musiclessNativeSilence, "1");
  assert.equal(video.muted, true);
});

test("in Safari, a context swap after the last source ended clears the stale bus and schedules cleanly", () => {
  const { session, graph, engine, env } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  session.tick();
  assert.equal(session.sources.size, 1);
  // Last source ends naturally, leaving sources empty while this.bus is still set.
  for (const source of session.sources.values()) source.onended();
  assert.equal(session.sources.size, 0);
  assert.notEqual(session.bus, null);

  env.refreshSafariAudio();
  session.resync();
  assert.equal(session.bus.context, graph.ctx, "re-created bus on the fresh AudioContext");
});

test("in Safari, a session whose video missed refresh rebinds its closed AudioContext on the next tick", () => {
  const { session, graph, engine, env } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  session.tick();
  const staleCtx = graph.ctx;
  const freshCtx = env.refreshSafariAudio();
  // Simulate a video that was transiently detached during refreshSafariAudio(),
  // so its graph still holds the closed context until tick() calls routeElement().
  graph.ctx = staleCtx;
  session.tick();
  assert.equal(session.graph.ctx, freshCtx, "rebound closed context via routeElement()");
  assert.notEqual(session.status, "blocked");
});

test("in Safari, a hidden audio-interrupted tab detaches without calling play() and survives a >30 s sleep on wake", async () => {
  for (const viaWake of [false, true]) {
    const doc = { hidden: true };
    let playCalls = 0;
    const { session, video, graph, engine, advance } = sessionSandbox({
      safari: true,
      document: doc,
      video: { currentTime: 3, muted: false, volume: 1 },
    });
    const origPlay = video.play.bind(video);
    video.play = () => { playCalls++; return origPlay(); };

    engine.deliver({ ...chunk(0), streamId: session.workerId });
    session.tick();
    await flush();
    assert.equal(session.attached, true);
    assert.equal(session.intent.held, false, "playing normally before interruption");
    playCalls = 0;

    // Safari interrupts the AudioContext while the tab is hidden -> Musicless holds the video.
    graph.ctx.state = "interrupted";
    session.tick();
    await flush();
    assert.equal(session.intent.held, true);
    assert.equal(video.paused, true);
    assert.equal(session.status, "blocked");

    // After HIDDEN_SLEEP_MS (5 s), the session detaches its engine while keeping the hold.
    advance(6000);
    session.tick();
    assert.equal(session.attached, false, "released engine on hidden interrupted tab");
    assert.equal(session.asleep, true);
    assert.equal(session.intent.held, true, "kept playback hold while dormant");
    assert.equal(session.intent.wantsPlay, true, "preserved user play intent");

    // Sleeping past HOLD_LIMIT_MS (60 s > 30 s) must NOT call play() while dormant.
    advance(60000);
    session.tick();
    await flush();
    assert.equal(session.attached, false);
    assert.equal(playCalls, 0, "did not resume video while dormant");

    // Returning with a running AudioContext reattaches with a fresh hold deadline
    // (no immediate "slow" failure) and resumes once the worker confirms cached chunks.
    doc.hidden = false;
    graph.ctx.state = "running";
    if (viaWake) session.wake();
    else session.tick();
    assert.equal(session.attached, true, `re-attached on return (viaWake=${viaWake})`);
    assert.equal(session.asleep, false);
    assert.equal(session.failure, null, `fresh hold deadline prevents immediate slow failure (viaWake=${viaWake})`);

    engine.deliver({ type: "checked", streamId: session.workerId, chunks: [0] });
    await flush();
    assert.equal(session.intent.held, false, `resumed playback once chunks confirmed (viaWake=${viaWake})`);
    assert.equal(session.status, "on");
  }
});
