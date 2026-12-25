import { AudioSample, CustomAudioDecoder, registerDecoder } from 'mediabunny';

// Browsers time decoded audio by counting on from the first packet. That skips
// over gaps in the sound, which screen recordings and joined clips have, and
// everything after one would come early. Each packet decodes to one piece of
// audio, so give every piece its packet's own time instead.
registerDecoder(class extends CustomAudioDecoder {
  static supports(codec) { return codec === 'aac'; }

  init() {
    this.times = [];
    this.decoder = new AudioDecoder({
      output: data => {
        const sample = new AudioSample(data);
        if (this.times.length) sample.setTimestamp(this.times.shift());
        this.onSample(sample);
      },
      error: error => this.onError(error),
    });
    this.decoder.configure(this.config);
  }

  async decode(packet) {
    // Some decoders mishandle negative times, so count from the first packet.
    this.start ??= packet.timestamp;
    this.times.push(packet.timestamp);
    this.decoder.decode(packet.clone({ timestamp: packet.timestamp - this.start }).toEncodedAudioChunk());
    while (this.decoder.decodeQueueSize > 8) {
      await new Promise(resolve => this.decoder.addEventListener('dequeue', resolve, { once: true }));
    }
  }

  async flush() {
    await this.decoder.flush();
    this.times = [];
  }

  close() { if (this.decoder.state !== 'closed') this.decoder.close(); }
});
