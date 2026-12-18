"use strict";
/* MueKru front end. Plain JavaScript, no outside code, works offline.
   The server owns all state. This page polls /api/state and draws it.
   The robot gate is decided on the server (robot_open in app/server.py).
   This page only shows what the server says. */
(() => {
  const POLL_MS = 400;
  const EXPORT_LABEL = "Download robot ready data";
  const BANDS = {
    1: "Meet the teacher: a skilled worker.",
    2: "Draft steps. A person approves each one.",
    3: "Our rule: no recording teaches a robot until it has taught a person.",
    4: "The worker stays in control of his recording.",
    5: "One recording. Two students.",
  };
  const MSG = {
    open: "Open. It taught a person first.",
    locked: "Locked. It has to teach a person first.",
    saidNo: "The worker said no.",
    notAgreed: "The worker has not agreed.",
    notConfirmed: "Consent not confirmed.",
  };
  const LOCK_SUB = {
    [MSG.locked]: "Opens when a learner passes every step and the worker agrees.",
    [MSG.saidNo]: "Robots cannot use this recording.",
    [MSG.notAgreed]: "He did not agree to robot use. That answer stands.",
    [MSG.notConfirmed]: "Consent not confirmed. Robots stay locked until it is.",
  };
  const HAND_EDGES = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17],
  ];
  const HAND_COLOURS = { left: "#e0a020", right: "#5cc2a8" };
  // Lesson languages come from the server (state.languages). Until it sends a
  // list, Thai, Burmese and English. Every translation is a draft until a
  // native speaker checks it.
  const FALLBACK_LANGS = [
    { code: "th", name: "Thai", native: "ไทย" },
    { code: "my", name: "Burmese", native: "မြန်မာ" },
    { code: "en", name: "English", native: "English" },
  ];
  function languages() {
    const l = snap && (snap.languages || (snap.state && snap.state.languages));
    if (Array.isArray(l) && l.length) return l;
    return FALLBACK_LANGS.map((x) => Object.assign({ voice: !!(snap && snap.voices && snap.voices[x.code]) }, x));
  }
  const transLangs = () => languages().filter((x) => x.code !== "en");
  const langAttr = (code) => ((languages().find((x) => x.code === code) || {}).tag || (code === "zh" ? "zh-Hans" : code));
  const LANG_NAME = new Proxy({}, { get: (_, code) => ((languages().find((x) => x.code === code) || {}).name || String(code)) });
  const notReadyText = (code) => `${LANG_NAME[code]} not written yet, showing English`;
  function hasVoice(code) {
    const l = languages().find((x) => x.code === code);
    if (l && typeof l.voice === "boolean") return l.voice;
    return !!(snap && snap.voices && snap.voices[code]);
  }
  function langCounts(code) {
    const l = languages().find((x) => x.code === code) || {};
    const list = steps();
    const total = Number.isFinite(l.total) ? l.total : list.length;
    const written = Number.isFinite(l.written) ? l.written : list.filter((s) => (s[code] || "").trim()).length;
    const checked = Number.isFinite(l.checked) ? l.checked : list.filter((s) => s[`${code}_status`] === "checked").length;
    return { total, written, checked };
  }
  let langsKey = "";
  function renderLangPicker() {
    const ls = languages();
    const key = JSON.stringify(ls.map((l) => [l.code, l.native, hasVoice(l.code), langCounts(l.code)]));
    if (key === langsKey) return;
    const first = langsKey === "";
    langsKey = key;
    const box = $("lang-picker");
    box.textContent = "";
    for (const l of ls) {
      const b = el("button", "lang-btn");
      b.type = "button";
      b.dataset.lang = l.code;
      const nm = el("span", "ln", l.native || l.name);
      nm.lang = langAttr(l.code);
      let mark;
      if (l.code === "en") mark = "";
      else {
        const c = langCounts(l.code);
        mark = !c.written ? "not written" : c.checked >= c.total && c.total ? "checked" : "draft, not checked";
      }
      const m = el("span", "lm", [mark, hasVoice(l.code) ? "voice" : "no voice"].filter(Boolean).join(" · "));
      if (l.code !== "en" && mark !== "checked") m.classList.add("draft");
      b.title = l.name;
      b.append(nm, m);
      b.addEventListener("click", () => post("/api/language", { language: l.code }));
      box.append(b);
    }
    // a new language list means new rows in Review too
    if (!first && !reviewDirty) buildReview();
  }
  const CHECK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

  const $ = (id) => document.getElementById(id);
  // ?still turns motion off, for screenshots and the backup video
  if (/[?&]still\b/.test(location.search)) document.documentElement.classList.add("still");
  const v1 = $("v1"), v2 = $("v2"), v3 = $("v3"), v5 = $("v5");
  const canvas = $("robot-canvas");
  const ctx = canvas.getContext("2d");
  const twin = $("twin-canvas");
  const tctx = twin.getContext("2d");
  const voiceEl = $("voice");

  let snap = null;          // last /api/state
  let epoch = null;
  let version = -1;
  let labels = null;
  let labelsMtime;
  let hands = new Map();    // frame number -> hands (2D)
  let hands3d = new Map();  // frame number -> hands (3D, metres)
  let handsFps = 30;
  let handsMtime;
  let hands3dMtime;
  let robotPoses = new Map(); // frame number -> gripper poses (data/robot.json)
  let robotScene = null;
  let robotMtime;
  let robotView = "twin";
  let autoVoice = false;
  try {
    robotView = localStorage.getItem("muekru.robotView") === "camera" ? "camera" : "twin";
    autoVoice = localStorage.getItem("muekru.autoVoice") === "1";
  } catch (e) { /* storage blocked */ }
  let lastVoiceKey = null;
  let voiceUrl = null;
  let voiceToken = 0;
  let twinFailed = false;
  const voiceKinds = {};
  let shownScreen = null;
  let loopStep = null;
  let reviewDirty = false;
  let robotWasOpen = false;
  let selectedReview = null;
  let stageScale = 1;

  // ---------------------------------------------------------------- stage
  // A very wide screen (the main stage is 3840 x 960) gets a wider stage, still
  // 1080 tall, and body.wide switches the screens to their wide layouts.
  let stageW = 1920;
  function fit() {
    const ar = window.innerWidth / Math.max(1, window.innerHeight);
    const wide = ar >= 2.4;
    stageW = wide ? Math.round(Math.min(4320, 1080 * ar)) : 1920;
    document.body.classList.toggle("wide", wide);
    document.documentElement.style.setProperty("--stage-w", stageW + "px");
    $("stage").style.width = stageW + "px";
    const s = Math.min(window.innerWidth / stageW, window.innerHeight / 1080);
    stageScale = s;
    const x = (window.innerWidth - stageW * s) / 2;
    const y = (window.innerHeight - 1080 * s) / 2;
    $("stage").style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    sizeCanvas();
  }
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  function sizeEl(c) {
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    const k = Math.min(2, Math.max(1, dpr * stageScale));
    const W = Math.round(w * k), H = Math.round(h * k);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  }
  function sizeCanvas() { sizeEl(canvas); sizeEl(twin); }
  window.addEventListener("resize", fit);
  fit();

  // ---------------------------------------------------------------- api
  async function api(method, path, body) {
    const opts = { method, cache: "no-store", headers: {} };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function send(method, path, body) {
    try {
      const s = await api(method, path, body);
      apply(s, true);
      return s;
    } catch (e) {
      toast(e.message);
      return null;
    }
  }
  const post = (path, body) => send("POST", path, body || {});

  let toastTimer = null;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  // ---------------------------------------------------------------- state
  function apply(s, fromAction) {
    if (!s || !s.state) return;
    if (s.epoch !== epoch) { epoch = s.epoch; version = -1; }
    if (!fromAction && s.state.version < version) return; // stale poll
    version = s.state.version;
    snap = s;
    render();
    if (recorder && s.state.screen !== 2) stopRecording(true);
    refreshVoiceControls();
    syncMediaVersions(s);
    syncContent(s);
    syncFullCaption();
    if (s.labels_mtime !== labelsMtime) loadLabels(s.labels_mtime);
    if (s.hands_mtime !== handsMtime) loadHands(s.hands_mtime);
    if (s.hands3d_mtime !== hands3dMtime) loadHands3d(s.hands3d_mtime);
    if (s.robot_mtime !== robotMtime) loadRobot(s.robot_mtime);
    // The server may refuse the hand and robot files (403) while robot data is
    // locked. Fetch them again as soon as the gate opens.
    // When the gate shuts, drop the hand and robot data from this page too.
    if (gateWasOpen && !s.robot_open) {
      hands = new Map(); hands3d = new Map(); robotPoses = new Map(); robotScene = null;
      handCache.clear();
      ["hands", "hands3d", "robot"].forEach((x) => lockedFeeds.add(x));
      clearCanvas(); clearReadout();
    }
    gateWasOpen = !!s.robot_open;
    if (s.robot_open && lockedFeeds.size) {
      const was = new Set(lockedFeeds);
      lockedFeeds.clear();
      if (was.has("hands")) loadHands(s.hands_mtime);
      if (was.has("hands3d")) loadHands3d(s.hands3d_mtime);
      if (was.has("robot")) loadRobot(s.robot_mtime);
    }
  }
  const lockedFeeds = new Set();
  let gateWasOpen = false;
  function feedFailed(name, e) { if (e && e.status === 403) lockedFeeds.add(name); }

  async function loadRobot(mtime) {
    robotMtime = mtime;
    if (mtime == null) { robotPoses = new Map(); robotScene = null; return; }
    try {
      const r = await api("GET", "/api/robot");
      const m = new Map();
      for (const f of (r && r.frames) || []) m.set(f.frame, f.hands || []);
      robotPoses = m;
      robotScene = r && r.scene && Array.isArray(r.scene.centre) ? r.scene : null;
      twinTarget = null;
    } catch (e) {
      feedFailed("robot", e);
      robotPoses = new Map();
      robotScene = null;
    }
    renderPack();
    if (snap && snap.robot_open && shownScreen === 3) drawRobot(v3.currentTime);
  }

  async function loadLabels(mtime) {
    labelsMtime = mtime;
    try {
      labels = await api("GET", "/api/labels");
    } catch (e) {
      toast(e.message);
      return;
    }
    if (!reviewDirty) buildReview();
    buildChecklist();
    buildTimeline($("tl3-segs"), false);
    renderPack();
    render();
  }

  async function loadHands(mtime) {
    handsMtime = mtime;
    if (mtime == null) { hands = new Map(); } else {
      try {
        const h = await api("GET", "/api/hands");
        const m = new Map();
        for (const f of h.frames || []) m.set(f.frame, f.hands || []);
        hands = m;
        handsFps = h.fps || 30;
      } catch (e) {
        feedFailed("hands", e);
        hands = new Map();
      }
    }
    renderPack();
  }

  // 3D points are optional; a missing file just means no 3D readout.
  async function loadHands3d(mtime) {
    hands3dMtime = mtime;
    if (mtime == null) { hands3d = new Map(); renderPack(); return; }
    try {
      const h3 = await api("GET", "/api/hands3d");
      const m3 = new Map();
      for (const f of (h3 && h3.frames) || []) m3.set(f.frame, f.hands || []);
      hands3d = m3;
    } catch (e) {
      feedFailed("hands3d", e);
      hands3d = new Map();
    }
    handCache.clear();
    renderPack();
  }

  // What a robot lab would get. Only lists what the files really hold.
  function renderPack() {
    const items = [];
    if (steps().length) items.push(`${steps().length} steps with start and end times`);
    if (hands.size) items.push("2D hand points, 21 per hand");
    if (hands3d.size) items.push("3D hand joints in metres, from stereo, ready for a humanoid hand");
    items.push("The worker's consent record");
    const ul = $("pack-list");
    ul.textContent = "";
    for (const t of items) {
      const li = el("li");
      li.innerHTML = CHECK_SVG;
      li.append(document.createTextNode(t));
      ul.append(li);
    }
  }

  async function pollLoop() {
    for (;;) {
      try {
        const s = await api("GET", "/api/state");
        $("tag-offline").hidden = true;
        apply(s, false);
      } catch (e) {
        $("tag-offline").hidden = false;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  // ---------------------------------------------------------------- helpers
  const steps = () => (labels && Array.isArray(labels.steps) ? labels.steps : []);
  // The steps a learner is taught and ticked on. On stage (--stage) only the
  // stage steps; review (screen 2) always shows every step.
  function lessonSteps() {
    const all = steps();
    const st = snap && snap.stage;
    if (!st || !Array.isArray(st.steps) || !st.steps.length) return all;
    const keep = new Set(st.steps);
    return all.filter((s) => keep.has(s.id));
  }
  function currentStep() {
    const list = lessonSteps();
    if (!list.length || !snap) return null;
    return list.find((s) => s.id === snap.state.step) || list[0];
  }
  function stepAt(t) {
    const list = steps();
    return list.find((s) => t >= s.start && t < s.end) || null;
  }
  function clipDuration() {
    const list = steps();
    const d = labels && labels.clip && Number(labels.clip.duration_s);
    if (d > 0) return d;
    if (v3.duration > 0) return v3.duration;
    return list.length ? list[list.length - 1].end : 60;
  }
  function seek(v, t) {
    try { v.currentTime = t; } catch (e) { /* not loaded yet */ }
  }
  function playSafe(v) {
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
    return p;
  }
  function robotAllowedByConsent() {
    const c = snap.labels_consent;
    return snap.state.consent_live.robot && c.robot && c.confirmed;
  }
  function learnerPassed() {
    const st = snap.state;
    return !!(snap.run_pass || (st.saved_run_loaded && snap.pass_used));
  }
  function textFor(step, lang) {
    if (!step) return { text: "", fallback: false };
    const t = (step[lang] || "").trim();
    if (lang !== "en" && !t) return { text: step.en || "", fallback: true };
    return { text: t, fallback: false };
  }
  function isDraft(step, lang) {
    if (!step) return false;
    if (lang === "en") return !step.reviewed;
    return step[`${lang}_status`] !== "checked";
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function mmss(t) {
    const s = Math.max(0, Math.round(Number(t) || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  function skillName() {
    if (!labels) return "";
    if (labels.title_en) return labels.title_en;
    const s = String(labels.skill || "").replace(/_/g, " ").trim();
    return s ? s[0].toUpperCase() + s.slice(1) : "";
  }

  // ---------------------------------------------------------------- garland
  // Half jasmine (one flower per lesson step), half data points (the robot
  // side). Flowers bloom as the trainer ticks steps; the data half lights up
  // only when the server says the robot side is open.
  function garlandSVG(o) {
    const C = 110, R = 86;
    const pt = (deg, r) => [C + r * Math.cos((deg * Math.PI) / 180), C + r * Math.sin((deg * Math.PI) / 180)];
    let s = `<circle class="ring-line" cx="${C}" cy="${C}" r="${R}"/>`;
    s += `<line class="g-divider" x1="${C}" y1="${C - R + 16}" x2="${C}" y2="${C + R - 16}"/>`;
    // data half: points on the right arc plus an inner row, joined up
    const outer = [], inner = [];
    for (let i = 0; i < 9; i++) outer.push(pt(-72 + i * 18, R));
    for (let i = 0; i < 5; i++) inner.push(pt(-54 + i * 27, R - 26));
    let net = "";
    for (let i = 0; i < outer.length - 1; i++) net += `<line x1="${outer[i][0]}" y1="${outer[i][1]}" x2="${outer[i + 1][0]}" y2="${outer[i + 1][1]}"/>`;
    for (let i = 0; i < inner.length; i++) {
      const a = outer[i * 2], b = outer[i * 2 + 1] || outer[i * 2];
      net += `<line x1="${inner[i][0]}" y1="${inner[i][1]}" x2="${a[0]}" y2="${a[1]}"/>`;
      net += `<line x1="${inner[i][0]}" y1="${inner[i][1]}" x2="${b[0]}" y2="${b[1]}"/>`;
      if (i < inner.length - 1) net += `<line x1="${inner[i][0]}" y1="${inner[i][1]}" x2="${inner[i + 1][0]}" y2="${inner[i + 1][1]}"/>`;
    }
    for (const [x, y] of outer) net += `<circle cx="${x}" cy="${y}" r="4.6"/>`;
    for (const [x, y] of inner) net += `<circle cx="${x}" cy="${y}" r="3.4"/>`;
    s += `<g class="g-net">${net}</g>`;
    // person half: flowers on the left arc
    const n = Math.max(1, Math.min(12, o.n || 1));
    for (let i = 0; i < n; i++) {
      const deg = n === 1 ? 180 : 252 - (i * (252 - 108)) / (n - 1); // step 1 at the top, near the rose
      const [x, y] = pt(deg, R);
      const cls = ["flower"];
      if (i < o.bloomed) cls.push("bloom");
      if (o.current === i) cls.push("current");
      const sc = i < o.bloomed ? 1 : 0.8;
      let petals = "";
      for (let k = 0; k < 5; k++) petals += `<ellipse class="petal" cx="0" cy="-6.2" rx="3.9" ry="6" transform="rotate(${k * 72})"/>`;
      s += `<g class="${cls.join(" ")}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${sc})">${petals}<circle class="core" r="3.2"/></g>`;
    }
    // rose at the top, a small gold tassel at the bottom (as on the one-pager)
    s += `<circle class="g-rose" cx="${C}" cy="${C - R}" r="10"/><circle class="g-rose-in" cx="${C}" cy="${C - R}" r="4.5"/>`;
    s += `<path class="g-tassel" d="M${C} ${C + R + 2} v14 M${C - 6} ${C + R + 8} v10 M${C + 6} ${C + R + 8} v10"/>`;
    if (o.labels) {
      s += `<text class="g-label" x="${C - 12}" y="${C + 5}" text-anchor="end">person</text>`;
      s += `<text class="g-label" x="${C + 12}" y="${C + 5}">robot</text>`;
    }
    return s;
  }
  function drawGarland(svg, o) {
    const key = JSON.stringify(o);
    if (svg.dataset.key === key) return;
    svg.dataset.key = key;
    svg.innerHTML = garlandSVG(o);
    svg.classList.toggle("g-open", o.state === "open");
    svg.classList.toggle("g-no", o.state === "no");
  }

  // ---------------------------------------------------------------- render
  function render() {
    if (!snap) return;
    const st = snap.state;

    if (st.screen !== shownScreen) switchScreen(shownScreen, st.screen);
    let band = BANDS[st.screen] || "";
    if (st.screen === 1 && labels && labels.source && labels.source.country) {
      band = `Meet the teacher: a skilled worker in ${labels.source.country}.`;
    }
    if (st.screen === 2) band = reviewBand();
    $("band-text").textContent = band;
    $("band-n").textContent = String(NAV.ofScreen(st.screen)).padStart(2, "0");
    $("band-meta").textContent = bandMeta(st.screen);
    renderNext(st.screen);
    document.querySelectorAll("#rail button").forEach((b) => {
      const n = Number(b.dataset.screen);
      b.classList.toggle("on", n === st.screen);
      b.classList.toggle("past", n < st.screen);
    });
    const labTab = $("rail-lab");
    if (labTab) labTab.classList.toggle("past", st.screen >= 4);  // the lab sits between Learn and Worker

    $("tag-placeholder").hidden = snap.draft_source !== "placeholder";
    $("tag-consent").hidden = snap.labels_consent.confirmed;
    $("tag-rehearsal").hidden = snap.mode !== "rehearsal" || !!snap.simulated;
    const sim = $("tag-sim");
    sim.hidden = !snap.simulated;
    sim.title = snap.simulated_reason || "";
    $("tag-saved").hidden = !st.saved_run_loaded;

    renderScreen1();
    renderScreen2();
    renderScreen3();
    renderScreen4();
    renderScreen5();
  }

  // What really happened to his clip: frames go to the AI model only when an AI
  // draft was made (labels.draft_source "ai"). Everything else stayed here.
  function sentToModel() {
    if (!labels || labels.draft_source !== "ai") return null;
    const m = labels.draft_meta || {};
    return { frames: Number(m.frames) || null };
  }
  function reviewBand() {
    const src = snap && snap.draft_source;
    if (src === "ai") return "AI drafted the steps. A person approves each one.";
    if (src === "placeholder") return "Draft steps. No frames have gone to the AI model yet. A person approves each one.";
    return "A person wrote the steps. A person approves each one.";
  }

  function bandMeta(n) {
    const list = steps();
    const dur = labels && labels.clip && Number(labels.clip.duration_s);
    const skill = skillName();
    if (n === 1) {
      const sent = sentToModel();
      const where = sent ? (sent.frames ? `${sent.frames} frames sent to the AI model` : "frames sent to the AI model") : "stays on this laptop";
      return [skill, dur > 0 ? `${dur.toFixed(1)} s` : "", where].filter(Boolean).join("  ·  ");
    }
    if (n === 2) {
      const src = snap.draft_source === "ai" ? "Drafted by AI" : snap.draft_source === "placeholder" ? "Placeholder draft" : "Written by a person";
      return list.length ? `${src}  ·  ${list.filter((x) => x.reviewed).length} of ${list.length} approved` : src;
    }
    if (n === 3) {
      const t = snap.state.ticks.length;
      const who = snap.mode === "rehearsal" ? "Rehearsal, not counted" : "Real learner";
      const n3 = lessonSteps().length;
      return n3 ? `${who}  ·  ${t} of ${n3} steps done` : who;
    }
    if (n === 4) return skill;
    return "";
  }

  function switchScreen(from, to) {
    shownScreen = to;
    if (to !== 3) { voiceEl.pause(); lastVoiceKey = null; }
    const screens = $("screens");
    if (from == null) screens.classList.add("no-anim"); // first paint: no fade
    document.querySelectorAll(".screen").forEach((s) => {
      s.classList.toggle("active", Number(s.dataset.screen) === to);
    });
    if (from == null) requestAnimationFrame(() => requestAnimationFrame(() => screens.classList.remove("no-anim")));
    [v1, v2, v3, v5].forEach((v) => v.pause());
    if (to === 1) playSafe(v1);
    if (to === 3) { sizeCanvas(); syncLessonVideo(true); playSafe(v3); }
    if (to === 5) startEnding();
  }

  // 1. the recording
  function renderScreen1() {
    const live = snap.state.consent_live;
    const c = snap.labels_consent;
    $("sw-lesson").setAttribute("aria-checked", String(live.lesson));
    $("sw-robot").setAttribute("aria-checked", String(live.robot));
    $("sw-lesson-note").textContent = live.lesson ? "On. People can learn from it." : "Off. The lesson is hidden.";
    let robotNote;
    if (!consentSigned()) robotNote = "Locked. Consent not confirmed.";
    else if (!c.robot) robotNote = "He did not agree. That answer stands.";
    else if (live.robot) robotNote = "Allowed, but only after a person has passed.";
    else robotNote = "Off. Robots get nothing.";
    $("sw-robot-note").textContent = robotNote;
    $("perm-lesson").classList.toggle("on", !!live.lesson);
    $("perm-robot").classList.toggle("on", robotAllowedByConsent());
    $("perm-robot").classList.toggle("no", c.confirmed && (!c.robot || !live.robot));

    const note = $("consent-note");
    note.textContent = "";
    if (!consentSigned()) {
      note.className = "consent-line warn";
      note.append(el("b", "", "Consent not confirmed."), document.createTextNode(" Robots stay locked until it is."));
    } else {
      note.className = "consent-line";
      note.append(el("b", "", "Signed form on file."),
        document.createTextNode(` People: ${c.lesson ? "yes" : "no"}. Robots: ${c.robot ? "yes" : "no"}.`));
    }
    if (labels) {
      const clip = labels.clip || {};
      const src = labels.source || {};
      const parts = [];
      if (src.country) parts.push(`Recorded in ${src.country}`);
      if (clip.duration_s) parts.push(`${Math.round(clip.duration_s)} seconds`);
      parts.push("first person view");
      $("clip-caption").textContent = parts.join(". ") + ".";
    }
    renderSpec();
  }

  let specKey = "";
  function renderSpec() {
    const dur = labels && labels.clip && Number(labels.clip.duration_s);
    const frames = dur > 0 ? Math.round(dur * handsFps) : 0;
    const cells = [
      ["Length", dur > 0 ? `${dur.toFixed(1)} s` : "-", "one take"],
      ["Frames", frames ? frames.toLocaleString("en-US") : "-", `${handsFps} per second`],
      ["Camera", "Stereo", "head mounted, his view"],
      ["Where it lives", "This laptop", sentToModel() ? `${sentToModel().frames ? sentToModel().frames + " frames" : "frames"} sent to the AI model to draft steps` : "nothing uploaded"],
    ];
    const key = JSON.stringify(cells);
    if (key === specKey) return;
    specKey = key;
    const box = $("s1-spec");
    box.textContent = "";
    for (const [k, v, n] of cells) {
      const d = el("div", "spec-cell");
      d.append(el("span", "spec-k", k), el("b", "spec-v", v), el("span", "spec-n", n));
      box.append(d);
    }
  }
  function fmtTc(t) {
    if (!(t >= 0)) t = 0;
    const m = Math.floor(t / 60), s = t - m * 60;
    return `${String(m).padStart(2, "0")}:${s.toFixed(1).padStart(4, "0")}`;
  }
  function tickTimecode() {
    if (shownScreen === 1 && v1.duration > 0) {
      $("v1-tc").textContent = `${fmtTc(v1.currentTime)} / ${fmtTc(v1.duration)}`;
      $("v1-bar").style.width = `${(100 * v1.currentTime) / v1.duration}%`;
    }
    requestAnimationFrame(tickTimecode);
  }
  requestAnimationFrame(tickTimecode);

  // 2. review
  function renderScreen2() {
    const b = $("draft-badge");
    if (snap.draft_source === "placeholder") {
      b.textContent = "Drafted without the clip. Check each step against the video";
      b.className = "badge placeholder";
    } else if (snap.draft_source === "ai") {
      b.textContent = "Drafted by AI";
      b.className = "badge";
    } else {
      b.textContent = "Draft";
      b.className = "badge";
    }
    updateApproveMeter();
  }

  function updateApproveMeter() {
    const rows = document.querySelectorAll("#review-list .rv");
    const ok = document.querySelectorAll("#review-list .rv.approved").length;
    const rc = $("review-count");
    rc.textContent = "";
    if (rows.length) rc.append(el("span", "", `${ok} of ${rows.length}`), document.createTextNode(" steps approved by a person"));
    $("review-meter").style.width = rows.length ? `${(100 * ok) / rows.length}%` : "0";
    document.querySelectorAll("#tl2-segs .tl-seg").forEach((seg) => {
      const row = document.querySelector(`#review-list .rv[data-id="${seg.dataset.id}"]`);
      seg.classList.toggle("approved", !!(row && row.classList.contains("approved")));
    });
  }

  function buildTimeline(box, clickable) {
    box.textContent = "";
    const dur = clipDuration();
    for (const s of steps()) {
      const seg = el(clickable ? "button" : "div", "tl-seg", String(s.id));
      seg.dataset.id = s.id;
      seg.style.left = `${(100 * s.start) / dur}%`;
      seg.style.width = `${(100 * Math.max(0.2, s.end - s.start)) / dur}%`;
      if (clickable) {
        seg.type = "button";
        seg.addEventListener("click", () => selectReview(s.id, true));
      }
      box.append(seg);
    }
    if (box.id === "tl2-segs") $("tl2-end").textContent = mmss(dur);
  }

  function buildReview() {
    const box = $("review-list");
    const openIds = new Set([...box.querySelectorAll(".rv.open")].map((c) => c.dataset.id)); // keep open editors open
    box.textContent = "";
    for (const s of steps()) {
      const card = el("div", "rv" + (s.reviewed ? " approved" : "") + (openIds.has(String(s.id)) ? " open" : ""));
      card.dataset.id = s.id;

      const main = el("div", "rv-main");
      main.append(el("div", "rv-num", String(s.id)));
      const text = el("div", "rv-text");
      text.append(el("div", "rv-en", s.en || ""));
      const tr = el("div", "rv-tr");
      const cur = snap && snap.state.language !== "en" ? snap.state.language : "th";
      const line = el("span", (s[cur] || "").trim() ? "" : "missing", (s[cur] || "").trim() || `${LANG_NAME[cur]} not written yet`);
      line.lang = langAttr(cur);
      tr.append(line);
      const pills = el("span", "rv-langs");
      for (const l of transLangs()) {
        const written = !!(s[l.code] || "").trim();
        const state = !written ? "missing" : s[`${l.code}_status`] === "checked" ? "checked" : "draft";
        const pill = el("i", `lp ${state}`, l.native || l.name);
        pill.lang = langAttr(l.code);
        pill.title = `${l.name}: ${state === "missing" ? "not written" : state}`;
        pills.append(pill);
      }
      tr.append(pills);
      text.append(tr);
      main.append(text);
      main.append(el("span", "rv-time", `${mmss(s.start)} to ${mmss(s.end)}`));

      const actions = el("div", "rv-actions");
      const edit = el("button", "rv-edit", "Edit");
      edit.type = "button";
      edit.addEventListener("click", (e) => { e.stopPropagation(); card.classList.toggle("open"); });
      const approve = el("button", "rv-approve");
      approve.type = "button";
      approve.innerHTML = CHECK_SVG;
      approve.append(el("span", "", "Approve"));
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.hidden = true;
      cb.dataset.f = "reviewed";
      cb.checked = !!s.reviewed;
      approve.addEventListener("click", (e) => {
        e.stopPropagation();
        cb.checked = !cb.checked;
        card.classList.toggle("approved", cb.checked);
        approve.querySelector("span").textContent = cb.checked ? "Approved" : "Approve";
        markDirty();
        updateApproveMeter();
      });
      approve.querySelector("span").textContent = s.reviewed ? "Approved" : "Approve";
      actions.append(edit, approve, cb);
      main.append(actions);
      main.addEventListener("click", () => selectReview(s.id, true));
      card.append(main);

      const ed = el("div", "rv-editor");
      ed.append(textRow("English", "en", s.en, null));
      for (const l of transLangs()) {
        const row = textRow(l.name, l.code, s[l.code], `${l.code}_status`, s[`${l.code}_status`], l.code);
        row.append(voiceControls(l.code, s.id));
        ed.append(row);
      }
      ed.append(textRow("Check", "check", s.check, null));
      const times = el("div", "rv-times");
      times.append(el("span", "", "Start"), numInput("start", s.start), el("span", "", "End"), numInput("end", s.end), el("span", "", "seconds"));
      ed.append(times);
      card.append(ed);
      box.append(card);
    }
    box.oninput = onReviewEdit;
    box.onchange = onReviewEdit;
    buildTimeline($("tl2-segs"), true);
    $("savebar").hidden = !reviewDirty;
    if (selectedReview != null) selectReview(selectedReview, false);
    updateApproveMeter();
    refreshVoiceControls();
  }

  // ---------------------------------------------------------------- recorded voice
  // A native speaker reads one step aloud in their language, right here on
  // screen 2. The take is saved on this laptop (POST /api/voice/upload) and is
  // played instead of the computer voice. Burmese, Khmer and Lao have no
  // computer voice, so this is how they get one. An older take is kept aside.
  const REC_MAX_MS = 30000;
  let recorder = null;   // { rec, stream, lang, id, btn, started, timer, cancel }
  let takeAudio = null;

  function recordedSteps(code) {
    const l = languages().find((x) => x.code === code);
    return l && Array.isArray(l.recorded_steps) ? l.recorded_steps : [];
  }

  function voiceControls(code, stepId) {
    const box = el("span", "rv-voice");
    box.dataset.lang = code;
    box.dataset.step = String(stepId);
    const rec = el("button", "rv-rec", "Record");
    rec.type = "button";
    rec.title = `Read this step aloud in ${LANG_NAME[code]}. A new take replaces the old one, which is kept.`;
    rec.addEventListener("click", (e) => { e.stopPropagation(); toggleRecording(code, stepId, rec); });
    const tag = el("span", "rv-tag", "Recorded");
    const play = el("button", "rv-play", "Play");
    play.type = "button";
    play.addEventListener("click", (e) => { e.stopPropagation(); playTake(code, stepId); });
    const del = el("button", "rv-del", "Remove");
    del.type = "button";
    del.title = "Take this recording off the lesson. The file is kept in media/voice/old.";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (await post("/api/voice/remove", { lang: code, step: stepId })) toast(`${LANG_NAME[code]} recording removed from step ${stepId}.`);
    });
    box.append(rec, tag, play, del);
    return box;
  }

  function refreshVoiceControls() {
    document.querySelectorAll("#review-list .rv-voice").forEach((box) => {
      const id = Number(box.dataset.step);
      box.classList.toggle("has", recordedSteps(box.dataset.lang).includes(id));
      box.classList.toggle("busy", !!recorder && recorder.lang === box.dataset.lang && recorder.id === id);
    });
  }

  async function toggleRecording(code, id, btn) {
    if (recorder) {
      const same = recorder.lang === code && recorder.id === id;
      stopRecording(false);
      if (same) return;
    }
    if (!navigator.mediaDevices || !window.MediaRecorder) { toast("This browser cannot record sound."); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      toast("No microphone. Allow the microphone for this page, then try again.");
      return;
    }
    const type = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
    const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks = [];
    const r = { rec, stream, lang: code, id, btn, started: Date.now(), cancel: false };
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = () => { if (!r.cancel) uploadTake(code, id, new Blob(chunks, { type: rec.mimeType || type || "audio/webm" })); };
    r.timer = setInterval(() => {
      const ms = Date.now() - r.started;
      btn.textContent = `Stop  ${Math.floor(ms / 1000)} s`;
      if (ms >= REC_MAX_MS) stopRecording(false);
    }, 250);
    recorder = r;
    btn.textContent = "Stop  0 s";
    rec.start();
    refreshVoiceControls();
  }

  function stopRecording(cancel) {
    if (!recorder) return;
    const r = recorder;
    recorder = null;
    r.cancel = !!cancel;
    clearInterval(r.timer);
    r.btn.textContent = "Record";
    try { r.rec.stop(); } catch (e) { /* already stopped */ }
    r.stream.getTracks().forEach((t) => t.stop());
    refreshVoiceControls();
  }

  async function uploadTake(code, id, blob) {
    if (!blob.size) { toast("Nothing was recorded. Try again."); return; }
    toast("Saving the recording");
    try {
      const res = await fetch(`/api/voice/upload?lang=${encodeURIComponent(code)}&step=${id}`, {
        method: "POST", cache: "no-store", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob,
      });
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok) throw new Error((data && data.error) || `Not saved (${res.status})`);
      apply(data, true);
      toast(`Saved. Step ${id} now plays this ${LANG_NAME[code]} recording.`);
    } catch (e) {
      toast(e.message);
    }
  }

  function playTake(code, id) {
    if (takeAudio) takeAudio.pause();
    takeAudio = new Audio(`/api/voice?lang=${encodeURIComponent(code)}&step=${id}&t=${Date.now()}`);
    takeAudio.play().catch(() => toast("Could not play the recording."));
  }

  function onReviewEdit(e) {
    markDirty();
    const card = e.target.closest(".rv");
    if (!card) return;
    const f = e.target.dataset.f;
    if (f === "en") card.querySelector(".rv-en").textContent = e.target.value;
    if (f === "start" || f === "end") {
      const a = card.querySelector('[data-f="start"]').value, b = card.querySelector('[data-f="end"]').value;
      card.querySelector(".rv-time").textContent = `${mmss(a)} to ${mmss(b)}`;
    }
  }

  function selectReview(id, play) {
    selectedReview = id;
    document.querySelectorAll("#review-list .rv").forEach((r) => r.classList.toggle("sel", Number(r.dataset.id) === id));
    document.querySelectorAll("#tl2-segs .tl-seg").forEach((r) => r.classList.toggle("sel", Number(r.dataset.id) === id));
    if (play) {
      const card = document.querySelector(`#review-list .rv[data-id="${id}"]`);
      const start = card ? Number(card.querySelector('[data-f="start"]').value) : 0;
      seek(v2, start);
      playSafe(v2);
    }
  }

  function markDirty() {
    reviewDirty = true;
    $("save-status").textContent = "Unsaved changes";
    $("savebar").hidden = false;
  }

  function numInput(field, value) {
    const i = document.createElement("input");
    i.type = "number";
    i.step = "0.1";
    i.min = "0";
    i.dataset.f = field;
    i.value = value;
    return i;
  }

  function textRow(label, field, value, statusField, statusValue, lang) {
    const row = el("div", statusField ? "rv-row" : "rv-row two");
    row.append(el("span", "", label));
    const input = document.createElement("input");
    input.type = "text";
    input.dataset.f = field;
    input.value = value || "";
    if (lang) input.lang = langAttr(lang);
    if (lang === "my") input.classList.add("my");
    row.append(input);
    if (statusField) {
      const sel = document.createElement("select");
      sel.dataset.f = statusField;
      for (const opt of ["draft", "checked"]) {
        const o = el("option", "", opt === "draft" ? "Draft" : "Checked");
        o.value = opt;
        sel.append(o);
      }
      sel.value = statusValue === "checked" ? "checked" : "draft";
      row.append(sel);
    }
    return row;
  }

  async function saveReview() {
    const out = [];
    document.querySelectorAll("#review-list .rv").forEach((card) => {
      const get = (f) => card.querySelector(`[data-f="${f}"]`);
      const step = {
        id: Number(card.dataset.id),
        start: Number(get("start").value),
        end: Number(get("end").value),
        en: get("en").value,
        check: get("check").value,
        reviewed: get("reviewed").checked,
      };
      for (const l of transLangs()) {
        const v = get(l.code), st = get(`${l.code}_status`);
        if (v) step[l.code] = v.value;
        if (st) step[`${l.code}_status`] = st.value;
      }
      out.push(step);
    });
    $("save-status").textContent = "Saving";
    const s = await send("PUT", "/api/labels", { steps: out });
    if (s) {
      reviewDirty = false;
      $("savebar").hidden = true;
      toast("Saved");
      await loadLabels(s.labels_mtime);
    } else {
      $("save-status").textContent = "Not saved";
    }
  }

  function discardReview() {
    reviewDirty = false;
    buildReview();
    buildChecklist();
  }

  // 3. split screen
  function buildChecklist() {
    const box = $("checklist");
    box.textContent = "";
    box.classList.add("outline");
    box.dataset.ids = lessonSteps().map((s) => s.id).join(",");
    lessonSteps().forEach((s, i) => {
      const row = el("div", "o-row");
      row.dataset.id = s.id;
      const b = el("button", "chip-step");
      b.type = "button";
      b.dataset.id = s.id;
      b.title = "Tick this step (T)";
      b.append(el("span", "n", String(i + 1)));
      b.insertAdjacentHTML("beforeend", CHECK_SVG);
      b.addEventListener("click", async () => {
        const done = snap && snap.state.ticks.includes(s.id);
        const res = await post("/api/tick", { action: "set", id: s.id, ticked: !done });
        if (!done) advanceAfterTick(s.id, res);
      });
      const go = el("button", "o-text");
      go.type = "button";
      go.title = "Show this step";
      go.append(el("span", "o-t"), el("span", "o-time", `${mmss(s.start)}`));
      go.addEventListener("click", () => post("/api/step", { step: s.id }));
      row.append(b, go);
      box.append(row);
    });
  }

  function renderScreen3() {
    const st = snap.state;
    const list = lessonSteps();
    if ($("checklist").dataset.ids !== list.map((s) => s.id).join(",")) buildChecklist();
    const stage = snap.stage && snap.stage.label;
    $("stage-chip").hidden = !stage;
    $("stage-chip").textContent = stage || "";
    const step = currentStep();
    const lang = st.language;
    const c = snap.labels_consent;

    renderLangPicker();
    document.querySelectorAll("#lang-picker button").forEach((b) => {
      b.classList.toggle("on", b.dataset.lang === lang);
    });

    // lesson
    const idx = step ? list.indexOf(step) : -1;
    $("step-count").textContent = step ? `Step ${idx + 1} of ${list.length}` : "No steps yet";
    const { text, fallback } = textFor(step, lang);
    const ins = $("instruction");
    ins.textContent = text;
    const showLang = fallback ? "en" : lang;
    ins.lang = langAttr(showLang);
    ins.classList.toggle("my", showLang === "my");
    let notReady = fallback ? notReadyText(lang) : "";
    if (!fallback && step && showLang !== "en" && isDraft(step, showLang)) notReady = `${LANG_NAME[showLang]} draft, not yet checked by a native speaker`;
    $("not-ready").textContent = notReady;
    $("draft-tag").hidden = !step || !isDraft(step, showLang);
    const chk = $("check-line");
    chk.textContent = "";
    if (step && (step.check || "").trim()) chk.append(document.createTextNode("Trainer checks: "), el("b", "", step.check.trim()));
    // the server's lesson rule: his recorded "no" to teaching people always shuts it
    const lessonOpen = typeof snap.lesson_open === "boolean" ? snap.lesson_open : !!st.consent_live.lesson;
    $("lesson-off").hidden = lessonOpen;
    if (!lessonOpen) {
      const off = $("lesson-off");
      const why = snap.lesson_reason && snap.lesson_reason !== "The worker said no." ? snap.lesson_reason : "He said no.";
      if (off.firstElementChild.textContent !== why) off.firstElementChild.textContent = why;
      off.querySelector("small").textContent = why === "He said no." ? "Teach people is off. Turn it on in screen 1." : "His recorded answer is no. The lesson stays shut.";
    }

    // checklist
    document.querySelectorAll("#checklist .chip-step").forEach((b) => {
      const id = Number(b.dataset.id);
      b.classList.toggle("done", st.ticks.includes(id));
      b.classList.toggle("current", !!step && step.id === id);
    });
    document.querySelectorAll("#checklist .o-row").forEach((r) => {
      const id = Number(r.dataset.id);
      const s = list.find((x) => x.id === id);
      r.classList.toggle("done", st.ticks.includes(id));
      r.classList.toggle("current", !!step && step.id === id);
      const t = textFor(s, lang);
      const span = r.querySelector(".o-t");
      if (span.textContent !== t.text) span.textContent = t.text;
      span.lang = t.fallback ? "en" : langAttr(lang);
    });
    document.querySelectorAll("#checklist .link").forEach((l) => {
      l.classList.toggle("done", st.ticks.includes(Number(l.dataset.after)));
    });

    // pass
    const passed = learnerPassed();
    let pass = "";
    if (st.saved_run_loaded && snap.pass_used) pass = `Saved run: ${snap.pass_used.learner} passed every step.`;
    else if (snap.run_pass) pass = `${snap.run_pass.learner} passed every step.`;
    // a pass on older steps no longer unlocks anything (server: pass_stale)
    if (!pass && snap.pass_stale) pass = "The steps changed after the last pass. A learner must pass the new steps.";
    $("pass-line").textContent = pass;
    $("pass-banner").hidden = !pass;
    $("pass-banner").classList.toggle("stale", !!snap.pass_stale && !snap.run_pass);
    const pn = $("pass-next");
    pn.textContent = "";
    const pb = $("pass-banner");
    if (pass) {
      if (snap.pass_stale && !snap.run_pass) {
        pn.append(el("span", "pass-wait", "Old passes stop unlocking when the steps change."));
      } else if (snap.robot_open) {
        const go = el("button", "pass-go");
        go.type = "button";
        go.append(document.createTextNode("Robot side is open. See it"));
        go.insertAdjacentHTML("beforeend", '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg>');
        go.addEventListener("click", () => goTo("lab"));
        pn.append(go);
      } else {
        pn.append(el("span", "pass-wait", `Robot side stays locked: ${snap.reason}`));
      }
      if (!pb.dataset.shown) { pb.dataset.shown = "1"; pb.classList.remove("fresh"); void pb.offsetWidth; pb.classList.add("fresh"); }
    } else {
      delete pb.dataset.shown;
    }
    $("steps-done").textContent = list.length && !pass ? `${st.ticks.length} of ${list.length} steps done` : "";

    syncLessonVideo(false);

    // gate column
    const total = list.length || snap.steps_total || 1;
    const ticked = st.ticks.length;
    const learner = $("eq-learner"), worker = $("eq-worker"), robot = $("eq-robot");
    learner.className = "eq-card " + (passed ? "ok" : "wait");
    $("eq-learner-v").textContent = passed ? "Passed" : `${ticked} of ${total} steps`;
    let wv, wc;
    if (!c.confirmed) { wv = "Not entered yet"; wc = "wait"; }
    else if (!c.robot || !st.consent_live.robot) { wv = "Said no"; wc = "no"; }
    else { wv = "Says yes"; wc = "ok"; }
    worker.className = "eq-card " + wc;
    $("eq-worker-v").textContent = wv;
    const open = !!snap.robot_open;
    robot.className = "eq-card " + (open ? "ok" : wc === "no" ? "no" : "wait");
    $("eq-robot-v").textContent = open ? (snap.simulated ? "Open, simulated" : "Open") : "Locked";

    drawGarland($("garland"), {
      n: total,
      bloomed: passed ? total : ticked,
      current: step ? idx : -1,
      state: open ? "open" : wc === "no" ? "no" : "locked",
      labels: true,
    });

    // robot side: shows only what the server's gate says
    const panel = $("robot-panel");
    const saidNo = !open && (snap.reason === MSG.saidNo || snap.reason === MSG.notAgreed);
    panel.classList.toggle("open", open);
    panel.classList.toggle("said-no", saidNo);
    $("lock-text").textContent = open ? "" : snap.reason;
    $("lock-sub").textContent = open ? "" : LOCK_SUB[snap.reason] || "";
    // The said-no cover. In Simulated mode no answer is confirmed: say only
    // "Simulated on stage". "His recorded answer is yes" only with a real record.
    const realYes = !snap.simulated && snap.labels_consent && snap.labels_consent.confirmed && snap.labels_consent.robot;
    $("sim").hidden = open || !(snap.simulated || (realYes && snap.robot_no_simulated));
    $("sim").querySelector(".chip").hidden = !snap.simulated;
    $("sim-text").textContent = snap.simulated ? "" : "His recorded answer is yes.";
    const progress = passed ? 1 : Math.min(1, ticked / total);
    $("ring-fg").style.strokeDashoffset = String(439.82 * (1 - progress));
    $("saved-label").hidden = !st.saved_run_loaded;

    const chip = $("consent-chip");
    if (!c.confirmed) { chip.textContent = "Consent not entered"; chip.className = "consent-chip"; }
    else if (!c.robot || !st.consent_live.robot) { chip.textContent = "Worker said no"; chip.className = "consent-chip no"; }
    else { chip.textContent = "Worker allows robots"; chip.className = "consent-chip ok"; }

    const exp = $("btn-export");
    exp.textContent = EXPORT_LABEL;
    exp.disabled = !open;
    if (!open) { clearCanvas(); clearReadout(); }
    if (open && !robotWasOpen) drawRobot(v3.currentTime);
    robotWasOpen = open;
    renderVoice();
    maybeAutoVoice();
  }

  function syncLessonVideo(force) {
    const st = currentStep();
    if (!st) return;
    const changed = !loopStep || loopStep.id !== st.id || loopStep.start !== st.start || loopStep.end !== st.end;
    if (force || changed) {
      loopStep = { id: st.id, start: st.start, end: st.end };
      seek(v3, st.start);
      if (shownScreen === 3) playSafe(v3);
    }
  }

  function keepLooping() {
    if (!loopStep) return;
    const t = v3.currentTime;
    if (t >= loopStep.end - 0.04 || t < loopStep.start - 0.5) seek(v3, loopStep.start);
    const span = Math.max(0.1, loopStep.end - loopStep.start);
    $("loop-bar").style.width = `${Math.max(0, Math.min(1, (t - loopStep.start) / span)) * 100}%`;
  }

  function clearCanvas() {
    sizeCanvas();
    for (const [c, g] of [[canvas, ctx], [twin, tctx]]) {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.fillStyle = "#072219";
      g.fillRect(0, 0, c.width, c.height);
    }
  }

  function clearReadout() {
    for (const id of ["ro-t", "ro-step", "ro-hands", "ro-3d"]) $(id).textContent = "-";
  }

  function drawRobot(mediaTime) {
    if (!snap || !snap.robot_open) { clearCanvas(); return; }
    sizeCanvas();
    const W = canvas.width, H = canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    try { ctx.drawImage(v3, 0, 0, W, H); } catch (e) { clearCanvas(); }
    const frame = Math.round(mediaTime * handsFps);
    const hs = hands.get(frame);
    if (hs) for (const h of hs) drawHand(h, W, H);
    const step = stepAt(mediaTime);
    $("ro-t").textContent = `${mediaTime.toFixed(1)} s`;
    $("ro-step").textContent = step ? String(step.id) : "-";
    $("ro-hands").textContent = hs ? String(hs.length) : "0";
    const fresh = (s) => { const h = handAt(s, frame); return h && !h.held; };
    const anyHand = robotScene && (fresh("left") || fresh("right"));
    $("ro-3d").textContent = anyHand ? `L ${pinchCm("left", frame)}  R ${pinchCm("right", frame)} cm` : "-";
    try { drawTwin(frame); } catch (e) { if (!twinFailed) { twinFailed = true; console.error("robot twin", e); } }
    const head = $("tl3-head");
    head.style.left = `${(100 * mediaTime) / clipDuration()}%`;
    document.querySelectorAll("#tl3-segs .tl-seg").forEach((s) => s.classList.toggle("sel", !!step && Number(s.dataset.id) === step.id));
  }

  function drawHand(h, W, H) {
    const pts = (h.points || []).map(([x, y]) => [x * W, y * H]);
    if (pts.length < 21) return;
    const colour = HAND_COLOURS[h.side] || "#ffffff";
    const k = W / 730;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const pass of [0, 1]) {
      ctx.strokeStyle = pass === 0 ? "rgba(0, 0, 0, 0.55)" : colour;
      ctx.lineWidth = (pass === 0 ? 6 : 3) * k;
      ctx.beginPath();
      for (const [a, b] of HAND_EDGES) {
        ctx.moveTo(pts[a][0], pts[a][1]);
        ctx.lineTo(pts[b][0], pts[b][1]);
      }
      ctx.stroke();
    }
    for (const [x, y] of pts) {
      ctx.beginPath();
      ctx.arc(x, y, 4 * k, 0, Math.PI * 2);
      ctx.fillStyle = colour;
      ctx.fill();
      ctx.lineWidth = 1.5 * k;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
      ctx.stroke();
    }
  }

  // ---------------------------------------------------------------- robot twin
  // Lab view of his measured 3D hands, from data/hands3d.json: 21 joints per
  // hand, metres, triangulated from the calibrated stereo pair. Raw points,
  // no smoothing. A frame with no measurement may reuse the last one for up
  // to 12 frames (0.4 s) at full strength; longer gaps fade to a faint copy that stays put, and the
  // panel says "held from m:ss". Nothing is filled in: what is drawn is always a real measurement.
  // The mesh is thin tubes of assumed finger widths over the measured joints.
  // Posture numbers are computed here from the same points; the grasp type is
  // a simple rule, not a trained model. No robot is simulated or trained.
  // World frame for drawing: X right, Y away from him, Z up from the floor
  // grid (robot.json scene). Numbers in the panel use the camera frame.
  const TWIN = {
    fov: (32 * Math.PI) / 180, dist: 0.56, elev: (56 * Math.PI) / 180, yawSwing: 0.16, yawPeriod: 30000,
    bg: "#f4f5f2",
    side: { left: [176, 112, 10], right: [26, 120, 100] },
    axes: [[206, 62, 52], [52, 150, 86], [48, 104, 206]],
    hold: 12, fade: 24, ghost: 0.3,
    tubes: 8,
    // finger chains (MediaPipe order) and tube radius at the base, metres
    fingers: [
      { name: "T", idx: [1, 2, 3, 4], r: 0.0095 },
      { name: "I", idx: [5, 6, 7, 8], r: 0.0085 },
      { name: "M", idx: [9, 10, 11, 12], r: 0.0088 },
      { name: "R", idx: [13, 14, 15, 16], r: 0.0082 },
      { name: "P", idx: [17, 18, 19, 20], r: 0.0072 },
    ],
    palm: [[0, 1, 5], [0, 5, 9], [0, 9, 13], [0, 13, 17], [1, 2, 5]],
  };
  function norm3(v) { const n = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / n, v[1] / n, v[2] / n]; }
  const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const mul3 = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const len3 = (a) => Math.hypot(a[0], a[1], a[2]);
  const angle3 = (a, b) => (Math.acos(Math.max(-1, Math.min(1, dot3(norm3(a), norm3(b))))) * 180) / Math.PI;
  // camera frame (x right, y down, z forward) to the drawing frame; a proper rotation
  const wp = (p) => [p[0], -p[1], robotScene.grid_z - p[2]];
  const rgba = (c, a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;

  // The last measured frame at or before each frame, per hand, built once per loaded file.
  let last3 = null, last3Src = null;
  function lastIndex3() {
    if (last3 && last3Src === hands3d) return last3;
    last3Src = hands3d;
    let maxF = -1;
    for (const f of hands3d.keys()) if (f > maxF) maxF = f;
    last3 = { left: new Int32Array(maxF + 1), right: new Int32Array(maxF + 1) };
    for (const side of ["left", "right"]) {
      let a = -1;
      for (let f = 0; f <= maxF; f++) {
        const hs = hands3d.get(f);
        if (hs && hs.some((x) => x.side === side && x.points && x.points.length >= 21)) a = f;
        last3[side][f] = a;
      }
    }
    return last3;
  }

  // One measured hand at one frame. Raw points, no averaging. A missed frame shows the last
  // measurement (see TWIN.hold); "held" is set only once the gap is longer than the hold.
  const handCache = new Map();
  function handAt(side, frame) {
    const key = `${side}|${frame}`;
    if (handCache.has(key)) return handCache.get(key);
    let out = null;
    const idx = lastIndex3()[side];
    const at = frame < 0 || !idx.length ? -1 : idx[Math.min(frame, idx.length - 1)];
    const h = at >= 0 ? (hands3d.get(at) || []).find((x) => x.side === side && x.points && x.points.length >= 21) : null;
    if (h) {
      const back = frame - at;
      const alpha = back <= TWIN.hold ? 1 : Math.max(TWIN.ghost, 1 - ((1 - TWIN.ghost) * (back - TWIN.hold)) / TWIN.fade);
      out = { side, raw: h.points, pts: h.points.map(wp), reproj: h.reproj_px, held: back > TWIN.hold, back, alpha, frame: at };
    }
    if (handCache.size > 6000) handCache.clear();
    handCache.set(key, out);
    return out;
  }

  // Posture numbers for one hand, all from the measured points.
  function posture(h, frame) {
    const P = h.raw;
    const flex = TWIN.fingers.map((fg) => {
      const [a, b, c, d] = fg.idx.map((i) => P[i]);
      const bones = [sub3(a, P[0]), sub3(b, a), sub3(c, b), sub3(d, c)];
      const j = [angle3(bones[0], bones[1]), angle3(bones[1], bones[2]), angle3(bones[2], bones[3])];
      return { name: fg.name, joints: j, total: j[0] + j[1] + j[2] };
    });
    const aperture = len3(sub3(P[4], P[8]));
    const span = len3(sub3(P[4], P[20]));
    const four = flex.slice(1);
    const meanPip = four.reduce((s, f) => s + f.joints[1], 0) / 4;
    const meanTotal = four.reduce((s, f) => s + f.total, 0) / 4;
    let grasp;
    if (aperture < 0.025) grasp = "Pinch";
    else if (meanPip > 60) grasp = "Power grip";
    else if (meanTotal < 40) grasp = "Open hand";
    else grasp = "Partial grip";
    // wrist speed over 0.1 s, only between measured frames
    let speed = null;
    const prev = (hands3d.get(h.frame - 3) || []).find((x) => x.side === h.side);
    if (prev && prev.points) speed = (len3(sub3(P[0], prev.points[0])) / (3 / handsFps)) * 100;
    // palm frame: x across the knuckles, z wrist to middle knuckle, y palm normal
    const zA = norm3(sub3(P[9], P[0]));
    let xA = sub3(P[5], P[17]);
    xA = norm3(sub3(xA, mul3(zA, dot3(xA, zA))));
    const yA = cross3(zA, xA);
    return { flex, aperture, span, grasp, speed, wrist: P[0], range: len3(P[0]), axes: [xA, yA, zA] };
  }

  // The view follows his hands slowly, so they stay framed.
  let twinTarget = null;
  function followHands(hs) {
    if (!hs.length && twinTarget) return twinTarget;
    const c = wp(robotScene.centre);
    let goal = [c[0], c[1], Math.max(0.02, c[2] * 0.7)];
    if (hs.length) {
      const m = mul3(hs.reduce((a, h) => add3(a, h.pts[9]), [0, 0, 0]), 1 / hs.length);
      goal = [m[0], m[1], Math.max(0.02, m[2] * 0.7)];
    }
    twinTarget = twinTarget ? add3(twinTarget, mul3(sub3(goal, twinTarget), 0.06)) : goal;
    return twinTarget;
  }

  function twinCamera(x0, W, H, target) {
    const yaw = TWIN.yawSwing * Math.sin((2 * Math.PI * performance.now()) / TWIN.yawPeriod);
    const ce = Math.cos(TWIN.elev);
    const eye = add3(target, mul3([Math.sin(yaw) * ce, -Math.cos(yaw) * ce, Math.sin(TWIN.elev)], TWIN.dist));
    const f = norm3(sub3(target, eye));
    const r = norm3(cross3(f, [0, 0, 1]));
    const u = cross3(r, f);
    const F = H / 2 / Math.tan(TWIN.fov / 2);
    return {
      eye, f, F,
      proj(p) {
        const d = sub3(p, eye);
        const z = dot3(d, f);
        if (z < 0.05) return null;
        return [x0 + W / 2 + (F * dot3(d, r)) / z, H / 2 - (F * dot3(d, u)) / z, z];
      },
    };
  }

  function line(g, a, b) { if (a && b) { g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); } }

  // 1 cm minor and 5 cm major grid on the floor plane.
  function drawGrid(g, cam, k) {
    const c = wp(robotScene.centre);
    const x0 = Math.round(c[0] / 0.05) * 0.05, y0 = Math.round(c[1] / 0.05) * 0.05;
    const N = 30, s = 0.01;
    for (const major of [false, true]) {
      g.beginPath();
      for (let i = -N; i <= N; i++) {
        if ((i % 5 === 0) !== major) continue;
        line(g, cam.proj([x0 - N * s, y0 + i * s, 0]), cam.proj([x0 + N * s, y0 + i * s, 0]));
        line(g, cam.proj([x0 + i * s, y0 - N * s, 0]), cam.proj([x0 + i * s, y0 + N * s, 0]));
      }
      g.lineWidth = (major ? 1 : 0.6) * k;
      g.strokeStyle = major ? "rgba(21, 33, 29, 0.13)" : "rgba(21, 33, 29, 0.05)";
      g.stroke();
    }
  }

  // Thumb and index tip paths over the last second.
  function drawTrails(g, cam, frame, k) {
    for (const side of ["left", "right"]) {
      for (const tip of [4, 8]) {
        let prev = null;
        for (let f = frame - 30; f <= frame; f++) {
          const h = (hands3d.get(f) || []).find((x) => x.side === side);
          if (!h || !h.points) { prev = null; continue; }
          const p = wp(h.points[tip]);
          if (prev && len3(sub3(p, prev)) < 0.03) {
            g.beginPath(); line(g, cam.proj(prev), cam.proj(p));
            g.strokeStyle = rgba(TWIN.side[side], (0.5 * (30 - (frame - f))) / 30);
            g.lineWidth = 1.2 * k;
            g.stroke();
          }
          prev = p;
        }
      }
    }
  }

  // Wireframe tube around one bone: rings at both ends plus lines along it.
  function tube(g, cam, A, B, rA, rB) {
    const d = norm3(sub3(B, A));
    let n = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    n = norm3(sub3(n, mul3(d, dot3(n, d))));
    const m = cross3(d, n);
    const N = TWIN.tubes;
    const ring = (C, r) => Array.from({ length: N }, (_, i) => {
      const t = (2 * Math.PI * i) / N;
      return cam.proj(add3(C, add3(mul3(n, r * Math.cos(t)), mul3(m, r * Math.sin(t)))));
    });
    const ra = ring(A, rA), rb = ring(B, rB);
    for (let i = 0; i < N; i++) {
      line(g, ra[i], rb[i]);
      line(g, ra[i], ra[(i + 1) % N]);
      line(g, rb[i], rb[(i + 1) % N]);
    }
  }

  function drawHandLab(g, cam, h, post, k) {
    const P = h.pts, rgb = TWIN.side[h.side];
    const pr = P.map((p) => cam.proj(p));
    const a = h.alpha != null ? h.alpha : 1;
    // palm surface: translucent triangles with edges
    for (const [i, j, l] of TWIN.palm) {
      if (!pr[i] || !pr[j] || !pr[l]) continue;
      g.beginPath(); g.moveTo(pr[i][0], pr[i][1]); g.lineTo(pr[j][0], pr[j][1]); g.lineTo(pr[l][0], pr[l][1]); g.closePath();
      g.fillStyle = rgba(rgb, 0.07 * a); g.fill();
      g.strokeStyle = rgba(rgb, 0.35 * a); g.lineWidth = 0.7 * k; g.stroke();
    }
    // mesh: tubes over each finger bone
    g.beginPath();
    for (const fg of TWIN.fingers) {
      const chain = fg.idx.map((i) => P[i]);
      for (let s = 0; s < 3; s++) tube(g, cam, chain[s], chain[s + 1], fg.r * (1 - 0.12 * s), fg.r * (1 - 0.12 * (s + 1)));
    }
    g.strokeStyle = rgba(rgb, 0.28 * a); g.lineWidth = 0.6 * k; g.stroke();
    // skeleton
    g.beginPath();
    for (const [i, j] of HAND_EDGES) line(g, pr[i], pr[j]);
    line(g, pr[5], pr[9]); line(g, pr[9], pr[13]);
    g.strokeStyle = rgba(rgb, 0.95 * a); g.lineWidth = 1.6 * k; g.lineCap = "round"; g.stroke();
    // joints: open circles, tips filled
    pr.forEach((p, i) => {
      if (!p) return;
      const tip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
      g.beginPath(); g.arc(p[0], p[1], (tip ? 3.2 : 2.6) * k, 0, Math.PI * 2);
      g.fillStyle = tip ? rgba(rgb, a) : `rgba(255, 255, 255, ${a})`; g.fill();
      g.strokeStyle = rgba(rgb, a); g.lineWidth = 1.2 * k; g.stroke();
    });
    // palm frame triad, 3 cm, drawn at the wrist
    const W0 = P[0];
    post.axes.forEach((ax, i) => {
      const w = [ax[0], -ax[1], -ax[2]]; // camera to drawing frame
      const tip = cam.proj(add3(W0, mul3(w, 0.03)));
      g.beginPath(); line(g, pr[0], tip);
      g.strokeStyle = rgba(TWIN.axes[i], 0.9 * a); g.lineWidth = 1.8 * k; g.stroke();
    });
    // aperture: dashed thumb tip to index tip, with the distance
    if (pr[4] && pr[8]) {
      g.setLineDash([3 * k, 3 * k]);
      g.beginPath(); line(g, pr[4], pr[8]);
      g.strokeStyle = "rgba(21, 33, 29, 0.7)"; g.lineWidth = 1 * k; g.stroke();
      g.setLineDash([]);
      const mx = (pr[4][0] + pr[8][0]) / 2, my = (pr[4][1] + pr[8][1]) / 2;
      label(g, `${(post.aperture * 100).toFixed(1)} cm`, mx + 6 * k, my - 6 * k, k);
    }
    // tag at the wrist
    if (pr[0]) {
      const tx = pr[0][0] + 14 * k, ty = pr[0][1] + 18 * k;
      g.beginPath(); g.moveTo(pr[0][0], pr[0][1]); g.lineTo(tx - 2 * k, ty - 8 * k);
      g.strokeStyle = "rgba(21, 33, 29, 0.35)"; g.lineWidth = 0.8 * k; g.stroke();
      label(g, `${h.side === "left" ? "L" : "R"}  ${post.grasp.toLowerCase()}`, tx, ty, k, rgb);
    }
  }

  function label(g, text, x, y, k, rgb) {
    g.font = `500 ${11 * k}px ui-monospace, "SF Mono", Menlo, monospace`;
    const w = g.measureText(text).width;
    x = Math.min(x, g.canvas.width - w - 8 * k);
    g.fillStyle = "rgba(255, 255, 255, 0.85)";
    g.fillRect(x - 3 * k, y - 11 * k, w + 6 * k, 15 * k);
    g.fillStyle = rgb ? rgba(rgb) : "rgba(21, 33, 29, 0.9)";
    g.textAlign = "left";
    g.fillText(text, x, y);
  }

  // Left side data panel: one block per hand.
  function drawPanel(g, pw, H, k, rows) {
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, pw, H);
    g.fillStyle = "rgba(21, 33, 29, 0.12)";
    g.fillRect(pw - 1 * k, 0, 1 * k, H);
    const mono = (sz, wt = 400) => `${wt} ${sz * k}px ui-monospace, "SF Mono", Menlo, monospace`;
    const x = 14 * k, xr = pw - 14 * k, lh = 14.2 * k;
    let y = 60 * k;
    g.textBaseline = "alphabetic";
    for (const { side, h, post } of rows) {
      const rgb = TWIN.side[side];
      g.textAlign = "left"; g.font = mono(12, 600); g.fillStyle = rgba(rgb);
      g.fillText(side === "left" ? "Left hand" : "Right hand", x, y);
      g.textAlign = "right"; g.font = mono(10.5); g.fillStyle = "rgba(21, 33, 29, 0.55)";
      g.fillText(h ? (h.held ? `held from ${mmss(h.frame / handsFps)}` : h.reproj != null ? h.reproj.toFixed(1) + " px err" : "") : "", xr, y);
      y += lh * 1.15;
      if (!h) {
        g.textAlign = "left"; g.font = mono(11); g.fillStyle = "rgba(21, 33, 29, 0.45)";
        g.fillText("not measured this frame", x, y);
        y += lh * 2.2;
        continue;
      }
      const kv = [
        ["grasp", post.grasp],
        ["aperture", `${(post.aperture * 100).toFixed(1)} cm`],
        ["thumb-pinky", `${(post.span * 100).toFixed(1)} cm`],
        ["wrist xyz", post.wrist.map((v) => (v * 100).toFixed(1)).join("  ") + " cm"],
        ["speed", post.speed == null ? "-" : `${post.speed.toFixed(0)} cm/s`],
      ];
      for (const [kk, vv] of kv) {
        g.textAlign = "left"; g.font = mono(11); g.fillStyle = "rgba(21, 33, 29, 0.5)"; g.fillText(kk, x, y);
        g.textAlign = "right"; g.font = mono(11, 500); g.fillStyle = "rgba(21, 33, 29, 0.92)"; g.fillText(vv, xr, y);
        y += lh;
      }
      // flexion bars, MCP + PIP + DIP per finger
      y += 3 * k;
      const bx = x + 16 * k, bw = pw - 28 * k - 16 * k - 40 * k;
      for (const f of post.flex) {
        g.textAlign = "left"; g.font = mono(10.5); g.fillStyle = "rgba(21, 33, 29, 0.5)"; g.fillText(f.name, x, y);
        g.fillStyle = "rgba(21, 33, 29, 0.07)"; g.fillRect(bx, y - 7 * k, bw, 6 * k);
        let cx = bx;
        f.joints.forEach((j, i) => {
          const w = (bw * Math.min(j, 120)) / 300;
          g.fillStyle = rgba(rgb, [0.95, 0.65, 0.4][i]); g.fillRect(cx, y - 7 * k, w, 6 * k);
          cx += w;
        });
        g.textAlign = "right"; g.font = mono(10.5, 500); g.fillStyle = "rgba(21, 33, 29, 0.85)";
        g.fillText(`${f.total.toFixed(0)}°`, xr, y);
        y += lh * 0.92;
      }
      y += lh * 0.8;
    }
  }

  // Thumb tip to index tip, in cm, from the measured points.
  function pinchCm(side, frame) {
    const h = handAt(side, frame);
    return h && !h.held ? (len3(sub3(h.raw[4], h.raw[8])) * 100).toFixed(1) : "-";
  }

  function drawTwin(frame) {
    sizeEl(twin);
    const W = twin.width, H = twin.height;
    const g = tctx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = TWIN.bg;
    g.fillRect(0, 0, W, H);
    const k = W / 730;
    if (!robotScene || !hands3d.size) {
      g.fillStyle = "rgba(21, 33, 29, 0.6)";
      g.font = `600 ${18 * k}px "Bai Jamjuree", sans-serif`;
      g.textAlign = "center";
      g.fillText(hands3dMtime == null ? "No 3D hand data" : "Loading 3D hand data", W / 2, H / 2);
      return;
    }
    const pw = Math.round(236 * k);
    const rows = ["left", "right"].map((side) => {
      const h = handAt(side, frame);
      return { side, h, post: h ? posture(h, frame) : null };
    });
    const hs = rows.filter((r) => r.h && r.h.alpha > 0.6).map((r) => r.h);
    const cam = twinCamera(pw, W - pw, H, followHands(hs));
    g.save();
    g.beginPath(); g.rect(pw, 0, W - pw, H); g.clip();
    drawGrid(g, cam, k);
    drawTrails(g, cam, frame, k);
    for (const r of rows) if (r.h) drawHandLab(g, cam, r.h, r.post, k);
    g.restore();
    drawPanel(g, pw, H, k, rows);
    g.textAlign = "right"; g.font = `400 ${9.5 * k}px ui-monospace, Menlo, monospace`; g.fillStyle = "rgba(21, 33, 29, 0.4)";
    g.fillText(`frame ${frame}   grid 1 cm / 5 cm`, W - 12 * k, H - 12 * k);
    g.textAlign = "left";
    g.fillText("bars: MCP, PIP, DIP flexion", 14 * k, H - 38 * k);
    g.fillText("wrist axes: x red, y green, z blue", 14 * k, H - 25 * k);
    g.fillText("raw points, no smoothing; grasp is a rule", 14 * k, H - 12 * k);
  }

  function applyRobotView() {
    const twinBig = robotView === "twin";
    twin.classList.toggle("pip", !twinBig);
    canvas.classList.toggle("pip", twinBig);
    const cap = $("view-cap");
    cap.textContent = twinBig ? "3D hand pose" : "His video";
    cap.append(el("i", "", twinBig ? "Measured from stereo, 21 joints per hand" : "21 hand points per hand"));
    $("pip-tag").textContent = twinBig ? "His video" : "3D hand pose";
    sizeCanvas();
    if (snap && snap.robot_open) drawRobot(v3.currentTime);
  }
  function swapRobotView() {
    robotView = robotView === "twin" ? "camera" : "twin";
    try { localStorage.setItem("muekru.robotView", robotView); } catch (e) { /* storage blocked */ }
    applyRobotView();
  }
  canvas.addEventListener("click", () => { if (canvas.classList.contains("pip")) swapRobotView(); });
  twin.addEventListener("click", () => { if (twin.classList.contains("pip")) swapRobotView(); });

  // ---------------------------------------------------------------- voice
  // Audio comes from /api/voice: a recorded file if one exists, else the
  // laptop's own text to speech voice. Works offline.
  function shownLang() {
    const st = currentStep();
    if (!st || !snap) return "en";
    return textFor(st, snap.state.language).fallback ? "en" : snap.state.language;
  }
  function voiceKey(st, lang) { return `${lang}|${st.id}|${snap.labels_mtime}`; }
  function renderVoice() {
    const st = currentStep();
    const lang = shownLang();
    const has = hasVoice(lang);
    $("btn-voice").disabled = !st || !has;
    $("btn-auto-voice").setAttribute("aria-pressed", String(autoVoice));
    const kind = st && snap ? voiceKinds[voiceKey(st, lang)] : null;
    let note = "";
    if (st && !has) note = `No ${LANG_NAME[lang]} voice on this laptop yet`;
    else if (kind === "recorded") note = `Recorded ${LANG_NAME[lang]} voice`;
    else if (kind) note = `${LANG_NAME[lang]} computer voice` + (lang !== "en" && isDraft(st, lang) ? ", draft text" : "");
    $("voice-note").textContent = note;
  }
  async function playVoice() {
    const st = currentStep();
    if (!st || !snap) return;
    const lang = shownLang();
    if (!hasVoice(lang)) { toast(`No ${LANG_NAME[lang]} voice on this laptop yet`); return; }
    const token = ++voiceToken;
    const key = voiceKey(st, lang);
    let res;
    try {
      res = await fetch(`/api/voice?lang=${lang}&step=${st.id}&m=${encodeURIComponent(snap.labels_mtime)}`, { cache: "no-store" });
    } catch (e) { toast("Server not answering"); return; }
    if (!res.ok) {
      let msg = "No voice for this step";
      try { msg = (await res.json()).error || msg; } catch (e) { /* not json */ }
      if (token === voiceToken) toast(msg);
      return;
    }
    const blob = await res.blob();
    if (token !== voiceToken) return; // a newer step asked to speak
    voiceKinds[key] = res.headers.get("X-Voice-Kind") || "computer";
    if (voiceUrl) URL.revokeObjectURL(voiceUrl);
    voiceUrl = URL.createObjectURL(blob);
    voiceEl.src = voiceUrl;
    renderVoice();
    try { await voiceEl.play(); } catch (e) { toast("Click the page once, then press P"); }
  }
  function maybeAutoVoice() {
    if (!autoVoice || shownScreen !== 3 || !snap || !(typeof snap.lesson_open === "boolean" ? snap.lesson_open : snap.state.consent_live.lesson)) return;
    const st = currentStep();
    if (!st) return;
    const key = voiceKey(st, shownLang());
    if (key === lastVoiceKey) return;
    lastVoiceKey = key;
    playVoice();
  }
  function toggleAutoVoice() {
    autoVoice = !autoVoice;
    try { localStorage.setItem("muekru.autoVoice", autoVoice ? "1" : "0"); } catch (e) { /* storage blocked */ }
    lastVoiceKey = null;
    if (!autoVoice) voiceEl.pause();
    if (snap) { renderVoice(); maybeAutoVoice(); }
    toast(autoVoice ? "Reads each step aloud" : "Voice off");
  }
  voiceEl.addEventListener("play", () => $("btn-voice").classList.add("playing"));
  for (const ev of ["pause", "ended", "emptied"]) voiceEl.addEventListener(ev, () => $("btn-voice").classList.remove("playing"));
  $("btn-voice").addEventListener("click", () => playVoice());
  $("btn-auto-voice").addEventListener("click", toggleAutoVoice);

  // one frame loop for the lesson loop and the robot drawing
  if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) {
    const onFrame = (now, meta) => {
      keepLooping();
      if (shownScreen === 3) drawRobot(meta.mediaTime);
      v3.requestVideoFrameCallback(onFrame);
    };
    v3.requestVideoFrameCallback(onFrame);
  } else {
    const raf = () => {
      keepLooping();
      if (shownScreen === 3 && !v3.paused) drawRobot(v3.currentTime);
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);
  }
  v3.addEventListener("timeupdate", keepLooping);
  v3.addEventListener("seeked", () => { if (shownScreen === 3) drawRobot(v3.currentTime); });

  // screen 2 playhead
  function tickReview() {
    if (shownScreen === 2) {
      const dur = clipDuration();
      $("tl2-head").style.left = `${(100 * (v2.currentTime || 0)) / dur}%`;
      $("btn-play2").classList.toggle("playing", !v2.paused);
    }
    requestAnimationFrame(tickReview);
  }
  requestAnimationFrame(tickReview);

  async function downloadRobotData() {
    // The server checks the gate again here, whatever this page thinks.
    let res;
    try {
      res = await fetch("/api/export", { cache: "no-store" });
    } catch (e) {
      toast("Server not answering");
      return;
    }
    if (!res.ok) {
      let msg = "Locked";
      try { msg = (await res.json()).error || msg; } catch (e) { /* keep default */ }
      toast(msg);
      return;
    }
    const blob = await res.blob();
    const m = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = m ? m[1] : "muekru-robot-data.zip";
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 3000);
  }

  // 4. worker
  function renderScreen4() {
    const n = snap.taught_count;
    const c = snap.labels_consent;
    $("w-count").textContent = String(n);
    $("w-count-label").textContent = n === 1 ? "learner passed" : "learners passed";
    const people = typeof snap.lesson_open === "boolean" ? snap.lesson_open : snap.state.consent_live.lesson;
    const robots = robotAllowedByConsent();
    const p = $("w-people"), r = $("w-robots");
    p.textContent = people ? "Yes" : "No";
    p.classList.toggle("no", !people);
    r.textContent = robots ? "Only after a person passes" : "No";
    r.classList.toggle("no", !robots);
    $("w-skill").textContent = skillName();
    const country = labels && labels.source && labels.source.country;
    $("w-name").textContent = country ? `Skilled worker, ${country}` : "Skilled worker";
    const list = steps();
    const dur = labels && labels.clip && Number(labels.clip.duration_s);
    $("r-len").textContent = dur > 0 ? String(Math.round(dur)) : "-";
    $("r-steps").textContent = list.length ? String(list.length) : "-";
    $("r-ok").textContent = list.length ? String(list.filter((x) => x.reviewed).length) : "-";
    renderAnswers();
    const wc = $("w-consent");
    wc.textContent = "";
    wc.classList.toggle("warn", !consentSigned());
    if (!consentSigned()) wc.append(el("b", "", "Consent not confirmed."));
    else wc.append(el("b", "", "Signed form on file: "), document.createTextNode(`people ${c.lesson ? "yes" : "no"}, robots ${c.robot ? "yes" : "no"}.`));
  }

  // Training ready / need review, the same rule as the Robot lab (episodes.js).
  let gradeKey = "", gradeVal = null;
  function gradeEpisodes() {
    const list = steps();
    if (!hands3d.size || !list.length) return null;
    const key = `${hands3dMtime}|${labelsMtime}|${list.length}`;
    if (key === gradeKey) return gradeVal;
    const dur = Number(labels && labels.clip && labels.clip.duration_s) || 60;
    const fps = handsFps || 30;
    const handAt = (side, f) => {
      const h = (hands3d.get(f) || []).find((x) => x.side === side && x.points && x.points.length >= 21);
      return h ? { reproj: h.reproj_px } : null;
    };
    const eps = window.MueKruEpisodes.grade(list, fps, Math.round(dur * fps), handAt);
    const ready = eps.filter((e) => e.ready).length;
    gradeKey = key;
    gradeVal = { ready, review: eps.length - ready, total: eps.length };
    return gradeVal;
  }

  // His four recorded answers, from the recording's own record.
  let rec = null, recAt = 0, recBusy = false, answersKey = "";
  async function loadRec() {
    const id = snap && snap.active_recording && snap.active_recording.id;
    if (!id || recBusy) return;
    recBusy = true;
    try { rec = await api("GET", `/api/rec/${encodeURIComponent(id)}`); } catch (e) { /* keep the last one */ }
    recBusy = false;
    recAt = Date.now();
    renderAnswers();
  }
  // "Signed" is shown only when his consent is complete AND a signed form is
  // entered on the recording. Anything less reads "Consent not confirmed".
  function consentSigned() {
    if (!snap || !snap.labels_consent.confirmed) return false;
    return !!(rec && rec.worker && rec.worker.signed === true);
  }
  const ANSWER_ROWS = [
    ["people", "Teach people", "The lesson on screen 3"],
    ["ai", "AI drafts the steps", "Pictures from the clip go to the AI model"],
    ["robots", "Robot labs", "Hand data, only after a person passes"],
    ["face", "Name and face", "Shown with his lesson"],
  ];
  const ANSWER_TEXT = { yes: "Yes", no: "No", unasked: "Not asked yet" };
  function renderAnswers() {
    if (Date.now() - recAt > 3000) loadRec();
    const c = (rec && rec.consent) || {};
    const w = (rec && rec.worker) || {};
    const log = (rec && rec.consent_log) || [];
    const presses = (snap && snap.permission_log) || [];
    const lastPress = presses.length ? presses[presses.length - 1].at : "";
    const key = JSON.stringify([c, w.collected_by, w.collected_on, w.signed, log.length, presses.length, lastPress]);
    if (key === answersKey) return;
    answersKey = key;
    const box = $("w-answers");
    box.textContent = "";
    for (const [k, title, note] of ANSWER_ROWS) {
      const v = c[k] || "unasked";
      const row = el("div", `ans ans-${v}`);
      const txt = el("div", "ans-text");
      txt.append(el("b", "", title), el("span", "", note));
      row.append(txt, el("span", "ans-v", ANSWER_TEXT[v] || v));
      box.append(row);
    }
    const signed = w.signed === true || w.signed === "yes";
    const bits = [];
    if (w.collected_by) bits.push(`Asked by ${w.collected_by}`);
    if (w.collected_on) bits.push(w.collected_on);
    $("w-signed").textContent = rec ? (bits.length ? bits.join(", ") : "Who asked: not entered") : "";
    const box2 = $("w-log");
    box2.textContent = "";
    if (rec) {
      box2.append(el("div", "lg-k", signed ? "Signed form on file. Every change is logged:" : "Consent not confirmed. Every change is logged:"));
      const recent = log.slice(-3).reverse();
      if (!recent.length) box2.append(el("div", "lg", "No changes yet."));
      for (const x of recent) {
        const row = el("div", "lg");
        row.append(el("time", "", String(x.at || "").slice(0, 16).replace("T", " ")), el("span", "", x.change || ""));
        box2.append(row);
      }
    }
    // Presses of the permission switches on stage. Not his answers: each line says "stage".
    if (presses.length) {
      box2.append(el("div", "lg-k lg-stage-k", "Pressed on stage. These are not his signed answers:"));
      for (const x of presses.slice(-6).reverse()) {
        const row = el("div", "lg lg-stage");
        const what = `${x.kind === "robot" ? "Teach robots" : "Teach people"}: ${x.value ? "Yes" : "No"}${x.refused ? " (refused: " + x.refused + ")" : ""}`;
        const txt = el("span", "", what);
        txt.append(el("em", "lg-tag", "stage"));
        row.append(el("time", "", String(x.at || "").slice(11, 19)), txt);
        box2.append(row);
      }
    }
  }

  // 5. ending
  function renderScreen5() {
    const n = snap.taught_count;
    const line = $("s5-line");
    line.textContent = "";
    if (n === 0) {
      line.textContent = "His lesson is ready for its first learner.";
      $("s5-sub").textContent = "The count goes up only when a learner passes every step.";
    } else {
      line.append(document.createTextNode("Today he has "), el("span", "", `${n} ${n === 1 ? "student" : "students"}`), document.createTextNode(" in Thailand."));
      $("s5-sub").textContent = "Counted from real passes, not rehearsals.";
    }
    $("stu-person-v").textContent = String(n);
    let pn = n === 1 ? "person passed every step" : "people passed every step";
    if (snap.mode === "rehearsal" && snap.run_pass) pn += ". This rehearsal pass is not counted";
    $("stu-person-n").textContent = pn;
    const open = !!snap.robot_open;
    // Robot numbers only from a real pass. A rehearsal pass opens the gate for
    // practice, but the Thanks screen never shows robot numbers from it.
    const realPass = !!(snap.pass_used && snap.pass_used.mode !== "rehearsal");
    const g = open && realPass ? gradeEpisodes() : null;
    $("stu-robot").classList.toggle("locked", !g);
    $("stu-person").classList.toggle("zero", n === 0);
    if (g) {
      $("stu-robot-v").textContent = String(g.ready);
      $("stu-robot-n").textContent = `training ready, ${g.review} need review. ${g.total} ${g.total === 1 ? "episode" : "episodes"} of robot ready data, one per step.`;
    } else if (open) {
      $("stu-robot-v").innerHTML = '<svg viewBox="0 0 26 30" aria-hidden="true"><rect x="3" y="13" width="20" height="15" rx="3"/><path d="M7.5 13V9a5.5 5.5 0 0 1 11 0v4"/></svg>Rehearsal';
      $("stu-robot-n").textContent = realPass ? "Robot data is still loading." : "Robot numbers show only after a real pass, never from a rehearsal.";
    } else {
      $("stu-robot-v").innerHTML = '<svg viewBox="0 0 26 30" aria-hidden="true"><rect x="3" y="13" width="20" height="15" rx="3"/><path d="M7.5 13V9a5.5 5.5 0 0 1 11 0v4"/></svg>Locked';
      $("stu-robot-n").textContent = snap.reason || "";
    }
    drawGarland($("garland5"), { n: Math.max(1, steps().length || 5), bloomed: n > 0 ? 99 : 0, current: -1, state: n > 0 ? "open" : "locked", labels: false });
  }

  $("stu-robot").addEventListener("click", () => { if (snap && snap.robot_open) location.href = "/static/lab.html#robot"; });

  function startEnding() {
    const reaction = snap && snap.media && snap.media.reaction;
    const ver = (v) => (v ? `?v=${encodeURIComponent(v)}` : "");
    const src = reaction ? `/media/reaction.mp4${ver(snap.reaction_version)}` : `/media/clip.mp4${ver(clipVersion)}`;
    if (!v5.src.endsWith(src)) v5.src = src;
    v5.muted = !reaction;
    v5.loop = !reaction;
    const p = v5.play();
    $("btn-play5").hidden = true;
    if (p && p.catch) p.catch(() => { $("btn-play5").hidden = false; });
  }

  // ---------------------------------------------------------------- input
  // After the trainer ticks the step on screen, show the next unticked step.
  function advanceAfterTick(id, s) {
    if (id == null || !s || s.state.step !== id) return;
    const ids = lessonSteps().map((x) => x.id);
    const next = ids.slice(ids.indexOf(id) + 1).find((x) => !s.state.ticks.includes(x));
    if (next != null) post("/api/step", { step: next });
  }
  async function tickNext() {
    const before = snap ? snap.state.ticks.slice() : [];
    const s = await post("/api/tick", { action: "next" });
    if (s) advanceAfterTick(s.state.ticks.find((x) => !before.includes(x)), s);
  }

  // Screen order and keys 1 to 6 live in nav.js, shared by every page.
  const NAV = window.MueKruNav;
  NAV.postScreen = (screen) => post("/api/screen", { screen });
  function goTo(target) {
    if (target === "lab") { NAV.go(4); return; }
    if (target != null) post("/api/screen", { screen: target });
  }
  function goScreen(delta) {
    const cur = NAV.ofScreen(snap ? snap.state.screen : 1);
    NAV.go(cur + delta);
  }
  $("band-next").addEventListener("click", () => NAV.go(NAV.ofScreen(snap ? snap.state.screen : 1) + 1));
  function renderNext(screen) {
    const b = $("band-next");
    const nx = NAV.byN(NAV.ofScreen(screen) + 1);
    b.hidden = !nx;
    if (!nx) return;
    const lockedLab = !!nx.page && !(snap && snap.robot_open);
    const key = String(nx.n);
    const label = `Next: ${nx.name}`;
    if (b.dataset.label !== label + lockedLab) {
      b.dataset.label = label + lockedLab;
      b.innerHTML = `<span></span><kbd>${key}</kbd><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg>`;
      b.firstChild.textContent = label;
    }
    b.classList.toggle("locked", lockedLab);
    b.title = lockedLab ? "Robot data opens after a person passes and the worker agrees" : "Page Down";
  }

  function toggleRobot() {
    if (!snap) return;
    if (snap.state.consent_live.robot) {
      // going dark never needs to wait for the server
      const panel = $("robot-panel");
      panel.classList.remove("open");
      panel.classList.add("said-no");
      $("lock-text").textContent = MSG.saidNo;
      $("lock-sub").textContent = LOCK_SUB[MSG.saidNo];
      $("btn-export").disabled = true;
      const chip = $("consent-chip");
      chip.textContent = "Worker said no";
      chip.className = "consent-chip no";
      clearCanvas();
      clearReadout();
    }
    post("/api/consent", { kind: "robot", toggle: true });
  }

  // ---------------------------------------------------------------- lesson video: speed, full size, fresh media
  // Slow motion for the learner, a full size view that keeps the instruction on
  // screen, and fresh video files when the demo switches to another recording.
  const SPEEDS = [1, 0.75, 0.5, 0.25];
  let speed = (() => {
    try { const v = Number(localStorage.getItem("muekru.speed")); return SPEEDS.includes(v) ? v : 1; } catch (e) { return 1; }
  })();
  function applySpeed() {
    v3.defaultPlaybackRate = speed;
    v3.playbackRate = speed;
    document.querySelectorAll("#speed button").forEach((b) => b.classList.toggle("on", Number(b.dataset.speed) === speed));
  }
  function setSpeed(v) {
    if (!SPEEDS.includes(v)) return;
    speed = v;
    try { localStorage.setItem("muekru.speed", String(v)); } catch (e) { /* storage blocked */ }
    applySpeed();
    toast(v === 1 ? "Normal speed" : `Slow motion, ${v}x`);
  }
  function stepSpeed(dir) {
    const i = SPEEDS.indexOf(speed);
    setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, i + dir))]);
  }
  document.querySelectorAll("#speed button").forEach((b) => b.addEventListener("click", () => setSpeed(Number(b.dataset.speed))));
  v3.addEventListener("loadedmetadata", applySpeed);
  applySpeed();

  function syncFullCaption() {
    const src = $("instruction"), cap = $("full-caption");
    if (!src || !cap) return;
    if (cap.textContent !== src.textContent) cap.textContent = src.textContent;
    const lang = src.getAttribute("lang") || "";
    if ((cap.getAttribute("lang") || "") !== lang) { if (lang) cap.setAttribute("lang", lang); else cap.removeAttribute("lang"); }
  }
  function toggleFull() {
    const wrap = $("lesson-wrap");
    if (document.fullscreenElement === wrap) { document.exitFullscreen().catch(() => {}); return; }
    if (wrap.classList.contains("full")) { wrap.classList.remove("full"); return; }
    if (shownScreen !== 3) { toast("Full size works on the Learn screen"); return; }
    syncFullCaption();
    const p = wrap.requestFullscreen ? wrap.requestFullscreen() : Promise.reject(new Error("no fullscreen"));
    p.catch(() => wrap.classList.add("full")); // fall back to filling the stage
  }
  $("btn-full").addEventListener("click", toggleFull);

  // "Teach people" off: the server refuses his clip, his picture and his steps
  // (content_open). Take them off the page at once, and bring them back when it opens.
  let contentOpen = null;
  function syncContent(s) {
    const open = s.content_open !== false;
    if (open === contentOpen) return;
    const first = contentOpen === null;
    contentOpen = open;
    if (first) {
      for (const sel of [".s1-media", ".s2-video"]) {
        const box = document.querySelector(sel);
        if (box) box.append(el("div", "content-off-note", ""));
      }
    }
    document.body.classList.toggle("content-off", !open);
    document.querySelectorAll(".content-off-note").forEach((n) => { n.textContent = s.content_reason || "He said no. His video and his steps are not shown."; });
    const stamp = `v=${encodeURIComponent(s.clip_version || "")}&o=${Date.now()}`;
    if (!open) {
      for (const v of [v1, v2, v3]) { v.pause(); v.removeAttribute("src"); v.removeAttribute("poster"); v.load(); }
      document.querySelectorAll('img[src^="/media/poster.jpg"]').forEach((img) => { img.dataset.off = "1"; img.removeAttribute("src"); });
    } else if (!first) {
      for (const v of [v1, v2, v3]) { v.src = `/media/clip.mp4?${stamp}`; v.load(); }
      v1.poster = `/media/poster.jpg?${stamp}`;
      document.querySelectorAll('img[data-off]').forEach((img) => { delete img.dataset.off; img.src = `/media/poster.jpg?${stamp}`; });
      v3.addEventListener("loadedmetadata", () => { applySpeed(); syncLessonVideo(true); }, { once: true });
      if (shownScreen === 1) playSafe(v1);
    }
    if (!first || !open) loadLabels(labelsMtime);  // his steps come and go with it
  }

  let clipVersion = null, posterVersion = null, reactionVersion;
  function syncMediaVersions(s) {
    if (s.clip_version && s.clip_version !== clipVersion) {
      const first = clipVersion === null; // on first load the page already has the current file
      clipVersion = s.clip_version;
      if (!first) {
        const src = `/media/clip.mp4?v=${encodeURIComponent(clipVersion)}`;
        for (const v of [v1, v2, v3]) {
          v.src = src;
          v.load();
        }
        v3.addEventListener("loadedmetadata", () => { applySpeed(); syncLessonVideo(true); }, { once: true });
        if (shownScreen === 1) playSafe(v1);
      }
    }
    if (s.poster_version && s.poster_version !== posterVersion) {
      const first = posterVersion === null;
      posterVersion = s.poster_version;
      if (!first) {
        const url = `/media/poster.jpg?v=${encodeURIComponent(posterVersion)}`;
        v1.poster = url;
        document.querySelectorAll('img[src^="/media/poster.jpg"]').forEach((img) => { img.src = url; });
      }
    }
    if (s.reaction_version !== reactionVersion) {
      const first = reactionVersion === undefined;
      reactionVersion = s.reaction_version;
      if (!first && shownScreen === 5) startEnding();
    }
  }

  function togglePlay() {
    const v = { 1: v1, 2: v2, 3: v3, 5: v5 }[shownScreen];
    if (!v) return;
    if (v.paused) playSafe(v); else v.pause();
  }

  document.addEventListener("keydown", (e) => {
    const t = e.target;
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
    if (typing) {
      if (e.key === "Escape") t.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    let handled = true;
    switch (k) {
      case "ArrowRight": case "PageDown": goScreen(1); break;
      case "ArrowLeft": case "PageUp": goScreen(-1); break;
      case "t": tickNext(); break;
      case "n": case "ArrowDown": post("/api/step", { delta: 1 }); break;
      case "b": case "ArrowUp": post("/api/step", { delta: -1 }); break;
      case "u": post("/api/tick", { action: "undo" }); break;
      case "c": toggleRobot(); break;
      case "l": post("/api/language", { cycle: true }); break;
      case "p": playVoice(); break;
      case "a": toggleAutoVoice(); break;
      case "g": swapRobotView(); break;
      case "e": location.href = "/tests#present"; break;
      case "v": NAV.go(4); break;
      case "d": location.href = "/static/table.html"; break;
      case "j": location.href = "/static/judge.html"; break;
      case "k": if (window.MueKruCoachUI) window.MueKruCoachUI.open(); break;
      case "z": toggleFull(); break;
      case ",": stepSpeed(1); break;
      case ".": stepSpeed(-1); break;
      case "o": location.href = "/onboard"; break;
      case "Escape": if ($("lesson-wrap").classList.contains("full")) $("lesson-wrap").classList.remove("full"); else handled = false; break;
      case " ": togglePlay(); break;
      case "r": if (e.shiftKey) post("/api/reset"); else handled = false; break;
      case "s": post(e.shiftKey ? "/api/saved/save" : "/api/saved/load").then((s) => { if (s && e.shiftKey) toast("Saved this run as the saved run"); }); break;
      case "f":
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen().catch(() => {});
        break;
      case "h": $("help").hidden = !$("help").hidden; break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  });

  document.querySelectorAll("#rail button").forEach((b) => {
    b.addEventListener("click", () => post("/api/screen", { screen: Number(b.dataset.screen) }));
  });
  $("sw-lesson").addEventListener("click", () => {
    if (snap) post("/api/consent", { kind: "lesson", value: !snap.state.consent_live.lesson });
  });
  $("sw-robot").addEventListener("click", () => {
    if (!snap) return;
    if (snap.state.consent_live.robot) toggleRobot();
    else post("/api/consent", { kind: "robot", value: true });
  });
  $("btn-back").addEventListener("click", () => post("/api/step", { delta: -1 }));
  $("btn-next").addEventListener("click", () => post("/api/step", { delta: 1 }));
  $("btn-export").addEventListener("click", downloadRobotData);
  $("btn-save").addEventListener("click", saveReview);
  $("btn-discard").addEventListener("click", discardReview);
  $("btn-play2").addEventListener("click", () => { if (v2.paused) playSafe(v2); else v2.pause(); });
  v2.addEventListener("click", () => { if (v2.paused) playSafe(v2); else v2.pause(); });
  $("btn-play5").addEventListener("click", () => { $("btn-play5").hidden = true; playSafe(v5); });

  // ---------------------------------------------------------------- start
  clearCanvas();
  clearReadout();
  applyRobotView();
  pollLoop();
})();
