// A stand-in for WebRTC, for testing the live coach without the voice service and without a key.
// Inject it before any page script runs, e.g. over the Chrome DevTools Protocol:
//   Page.addScriptToEvaluateOnNewDocument({ source: readFileSync("tests/coach_fake.js", "utf8") })
// Use it with Chrome's --use-fake-ui-for-media-stream --use-fake-device-for-media-stream, so
// the camera and mic are Chrome's test pattern and beep, never a real person.
//
// window.__coachFake:
//   sent      every event coach.js sent on the data channel, parsed
//   tracks    kinds of the tracks added to the connection (should be ["audio"])
//   streams   every camera and mic stream coach.js opened
//   pcs, closed   connections made and closed
//   emit(ev)      deliver one server event to coach.js
//   reply(text)   a whole spoken reply: created, audio started, transcript, done
//   audioDone()   the voice has finished playing (output_audio_buffer.stopped)
//   drop(state)   set the connection state ("failed", "disconnected", "connected")
(() => {
  if (window.__coachFake) return;
  const fake = { sent: [], tracks: [], streams: [], pcs: 0, closed: 0, dc: null, pc: null };

  class FakeDataChannel {
    constructor(label) {
      this.label = label;
      this.readyState = "connecting";
      this.onmessage = null;
      this.onopen = null;
    }
    send(text) { fake.sent.push(JSON.parse(text)); }
    close() { this.readyState = "closed"; }
  }

  class FakePeerConnection {
    constructor() {
      this.connectionState = "new";
      this.onconnectionstatechange = null;
      this.ontrack = null;
      this.dc = null;
      fake.pcs += 1;
      fake.pc = this;
    }
    addTrack(track) { fake.tracks.push(track.kind); }
    createDataChannel(label) {
      this.dc = new FakeDataChannel(label);
      fake.dc = this.dc;
      return this.dc;
    }
    async createOffer() { return { type: "offer", sdp: "v=0\r\no=fake-offer\r\n" }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription(d) {
      this.remoteDescription = d;
      setTimeout(() => {
        if (this.connectionState === "closed") return;
        this.connectionState = "connected";
        if (this.onconnectionstatechange) this.onconnectionstatechange();
        this.dc.readyState = "open";
        if (this.dc.onopen) this.dc.onopen();
      }, 30);
    }
    close() {
      this.connectionState = "closed";
      if (this.dc) this.dc.readyState = "closed";
      fake.closed += 1;
    }
  }

  window.RTCPeerConnection = FakePeerConnection;
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      const s = await real(c);
      fake.streams.push(s);
      return s;
    };
  }

  fake.emit = (ev) => {
    if (fake.dc && fake.dc.onmessage) fake.dc.onmessage({ data: JSON.stringify(ev) });
  };
  fake.reply = (text, usage) => {
    fake.emit({ type: "response.created", response: { id: "resp_fake" } });
    fake.emit({ type: "output_audio_buffer.started" });
    fake.emit({ type: "response.output_audio_transcript.delta", delta: String(text).slice(0, 6) });
    fake.emit({ type: "response.output_audio_transcript.done", transcript: String(text) });
    fake.emit({ type: "response.done", response: { id: "resp_fake", usage: usage || {
      input_tokens: 100, output_tokens: 50,
      input_token_details: { text_tokens: 60, audio_tokens: 20, image_tokens: 20, cached_tokens: 0 },
      output_token_details: { text_tokens: 10, audio_tokens: 40 },
    } } });
  };
  fake.audioDone = () => fake.emit({ type: "output_audio_buffer.stopped" });
  fake.drop = (state) => {
    const pc = fake.pc;
    if (!pc) return;
    pc.connectionState = state;
    if (pc.onconnectionstatechange) pc.onconnectionstatechange();
  };
  window.__coachFake = fake;
})();
