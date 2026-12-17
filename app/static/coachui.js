// Live coach UI on screen 3 (the logic is coach.js, window.MueKruCoach).
// Shown only when the server says the coach is ready (--coach and a key).
// The learner agrees on a sheet first; while live a red badge says the voice service sees
// this camera and hears this mic. The coach never ticks or decides a pass: the
// trainer still ticks each step. Key K opens it, Esc stops it.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const CONSENT = "It uses the voice service over the internet. While it is on, the voice service hears this microphone and sees this camera. "
    + "Point the camera at your hands and the parts, not at faces. the voice service says it does not train on API data by default, "
    + "and may keep it up to 30 days for safety checks. The trainer still decides each step. You can stop it any time.";
  // used with a relay: the data-use line above is the voice service's own and does not cover a relay
  const CONSENT_RELAY = (via) => `It connects through the hackathon's relay (${via}) to voice models hosted by a cloud provider, `
    + "not encrypted on the way. While it is on, the relay hears this microphone and sees this camera. "
    + "Point the camera at your hands and the parts, not at faces. The trainer still decides each step. You can stop it any time.";
  const LIVE = "LIVE: the voice service sees this camera and hears this mic";
  const LIVE_NOMIC = "LIVE: the voice service sees this camera. Mic off";

  let coach = { enabled: false, ready: false, why_not: "", max_s: 300 };
  let onStage = false, micOn = true;
  let state = "off", started = 0, maxS = 0, timer = null, lines = [], noteTimer = null;
  const LIVE_STATES = ["asking", "connecting", "live", "listening", "thinking", "speaking", "checking"];
  const STATE_WORDS = { asking: "Allow the camera and mic", connecting: "Connecting", live: "Watching", listening: "Listening",
    thinking: "Thinking", speaking: "Speaking", checking: "Session check" };

  const api = () => window.MueKruCoach || null;
  let loading = false;
  function loadLogic() {
    if (api() || loading) return;
    loading = true;
    const s = document.createElement("script");
    s.src = "/static/coach.js";
    s.onerror = () => { loading = false; };
    document.head.append(s);
  }

  function build() {
    // button next to Back / Next
    const nav = document.querySelector("#person-panel .nav-btns");
    if (nav && !$("btn-coach")) {
      const b = el("button", "btn ghost coach-open");
      b.id = "btn-coach";
      b.type = "button";
      b.hidden = true;
      b.title = "Live coach (K)";
      b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v10H9l-5 4z"/></svg><span>Live coach</span>';
      b.addEventListener("click", open);
      nav.prepend(b);
    }
    // live layer on the lesson video
    const wrap = $("lesson-wrap");
    if (wrap && !$("coach-live")) {
      const live = el("div", "coach-live");
      live.id = "coach-live";
      live.hidden = true;
      live.innerHTML = `
        <div class="coach-top"><div class="coach-badge"><i></i><span>${LIVE}</span><b id="coach-clock"></b></div><div class="coach-state" id="coach-state"></div></div>
        <div class="coach-pip"><video id="coach-cam" muted playsinline autoplay></video></div>
        <div class="coach-lines" id="coach-lines" aria-live="polite"></div>
        <div class="coach-btns">
          <button class="btn coach-mic" id="coach-mic" type="button" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/><path class="slash" d="M4 4l16 16"/></svg><span id="coach-mic-t">Mic on</span> <kbd>M</kbd></button>
          <button class="btn gold" id="coach-check" type="button">Session check</button>
          <button class="btn" id="coach-stop" type="button">Stop <kbd>Esc</kbd></button>
        </div>`;
      wrap.append(live);
      const note = el("div", "coach-note");
      note.id = "coach-note";
      note.hidden = true;
      wrap.append(note);
      $("coach-stop").addEventListener("click", stop);
      $("coach-mic").addEventListener("click", toggleMic);
      $("coach-check").addEventListener("click", () => { const c = api(); if (c && c.sessionCheck) c.sessionCheck(); });
    }
    // consent sheet over the stage
    if (!$("coach-sheet")) {
      const sh = el("div", "coach-sheet");
      sh.id = "coach-sheet";
      sh.hidden = true;
      sh.innerHTML = `
        <div class="coach-card" role="dialog" aria-modal="true" aria-labelledby="coach-title">
          <div class="kicker">Before it starts</div>
          <div class="coach-title" id="coach-title">Live coach</div>
          <p class="coach-text">${CONSENT}</p>
          <div class="coach-err" id="coach-err" hidden></div>
          <div class="coach-row">
            <button class="btn gold" id="coach-yes" type="button">I agree, start</button>
            <button class="btn ghost" id="coach-no" type="button">Not now</button>
          </div>
        </div>`;
      ($("stage") || document.body).append(sh);
      $("coach-yes").addEventListener("click", agree);
      $("coach-no").addEventListener("click", closeSheet);
    }
  }

  function sheetOpen() { return $("coach-sheet") && !$("coach-sheet").hidden; }
  function isLive() { return LIVE_STATES.includes(state); }

  function open() {
    if (!coach.ready || !api()) return;
    const b = $("btn-coach");
    if (!b || b.offsetParent === null) return;
    if (isLive()) return;
    $("coach-err").hidden = true;
    // say where it really goes: direct, or through a relay
    const via = coach.via ? String(coach.via) : "";
    $("coach-sheet").querySelector(".coach-text").textContent = via ? CONSENT_RELAY(via) : CONSENT;
    $("coach-sheet").hidden = false;
    $("coach-yes").focus();
  }
  function closeSheet() { $("coach-sheet").hidden = true; }

  async function agree() {
    const c = api();
    if (!c) return;
    $("coach-yes").disabled = true;
    setState("connecting");
    // on stage the coach would hear the presenter and the speakers, so the mic starts off there
    micOn = !onStage;
    renderMic();
    try {
      const ok = await c.start({
        video: $("coach-cam"),
        mic: micOn,
        onLine: (text, who) => addLine({ who: who === "note" ? "info" : "coach", text, final: true }),
        onState: (s, info) => setState(s, info),
      });
      if (ok === false) { if ($("coach-err").hidden) setState("error", { message: "The coach did not start.", fatal: true }); }
      else closeSheet();
    } catch (e) {
      if ($("coach-err").hidden) setState("error", { message: (e && e.message) || "The coach did not start.", fatal: true });
    }
    $("coach-yes").disabled = false;
  }

  function stop() {
    const c = api();
    try { if (c && c.stop && c.active && c.active()) c.stop(); } catch (e) { /* already stopped */ }
    if (isLive()) setState("stopped");
  }

  function setState(s, info) {
    info = info && typeof info === "object" ? info : { message: info || "" };
    const msg = info.message || "";
    if (s === "error" && info.fatal === false) {
      // still live: show the problem as a note line and carry on
      addLine({ who: "info", text: msg || "Something went wrong.", final: true });
      return;
    }
    if (s === "error" && sheetOpen()) {
      state = "error";
      $("coach-err").textContent = msg || "The coach did not start.";
      $("coach-err").hidden = false;
    } else state = s;
    const live = $("coach-live");
    const on = isLive();
    live.hidden = !on;
    live.dataset.state = state;
    document.body.classList.toggle("coach-on", on);
    $("coach-state").textContent = STATE_WORDS[state] || "";
    if (on && !started) {
      started = Date.now();
      maxS = Number(coach.max_s) || 300;
      lines = [];
      renderLines();
      clearInterval(timer);
      timer = setInterval(tickClock, 500);
    }
    if (on && state === "live" && info.started_at) { started = Number(info.started_at) || started; }
    if (on && info.max_s) maxS = Number(info.max_s) || maxS;
    if (on) tickClock();
    if (state === "speaking" && info.partial) addLine({ who: "coach", text: info.partial, final: false });
    if (!on) {
      started = 0;
      clearInterval(timer);
      const v = $("coach-cam");
      if (v) v.srcObject = null;
      if (msg && !sheetOpen()) showNote(msg);
    }
  }

  function renderMic() {
    const c = api();
    const can = !!(c && typeof c.mic === "function");
    $("coach-mic").hidden = !can;
    $("coach-mic").classList.toggle("off", !micOn);
    $("coach-mic").setAttribute("aria-pressed", String(micOn));
    $("coach-mic-t").textContent = micOn ? "Mic on" : "Mic off";
    // the badge never claims more than is true
    document.querySelector(".coach-badge span").textContent = micOn || !can ? LIVE : LIVE_NOMIC;
  }

  function toggleMic() {
    const c = api();
    if (!c || typeof c.mic !== "function" || !isLive()) return;
    const r = c.mic(!micOn);
    micOn = typeof r === "boolean" ? r : !micOn;
    renderMic();
  }

  function showNote(text) {
    const n = $("coach-note");
    n.textContent = text;
    n.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { n.hidden = true; }, 6000);
  }

  function tickClock() {
    const max = maxS || Number(coach.max_s) || 300;
    const left = Math.max(0, max - Math.floor((Date.now() - started) / 1000));
    $("coach-clock").textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  }

  function addLine(x, replaceInfo) {
    const line = typeof x === "string" ? { who: "coach", text: x, final: true } : Object.assign({ who: "coach", final: true }, x);
    if (!line.text) return;
    const last = lines[lines.length - 1];
    if (last && ((!last.final && last.who === line.who) || (replaceInfo && last.who === "info"))) lines[lines.length - 1] = line;
    else lines.push(line);
    if (lines.length > 6) lines = lines.slice(-6);
    renderLines();
  }

  function renderLines() {
    const box = $("coach-lines");
    if (!box) return;
    box.textContent = "";
    const lang = (document.querySelector("#lang-picker button.on") || {}).dataset;
    for (const l of lines.slice(-2)) {
      const p = el("p", `coach-line ${l.who}${l.final ? "" : " partial"}`, l.text);
      if (lang && lang.lang && l.who === "coach") p.lang = lang.lang;
      box.append(p);
    }
  }

  async function poll() {
    try {
      const s = await fetch("/api/state", { cache: "no-store" }).then((r) => r.json());
      const c = s && s.coach;
      coach = c && typeof c === "object" ? Object.assign({ max_s: 300 }, c) : { enabled: false, ready: false };
      onStage = !!(s && s.stage);
      if (coach.ready) loadLogic();
      const b = $("btn-coach");
      if (b) {
        b.hidden = !(coach.ready && api());
        b.title = coach.ready ? "Live coach (K)" : (coach.why_not || "");
      }
      // the lesson shut or the coach was switched off: stop at once
      if (isLive() && (!coach.ready || s.lesson_open === false)) stop();
    } catch (e) { /* try again */ }
    setTimeout(poll, 1500);
  }

  // Esc stops, and while the sheet is open no screen key leaks through
  window.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (sheetOpen()) {
      e.stopImmediatePropagation();
      if (e.key === "Escape") { closeSheet(); e.preventDefault(); }
      else if (e.key === "Enter" && document.activeElement && document.activeElement.tagName === "BUTTON") return;
      return;
    }
    if (isLive() && e.key === "Escape") { e.stopImmediatePropagation(); e.preventDefault(); stop(); }
    else if (isLive() && (e.key === "m" || e.key === "M")) { e.stopImmediatePropagation(); e.preventDefault(); toggleMic(); }
  }, true);

  build();
  poll();
  window.MueKruCoachUI = { open, stop, isLive: () => isLive() };
})();
