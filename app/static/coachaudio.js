// Browser audio for the live coach over a WebSocket bridge (no WebRTC).
// The realtime model takes and gives 24 kHz mono PCM16, base64 encoded:
//   up:   input_audio_buffer.append {audio: <base64 PCM16 24 kHz>}
//   down: response.output_audio.delta {delta: <base64 PCM16 24 kHz>}
//
// window.MueKruAudio
//   mic(stream, onChunk, {chunkMs}) -> Promise<{stop(), enabled(bool?) -> bool, rate}>
//       Resamples the mic to 24 kHz mono PCM16 and calls onChunk(base64) about every
//       chunkMs (default 100). While disabled it sends nothing at all.
//   player() -> {push(base64), flush(), stop(), onIdle(cb), playing(), queuedMs()}
//       Plays the deltas back to back with no gaps. flush() drops what is queued
//       (the learner talked over the coach). onIdle fires once the queued audio has
//       really finished playing, so "speaking" can end at the right moment.
(function () {
  "use strict";
  const RATE = 24000;

  // ---------------------------------------------------------------- base64 <-> PCM16
  function toBase64(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function fromBase64(b64) {
    const s = atob(b64);
    const n = s.length >> 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = s.charCodeAt(2 * i) | (s.charCodeAt(2 * i + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      out[i] = v / 0x8000;
    }
    return out;
  }

  // ---------------------------------------------------------------- mic -> PCM16 24 kHz
  // Runs in the audio thread: averages the input down (or holds it up) to 24 kHz with a
  // simple linear resampler, then posts Int16 frames to the page.
  const WORKLET = `
class MueKruMicTap extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    this.ratio = sampleRate / ${RATE};
    this.pos = 0;
    this.last = 0;
    this.frame = Math.max(240, Math.round(${RATE} * (opts.processorOptions.chunkMs || 100) / 1000));
    this.buf = new Int16Array(this.frame);
    this.n = 0;
    this.on = true;
    this.port.onmessage = (e) => { if (e.data && "on" in e.data) { this.on = !!e.data.on; this.n = 0; } };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    if (!this.on) return true;
    // linear resample from sampleRate to 24 kHz. pos is the input position of the next
    // output sample, relative to this block; -1 means "between the last block and this one"
    let p = this.pos;
    while (p < ch.length - 1) {
      const i = Math.floor(p), f = p - i;
      const a = i < 0 ? this.last : ch[i];
      const b = ch[i + 1];
      const s = Math.max(-1, Math.min(1, a + (b - a) * f));
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === this.frame) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      p += this.ratio;
    }
    this.pos = p - ch.length;
    this.last = ch[ch.length - 1];
    return true;
  }
}
registerProcessor("muekru-mic-tap", MueKruMicTap);
`;

  async function mic(stream, onChunk, opts) {
    opts = opts || {};
    const track = stream && stream.getAudioTracks()[0];
    if (!track) throw new Error("No microphone in this stream.");
    const ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    const node = new AudioWorkletNode(ctx, "muekru-mic-tap", {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit",
      processorOptions: { chunkMs: opts.chunkMs || 100 },
    });
    let on = true, stopped = false;
    node.port.onmessage = (e) => { if (on && !stopped) { try { onChunk(toBase64(e.data)); } catch (err) { /* caller's problem */ } } };
    src.connect(node);
    if (ctx.state === "suspended") { try { await ctx.resume(); } catch (e) { /* needs a click */ } }
    return {
      rate: RATE,
      inputRate: ctx.sampleRate,
      enabled(v) {
        if (typeof v === "boolean" && !stopped) { on = v; node.port.postMessage({ on: v }); }
        return on && !stopped;
      },
      stop() {
        if (stopped) return;
        stopped = true;
        try { src.disconnect(); node.disconnect(); } catch (e) { /* gone */ }
        node.port.onmessage = null;
        ctx.close().catch(() => {});
      },
    };
  }

  // ---------------------------------------------------------------- PCM16 24 kHz -> speaker
  function player() {
    const ctx = new AudioContext({ sampleRate: RATE });
    // created inside the click that started the coach: wake it up now, while that gesture counts
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const out = ctx.createGain();
    out.connect(ctx.destination);
    let next = 0;           // AudioContext time the next chunk starts
    let live = new Set();   // sources scheduled and not ended yet
    let idleCbs = [];
    let idleTimer = null;
    let stopped = false;

    function checkIdle() {
      clearTimeout(idleTimer);
      if (live.size) return;
      // small grace period: another delta may be on its way
      idleTimer = setTimeout(() => {
        if (!live.size && !stopped) idleCbs.forEach((cb) => { try { cb(); } catch (e) { /* caller */ } });
      }, 150);
    }

    return {
      push(b64) {
        if (stopped || !b64) return;
        const pcm = fromBase64(b64);
        if (!pcm.length) return;
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        const buf = ctx.createBuffer(1, pcm.length, RATE);
        buf.copyToChannel(pcm, 0);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(out);
        // start right after the last chunk; if we fell behind, start a hair from now
        const t = Math.max(next, ctx.currentTime + 0.03);
        src.start(t);
        next = t + buf.duration;
        live.add(src);
        clearTimeout(idleTimer);
        src.onended = () => { live.delete(src); checkIdle(); };
      },
      flush() {
        for (const s of live) { try { s.onended = null; s.stop(); } catch (e) { /* ended */ } }
        live = new Set();
        next = 0;
        checkIdle();
      },
      stop() {
        if (stopped) return;
        this.flush();
        stopped = true;
        clearTimeout(idleTimer);
        ctx.close().catch(() => {});
      },
      onIdle(cb) { if (typeof cb === "function") idleCbs.push(cb); },
      playing() { return live.size > 0; },
      queuedMs() { return Math.max(0, Math.round((next - ctx.currentTime) * 1000)); },
      rate: RATE,
    };
  }

  window.MueKruAudio = { mic, player, toBase64, fromBase64, RATE };
})();
