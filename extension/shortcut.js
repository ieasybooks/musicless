// Keyboard shortcut for toggling Musicless on the active video.
// Stored in chrome.storage.sync under `videoToggleShortcut` (`null` disables it).

const STORAGE_KEY = "videoToggleShortcut";

export const DEFAULT_SHORTCUT = Object.freeze({
  code: "KeyM",
  altKey: true,
  ctrlKey: false,
  shiftKey: false,
  metaKey: false,
});

const MODIFIER_CODES = new Set([
  "AltLeft", "AltRight",
  "ControlLeft", "ControlRight",
  "ShiftLeft", "ShiftRight",
  "MetaLeft", "MetaRight",
  "OSLeft", "OSRight",
]);

const CODE_LABELS = {
  Space: "Space",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

let current = DEFAULT_SHORTCUT;
let loading = null;
const listeners = new Set();

export function normalizeShortcut(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || typeof value.code !== "string" || !value.code) {
    return DEFAULT_SHORTCUT;
  }
  const normalized = {
    code: value.code,
    altKey: Boolean(value.altKey),
    ctrlKey: Boolean(value.ctrlKey),
    shiftKey: Boolean(value.shiftKey),
    metaKey: Boolean(value.metaKey),
  };
  if (!normalized.altKey && !normalized.ctrlKey && !normalized.shiftKey && !normalized.metaKey) {
    return DEFAULT_SHORTCUT;
  }
  return Object.freeze(normalized);
}

export function getShortcut() {
  return current;
}

export function loadShortcut() {
  loading ??= (async () => {
    let duringRead;
    let hasDuringRead = false;
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "sync" || !(STORAGE_KEY in changes)) return;
        const next = normalizeShortcut(
          changes[STORAGE_KEY].newValue === undefined ? DEFAULT_SHORTCUT : changes[STORAGE_KEY].newValue,
        );
        current = next;
        if (duringRead !== undefined || hasDuringRead) {
          duringRead = next;
          hasDuringRead = true;
          return;
        }
        for (const listener of listeners) listener(current);
      });
      const stored = await chrome.storage.sync.get({ [STORAGE_KEY]: DEFAULT_SHORTCUT });
      current = hasDuringRead ? duringRead : normalizeShortcut(stored[STORAGE_KEY]);
    } catch {
      // Keep default/observed value if storage is unavailable.
    } finally {
      duringRead = undefined;
      hasDuringRead = false;
    }
    return current;
  })();
  return loading;
}

export async function saveShortcut(shortcut) {
  const next = shortcut === null ? null : normalizeShortcut(shortcut);
  current = next;
  try {
    await chrome.storage.sync.set({ [STORAGE_KEY]: next });
  } catch {
    // Ignore storage errors if extension context is invalidated.
  }
  return current;
}

export function onShortcutChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function matchesShortcut(event, shortcut = current) {
  if (!shortcut || !event || event.repeat) return false;
  return (
    event.code === shortcut.code &&
    Boolean(event.altKey) === shortcut.altKey &&
    Boolean(event.ctrlKey) === shortcut.ctrlKey &&
    Boolean(event.shiftKey) === shortcut.shiftKey &&
    Boolean(event.metaKey) === shortcut.metaKey
  );
}

export function shortcutFromEvent(event) {
  if (!event || typeof event.code !== "string" || !event.code || MODIFIER_CODES.has(event.code)) {
    return null;
  }
  if (!event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
    return null;
  }
  return Object.freeze({
    code: event.code,
    altKey: Boolean(event.altKey),
    ctrlKey: Boolean(event.ctrlKey),
    shiftKey: Boolean(event.shiftKey),
    metaKey: Boolean(event.metaKey),
  });
}

function formatCode(code) {
  if (code.startsWith("Key") && code.length === 4) return code.slice(3);
  if (code.startsWith("Digit") && code.length === 6) return code.slice(5);
  if (code.startsWith("Numpad") && code.length === 7) return `Num${code.slice(6)}`;
  return CODE_LABELS[code] ?? code;
}

export function formatShortcut(shortcut, offText = "Off") {
  if (!shortcut) return offText;
  const parts = [];
  if (shortcut.ctrlKey) parts.push("Ctrl");
  if (shortcut.altKey) parts.push("Alt");
  if (shortcut.shiftKey) parts.push("Shift");
  if (shortcut.metaKey) parts.push("Meta");
  parts.push(formatCode(shortcut.code));
  return parts.join("+");
}
