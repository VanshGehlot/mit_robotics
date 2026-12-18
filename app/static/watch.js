"use strict";
/* Trainer's Watch page: one recording, with his hand pose drawn over the video, the
   step shown as a caption in the picked language, and each step read aloud as it
   starts. Everything comes from this laptop. Hand points follow the robot gate: when
   the robot side is shut the server does not give them, and this page says why. */
(() => {
  const $ = (id) => document.getElementById(id);
  let scale = 1; // the page scale set by fit(), so the hand pose is drawn sharp on big screens
  const rid = (/rec=([^&]+)/.exec(location.hash) || [])[1] ? decodeURIComponent(/rec=([^&]+)/.exec(location.hash)[1]) : "";
  const video = $("w-video"), audio = $("w-audio"), canvas = $("w-overlay");
  const ICON_VOICE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>';
  const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];

  let rec = null, steps = [], rows = [], lang = "en", outline = null;
  let cur = -1;          // index of the step on screen
  let spoken = -1;       // index of the step whose voice was last started
  let holding = false;   // video paused by this page, waiting for the voice to finish
  let started = false;

  async function getJson(url) {
    const r = await fetch(url, { cache: "no-store" });
    let d = null;
    try { d = await r.json(); } catch (e) { d = null; }
    if (!r.ok) throw new Error((d && d.error) || "The app did not answer");
    return d;
  }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const row = (code) => rows.find((x) => x.code === code) || null;
  const text = (s, code) => (typeof s[code] === "string" ? s[code].trim() : "");
  const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

  // ---------------------------------------------------------------- languages
  function renderLangs() {
    const box = $("w-langs");
    box.textContent = "";
    for (const r of rows) {
      const b = el("button", `${r.code === lang ? "on" : ""}${r.voice ? "" : " text-only"}`.trim());
      b.type = "button";
      b.dataset.code = r.code;
      b.title = r.voice ? `${r.name}: captions and voice` : `${r.name}: captions only, no voice on this laptop`;
      if (r.voice) b.insertAdjacentHTML("beforeend", ICON_VOICE);
      const name = el("span", "", r.native && r.native !== r.name ? r.native : r.name);
      if (r.script_font) name.style.fontFamily = r.script_font;
      b.append(name);
      b.addEventListener("click", () => setLang(r.code, true));
      box.append(b);
    }
    const r = row(lang);
    $("w-lang-note").textContent = !r ? "" : r.voice
      ? `${r.name}: captions and voice.${r.draft ? " The translation is a draft until a native speaker checks it." : ""}`
      : `${r.name}: captions only. This laptop has no ${r.name} voice.`;
  }
  function setLang(code, say) {
    lang = code;
    try { localStorage.setItem("muekru-watch-lang", code); } catch (e) { /* private mode */ }
    renderLangs();
    renderSteps();
    showCaption();
    if (say && started && cur >= 0) speak(cur, true);
  }

  // ---------------------------------------------------------------- steps and captions
  function renderSteps() {
    const ol = $("w-steps");
    ol.textContent = "";
    const r = row(lang);
    steps.forEach((s, i) => {
      const li = el("li", i === cur ? "on" : "");
      const b = el("button");
      b.type = "button";
      const t = el("span", "t", text(s, lang) || text(s, "en"));
      if (r && r.script_font && text(s, lang)) t.style.fontFamily = r.script_font;
      t.append(el("span", "s", `${clock(s.start)} to ${clock(s.end)}`));
      b.append(el("span", "n", String(i + 1)), t);
      b.addEventListener("click", () => jump(i));
      li.append(b);
      ol.append(li);
    });
    $("w-steps-n").textContent = steps.length ? `${steps.length}` : "";
    const bar = $("w-progress");
    bar.textContent = "";
    steps.forEach((s, i) => {
      const seg = el("i");
      seg.style.flex = `${Math.max(0.5, s.end - s.start)} 1 0`;
      seg.append(el("b"));
      seg.addEventListener("click", () => jump(i));
      bar.append(seg);
    });
  }
  function showCaption() {
    const s = steps[cur];
    const r = row(lang);
    const main = $("w-cap-main");
    if (!s) {
      $("w-cap-step").textContent = steps.length ? "Before the first step" : "No steps yet";
      main.textContent = steps.length ? "\u00a0" : "This recording has no steps yet. Use Continue setup to add them.";
      main.style.fontFamily = "";
      $("w-cap-en").textContent = "\u00a0";
      return;
    }
    $("w-cap-step").textContent = `Step ${cur + 1} of ${steps.length}`;
    main.textContent = text(s, lang) || text(s, "en");
    main.style.fontFamily = r && r.script_font && text(s, lang) ? r.script_font : "";
    main.lang = r && r.tag ? r.tag : "en";
    $("w-cap-en").textContent = lang === "en" ? "\u00a0" : text(s, "en");
  }
  function markStep() {
    [...$("w-steps").children].forEach((li, i) => li.classList.toggle("on", i === cur));
    const on = $("w-steps").children[cur];
    if (on && on.scrollIntoView) on.scrollIntoView({ block: "nearest" });
  }
  function stepAt(t) {
    let k = -1;
    for (let i = 0; i < steps.length; i++) if (t >= steps[i].start - 0.02) k = i;
    return k;
  }

  // ---------------------------------------------------------------- narration
  function speak(i, force) {
    const s = steps[i];
    const r = row(lang);
    if (!s || !$("t-voice").checked || !r || !r.voice) { spoken = i; audio.pause(); release(); return; }
    if (!force && spoken === i) return;
    spoken = i;
    audio.pause();
    audio.src = `/api/rec/${encodeURIComponent(rid)}/voice?lang=${encodeURIComponent(lang)}&step=${encodeURIComponent(s.id)}`;
    audio.play().catch(() => { /* no clip for this step: the caption still shows */ });
  }
  const voiceBusy = () => !!audio.getAttribute("src") && !audio.paused && !audio.ended;
  function release() {
    if (!holding) return;
    holding = false;
    video.play().catch(() => {});
  }
  audio.addEventListener("ended", release);
  audio.addEventListener("error", release);

  function jump(i) {
    const s = steps[i];
    if (!s) return;
    holding = false;
    started = true;
    $("w-start").hidden = true;
    video.currentTime = s.start + 0.01;
    cur = i;
    showCaption(); markStep();
    speak(i, true);
    video.play().catch(() => {});
  }

  // ---------------------------------------------------------------- the frame loop
  function drawHands() {
    const W = canvas.clientWidth, H = canvas.clientHeight, dpr = (window.devicePixelRatio || 1) * scale;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!outline || !$("t-hands").checked || !video.videoWidth) return;
    const k = Math.min(W / video.videoWidth, H / video.videoHeight), w = video.videoWidth * k, hh = video.videoHeight * k;
    const x0 = (W - w) / 2, y0 = (H - hh) / 2;
    const n = Math.round((video.currentTime || 0) * outline.fps);
    let hands = null;
    for (const d of [0, -1, 1, -2, 2]) { if (outline.frames[n + d]) { hands = outline.frames[n + d]; break; } }
    if (!hands) return;
    const lw = Math.max(2, w / 320);
    for (const [side, pts] of hands) {
      const col = side === "left" ? "#1f9d7a" : "#e0a020";
      const P = (i) => [x0 + pts[2 * i] * w, y0 + pts[2 * i + 1] * hh];
      g.lineCap = "round"; g.lineJoin = "round";
      for (const pass of [[lw + 3, "rgba(255,255,255,0.9)"], [lw, col]]) {
        g.lineWidth = pass[0]; g.strokeStyle = pass[1];
        g.beginPath();
        for (const [a, b] of BONES) { const p = P(a), q = P(b); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
        g.stroke();
      }
      for (let i = 0; i < 21; i++) {
        const p = P(i);
        g.beginPath(); g.arc(p[0], p[1], lw * 1.25, 0, Math.PI * 2);
        g.fillStyle = "#fff"; g.fill(); g.lineWidth = Math.max(1.5, lw * 0.6); g.strokeStyle = col; g.stroke();
      }
    }
  }
  function tick() {
    requestAnimationFrame(tick);
    drawHands();
    if (!steps.length) return;
    const t = video.currentTime || 0;
    // Hold at the end of a step until its voice has finished, so no sentence is cut.
    const s = steps[cur];
    if (started && s && $("t-wait").checked && !video.paused && !holding && t >= s.end - 0.06 && cur < steps.length - 1 && voiceBusy()) {
      holding = true;
      video.pause();
    }
    const k = holding ? cur : stepAt(t);
    if (k !== cur) {
      cur = k;
      showCaption(); markStep();
      if (started && !video.paused) speak(cur, false);
    }
    const segs = $("w-progress").children;
    for (let i = 0; i < segs.length; i++) {
      const st = steps[i], b = segs[i].firstChild;
      const f = t >= st.end ? 1 : t <= st.start ? 0 : (t - st.start) / Math.max(0.01, st.end - st.start);
      b.style.width = `${Math.round(f * 1000) / 10}%`;
    }
  }

  // ---------------------------------------------------------------- start
  function begin() {
    started = true;
    $("w-start").hidden = true;
    video.controls = true;
    if (video.ended || video.currentTime >= (video.duration || 1e9) - 0.2) video.currentTime = 0;
    cur = stepAt(video.currentTime || 0);
    showCaption(); markStep();
    if (cur >= 0) speak(cur, true);
    video.play().catch(() => {});
  }
  $("w-start").addEventListener("click", begin);
  video.addEventListener("play", () => { if (!started) begin(); if (!holding && audio.paused && audio.src && !audio.ended && spoken === cur) audio.play().catch(() => {}); });
  video.addEventListener("pause", () => { if (!holding) audio.pause(); });
  video.addEventListener("ended", () => { holding = false; });
  $("t-voice").addEventListener("change", () => { if (!$("t-voice").checked) { audio.pause(); release(); } else if (started && cur >= 0) speak(cur, true); });
  document.addEventListener("keydown", (e) => {
    if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === " ") { e.preventDefault(); if (!started) begin(); else if (video.paused) { holding = false; video.play().catch(() => {}); } else video.pause(); }
    else if (e.key === "ArrowRight" && cur < steps.length - 1) jump(Math.max(0, cur + 1));
    else if (e.key === "ArrowLeft") jump(Math.max(0, cur - 1));
    else if (e.key === "Escape") location.href = "/";
  });

  async function load() {
    if (!rid) { location.replace("/"); return; }
    try {
      const d = await getJson(`/api/rec/${encodeURIComponent(rid)}`);
      rec = d.recording || d;
    } catch (e) {
      $("w-title").textContent = "This recording could not be opened";
      $("w-blocked").textContent = e.message; $("w-blocked").hidden = false;
      return;
    }
    const title = rec.is_original ? (rec.title || "Demo recording") : (rec.title || "Untitled");
    $("w-title").textContent = title;
    $("bar-title").textContent = title;
    document.title = `MueKru: ${title}`;
    $("link-setup").href = `/onboard#rec=${encodeURIComponent(rid)}`;
    steps = (rec.steps || []).filter((s) => s && typeof s.start === "number" && typeof s.end === "number").sort((a, b) => a.start - b.start);
    // The languages every step has text in. English, the source text, is always there.
    const all = (rec.languages && rec.languages.rows) || [];
    rows = all.filter((r) => r.code === "en" || (steps.length && steps.every((s) => text(s, r.code))));
    if (!rows.some((r) => r.code === "en")) rows.push({ code: "en", name: "English", native: "English", voice: false, tag: "en" });
    let want = "";
    try { want = localStorage.getItem("muekru-watch-lang") || ""; } catch (e) { want = ""; }
    lang = row(want) ? want : (row("th") ? "th" : rows[0].code);
    renderLangs(); renderSteps(); showCaption();

    // His hand pose: only while the robot side is open. The server decides, this page explains.
    const o = rec.outline || { open: false, why: "" };
    const tHands = $("t-hands");
    if (rec.hands && o.open) {
      try { const x = await getJson(`/api/rec/${encodeURIComponent(rid)}/hands/outline`); outline = x && x.frames ? x : null; } catch (e) { outline = null; }
    }
    if (!outline) {
      tHands.checked = false; tHands.disabled = true; tHands.closest("label").classList.add("off");
      $("t-hands-note").textContent = !rec.hands ? "Hand tracking has not been run on this video yet."
        : o.open ? "The hand points could not be loaded." : `Not shown: ${String(o.why || "the robot side is shut").replace(/\.$/, "")}.`;
    }

    if (!rec.clip_url) {
      $("w-blocked").textContent = "The video is not ready yet. Use Continue setup."; $("w-blocked").hidden = false;
      return;
    }
    video.addEventListener("error", () => {
      $("w-start").hidden = true;
      $("w-blocked").textContent = "This video cannot be shown yet. For the recording in the lesson, he must first say yes to teaching people.";
      $("w-blocked").hidden = false;
    }, { once: true });
    video.src = rec.clip_url;
    $("w-start").hidden = false;
    $("w-start").lastElementChild.textContent = steps.length ? "Play with narration" : "Play";
    requestAnimationFrame(tick);
  }
  // ---------------------------------------------------------------- one screen
  // Like Add a recording: the page is laid out on a canvas 1080 design px tall, as wide as the
  // window's shape (at least 1280), and scaled to the window. It fits the 3840x960 stage screen,
  // a 1920x1080 projector and a laptop window with no page scrolling. 2.4:1 and wider sets
  // body.wide (the caption moves beside the video).
  const DESIGN_H = 1080, MIN_W = 1280, WIDE = 2.4;
  function fit() {
    const cv = $("canvas");
    const W = window.innerWidth, H = window.innerHeight;
    if (!cv || !W || !H) return;
    // inside Add a recording on a short window: a shorter canvas, so the text stays readable
    const EMB = new URLSearchParams(location.search).has("embed");
    let s = H / (EMB && H < 600 ? 820 : EMB && H < 900 ? 900 : DESIGN_H);
    if (W / s < MIN_W) s = W / MIN_W;
    scale = s;
    cv.style.width = `${W / s}px`;
    cv.style.height = `${H / s}px`;
    cv.style.transform = Math.abs(s - 1) < 0.001 ? "" : `scale(${s})`;
    document.documentElement.style.setProperty("--H", `${H / s}px`);
    document.body.classList.toggle("wide", !EMB && W / H >= WIDE);
    // inside Add a recording: the captions sit on the video, like subtitles
    const cap = $("w-caption"), stg = $("w-stage");
    if (EMB && cap && stg && cap.parentNode !== stg) { stg.appendChild(cap); document.body.classList.add("w-embed"); }
  }
  window.addEventListener("resize", fit);
  fit();
  load();
})();
