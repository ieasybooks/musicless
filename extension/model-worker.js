// Single worker holding one copy of the model for every tab (hosted inside
// offscreen.html, or a SharedWorker fallback). Each tab's worker gets its own
// MessagePort here and sends separation requests with a priority: the chunk a
// playing video needs now goes before look-ahead work from any tab.

import { createModel } from "./model.js";

const NO_CLIENTS_SHUTDOWN_MS = 15 * 1000;
const CLIENT_PING_TIMEOUT_MS = 5 * 1000;
const CAN_NOTIFY_HOST = typeof self.postMessage === "function";

const clients = new Set();
const pingTimers = new Map();
let shutdownTimer = null;

function clearShutdownTimer() {
  if (shutdownTimer !== null) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
}

function scheduleShutdown(delay = NO_CLIENTS_SHUTDOWN_MS) {
  if (!CAN_NOTIFY_HOST) return;
  clearShutdownTimer();
  if (clients.size > 0) return;
  shutdownTimer = setTimeout(async () => {
    shutdownTimer = null;
    if (clients.size > 0 || model.busy) return;
    await model.release({ destroyDevice: true });
    if (clients.size > 0 || model.busy) return;
    self.postMessage({ type: "idle-shutdown" });
  }, delay);
}

function removeClient(port) {
  const timer = pingTimers.get(port);
  if (timer !== undefined) {
    clearTimeout(timer);
    pingTimers.delete(port);
  }
  if (!clients.delete(port)) return;
  try { port.close(); } catch {}
  if (clients.size === 0) scheduleShutdown();
}

function pruneDeadClients() {
  if (!CAN_NOTIFY_HOST) return;
  if (clients.size === 0) {
    scheduleShutdown(0);
    return;
  }
  for (const port of [...clients]) {
    if (pingTimers.has(port)) continue;
    const timer = setTimeout(() => {
      pingTimers.delete(port);
      removeClient(port);
    }, CLIENT_PING_TIMEOUT_MS);
    pingTimers.set(port, timer);
    try {
      port.postMessage({ type: "ping" });
    } catch {
      removeClient(port);
    }
  }
}

const model = createModel({ onIdle: pruneDeadClients });

function serve(port) {
  clearShutdownTimer();
  clients.add(port);
  port.onmessage = async ({ data }) => {
    if (data?.type === "disconnect") {
      removeClient(port);
      return;
    }
    if (data?.type === "pong") {
      const timer = pingTimers.get(port);
      if (timer !== undefined) {
        clearTimeout(timer);
        pingTimers.delete(port);
      }
      return;
    }
    if (data?.type === "load") {
      model.load().then(
        (seconds) => port.postMessage({ type: "ready", seconds }),
        (error) => port.postMessage({ type: "failed", message: error.message }),
      );
    } else if (data?.type === "ping") {
      port.postMessage({ type: "pong" });
    } else if (data?.type === "status") {
      port.postMessage({ type: "status", backend: model.backend });
    } else if (data?.type === "run") {
      try {
        const { mask, ms } = await model.run(data.magnitude, data.priority);
        port.postMessage({ type: "result", id: data.id, mask, ms }, [mask.buffer]);
      } catch (error) {
        port.postMessage({ type: "error", id: data.id, message: error.message });
      }
    }
  };
  port.onmessageerror = () => removeClient(port);
  port.postMessage({ type: "handshake-ok" });
}

function replyStatus(port) {
  try { port.postMessage({ type: "status", backend: model.backend }); } catch {}
  try { port.close(); } catch {}
}

self.onmessage = ({ data, ports }) => {
  if (data?.type === "client" && ports[0]) serve(ports[0]);
  else if (data?.type === "status" && ports[0]) replyStatus(ports[0]);
};

self.onconnect = (event) => {
  const connection = event.ports[0];
  connection.onmessage = ({ data, ports }) => {
    if (data?.type === "client" && ports[0]) serve(ports[0]);
    else if (data?.type === "status" && ports[0]) replyStatus(ports[0]);
  };
};
