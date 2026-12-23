import { StreamTarget } from 'mediabunny';
import { RESULTS_FOLDER } from './config.js';

// Where the download is written while it is made. Both kinds of sink take the
// muxer's writes (in order, except for a few header bytes patched at the end)
// and finish with a Blob.

// Audio, and videos where the browser has no private storage. The browser holds
// each piece in a Blob of its own, so no single huge buffer is needed.
export function memorySink() {
  let parts = [];
  let length = 0;
  return {
    write(data, position) {
      const piece = new Blob([data]);
      if (position === length) parts.push(piece);
      else {
        const whole = new Blob(parts);
        parts = [whole.slice(0, position), piece, whole.slice(position + data.length)];
      }
      length = Math.max(length, position + data.length);
    },
    finish: type => new Blob(parts, { type }),
  };
}

// A file in the site's private storage (OPFS). results.js deletes it.
async function fileSink(name) {
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle(RESULTS_FOLDER, { create: true });
  const handle = await folder.getFileHandle(name, { create: true });
  const access = await handle.createSyncAccessHandle();
  return {
    write(data, position) {
      // In a full private window, Chrome doesn't throw but returns a huge number.
      if (access.write(data, { at: position }) !== data.length) throw new Error('Storage is full');
    },
    async finish(type) {
      access.close();
      const file = await handle.getFile();
      return file.slice(0, file.size, type);
    },
  };
}

// name: the result file's name, or null to keep the result in memory.
export async function openSink(name) {
  if (name) try { return await fileSink(name); } catch (error) {
    // Private windows can lack this storage.
    console.warn('Musicless audio: keeping the result in memory:', error);
  }
  return memorySink();
}

export function sinkTarget(sink) {
  return new StreamTarget(new WritableStream({
    write({ data, position }) {
      try { sink.write(data, position); } catch (cause) {
        throw Object.assign(new Error('storage', { cause }), { code: 'storage' });
      }
    },
  }), { chunked: true, chunkSize: 4 * 1024 * 1024 });
}
