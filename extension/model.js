// The Spleeter network on ONNX Runtime Web (WebGPU with automatic WASM fallback
// on OOM or device loss), behind a priority queue. Hosted once across all tabs
// and released after an idle period so VRAM returns to the system.

import * as ort from "./vendor/ort.webgpu.min.mjs";
import { BINS, FRAMES } from "./grid.js";

ort.env.wasm.numThreads = (typeof crossOriginIsolated !== "undefined" && crossOriginIsolated)
  ? Math.min(4, navigator.hardwareConcurrency || 4)
  : 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = new URL("./vendor/", import.meta.url).href;
ort.env.logLevel = "error";

const MODEL_URL = new URL("./model/spleeter-2stems.onnx", import.meta.url).href;
const IDLE_RELEASE_MS = 60 * 1000;
const WEBGPU_RETRY_COOLDOWN_MS = 2 * 60 * 1000;
const DESIRED_LIMITS = [
  "maxBufferSize",
  "maxStorageBufferBindingSize",
  "maxStorageBuffersPerShaderStage",
  "maxComputeWorkgroupStorageSize",
  "maxComputeInvocationsPerWorkgroup",
  "maxComputeWorkgroupSizeX",
  "maxComputeWorkgroupSizeY",
  "maxComputeWorkgroupSizeZ",
  "maxComputeWorkgroupsPerDimension",
];

export const INPUT_SHAPE = [2, 1, FRAMES, BINS];

async function requestWebGpuState() {
  if (typeof navigator === "undefined" || !navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const requiredLimits = {};
  for (const key of DESIRED_LIMITS) {
    if (typeof adapter.limits?.[key] === "number") requiredLimits[key] = adapter.limits[key];
  }
  let device;
  try {
    device = await adapter.requestDevice({ requiredLimits });
  } catch {
    device = await adapter.requestDevice();
  }
  let deviceError = null;
  let destroyed = false;
  device.addEventListener("uncapturederror", (event) => {
    event.preventDefault?.();
    if (!destroyed) deviceError ??= event.error || new Error("WebGPU uncaptured device error");
  });
  device.lost.then((info) => {
    if (!destroyed && info.reason !== "destroyed") {
      deviceError ??= new Error(`WebGPU device lost: ${info.message || info.reason}`);
    }
  });
  return {
    device,
    getError: () => deviceError,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      try { device.destroy(); } catch {}
    },
  };
}

async function withWebGpuErrorCheck(state, fn) {
  const { device, getError } = state;
  device.pushErrorScope("out-of-memory");
  device.pushErrorScope("internal");
  device.pushErrorScope("validation");
  let result;
  let thrown = null;
  try {
    result = await fn();
  } catch (error) {
    thrown = error;
  }
  const validation = await device.popErrorScope().catch(() => null);
  const internal = await device.popErrorScope().catch(() => null);
  const oom = await device.popErrorScope().catch(() => null);
  const gpuError = oom || internal || validation || getError();
  if (gpuError) throw new Error(gpuError.message || String(gpuError));
  if (thrown) throw thrown;
  return result;
}

// Yield one macrotask so higher-priority jobs posted during a run can enter
// the queue before the next pick, without setTimeout clamping in hidden frames.
function yieldTurn() {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

// Lower priority values run first; equal priorities run in arrival order.
export function createModel({ onIdle } = {}) {
  let session = null;
  let gpuState = null;
  let backend = null;
  let loading = null;
  let loadGeneration = 0;
  let releasing = null;
  let seconds = null;
  let busy = false;
  let idleTimer = null;
  let webgpuDisabledUntil = 0;
  const queue = []; // in arrival order

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleRelease() {
    clearIdleTimer();
    if (!session) return;
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (busy || queue.length || !session) return;
      // On WASM, releasing the session does not shrink WebAssembly.Memory and
      // only adds reload latency; full cleanup happens when the worker exits.
      // On WebGPU, release the session to free VRAM while keeping the healthy
      // GPUDevice alive so ORT's webgpuRegisterDevice WeakMap reuses the same
      // deviceId instead of leaking a new C++ WebGPU instance on reload.
      if (backend === "webgpu") {
        busy = true;
        try {
          await releaseSession({ destroyDevice: false });
          console.info("[Musicless GPU] Released idle WebGPU model session");
        } finally {
          busy = false;
          if (queue.length) pump();
        }
      }
      if (!busy && !queue.length) {
        try { onIdle?.(); } catch {}
      }
    }, IDLE_RELEASE_MS);
    idleTimer?.unref?.();
  }

  async function releaseSession({ destroyDevice = true } = {}) {
    clearIdleTimer();
    loadGeneration++;
    if (releasing) return releasing;
    const prevSession = session;
    const shouldDestroyGpu = destroyDevice || !!gpuState?.getError();
    const prevGpu = shouldDestroyGpu ? gpuState : null;
    session = null;
    if (shouldDestroyGpu) gpuState = null;
    backend = null;
    loading = null;
    releasing = (async () => {
      if (prevSession) {
        try { await prevSession.release(); } catch {}
      }
      prevGpu?.destroy();
    })().finally(() => {
      releasing = null;
    });
    return releasing;
  }

  async function createWebGpuSession() {
    const reused = gpuState && !gpuState.getError() ? gpuState : null;
    const state = reused || await requestWebGpuState();
    if (!state) return null;
    let created = null;
    try {
      await withWebGpuErrorCheck(state, async () => {
        created = await ort.InferenceSession.create(MODEL_URL, {
          executionProviders: [
            {
              name: "webgpu",
              device: state.device,
              storageBufferCacheMode: "simple",
              defaultBufferCacheMode: "simple",
            },
            "wasm",
          ],
          graphOptimizationLevel: "all",
          preferredOutputLocation: "cpu",
          freeDimensionOverrides: { num_splits: 1 },
        });
        await state.device.queue.onSubmittedWorkDone();
      });
      return { session: created, state };
    } catch (error) {
      if (created) {
        try { await created.release(); } catch {}
      }
      if (gpuState === state) gpuState = null;
      state.destroy();
      throw error;
    }
  }

  async function createWasmSession() {
    return ort.InferenceSession.create(MODEL_URL, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
      freeDimensionOverrides: { num_splits: 1 },
      executionMode: ort.env.wasm.numThreads > 1 ? "parallel" : "sequential",
    });
  }

  function load({ forceWasm = false } = {}) {
    clearIdleTimer();
    if (session && (!forceWasm || backend === "wasm")) {
      scheduleIdleRelease();
      return Promise.resolve(seconds);
    }
    if (!loading) {
      const generation = loadGeneration;
      const task = (async () => {
        if (releasing) await releasing;
        if (generation !== loadGeneration) throw new Error("Model released during load");
        const started = performance.now();
        const tryWebGpu = !forceWasm && performance.now() >= webgpuDisabledUntil;
        let nextSession = null;
        let nextGpuState = null;
        let nextBackend = null;
        if (tryWebGpu) {
          try {
            const result = await createWebGpuSession();
            if (result) {
              nextSession = result.session;
              nextGpuState = result.state;
              nextBackend = "webgpu";
            }
          } catch (err) {
            webgpuDisabledUntil = performance.now() + WEBGPU_RETRY_COOLDOWN_MS;
            console.warn("[Musicless GPU] WebGPU unavailable or out of VRAM, falling back to WASM:", err?.message || err);
          }
        }
        if (generation !== loadGeneration) {
          if (nextSession) {
            try { await nextSession.release(); } catch {}
          }
          if (nextGpuState && nextGpuState !== gpuState) nextGpuState.destroy();
          throw new Error("Model released during load");
        }
        if (!nextSession) {
          nextSession = await createWasmSession();
          nextBackend = "wasm";
          if (generation !== loadGeneration) {
            try { await nextSession.release(); } catch {}
            throw new Error("Model released during load");
          }
        }
        session = nextSession;
        if (nextGpuState) gpuState = nextGpuState;
        backend = nextBackend;
        console.info(
          backend === "webgpu"
            ? "[Musicless GPU] ONNX Runtime WebGPU active"
            : "[Musicless GPU] ONNX Runtime WASM fallback active",
        );
        seconds = (performance.now() - started) / 1000;
        scheduleIdleRelease();
        return seconds;
      })().finally(() => {
        if (loading === task) loading = null;
      });
      loading = task;
    }
    return loading;
  }

  async function runOnce(magnitude) {
    const input = new ort.Tensor("float32", magnitude, INPUT_SHAPE);
    let output = null;
    try {
      const started = performance.now();
      const exec = () => session.run({ x: input });
      output = backend === "webgpu" && gpuState
        ? await withWebGpuErrorCheck(gpuState, exec)
        : await exec();
      const maskTensor = output.mask;
      const data = maskTensor.location === "cpu" ? maskTensor.data : await maskTensor.getData();
      // Copy out so the result can be transferred without touching runtime memory.
      return { mask: new Float32Array(data), ms: performance.now() - started };
    } finally {
      try { input.dispose(); } catch {}
      if (output) {
        for (const tensor of Object.values(output)) {
          try { tensor?.dispose?.(); } catch {}
        }
      }
    }
  }

  async function pump() {
    if (busy) return;
    busy = true;
    clearIdleTimer();
    try {
      while (queue.length) {
        // Let newly posted higher-priority jobs (from any tab) enter the queue before picking.
        await yieldTurn();
        if (backend === "webgpu" && gpuState?.getError()) {
          webgpuDisabledUntil = performance.now() + WEBGPU_RETRY_COOLDOWN_MS;
          await releaseSession();
        }
        try {
          await load();
        } catch (error) {
          for (const job of queue.splice(0)) job.reject(error);
          return;
        }
        clearIdleTimer();
        let best = 0;
        for (let i = 1; i < queue.length; i++) if (queue[i].priority < queue[best].priority) best = i;
        const [job] = queue.splice(best, 1);
        try {
          job.resolve(await runOnce(job.magnitude));
        } catch (error) {
          if (backend === "webgpu") {
            webgpuDisabledUntil = performance.now() + WEBGPU_RETRY_COOLDOWN_MS;
            console.warn("[Musicless GPU] WebGPU run failed, retrying on WASM:", error?.message || error);
            try {
              await releaseSession();
              await load({ forceWasm: true });
              clearIdleTimer();
              job.resolve(await runOnce(job.magnitude));
              continue;
            } catch (wasmError) {
              job.reject(wasmError);
              continue;
            }
          }
          job.reject(error);
        }
      }
    } finally {
      busy = false;
      if (queue.length) pump();
      else scheduleIdleRelease();
    }
  }

  return {
    load,
    release: (options) => releaseSession(options),
    get seconds() {
      return seconds;
    },
    get backend() {
      return backend;
    },
    get busy() {
      return busy || loading !== null || queue.length > 0;
    },
    // magnitude: Float32Array shaped INPUT_SHAPE. Resolves to { mask, ms }.
    run(magnitude, priority) {
      return new Promise((resolve, reject) => {
        queue.push({ magnitude, priority, resolve, reject });
        pump();
      });
    },
  };
}
