import { RESULTS_FOLDER } from './config.js';

// A processed video can be too big to keep in memory, so sink.js writes it to
// the site's private storage. The page deletes it once it's no longer needed.
// A page that closes or crashes may not get to do that, so while a result is
// needed it has a lock with its name, and the next visit deletes the others.
let folder, current, release;

// A name for the next result.
export function nextResult() {
  current = crypto.randomUUID();
  const needed = new Promise(resolve => { release = resolve; });
  navigator.locks.request(current, () => needed).catch(() => {});
  return current;
}

export async function cleanResults() {
  try {
    const root = await navigator.storage.getDirectory();
    folder = await root.getDirectoryHandle(RESULTS_FOLDER, { create: true });
    for await (const name of folder.keys()) {
      await navigator.locks.request(name, { ifAvailable: true }, lock => lock && folder.removeEntry(name)).catch(() => {});
    }
  } catch { /* Private windows can lack this storage. */ }
}

export function dropResult() {
  if (!current) return;
  release();
  // One direct request, as a page that is closing has no time for more. A worker
  // that was stopped inside the model holds its file for two more seconds in Chrome.
  folder?.removeEntry(current).catch(() => setTimeout(cleanResults, 3000));
  current = null;
}
