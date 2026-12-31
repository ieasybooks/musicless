import test from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

function makeFakeOrt({ onCreate, onRun } = {}) {
  const created = [];
  const disposedTensors = [];
  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      this.location = "cpu";
      this.disposed = false;
    }
    dispose() {
      this.disposed = true;
      disposedTensors.push(this);
    }
  }
  const ort = {
    env: { wasm: {}, logLevel: "" },
    Tensor: FakeTensor,
    InferenceSession: {
      async create(url, options) {
        if (onCreate) await onCreate(url, options);
        let released = false;
        const session = {
          options,
          get released() { return released; },
          async run(feeds) {
            if (onRun) return onRun(feeds, options);
            const len = feeds.x.data.length;
            const out = new FakeTensor("float32", new Float32Array(len).fill(0.5), feeds.x.dims);
            return { mask: out };
          },
          async release() {
            released = true;
          },
        };
        created.push(session);
        return session;
      },
    },
  };
  return { ort, created, disposedTensors };
}

function makeFakeGpu({ oomOnRun = false } = {}) {
  let destroyed = false;
  let errorQueue = [];
  const device = {
    queue: { onSubmittedWorkDone: async () => {} },
    lost: new Promise(() => {}),
    addEventListener() {},
    pushErrorScope() {
      errorQueue.push(null);
    },
    async popErrorScope() {
      return errorQueue.pop() ?? null;
    },
    destroy() {
      destroyed = true;
    },
    triggerOom() {
      if (errorQueue.length) errorQueue[0] = { message: "vkAllocateMemory failed with VK_ERROR_OUT_OF_DEVICE_MEMORY" };
    },
  };
  const navigator = {
    hardwareConcurrency: 4,
    gpu: {
      async requestAdapter() {
        return {
          limits: { maxBufferSize: 256 * 1024 * 1024 },
          async requestDevice() { return device; },
        };
      },
    },
  };
  return {
    navigator,
    device,
    isDestroyed: () => destroyed,
    oomOnRun,
  };
}

const rewriteModel = (source) => source.replace(/import\.meta\.url/g, '"chrome-extension://test/model.js"');

test("model uses WebGPU when available, disposes tensors, and releases session", async () => {
  const { ort, created, disposedTensors } = makeFakeOrt();
  const { navigator, isDestroyed } = makeFakeGpu();
  const { createModel, INPUT_SHAPE } = load("model.js", {
    ort,
    BINS: 1024,
    FRAMES: 512,
    navigator,
    MessageChannel,
    URL,
    setTimeout,
    clearTimeout,
    performance,
  }, { rewrite: rewriteModel });

  const model = createModel();
  await model.load();
  assert.equal(model.backend, "webgpu");
  assert.equal(created.length, 1);
  assert.equal(created[0].options.executionProviders[0].name, "webgpu");
  assert.equal(created[0].options.executionProviders[0].storageBufferCacheMode, "simple");

  const size = INPUT_SHAPE.reduce((a, b) => a * b, 1);
  const res = await model.run(new Float32Array(size), 0);
  assert.equal(res.mask.length, size);
  assert.equal(disposedTensors.length, 2, "both input and output tensors must be disposed");

  await model.release();
  assert.equal(created[0].released, true);
  assert.equal(isDestroyed(), true);
  assert.equal(model.backend, null);
});

test("model falls back to WASM and retries job when WebGPU fails with OOM", async () => {
  let runs = 0;
  const { navigator, device, isDestroyed } = makeFakeGpu();
  const { ort, created } = makeFakeOrt({
    async onRun(feeds, options) {
      runs++;
      const ep = typeof options.executionProviders[0] === "string"
        ? options.executionProviders[0]
        : options.executionProviders[0].name;
      if (ep === "webgpu") {
        device.triggerOom();
      }
      return { mask: new ort.Tensor("float32", new Float32Array(feeds.x.data.length).fill(0.25), feeds.x.dims) };
    },
  });

  const { createModel, INPUT_SHAPE } = load("model.js", {
    ort,
    BINS: 1024,
    FRAMES: 512,
    navigator,
    MessageChannel,
    URL,
    setTimeout,
    clearTimeout,
    performance,
  }, { rewrite: rewriteModel });

  const model = createModel();
  const size = INPUT_SHAPE.reduce((a, b) => a * b, 1);
  const res = await model.run(new Float32Array(size), 0);

  assert.equal(runs, 2, "should retry once on WASM after WebGPU OOM");
  assert.equal(model.backend, "wasm");
  assert.equal(isDestroyed(), true, "failed WebGPU device must be destroyed");
  assert.equal(created[0].released, true);
  assert.equal(res.mask[0], 0.25);
  await model.release();
});

test("background gpu-status and offscreen creation handle absent and active clients", async () => {
  let onMessage;
  let offscreenCreated = 0;
  let clientList = [];
  const sentMessages = [];

  load("background.js", {
    self: {
      clients: {
        matchAll: async () => clientList,
      },
      addEventListener() {},
    },
    setTimeout,
    chrome: {
      runtime: {
        getURL: (file) => `chrome-extension://test/${file}`,
        onInstalled: { addListener() {} },
        onMessage: { addListener: (fn) => { onMessage = fn; } },
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          return { loaded: true, backend: "webgpu" };
        },
      },
      offscreen: {
        createDocument: async () => {
          offscreenCreated++;
          clientList = [{ url: "chrome-extension://test/offscreen.html", postMessage() {} }];
        },
      },
      storage: { local: { get: async () => ({ engineToken: "tok" }), set: async () => {} } },
    },
  });

  const idleReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "gpu-status" }, {}, resolve), true);
  });
  assert.deepEqual(plain(idleReply), { loaded: false, backend: null });

  const ensureReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "ensure-offscreen" }, {}, resolve), true);
  });
  assert.deepEqual(plain(ensureReply), { ok: true });
  assert.equal(offscreenCreated, 1);

  const activeReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "gpu-status" }, {}, resolve), true);
  });
  await flush();
  assert.deepEqual(plain(activeReply), { loaded: true, backend: "webgpu" });
  assert.deepEqual(plain(sentMessages), [{ type: "offscreen-gpu-status" }]);
});

test("idle WebGPU release reuses healthy GPUDevice on reload to avoid ORT instance leak", async () => {
  const { ort, created } = makeFakeOrt();
  let deviceRequests = 0;
  let destroyed = 0;
  const device = {
    queue: { onSubmittedWorkDone: async () => {} },
    lost: new Promise(() => {}),
    addEventListener() {},
    pushErrorScope() {},
    async popErrorScope() { return null; },
    destroy() { destroyed++; },
  };
  const navigator = {
    hardwareConcurrency: 4,
    gpu: {
      async requestAdapter() {
        return {
          limits: { maxBufferSize: 256 * 1024 * 1024 },
          async requestDevice() {
            deviceRequests++;
            return device;
          },
        };
      },
    },
  };

  let idleCallback = null;
  let idleNotified = 0;
  const fakeSetTimeout = (fn) => {
    idleCallback = fn;
    return 1;
  };
  const fakeClearTimeout = () => { idleCallback = null; };

  const { createModel } = load("model.js", {
    ort,
    BINS: 1024,
    FRAMES: 512,
    navigator,
    MessageChannel,
    URL,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    performance,
  }, { rewrite: rewriteModel });

  const model = createModel({ onIdle: () => { idleNotified++; } });
  await model.load();
  assert.equal(deviceRequests, 1);
  assert.equal(created.length, 1);
  assert.ok(idleCallback, "idle timer should be scheduled");

  // Trigger idle release: session is released, GPUDevice stays alive for reuse.
  await idleCallback();
  assert.equal(created[0].released, true);
  assert.equal(destroyed, 0, "healthy GPUDevice should be kept for reuse");
  assert.equal(model.backend, null);
  assert.equal(idleNotified, 1);

  // Reloading reuses the same GPUDevice instead of requesting a new one.
  await model.load();
  assert.equal(deviceRequests, 1, "must reuse existing healthy GPUDevice");
  assert.equal(created.length, 2);
  assert.equal(created[1].options.executionProviders[0].device, device);

  // Explicit full release destroys the device.
  await model.release();
  assert.equal(destroyed, 1);
});

test("background close-offscreen closes document when idle and skips during recent request", async () => {
  let onMessage;
  let clientList = [{ url: "chrome-extension://test/offscreen.html", postMessage() {} }];
  let closedCount = 0;
  let now = 10_000;
  const FakeDate = { now: () => now };

  load("background.js", {
    Date: FakeDate,
    self: {
      clients: { matchAll: async () => clientList },
      addEventListener() {},
    },
    setTimeout,
    chrome: {
      runtime: {
        getURL: (file) => `chrome-extension://test/${file}`,
        onInstalled: { addListener() {} },
        onMessage: { addListener: (fn) => { onMessage = fn; } },
      },
      offscreen: {
        createDocument: async () => {},
        closeDocument: async () => {
          closedCount++;
          clientList = [];
        },
      },
      storage: { local: { get: async () => ({ engineToken: "tok" }), set: async () => {} } },
    },
  });

  // Recent ensure-offscreen blocks immediate close.
  await new Promise((resolve) => onMessage({ type: "ensure-offscreen" }, {}, resolve));
  const blocked = await new Promise((resolve) => onMessage({ type: "close-offscreen" }, {}, resolve));
  assert.deepEqual(plain(blocked), { ok: false });
  assert.equal(closedCount, 0);

  // After guard window passes, close-offscreen closes the document.
  now += 5000;
  const closed = await new Promise((resolve) => onMessage({ type: "close-offscreen" }, {}, resolve));
  assert.deepEqual(plain(closed), { ok: true });
  assert.equal(closedCount, 1);
});

test("model-worker shuts down when all clients disconnect and handles status without leaking clients", async () => {
  const hostMessages = [];
  let onIdleCb = null;
  let releasedOpts = null;
  const fakeModel = {
    backend: "webgpu",
    busy: false,
    async load() { return 0.1; },
    async release(opts) { releasedOpts = opts; this.backend = null; },
    async run() { return { mask: new Float32Array(4), ms: 1 }; },
  };
  const timers = [];
  const fakeSetTimeout = (fn) => {
    const id = timers.length + 1;
    timers.push({ id, fn, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  const workerSelf = {
    postMessage: (msg) => hostMessages.push(msg),
    onmessage: null,
    onconnect: null,
  };

  load("model-worker.js", {
    self: workerSelf,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    createModel: ({ onIdle } = {}) => {
      onIdleCb = onIdle;
      return fakeModel;
    },
  });

  // One-shot status request replies and closes without registering a client.
  const statusSent = [];
  let statusClosed = false;
  workerSelf.onmessage({
    data: { type: "status" },
    ports: [{
      postMessage: (m) => statusSent.push(m),
      close: () => { statusClosed = true; },
    }],
  });
  assert.deepEqual(plain(statusSent), [{ type: "status", backend: "webgpu" }]);
  assert.equal(statusClosed, true);

  // Connect one client, then disconnect it -> schedules idle-shutdown.
  const clientSent = [];
  let clientClosed = false;
  const clientPort = {
    onmessage: null,
    onmessageerror: null,
    postMessage: (m) => clientSent.push(m),
    close: () => { clientClosed = true; },
  };
  workerSelf.onmessage({ data: { type: "client" }, ports: [clientPort] });
  assert.equal(clientSent[0].type, "handshake-ok");

  await clientPort.onmessage({ data: { type: "disconnect" } });
  assert.equal(clientClosed, true);

  // Fire the scheduled shutdown timer.
  const pending = timers.filter((t) => !t.cleared);
  assert.equal(pending.length, 1);
  await pending[0].fn();
  assert.deepEqual(plain(releasedOpts), { destroyDevice: true });
  assert.deepEqual(plain(hostMessages), [{ type: "idle-shutdown" }]);
  assert.ok(typeof onIdleCb === "function");
});

test("background gpu-status falls back to runtime message when offscreen API is absent (Firefox/Safari)", async () => {
  let onMessage;
  const sentMessages = [];
  let replyPayload = { loaded: true, backend: "webgpu" };

  load("background.js", {
    self: { addEventListener() {} },
    setTimeout,
    chrome: {
      runtime: {
        getURL: (file) => `moz-extension://test/${file}`,
        onInstalled: { addListener() {} },
        onMessage: { addListener: (fn) => { onMessage = fn; } },
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          if (replyPayload instanceof Error) throw replyPayload;
          return replyPayload;
        },
      },
      storage: { local: { get: async () => ({ engineToken: "tok" }), set: async () => {} } },
    },
  });

  const activeReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "gpu-status" }, {}, resolve), true);
  });
  assert.deepEqual(plain(activeReply), { loaded: true, backend: "webgpu" });
  assert.deepEqual(plain(sentMessages), [{ type: "offscreen-gpu-status" }]);

  replyPayload = new Error("Receiving end does not exist");
  const idleReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "gpu-status" }, {}, resolve), true);
  });
  assert.deepEqual(plain(idleReply), { loaded: false, backend: null });
});

test("model.release during an in-flight load cleans up the superseded session and GPUDevice", async () => {
  const resolvers = [];
  const sessions = [];
  const devices = [];
  const ort = {
    env: { wasm: {} },
    Tensor: class { dispose() {} },
    InferenceSession: {
      create: () => new Promise((resolve) => {
        const s = { id: sessions.length + 1, released: false, async release() { this.released = true; } };
        sessions.push(s);
        resolvers.push(() => resolve(s));
      }),
    },
  };
  const { createModel } = load("model.js", {
    ort,
    BINS: 4,
    FRAMES: 4,
    URL,
    performance,
    navigator: {
      hardwareConcurrency: 4,
      gpu: {
        requestAdapter: async () => ({
          limits: {},
          requestDevice: async () => {
            const d = {
              id: devices.length + 1,
              destroyed: false,
              queue: { onSubmittedWorkDone: async () => {} },
              lost: new Promise(() => {}),
              addEventListener() {},
              pushErrorScope() {},
              popErrorScope: async () => null,
              destroy() { this.destroyed = true; },
            };
            devices.push(d);
            return d;
          },
        }),
      },
    },
    console: { info() {}, warn() {} },
    setTimeout: () => 1,
    clearTimeout() {},
  }, { rewrite: rewriteModel });

  const tick = () => new Promise((r) => setTimeout(r, 10));
  const m = createModel();
  const p1 = m.load();
  await tick();
  assert.equal(m.busy, true, "model.busy must be true while load is in flight");

  await m.release({ destroyDevice: true });
  const p2 = m.load();
  await tick();
  assert.equal(resolvers.length, 2);

  resolvers[0]();
  await assert.rejects(p1, /released during load/i);
  assert.equal(sessions[0].released, true, "superseded session must be released");
  assert.equal(devices[0].destroyed, true, "superseded GPUDevice must be destroyed");

  resolvers[1]();
  await p2;
  assert.equal(m.busy, false, "model.busy must clear once load completes");

  await m.release({ destroyDevice: true });
  assert.equal(sessions[1].released, true);
  assert.equal(devices[1].destroyed, true);
});

test("Firefox/Safari manifests strip Chrome-only offscreen permission and package.sh includes WebGPU runtime", async () => {
  const { readFileSync } = await import("node:fs");
  const { firefoxManifest } = await import("../../tools/firefox-manifest.mjs");
  const { safariManifest } = await import("../../tools/safari-manifest.mjs");
  const manifest = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));

  assert.equal(firefoxManifest(manifest).permissions.includes("offscreen"), false);
  assert.equal(safariManifest(manifest).permissions.includes("offscreen"), false);

  const pkg = readFileSync(new URL("../../scripts/package.sh", import.meta.url), "utf8");
  for (const required of [
    "vendor/ort.webgpu.min.mjs",
    "vendor/ort-wasm-simd-threaded.jsep.mjs",
    "vendor/ort-wasm-simd-threaded.jsep.wasm",
    "vendor/ort-wasm-simd-threaded.asyncify.mjs",
    "vendor/ort-wasm-simd-threaded.asyncify.wasm",
  ]) {
    assert.ok(pkg.includes(required), `scripts/package.sh BUILT must include ${required}`);
  }
});
