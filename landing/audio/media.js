import {
  Input, BlobSource, MP3, MP4, QTFF, AudioSampleSink, AudioSample, AudioSampleSource,
  EncodedPacketSink, EncodedVideoPacketSource, Output, Mp3OutputFormat, Mp4OutputFormat,
  MovOutputFormat, NullTarget, Quality, prefer,
} from 'mediabunny';
// The extension's windowed-sinc resampler, shared as is: both read audio at 44.1 kHz.
import { resample } from '../../extension/dsp.js';
import { RATE, WINDOW_SAMPLES, STRIDE_SAMPLES, OVERLAP_SAMPLES } from './grid.js';
import { MAX_BYTES, MAX_VIDEO_BYTES, MAX_SECONDS } from './config.js';
import { readEdits, writeEdits } from './edits.js';
import './decoder.js';

export const fail = code => { throw Object.assign(new Error(code), { code }); };

const FORMATS = {
  mp3: { codec: 'mp3', inputs: [MP3], mime: 'audio/mpeg', output: () => new Mp3OutputFormat() },
  m4a: { codec: 'aac', inputs: [MP4], mime: 'audio/mp4', output: onMoov => new Mp4OutputFormat({ fastStart: false, onMoov }) },
  // The two are near-identical and files are often named after the other one.
  mp4: { codec: 'aac', inputs: [MP4, QTFF], mime: 'video/mp4', video: true, output: onMoov => new Mp4OutputFormat({ fastStart: false, onMoov }) },
  mov: { codec: 'aac', inputs: [MP4, QTFF], mime: 'video/quicktime', video: true, output: onMoov => new MovOutputFormat({ fastStart: false, onMoov }) },
};

// The audio to process. A video can have several soundtracks (other languages,
// or a phone's spatial audio); take the one players start with.
async function findAudio(input, kind) {
  if (!(await input.getTracks()).length) fail('file-invalid'); // Often an incomplete download.
  const tracks = await input.getAudioTracks({
    sortBy: async track => prefer((await track.getDisposition()).default),
  });
  if (!kind.video) return tracks.length === 1 ? tracks[0] : fail('file-tracks');
  if (!tracks.length) fail('file-no-audio');
  for (const track of tracks) if (await track.getCodec() === kind.codec) return track;
  return fail('file-video-aac');
}

export async function inspect(file) {
  const format = /\.(mp3|m4a|mp4|mov)$/i.exec(file.name)?.[1].toLowerCase();
  if (!format) fail('file-type');
  const kind = FORMATS[format];
  if (!file.size) fail('file-invalid');
  if (file.size > (kind.video ? MAX_VIDEO_BYTES : MAX_BYTES)) fail(kind.video ? 'file-video-size' : 'file-size');
  const input = new Input({ formats: kind.inputs, source: new BlobSource(file) });
  try {
    const track = await findAudio(input, kind);
    const picture = await input.getPrimaryVideoTrack();
    if (picture && !kind.video) fail('file-tracks');
    if (await track.getCodec() !== kind.codec) fail(format === 'm4a' ? 'file-aac' : 'file-type');
    // The picture is copied, so the browser doesn't have to be able to play it.
    if (picture && !await picture.getDecoderConfig()) fail('file-video');
    const config = await track.getDecoderConfig();
    if (!(await AudioDecoder.isConfigSupported(config)).supported) fail('decode-unsupported');
    // HE-AAC files can state half their real sample rate, so ask the decoder.
    let first;
    for await (first of new AudioSampleSink(track).samples()) break;
    if (!first) fail('file-invalid');
    const { numberOfChannels: channels, sampleRate } = first;
    first.close();
    if (![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000) fail('file-layout');
    // Trimming a file can leave what was cut inside it. The edits, which hide it
    // from players, are copied. Only the sound between its first and last shown
    // moments is processed, and it keeps its place under the picture.
    const tracks = picture ? [picture, track] : [track];
    const edits = format === 'mp3' ? [] : await readEdits(file, tracks);
    const heard = edits.at(-1)?.filter(edit => edit.from !== null) ?? [{ from: 0, length: Infinity, speed: 1 }];
    const start = Math.max(await track.getFirstTimestamp(), Math.min(...heard.map(edit => edit.from)));
    const end = Math.min(await track.computeDuration(), Math.max(...heard.map(edit => edit.from + edit.length * edit.speed)));
    const duration = end - start;
    if (!Number.isFinite(duration) || duration <= 0) fail('file-invalid');
    const length = Math.max(...await Promise.all(tracks.map(async (track, i) =>
      edits[i]?.reduce((sum, edit) => sum + edit.length, 0) ?? await track.computeDuration())));
    if (length > MAX_SECONDS + 0.1) fail('file-duration');
    const video = picture && { width: await picture.getDisplayWidth(), height: await picture.getDisplayHeight() };
    const info = { format, codec: kind.codec, mime: kind.mime, channels, sampleRate, start, duration, length, video };
    return { input, track, picture, edits, info };
  } catch (error) {
    input.dispose();
    throw error;
  }
}

export function encoding(info) {
  return {
    codec: info.codec,
    quality: new Quality({ bitrate: info.channels === 1 ? 96000 : 192000 }),
    ...(info.codec === 'aac' ? { fullCodecString: 'mp4a.40.2' } : {}),
  };
}

export async function prepareEncoder(info) {
  // These official extensions contain their own small WASM codecs. Imports are
  // deliberately lazy; selecting a file does not download either encoder. They
  // are used even where the browser can encode AAC itself: its encoder can delay
  // the sound (WebKit's by 93 ms), which would put it behind the picture.
  if (info.codec === 'mp3') (await import('@mediabunny/mp3-encoder')).registerMp3Encoder();
  else (await import('@mediabunny/aac-encoder')).registerAacEncoder();
}

// Copies the picture as it is, without decoding it, in step with the audio so
// that neither has to wait in memory for the other.
async function copier(picture) {
  const source = new EncodedVideoPacketSource(await picture.getCodec());
  const options = { transformationMatrix: await picture.getTransformationMatrix() };
  const metadata = { decoderConfig: await picture.getDecoderConfig() };
  const packets = new EncodedPacketSink(picture).packets();
  let next = await packets.next();
  return {
    source, options,
    async copy(until, count = Infinity) {
      for (; count > 0 && !next.done && next.value.timestamp < until; count--) {
        await source.add(next.value, metadata);
        next = await packets.next();
      }
    },
  };
}

// finish() returns what has to be written over the end of the file, if anything:
// the edits, which MediaBunny can't write.
export async function makeOutput({ picture, edits, info }, target) {
  let end;
  const output = new Output({ target, format: FORMATS[info.format].output((data, position) => { end = { data, position }; }) });
  const copy = picture && await copier(picture);
  if (copy) output.addVideoTrack(copy.source, copy.options);
  const source = new AudioSampleSource(encoding(info));
  output.addAudioTrack(source);
  return {
    output, source, copyPicture: copy ? copy.copy : async () => {},
    async finish() {
      await output.finalize();
      return edits.some(Boolean) ? { data: writeEdits(end.data, edits), position: end.position } : undefined;
    },
  };
}

export async function encode(source, info, channels, start, length = channels[0].length) {
  // Small writes respect encoder backpressure and bound transient allocations.
  for (let offset = 0; offset < length; offset += 8192) {
    const count = Math.min(8192, length - offset);
    const data = new Float32Array(count * channels.length);
    for (let c = 0; c < channels.length; c++) {
      data.set(channels[c].subarray(offset, offset + count), c * count);
    }
    const sample = new AudioSample({ data, format: 'f32-planar', numberOfChannels: channels.length,
      sampleRate: RATE, timestamp: info.start + (start + offset) / RATE });
    try { await source.add(sample); } finally { sample.close(); }
  }
}

// Decode only a window and its sinc-filter margins. MediaBunny handles decoder
// pre-roll at each seek (including the MP3 bit reservoir); its iterator is closed
// before inference so decoded audio cannot queue up behind the model. Gaps in the
// audio stay silent.
export async function readWindow(track, info, startFrame, count = WINDOW_SAMPLES) {
  const from = Math.floor((info.start + startFrame / RATE) * info.sampleRate) - 32;
  const to = Math.ceil((info.start + (startFrame + count) / RATE) * info.sampleRate) + 32;
  const channels = Array.from({ length: info.channels }, () => new Float32Array(to - from));
  const sink = new AudioSampleSink(track);
  for await (const sample of sink.samples(Math.max(info.start, from / info.sampleRate),
    Math.min(info.start + info.duration, to / info.sampleRate))) {
    try {
      if (sample.sampleRate !== info.sampleRate || sample.numberOfChannels !== info.channels) fail('file-layout');
      const at = Math.round(sample.timestamp * info.sampleRate) - from;
      const first = Math.max(0, -at);
      const last = Math.min(sample.numberOfFrames, to - from - at);
      if (last <= first) continue;
      for (let c = 0; c < channels.length; c++) {
        sample.copyTo(channels[c].subarray(at + first, at + last),
          { planeIndex: c, format: 'f32-planar', frameOffset: first, frameCount: last - first });
      }
    } finally { sample.close(); }
  }
  return resample(channels, info.sampleRate, from / info.sampleRate, info.start + startFrame / RATE, count);
}

// Finalize a real, short export before fetching the 47.3 MiB model.
export async function preflight(media) {
  const { track, info } = media;
  const channels = await readWindow(track, info, 0, Math.min(8192, Math.ceil(info.duration * RATE)));
  const { output, source, copyPicture, finish } = await makeOutput(media, new NullTarget());
  try {
    await output.start();
    await copyPicture(Infinity, 1);
    await encode(source, info, channels, 0);
    source.close();
    await finish();
  } finally {
    if (output.state !== 'finalized') await output.cancel();
  }
}

// Only the previous 46 ms overlap is retained between windows. Fades are applied
// by grid.js's applyFades before this overlap-add, then output is trimmed.
export function joinWindow(channels, tail) {
  if (tail) for (let c = 0; c < channels.length; c++) {
    for (let i = 0; i < OVERLAP_SAMPLES; i++) channels[c][i] += tail[c][i];
  }
  return channels.map(channel => channel.slice(STRIDE_SAMPLES));
}
