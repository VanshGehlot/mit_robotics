// MueKru live coach: logic only, no page layout. The screen (app.js) owns the UI.
//
//   const c = window.MueKruCoach;
//   await c.start({ video, onLine, onState });  // from a click: asks for camera and mic
//   c.sessionCheck();                            // a short spoken session check, then it stops
//   c.stop("reason");
//   c.active();
//   c.mic(false);                                // mute or unmute the learner's mic while live
//   c.usage();                                   // tokens used, for an honest cost figure
//
// onState(state, info): "asking" | "connecting" | "live" | "listening" | "thinking" |
//   "speaking" (info.partial) | "checking" | "stopped" (info.message) | "error" (info.message, info.fatal)
// start() options: video (the camera preview element), onLine, onState, mic (default true).
// onLine(text, who): who "coach" = one finished coach reply, "note" = a status line from MueKru.
//
// Two ways to connect, chosen by the server (/api/coach/session says "transport"):
//   WebRTC (direct): the mic and the coach's voice go straight to the service.
//   "ws" (a relay without WebRTC, like the hackathon's): everything goes through this laptop's
//   server over a local WebSocket; the mic is sent as PCM16 by coachaudio.js, and the coach's
//   voice is played by it. The mic is never sent while the coach is talking (no echo loops).
// What goes to the voice service: the learner's microphone while live, still camera pictures (512 px JPEG)
// on each step change, on each trainer tick, after the learner speaks and for the session check
// (the greeting has none), and the lesson steps as text. Never the worker's video. Nothing here ticks a
// step, decides a pass or touches the robot side: the trainer does that. The server keeps the
// the voice service key; this page only gets a 2 minute client secret to connect.
(() => {
  "use strict";
  let pc = null, dc = null, media = null, audioEl = null, canvas = null, videoEl = null;
  let pollTimer = null, stopTimer = null, opts = {}, last = null;
  let busy = false, pending = false, partial = "", stopAfter = false, starting = false;
  let playing = false, stopPending = false, endTimer = null, dropTimer = null, inFlight = false;
  let micOn = true, lastText = "", used = null;
  let ws = null, player = null, micCap = null, quietUntil = 0;
  let announced = null, announcedAt = 0; // the next step named by the last tick note
  const live = () => !!(pc || ws);

  const NOTE = "[Note from MueKru]";

  function setState(s, info) {
    try { if (opts.onState) opts.onState(s, info || {}); } catch (e) { /* the UI never stops the coach */ }
  }
  function line(text, who) {
    try { if (opts.onLine && text) opts.onLine(text, who || "coach"); } catch (e) { /* same */ }
  }
  async function post(url, body) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `The server said ${r.status}`);
    return d;
  }
  function send(ev) {
    if (dc && dc.readyState === "open") { dc.send(JSON.stringify(ev)); return true; }
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(ev)); return true; }
    return false;
  }

  // The coach's voice has really finished (WebRTC tells us; over the relay the player does).
  function audioEnded() {
    playing = false;
    quietUntil = Date.now() + 700;
    if (stopPending) finishCheck();
    else if (!busy) setState("live");
  }

  // coachaudio.js (mic as PCM16, playback) for the relay path; loaded once, on demand.
  function ensureAudio() {
    if (window.MueKruAudio) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = "/static/coachaudio.js";
      el.onload = () => (window.MueKruAudio ? resolve() : reject(new Error("The coach audio did not load.")));
      el.onerror = () => reject(new Error("The coach audio did not load."));
      (document.head || document.documentElement).appendChild(el);
    });
  }

  // One still picture from the learner's camera, small.
  function frame() {
    const v = videoEl;
    if (!v || !v.videoWidth || !v.videoHeight) return null;
    const w = 512, h = Math.round(v.videoHeight * (w / v.videoWidth));
    canvas = canvas || document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(v, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.6);
  }

  function respond() {
    if (busy) { pending = true; return; }
    // busy is set now, so two notes in a row ask for one answer
    busy = send({ type: "response.create", response: { output_modalities: ["audio"] } });
  }

  // Add a note (and a fresh picture) to the conversation, then ask for an answer.
  function tell(text, withFrame = true) {
    const content = [{ type: "input_text", text }];
    const img = withFrame ? frame() : null;
    if (img) content.push({ type: "input_image", image_url: img });
    if (send({ type: "conversation.item.create", item: { type: "message", role: "user", content } })) respond();
  }

  function freshUsage() {
    return { responses: 0, input_tokens: 0, output_tokens: 0, input_text: 0, input_audio: 0,
      input_image: 0, input_cached: 0, output_text: 0, output_audio: 0 };
  }

  function addUsage(u) {
    if (!u || !used) return;
    const i = u.input_token_details || {}, o = u.output_token_details || {};
    used.responses += 1;
    used.input_tokens += u.input_tokens || 0;
    used.output_tokens += u.output_tokens || 0;
    used.input_text += i.text_tokens || 0;
    used.input_audio += i.audio_tokens || 0;
    used.input_image += i.image_tokens || 0;
    used.input_cached += i.cached_tokens || 0;
    used.output_text += o.text_tokens || 0;
    used.output_audio += o.audio_tokens || 0;
  }

  // After the session check: stop once the last words have played. If this connection
  // never reports the end of the audio, guess from the length of the text.
  function finishCheck() {
    if (!stopPending) return;
    clearTimeout(endTimer);
    if (!playing) {
      endTimer = setTimeout(() => stop("Session check done. The coach stopped."), 1200);
      return;
    }
    const guess = Math.min(60, 4 + lastText.length / 10) * 1000;
    endTimer = setTimeout(() => stop("Session check done. The coach stopped."), guess);
  }

  function stepLine(s) {
    return `step ${s.index} of ${s.total}: ${s.en}${s.check ? ` Done when: ${s.check}` : ""}`;
  }

  function onEvent(raw) {
    let ev;
    try { ev = JSON.parse(raw); } catch (e) { return; }
    switch (ev.type) {
      case "response.created":
        busy = true;
        setState(stopAfter ? "checking" : "thinking");
        break;
      case "response.output_audio.delta": // relay path: the coach's voice as PCM16
      case "response.audio.delta":
        if (player && ev.delta) {
          player.push(ev.delta);
          if (!playing) { playing = true; if (!stopAfter) setState("speaking", { partial }); }
        }
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        partial += ev.delta || "";
        setState(stopAfter ? "checking" : "speaking", { partial });
        break;
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        const t = String(ev.transcript || partial).trim();
        partial = "";
        if (t) { lastText = t; line(t, "coach"); }
        break;
      }
      case "output_audio_buffer.started": // WebRTC: the coach's voice starts playing
        playing = true;
        break;
      case "output_audio_buffer.stopped": // ...and has finished (or was cut off)
      case "output_audio_buffer.cleared":
        audioEnded();
        break;
      case "response.done":
        busy = false;
        partial = "";
        addUsage(ev.response && ev.response.usage);
        if (pending) {
          pending = false;
          respond();
        } else if (stopAfter) {
          stopAfter = false;
          stopPending = true;
          finishCheck();
        } else if (!playing) {
          setState("live");
        }
        break;
      case "input_audio_buffer.speech_started":
        setState("listening");
        break;
      case "input_audio_buffer.committed":
        // the learner finished speaking: answer with a fresh picture of their hands
        if (!stopAfter && !stopPending) {
          tell(`${NOTE} The learner just spoke. Here is the camera now. Answer them briefly.`);
        }
        break;
      case "error": {
        const m = (ev.error && ev.error.message) || "the voice service reported an error.";
        if (/active response/i.test(m)) { pending = true; break; } // one is running; ask again after it
        setState("error", { message: m, fatal: false });
        busy = false;
        break;
      }
      default:
        break;
    }
  }

  async function poll() {
    if (!live() || inFlight) return;
    inFlight = true;
    let s;
    try { s = await (await fetch("/api/coach/step", { cache: "no-store" })).json(); } catch (e) { s = null; }
    inFlight = false;
    if (!live() || !s) return;
    if (s.ready === false) {
      stop("The lesson is closed, so the coach stopped.");
      return;
    }
    if (!last) { last = s; return; }
    if (stopAfter || stopPending) { last = s; return; }
    if (s.run_id !== last.run_id) {
      stop("A new run started, so the coach stopped. The next learner has to agree first.");
      return;
    }
    if (s.language !== last.language) {
      tell(`${NOTE} From now on, speak only ${s.language_name}.`, false);
    }
    const ticks = s.ticks || [];
    const added = ticks.filter((t) => !(last.ticks || []).includes(t));
    if (added.length) {
      // A tick does not move the step by itself (the screen moves it a moment later), so the
      // next step is the first unticked one after the ticked step, in lesson order.
      const steps = s.steps || [];
      const ids = steps.map((x) => x.id);
      const doneId = added[added.length - 1];
      const done = steps.find((x) => x.id === doneId);
      const after = ids.slice(ids.indexOf(doneId) + 1).find((x) => !ticks.includes(x));
      const nx = steps.find((x) => x.id === (after != null ? after : ids.find((y) => !ticks.includes(y))));
      announced = nx ? nx.id : null;
      announcedAt = Date.now();
      const nextText = nx ? ` The learner now moves on to step ${nx.index} of ${s.total}: ${nx.en}${nx.check ? ` Done when: ${nx.check}` : ""}`
        : " That was the last step.";
      tell(`${NOTE} The trainer ticked step ${done ? done.index : "?"}${done ? ` (${done.en})` : ""}.${nextText} `
        + `In one or two short sentences: a short word of encouragement${nx ? `, then what to do in step ${nx.index}` : ""}. `
        + `Only mention the finished work if the newest picture clearly shows it. Do not say they passed.`);
    } else if (s.step !== last.step) {
      if (s.step === announced && Date.now() - announcedAt < 750) {
        announced = null; // the screen just moved to the step the tick note already gave
      } else {
        tell(`${NOTE} The learner is now on ${stepLine(s)} In one sentence, tell them what to do now.`);
      }
    }
    last = s;
  }

  function cleanup() {
    clearInterval(pollTimer);
    clearTimeout(stopTimer);
    clearTimeout(endTimer);
    clearTimeout(dropTimer);
    pollTimer = stopTimer = endTimer = dropTimer = null;
    try { if (dc) dc.close(); } catch (e) { /* closed */ }
    const w = ws;
    ws = null; // first, so its onclose does not call stop() again
    try { if (w) w.close(); } catch (e) { /* closed */ }
    try { if (micCap) micCap.stop(); } catch (e) { /* stopped */ }
    try { if (player) player.stop(); } catch (e) { /* stopped */ }
    micCap = player = null;
    quietUntil = 0;
    announced = null;
    announcedAt = 0;
    try { if (pc) pc.close(); } catch (e) { /* closed */ }
    if (media) media.getTracks().forEach((t) => t.stop());
    if (videoEl) videoEl.srcObject = null;
    if (audioEl) { audioEl.pause(); audioEl.srcObject = null; }
    pc = dc = media = null;
    last = null;
    busy = pending = stopAfter = playing = stopPending = inFlight = false;
    partial = lastText = "";
  }

  function stop(reason) {
    const was = !!(pc || ws || media);
    cleanup();
    starting = false;
    if (!was) return;
    setState("stopped", { message: reason || "" });
    if (reason) line(reason, "note");
  }

  async function start(o) {
    if (live() || starting) return false;
    starting = true;
    opts = o || {};
    // inside the click: an audio player made now may play sound later (relay path only)
    if (window.MueKruAudio && !player) { try { player = window.MueKruAudio.player(); } catch (e) { player = null; } }
    micOn = opts.mic !== false;
    used = freshUsage();
    videoEl = opts.video || document.createElement("video");
    setState("asking");
    try {
      media = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (e) {
      starting = false;
      setState("error", { message: "The camera or microphone is not allowed on this laptop.", fatal: true });
      setState("stopped", { message: "" });
      return false;
    }
    media.getAudioTracks().forEach((t) => { t.enabled = micOn; });
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.srcObject = new MediaStream(media.getVideoTracks());
    videoEl.play().catch(() => {});
    // no wait for the camera: the greeting has no picture, so connect while the camera warms up
    setState("connecting");
    let sess;
    try {
      sess = await post("/api/coach/session", { learner_ok: true });
      if (sess.transport === "ws") {
        await connectRelay(sess);
      } else {
      if (player) { player.stop(); player = null; }
      pc = new RTCPeerConnection();
      audioEl = audioEl || document.createElement("audio");
      audioEl.autoplay = true;
      pc.ontrack = (e) => { audioEl.srcObject = e.streams[0]; audioEl.play().catch(() => {}); };
      pc.addTrack(media.getAudioTracks()[0], media); // the mic only; pictures go as stills
      dc = pc.createDataChannel("oai-events");
      dc.onmessage = (m) => onEvent(m.data);
      dc.onopen = () => {
        const s = sess.step || {};
        setState("live", { max_s: sess.max_s, started_at: Date.now(), model: sess.model, mic: micOn });
        tell(`${NOTE} The session starts. The learner is on ${stepLine(s)} Greet them in one short sentence and tell them what to do first.`, false);
      };
      const dropped = "The connection to the voice service dropped. The lesson keeps working without the coach.";
      pc.onconnectionstatechange = () => {
        if (!pc) return;
        const cs = pc.connectionState;
        if (cs === "failed" || cs === "closed") stop(dropped);
        else if (cs === "disconnected") {
          // often comes back by itself; give it 5 seconds
          clearTimeout(dropTimer);
          dropTimer = setTimeout(() => { if (pc && pc.connectionState !== "connected") stop(dropped); }, 5000);
        } else if (cs === "connected") clearTimeout(dropTimer);
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const r = await fetch(sess.connect_url, {
        method: "POST", body: offer.sdp,
        headers: { Authorization: `Bearer ${sess.value}`, "Content-Type": "application/sdp" },
      });
      if (!r.ok) throw new Error(`the voice service did not accept the connection (${r.status}).`);
      await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
      }
    } catch (e) {
      cleanup();
      starting = false;
      setState("error", { message: (e && e.message) || "Could not connect to the voice service.", fatal: true });
      setState("stopped", { message: "" });
      return false;
    }
    sess.value = null; // forget the client secret
    last = sess.step || null;
    pollTimer = setInterval(poll, 500);
    const limit = sess.max_s >= 120 ? `${Math.round(sess.max_s / 60)} minutes` : `${sess.max_s} seconds`;
    stopTimer = setTimeout(() => stop(`The coach stopped after ${limit}, as planned.`), sess.max_s * 1000);
    starting = false;
    return true;
  }

  // The relay path: a local WebSocket to this laptop's server, which holds the relay link.
  async function connectRelay(sess) {
    await ensureAudio();
    if (!player) player = window.MueKruAudio.player();
    player.onIdle(() => { if (ws) audioEnded(); });
    const sock = new WebSocket(sess.ws_url);
    await new Promise((resolve, reject) => {
      const fail = (why) => {
        clearTimeout(t);
        try { sock.close(); } catch (e) { /* closed */ }
        reject(new Error(why || "The coach link on this laptop did not open."));
      };
      const t = setTimeout(() => fail(), 10000);
      sock.onopen = () => { clearTimeout(t); resolve(); };
      sock.onerror = () => fail();
      sock.onclose = (e) => fail(e.reason);
    });
    ws = sock;
    ws.onmessage = (m) => onEvent(m.data);
    ws.onerror = null;
    ws.onclose = (e) => {
      if (ws !== sock) return;
      stop(e.code === 4001 && e.reason ? e.reason
        : "The connection to the coach service dropped. The lesson keeps working without the coach.");
    };
    micCap = await window.MueKruAudio.mic(new MediaStream(media.getAudioTracks()), (b64) => {
      // never while the coach talks, or just after: the laptop speakers must not answer themselves
      if (!ws || !micOn || playing || Date.now() < quietUntil || stopAfter || stopPending) return;
      send({ type: "input_audio_buffer.append", audio: b64 });
    });
    micCap.enabled(micOn);
    const s = sess.step || {};
    setState("live", { max_s: sess.max_s, started_at: Date.now(), model: sess.model, mic: micOn });
    tell(`${NOTE} The session starts. The learner is on ${stepLine(s)} Greet them in one short sentence and tell them what to do first.`, false);
  }

  function sessionCheck() {
    if (!live()) return false;
    stopAfter = true;
    setState("checking");
    tell(`${NOTE} The session is ending. Give a short session check: one short line per step, `
      + `only about what the pictures clearly showed. If you did not clearly see a step, say you could not see it. `
      + `A trainer's tick is not something you saw. End by saying that the trainer's ticks are what count.`);
    return true;
  }

  window.addEventListener("pagehide", () => stop());
  function mic(on) {
    if (typeof on === "boolean") micOn = on;
    if (media) media.getAudioTracks().forEach((t) => { t.enabled = micOn; });
    if (micCap) micCap.enabled(micOn);
    return micOn;
  }

  function usage() {
    return used ? Object.assign({}, used) : freshUsage();
  }

  window.MueKruCoach = { start, stop, sessionCheck, mic, usage, active: live };
  ensureAudio().catch(() => {}); // load it early, so start() can make the player inside the click
})();
