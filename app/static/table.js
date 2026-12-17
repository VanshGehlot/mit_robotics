"use strict";
/* Table view: his real hands cut out on black, for a projector pointing down
   at the learner's table. The learner gets only pixels: the cut-out video
   (GET /api/table/video, under the lesson rule). No points or skeleton here:
   those are only in the robot lab. It follows the step on screen 3, loops it,
   and by default fits that step's hands to the screen, centred (key L: life
   size instead). The per-step boxes come from the cut-out's info file. */
(() => {
  const $ = (id) => document.getElementById(id);
  const v = $("v"), layer = $("layer"), pc = $("pts"), rc = $("ruler");
  const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [0, 17], [17, 18], [18, 19], [19, 20]];
  const FADES = [1, 0.7, 0.45, 0.25];
  const KEY = "muekru.table.v3";
  // CSS pixels per metre on the table. 96 px per inch is the browser's guess;
  // the presenter matches the 10 cm ruler to a real one with + and -.
  const DEFAULTS = { pxPerM: 3779.5, dx: 0, dy: 0, rot: 0, fade: 0, mirror: false, ruler: false, life: false, zoom: 1 };
  const MARGIN = 0.86;  // fit: the step's hands fill this share of the screen
  let cfg = Object.assign({}, DEFAULTS);
  const firstTime = !localStorage.getItem(KEY);
  try { Object.assign(cfg, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch (e) { /* defaults */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) { /* private mode */ } };

  let snap = null, lessonOpen = false, robotOpen = false;
  let cutKey = "", mPerPx = null, cutOk = false;
  let boxes = [];
  let steps = [], stepNo = 1, labelsMtime = null;
  let rate = 1, playing = true;

  function message(text) { const m = $("msg"); m.hidden = !text; m.textContent = text || ""; }

  function unloadVideo() {
    if (v.getAttribute("src")) { v.pause(); v.removeAttribute("src"); v.load(); }
    cutOk = false; cutKey = "";
  }

  async function getJSON(url) {
    const r = await fetch(url, { cache: "no-store" });
    let body = null;
    try { body = await r.json(); } catch (e) { /* empty or not JSON */ }
    return { ok: r.ok, status: r.status, body };
  }

  // why the video did not load: ask the route itself for its message
  async function explainVideo() {
    try {
      const r = await fetch(`/api/table/video`, { headers: { Range: "bytes=0-0" }, cache: "no-store" });
      if (r.ok) return "";
      const b = await r.json().catch(() => null);
      return (b && b.error) || "The hand video is not available.";
    } catch (e) { return "The app is not answering."; }
  }

  async function poll() {
    try {
      const s = (await getJSON("/api/state")).body;
      if (s) apply(s);
    } catch (e) { /* try again */ }
    setTimeout(poll, 1000);
  }

  async function apply(s) {
    snap = s;
    $("sim").hidden = !s.simulated;
    if (s.simulated) $("sim").title = s.simulated_reason || "Simulated consent for rehearsal";
    lessonOpen = typeof s.lesson_open === "boolean" ? s.lesson_open : !!(s.state.consent_live || {}).lesson;
    robotOpen = !!s.robot_open;

    if (!lessonOpen) {
      // he said no: nothing of his hands stays on the table
      unloadVideo();
      message(s.lesson_reason || "The worker said no.");
      return;
    }
    const cut = s.hands_cutout || {};
    const mtime = cut.mtime != null ? cut.mtime : s.hands_cutout_mtime;
    mPerPx = Number(cut.m_per_px) || null;
    boxes = Array.isArray(cut.steps) ? cut.steps : [];
    const key = `${(s.active_recording || {}).id}|${mtime}`;
    if (key !== cutKey) {
      cutKey = key; cutOk = false;
      v.src = `/api/table/video?v=${encodeURIComponent(String(mtime))}`;
      v.playbackRate = rate;
      message("Loading his hands");
    } else if (cutOk) message("");

    if (s.labels_mtime !== labelsMtime) {
      labelsMtime = s.labels_mtime;
      const r = await getJSON("/api/labels");
      if (r.ok && r.body) steps = r.body.steps || [];
    }
    if (s.state.step !== stepNo) { stepNo = s.state.step; seekStart(); layout(); }
  }

  v.addEventListener("loadeddata", () => { cutOk = true; message(""); layout(); seekStart(); if (playing) v.play().catch(() => {}); });
  v.addEventListener("error", async () => {
    if (!v.getAttribute("src")) return;
    cutOk = false;
    message(await explainVideo() || "The hand video did not load.");
  });

  function stepRange() {
    const st = steps.find((x) => x.id === stepNo) || steps[stepNo - 1];
    if (st) return [st.start, st.end];
    return [0, v.duration || 60];
  }
  function seekStart() {
    if (!cutOk) return;
    try { v.currentTime = stepRange()[0]; } catch (e) { /* not ready */ }
  }

  // size: video pixels -> metres (m_per_px from the stereo pair) -> screen pixels
  function cssPerVideoPx() {
    if (!v.videoWidth) return 1;
    if (mPerPx) return mPerPx * cfg.pxPerM;
    // no measured scale: fit the height, and + and - still size it
    return (innerHeight * 0.9 / v.videoHeight) * (cfg.pxPerM / DEFAULTS.pxPerM);
  }
  // the box his hands stay in during this step (video pixels), from the info file
  function stepBox(vw, vh) {
    const [a, b] = stepRange();
    let best = null, bestO = 0;
    for (const x of boxes) {
      const o = Math.min(b, x.end) - Math.max(a, x.start);
      if (o > bestO && Array.isArray(x.box)) { best = x.box; bestO = o; }
    }
    return best || [vw * 0.2, vh * 0.2, vw * 0.8, vh * 0.8];
  }
  function layout() {
    const vw = v.videoWidth || 1280, vh = v.videoHeight || 800;
    layer.style.width = `${vw}px`;
    layer.style.height = `${vh}px`;
    let k, cx = vw / 2, cy = vh / 2;
    if (cfg.life) k = cssPerVideoPx();
    else {
      // fit: this step's hands fill the screen, centred, the same for the whole step
      const [x0, y0, x1, y1] = stepBox(vw, vh);
      k = Math.min(innerWidth * MARGIN / Math.max(40, x1 - x0), innerHeight * MARGIN / Math.max(40, y1 - y0)) * cfg.zoom;
      cx = (x0 + x1) / 2; cy = (y0 + y1) / 2;
    }
    const sx = cfg.mirror ? -k : k;
    layer.style.transform = `translate(${cfg.dx * cfg.pxPerM}px, ${cfg.dy * cfg.pxPerM}px) rotate(${cfg.rot}deg) scale(${sx}, ${k}) translate(${-cx}px, ${-cy}px)`;
    layer.style.opacity = String(FADES[cfg.fade] ?? 1);
    if (pc.width !== vw || pc.height !== vh) { pc.width = vw; pc.height = vh; }
    drawRuler();
  }
  addEventListener("resize", layout);

  function drawRuler() {
    const dpr = window.devicePixelRatio || 1;
    const W = innerWidth, H = innerHeight;
    if (rc.width !== Math.round(W * dpr)) { rc.width = Math.round(W * dpr); rc.height = Math.round(H * dpr); }
    const g = rc.getContext("2d");
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, rc.width, rc.height);
    if (!cfg.ruler) return;
    g.setTransform(dpr, 0, 0, dpr, W / 2 * dpr, H / 2 * dpr);
    const cm = cfg.pxPerM / 100;
    g.strokeStyle = "rgba(255,255,255,0.10)"; g.lineWidth = 1;
    g.beginPath();
    for (let i = -15; i <= 15; i++) { g.moveTo(i * cm, -15 * cm); g.lineTo(i * cm, 15 * cm); g.moveTo(-15 * cm, i * cm); g.lineTo(15 * cm, i * cm); }
    g.stroke();
    const y = Math.min(12 * cm, H / 2 - 50);
    g.strokeStyle = "rgba(255,255,255,0.85)"; g.lineWidth = 2;
    g.beginPath(); g.moveTo(-5 * cm, y); g.lineTo(5 * cm, y);
    for (let i = 0; i <= 10; i++) { const x = (i - 5) * cm, t = i % 5 === 0 ? 0.6 * cm : 0.3 * cm; g.moveTo(x, y - t); g.lineTo(x, y + t); }
    g.stroke();
    g.fillStyle = "rgba(255,255,255,0.7)"; g.font = "14px ui-monospace, Menlo, monospace"; g.textAlign = "center";
    g.fillText(mPerPx ? "10 cm" : "10 cm (hand size not measured for this clip)", 0, y + 1.4 * cm + 6);
  }

  function loop() {
    if (cutOk && v.duration) {
      const [a, b] = stepRange();
      if (v.currentTime >= b || v.currentTime < a - 0.25) { try { v.currentTime = a; } catch (e) { /* seeking */ } }
    }
    requestAnimationFrame(loop);
  }

  let hudTimer = 0;
  function hud(extra) {
    const h = $("hud");
    const size = cfg.life ? `life size ${(cfg.pxPerM / DEFAULTS.pxPerM * 100).toFixed(1)}%` : `fit ${(cfg.zoom * 100).toFixed(0)}%`;
    h.textContent = extra || `${size}   turn ${cfg.rot} deg   fade ${Math.round((FADES[cfg.fade] ?? 1) * 100)}%` +
      `${cfg.mirror ? "   mirrored" : ""}   speed ${rate}x${playing ? "" : "   paused"}   step ${stepNo}   ? help`;
    h.classList.add("on");
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => h.classList.remove("on"), 1800);
  }

  addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key, big = e.shiftKey;
    const move = big ? 0.01 : 0.002;
    let note = "";
    if (k === "Escape") { if (!$("help").hidden) { $("help").hidden = true; document.body.classList.remove("show-cursor"); } else location.href = "/lesson"; return; }
    else if (k === "ArrowLeft") cfg.dx -= move;
    else if (k === "ArrowRight") cfg.dx += move;
    else if (k === "ArrowUp") cfg.dy -= move;
    else if (k === "ArrowDown") cfg.dy += move;
    else if (k === "+" || k === "=") { if (cfg.life) cfg.pxPerM *= big ? 1.01 : 1.002; else cfg.zoom *= big ? 1.1 : 1.02; }
    else if (k === "-" || k === "_") { if (cfg.life) cfg.pxPerM /= big ? 1.01 : 1.002; else cfg.zoom /= big ? 1.1 : 1.02; }
    else if (k === "l" || k === "L") { cfg.life = !cfg.life; note = cfg.life ? "Life size (match the ruler with + and -)" : "Fit his hands to the screen"; }
    else if (k === "q" || k === "Q") cfg.rot -= big ? 5 : 1;
    else if (k === "e" || k === "E") cfg.rot += big ? 5 : 1;
    else if (k === "f") cfg.fade = (cfg.fade + 1) % FADES.length;
    else if (k === "F") cfg.fade = (cfg.fade + FADES.length - 1) % FADES.length;
    else if (k === "m" || k === "M") cfg.mirror = !cfg.mirror;
    else if (k === "r" || k === "R") cfg.ruler = !cfg.ruler;
    else if (k === "p" || k === "P") note = "Points and skeleton are only in the robot lab";
    else if (k === "0") cfg = Object.assign({}, DEFAULTS);
    else if (k === " ") { playing = !playing; if (playing) v.play().catch(() => {}); else v.pause(); }
    else if (k === ",") { rate = Math.max(0.25, rate / 2); v.playbackRate = rate; }
    else if (k === ".") { rate = Math.min(1, rate * 2); v.playbackRate = rate; }
    else if (k === "?" || k === "h" || k === "H") { $("help").hidden = !$("help").hidden; document.body.classList.toggle("show-cursor", !$("help").hidden); }
    else return;
    e.preventDefault();
    cfg.rot = Math.round(cfg.rot) % 360;
    save(); layout(); hud(note);
  });

  if (location.hash === "#help" || firstTime) { $("help").hidden = false; document.body.classList.add("show-cursor"); }
  message("Loading his hands");
  layout();
  poll();
  requestAnimationFrame(loop);
})();
