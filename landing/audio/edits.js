// Players show only what a track's edit list tells them to. Trimming a file often
// changes nothing but that list, and what was cut stays in the file. MediaBunny
// keeps a late start and a cut at the start, but no other edits, so the lists are
// read from the file and written to the download here.

const viewOf = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const slice = async (file, from, to) => new DataView(await file.slice(from, to).arrayBuffer());

// MP4 and MOV files are made of boxes, with more boxes in some of them.
function boxAt(view, from, to) {
  let size = view.getUint32(from), content = from + 8;
  if (size === 1) [size, content] = [Number(view.getBigUint64(content)), from + 16];
  const type = String.fromCharCode(...[4, 5, 6, 7].map(i => view.getUint8(from + i)));
  return { type, from, content, end: size ? from + size : to };
}
function boxesIn(view, parent, type) {
  const found = [];
  for (let from = parent.content; from + 8 <= parent.end;) {
    const box = boxAt(view, from, parent.end);
    if (box.end <= from) break;
    if (box.type === type) found.push(box);
    from = box.end;
  }
  return found;
}

// In version 1 of a box, dates and times have 64 bits.
const isWide = (view, box) => view.getUint8(box.content) === 1;
const getTime = (view, box, at) => isWide(view, box) ? Number(view.getBigUint64(at)) : view.getUint32(at);
const setTime = (view, box, at, time) => isWide(view, box) ? view.setBigUint64(at, BigInt(time)) : view.setUint32(at, time);
// Two dates come first in a header. Then the movie and its media have their time
// scale and duration, and a track has its ID and, 8 bytes on, its duration.
const afterDates = (view, box) => box.content + (isWide(view, box) ? 20 : 12);

function readEntries(view, track) {
  const [edits] = boxesIn(view, track, 'edts');
  const [list] = edits ? boxesIn(view, edits, 'elst') : [];
  if (!list) return [];
  const wide = isWide(view, list), size = wide ? 20 : 12;
  return Array.from({ length: view.getUint32(list.content + 4) }, (_, i) => {
    const at = list.content + 8 + i * size;
    const time = wide ? Number(view.getBigInt64(at + 8)) : view.getInt32(at + 4);
    return { length: getTime(view, list, at), time, speed: view.getInt32(at + size - 4) / 65536 };
  });
}

// What players show of each track, one part after another: for how many seconds,
// from where in MediaBunny's time (null: nothing yet) and at which speed.
// Undefined without edits. The private fields have no public equivalent;
// MediaBunny's version is pinned.
export async function readEdits(file, tracks) {
  let from = 0, box;
  while ((box = boxAt(await slice(file, from, from + 16), 0, file.size - from)).type !== 'moov') from += box.end;
  const view = await slice(file, from, from + box.end);
  const all = boxesIn(view, box, 'trak');
  return tracks.map(track => {
    const { id, timescale, editListOffset, demuxer } = track._backing.internalTrack;
    // Fragmented files give the length of their first part, or none.
    if (demuxer.isFragmented) return undefined;
    const entries = readEntries(view, all.find(track => {
      const [header] = boxesIn(view, track, 'tkhd');
      return view.getUint32(afterDates(view, header)) === id;
    }));
    if (!entries.some(({ length, time }) => length > 0 && time >= 0)) return undefined;
    return entries.map(({ length, time, speed }) => ({
      length: length / demuxer.movieTimescale, from: time < 0 ? null : (time - editListOffset) / timescale, speed,
    }));
  });
}

// Takes the download's movie box, which is the last one in the file, and returns it
// with each track's edits.
export function writeEdits(bytes, edits) {
  const view = viewOf(bytes), movie = boxAt(view, 0, bytes.length);
  const [header] = boxesIn(view, movie, 'mvhd');
  const scale = view.getUint32(afterDates(view, header));
  const pieces = [];
  let done = 0, longest = 0, size = bytes.length;
  boxesIn(view, movie, 'trak').forEach((track, i) => {
    const [trackHeader] = boxesIn(view, track, 'tkhd');
    const duration = afterDates(view, trackHeader) + 8;
    if (edits[i]) {
      const [media] = boxesIn(view, track, 'mdia');
      const timescale = view.getUint32(afterDates(view, boxesIn(view, media, 'mdhd')[0]));
      // Where the track starts in MediaBunny's time.
      const [first] = readEntries(view, track);
      const start = !first ? 0 : first.time < 0 ? first.length / scale : -first.time / timescale;
      const entries = [];
      for (const { length, from, speed } of edits[i]) {
        const total = Math.round(length * scale);
        const empty = from === null ? total : Math.min(total, Math.max(0, Math.round((start - from) * scale)));
        if (empty) entries.push([empty, -1, speed * 65536]);
        if (empty < total) entries.push([total - empty, Math.max(0, Math.round((from - start) * timescale)), speed * 65536]);
      }
      const box = viewOf(new Uint8Array(24 + entries.length * 12));
      [box.byteLength, 0x65647473 /* edts */, box.byteLength - 8, 0x656c7374 /* elst */, 0, entries.length,
        ...entries.flat()].forEach((value, i) => box.setInt32(i * 4, value));
      // MediaBunny writes its own edits right after the track's header.
      const [old = { from: trackHeader.end, end: trackHeader.end }] = boxesIn(view, track, 'edts');
      pieces.push(bytes.subarray(done, old.from), new Uint8Array(box.buffer));
      done = old.end;
      const added = box.byteLength - (old.end - old.from);
      view.setUint32(track.from, track.end - track.from + added);
      size += added;
      setTime(view, trackHeader, duration, entries.reduce((sum, [length]) => sum + length, 0));
    }
    longest = Math.max(longest, getTime(view, trackHeader, duration));
  });
  view.setUint32(0, size);
  setTime(view, header, afterDates(view, header) + 4, longest);
  // Empty space, in case the old box was longer and shows behind this one.
  const spare = Math.max(0, bytes.length - size);
  const result = new Uint8Array(size + spare);
  let at = 0;
  for (const piece of [...pieces, bytes.subarray(done)]) { result.set(piece, at); at += piece.length; }
  if (spare) result.set([spare, 0x66, 0x72, 0x65, 0x65], size + 3); // 'free'
  return result;
}
