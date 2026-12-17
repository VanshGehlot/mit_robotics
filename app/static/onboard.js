"use strict";
/* MueKru "Add a recording" page. Plain JavaScript, works offline.
   It talks only to this app's own server (/api/rec...). A video uploaded here
   stays on this laptop. Pictures go to the AI model only when someone presses
   Step drafting runs locally on this laptop by default; cloud AI is optional via server config. */
(() => {
  // ---------------------------------------------------------------- helpers
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SVGNS = "http://www.w3.org/2000/svg";
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const round1 = (x) => Math.round(x * 10) / 10;

  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
      else if (k in e && typeof v !== "string") e[k] = v;
      else if (v === true) e.setAttribute(k, "");
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return e;
  }

  const ICON = {
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    upload: '<path d="M12 16V4M7 9l5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
    fs: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
    play: '<path d="M7 5l12 7-12 7z"/>',
    person: '<circle cx="12" cy="7.5" r="3.5"/><path d="M5 20c.8-3.8 3.6-6 7-6s6.2 2.2 7 6"/>',
    spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M6.3 17.7l2.8-2.8M14.9 9.1l2.8-2.8"/>',
    robot: '<rect x="5" y="8" width="14" height="11" rx="2"/><path d="M12 4v4M9 13h.01M15 13h.01M9.5 16.5h5"/>',
    face: '<circle cx="12" cy="12" r="8.5"/><path d="M9 10h.01M15 10h.01M8.8 14.5c1.7 1.6 4.7 1.6 6.4 0"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  };
  function svg(markup) {
    const s = document.createElementNS(SVGNS, "svg");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("aria-hidden", "true");
    s.innerHTML = markup; // fixed icon markup only, never user text
    return s;
  }

  function fmt(s) { // m:ss.s for editing times
    if (s == null || !isFinite(s)) return "";
    s = Math.max(0, round1(s));
    const m = Math.floor(s / 60);
    const r = round1(s - m * 60);
    return `${m}:${r.toFixed(1).padStart(4, "0")}`;
  }
  function fmtLen(s) { // m:ss for lengths
    if (s == null || !isFinite(s)) return "";
    s = Math.max(0, Math.round(s));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  function parseTime(str) {
    str = String(str || "").trim();
    let m = str.match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
    if (m) {
      const sec = parseFloat(m[2]);
      return sec < 60 ? parseInt(m[1], 10) * 60 + sec : NaN;
    }
    m = str.match(/^\d+(?:\.\d+)?$/);
    return m ? parseFloat(str) : NaN;
  }
  function fmtBytes(b) {
    if (!isFinite(b)) return "";
    if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
    if (b >= 1e6) return `${Math.round(b / 1e6)} MB`;
    return `${Math.max(1, Math.round(b / 1e3))} KB`;
  }
  function fmtWhen(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return String(iso || "");
    return d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const pct = (x) => `${Math.round((isFinite(x) ? x : 0) * 100)}%`;

  // ---------------------------------------------------------------- state
  const S = {
    list: null,         // GET /api/rec
    selId: null,        // selected recording, null = a new upload
    rec: null,          // the selected recording
    step: 1,            // 1 to 6
    seq: 0,             // bumps on every change, so an older poll never overwrites it
    pending: new Set(), // fields being typed or saved
    trim: {},           // leftover from older cuts; cleared when a recording is deleted
    uploading: null,    // {name, p, loaded, total} while a new video uploads
    uploadErr: "",
    stepsFor: null, stepsDraft: [], stepsBase: "[]", stepsDirty: false,
    stepsFlush: null,       // saves pending step edits when leaving the editor
    handsPreviewKey: null, handsPreviewIdx: null,
    draftTitle: "",     // title typed before a video exists, saved with the upload
    readyMsg: null,     // {id, text} shown once on the Ready step
    trainerId: "",      // set when a trainer opened this page to create a session
    rate: 1,
    lastKeys: { list: "", rail: "", passport: "" },
  };
  try { S.trainerId = sessionStorage.getItem("muekru.trainer") || ""; sessionStorage.removeItem("muekru.trainer"); } catch (e) { /* storage blocked */ }
  try {
    const r = Number(localStorage.getItem("muekru.onboardRate"));
    if ([0.25, 0.5, 1].includes(r)) S.rate = r;
  } catch (e) { /* storage blocked */ }

  // ---------------------------------------------------------------- server
  async function api(method, path, body) {
    const mut = method !== "GET";
    if (mut) S.seq++;
    try {
      const opts = { method, cache: "no-store", headers: {} };
      if (body !== undefined) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
      const res = await fetch(path, opts);
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
      return data;
    } finally {
      if (mut) S.seq++;
    }
  }

  // Raw upload with real progress. fetch() cannot report upload progress.
  function sendFile(url, file, type, onProgress) {
    S.seq++;
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.setRequestHeader("Content-Type", type || "application/octet-stream");
      xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total, e.loaded, e.total); };
      xhr.onload = () => {
        S.seq++;
        let d = null;
        try { d = JSON.parse(xhr.responseText); } catch (e) { d = null; }
        if (xhr.status >= 200 && xhr.status < 300) resolve(d);
        else reject(new Error((d && d.error) || `Upload failed (${xhr.status})`));
      };
      xhr.onerror = () => { S.seq++; reject(new Error("Upload failed. Is the app still running?")); };
      xhr.send(file);
    });
  }

  function find(id) {
    return S.list ? S.list.recordings.find((r) => r.id === id) || null : null;
  }

  function mergeRec(r) {
    if (!r || !r.id || !S.list) return;
    const recs = S.list.recordings;
    const i = recs.findIndex((x) => x.id === r.id);
    if (i >= 0) recs[i] = r;
    else recs.splice(r.is_original ? 0 : Math.min(1, recs.length), 0, r);
    if (r.active) {
      S.list.active = r.id;
      for (const x of recs) if (x.id !== r.id) x.active = false;
    }
    if (r.id === S.selId) S.rec = r;
    renderAll();
  }

  async function refreshNow() {
    const seq = S.seq;
    try {
      const d = await api("GET", "/api/rec");
      $("conn").hidden = true;
      if (seq === S.seq) applyList(d);
    } catch (e) {
      $("conn").hidden = false;
    }
  }

  function applyList(d) {
    S.list = d;
    if (S.selId !== null && !d.recordings.some((r) => r.id === S.selId)) {
      S.selId = null;
      S.step = 1;
      updateHash();
    }
    S.rec = S.selId === null ? null : find(S.selId);
    renderAll();
  }

  async function pollLoop() {
    for (;;) {
      await refreshNow();
      const busy = S.list && S.list.recordings.some((r) => r.job && r.job.state === "running");
      await sleep(busy || S.uploading ? 1000 : 4000);
    }
  }

  // ---------------------------------------------------------------- shared bits
  const JOB_LABEL = {
    preview: "Making a preview", clip: "Preparing the video", hands: "Finding trainer hands",
    draft: "Drafting steps with AI on this laptop",
  };
  const JOB_FAIL = {
    preview: "Could not make a preview", clip: "Could not prepare the video", hands: "Could not find the hands",
    draft: "Could not draft the steps",
  };

  function progress() {
    const fill = h("i");
    const label = h("span", { class: "plabel" });
    const wrap = h("div", { class: "progress", hidden: true }, label, h("div", { class: "bar-track" }, fill));
    return {
      wrap,
      set(p, text) {
        wrap.hidden = false;
        label.textContent = text;
        const ind = p == null || !isFinite(p);
        wrap.classList.toggle("indet", ind);
        fill.style.width = ind ? "" : `${Math.max(2, Math.min(100, p * 100))}%`;
      },
      hide() { wrap.hidden = true; },
    };
  }

  function showJob(prog, errEl, r, kinds) {
    const j = r && r.job;
    const mine = j && kinds.includes(j.kind);
    if (mine && j.state === "running") {
      const head = JOB_LABEL[j.kind] || "Working";
      let tail = "";
      if (j.message) tail = ` — ${j.message}`;
      else if (j.progress != null) tail = ` ${pct(j.progress)}`;
      prog.set(j.progress, head + tail);
    } else {
      prog.hide();
    }
    if (!mine || !errEl) return;
    const key = `${j.kind}|${j.started}`;
    if (j.state === "failed") {
      if (errEl.dataset.job !== key) {
        errEl.dataset.job = key;
        errEl.textContent = `${JOB_FAIL[j.kind] || "It failed"}: ${j.message || "unknown error"}`;
      }
    } else if (errEl.dataset.job && errEl.dataset.job !== key) {
      errEl.dataset.job = "";
      errEl.textContent = "";
    }
  }

  function flash(el, text) {
    el.textContent = text;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.textContent = ""; }, 2000);
  }

  // Edits on screen win over a poll until they are saved.
  function setIfIdle(input, key, value) {
    if (document.activeElement === input || S.pending.has(key)) return;
    if (input.value !== value) input.value = value;
  }

  async function save(patch, key, savedEl, errEl) {
    const id = S.rec && S.rec.id;
    if (!id) return;
    S.pending.add(key);
    if (errEl) errEl.textContent = "";
    try {
      const r = await api("PUT", `/api/rec/${encodeURIComponent(id)}`, patch);
      S.pending.delete(key);
      mergeRec(r);
      if (key === "title" && S.trainerId && patch.title) {
        api("POST", "/api/sessions/title", { trainer_id: S.trainerId, recording_id: id, title: patch.title }).catch(() => {});
      }
      if (savedEl) flash(savedEl, "Saved");
    } catch (e) {
      S.pending.delete(key);
      if (errEl) errEl.textContent = e.message;
      renderStep();
    }
  }

  function textSaver(input, key, patchFn, savedEl, errEl) {
    input.addEventListener("input", () => S.pending.add(key));
    input.addEventListener("change", () => save(patchFn(input.value), key, savedEl, errEl));
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
  }

  function twoClick(btn, sureText, action) {
    const normal = btn.textContent;
    let timer = 0;
    btn.addEventListener("click", async () => {
      if (!btn.classList.contains("sure")) {
        btn.classList.add("sure");
        btn.textContent = sureText;
        clearTimeout(timer);
        timer = setTimeout(() => { btn.classList.remove("sure"); btn.textContent = normal; }, 4000);
        return;
      }
      clearTimeout(timer);
      btn.disabled = true;
      try { await action(); } finally {
        btn.disabled = false;
        btn.classList.remove("sure");
        btn.textContent = normal;
      }
    });
  }

  function wireDrop(drop, onFile, input) {
    const off = () => drop.classList.contains("disabled");
    const pick = () => { if (!off()) input.click(); };
    drop.addEventListener("click", pick);
    drop.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); }
    });
    drop.addEventListener("dragover", (e) => { e.preventDefault(); if (!off()) drop.classList.add("over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.classList.remove("over");
      if (off()) return;
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) onFile(f);
    });
  }

  // ---------------------------------------------------------------- video player
  // Every player here has slow motion and full screen. The speed is shared by
  // all players and remembered on this laptop.
  const RATES = [0.25, 0.5, 1];
  function applyRate(v) {
    try { v.defaultPlaybackRate = S.rate; v.playbackRate = S.rate; } catch (e) { /* not ready */ }
  }
  function setRate(r) {
    S.rate = r;
    try { localStorage.setItem("muekru.onboardRate", String(r)); } catch (e) { /* storage blocked */ }
    document.querySelectorAll("video:not(.live)").forEach(applyRate);
    document.querySelectorAll(".seg.speed button").forEach((b) => b.classList.toggle("on", Number(b.dataset.rate) === r));
  }
  function speedSeg() {
    return h("div", { class: "seg speed", role: "group", "aria-label": "Playback speed" },
      RATES.map((r) => h("button", {
        type: "button", "data-rate": String(r), class: r === S.rate ? "on" : "",
        title: r === 1 ? "Normal speed" : `Slow motion, ${r} times speed`, onclick: () => setRate(r),
      }, `${r}x`)));
  }
  function toggleFs(el) {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  }
  function player(url, opts = {}) {
    const video = h("video", { src: url, controls: true, playsinline: true, preload: "metadata" });
    const paced = opts.speed !== false;
    const fs = opts.fullscreen !== false;
    if (paced) {
      video.addEventListener("loadedmetadata", () => applyRate(video));
      applyRate(video);
    }
    const canvas = opts.overlay ? h("canvas", { class: "overlay" }) : null;
    const stage = h("div", { class: "stage" }, video, canvas);
    if (fs) {
      const exitFs = h("button", { class: "btn small ghost", type: "button", onclick: () => toggleFs(stage) }, "Exit full screen");
      stage.append(h("div", { class: "fs-ctrl" }, paced ? speedSeg() : null, exitFs));
    }
    const ctrlBits = [];
    if (paced) ctrlBits.push(h("span", { class: "ctrl-label", text: "Speed" }), speedSeg());
    if (fs) ctrlBits.push(h("button", { class: "btn small ghost fs-btn", type: "button", onclick: () => toggleFs(stage) }, svg(ICON.fs), "Full screen"));
    if (opts.extra) ctrlBits.push(h("span", { class: "spacer" }), opts.extra);
    const ctrl = ctrlBits.length ? h("div", { class: "ctrl" }, ...ctrlBits) : null;
    return { wrap: h("div", { class: "player" }, stage, ctrl), video, canvas, stage };
  }
  // Let go of a video before its element goes away. Chrome keeps asking for the rest of a removed
  // video's file, and gets a 404 when that file was just deleted (Remove, Delete).
  function releaseMedia(root) {
    for (const v of root.querySelectorAll("video[src]")) {
      try { v.pause(); v.removeAttribute("src"); v.load(); } catch { /* already gone */ }
    }
  }

  // ---------------------------------------------------------------- hand coverage
  // Where his hands were found, second by second. The server sends only a
  // summary here (share of frames with a hand per second), never coordinates.
  const HAND_EDGES = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17],
  ];
  const HAND_COLOURS = { left: "#f4b860", right: "#18a999" };

  function indexHandsPreview(d) {
    const byFrame = new Map();
    for (const f of (d && d.frames) || []) {
      if (f && typeof f.frame === "number" && f.hands) byFrame.set(f.frame, f.hands);
    }
    return { fps: (d && d.fps) || 30, byFrame };
  }

  function handsAtTime(idx, t) {
    if (!idx) return null;
    const frame = Math.round(t * idx.fps);
    if (idx.byFrame.has(frame)) return idx.byFrame.get(frame);
    for (let b = 1; b <= 1; b++) {
      if (idx.byFrame.has(frame - b)) return idx.byFrame.get(frame - b);
      if (idx.byFrame.has(frame + b)) return idx.byFrame.get(frame + b);
    }
    return null;
  }

  function drawHandOnCanvas(g, h, W, H) {
    const pts = (h.points || []).map(([x, y]) => [x * W, y * H]);
    if (pts.length < 21) return;
    const colour = HAND_COLOURS[h.side] || "#ffffff";
    const k = W / 730;
    g.lineCap = "round";
    g.lineJoin = "round";
    for (const pass of [0, 1]) {
      g.strokeStyle = pass === 0 ? "rgba(0, 0, 0, 0.55)" : colour;
      g.lineWidth = (pass === 0 ? 6 : 3) * k;
      g.beginPath();
      for (const [a, b] of HAND_EDGES) {
        g.moveTo(pts[a][0], pts[a][1]);
        g.lineTo(pts[b][0], pts[b][1]);
      }
      g.stroke();
    }
    for (const [x, y] of pts) {
      g.beginPath();
      g.arc(x, y, 4 * k, 0, Math.PI * 2);
      g.fillStyle = colour;
      g.fill();
      g.lineWidth = 1.5 * k;
      g.strokeStyle = "rgba(0, 0, 0, 0.6)";
      g.stroke();
    }
  }

  function drawHandsOverlay(canvas, video, idx) {
    if (!canvas || !video || !idx) return;
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    if (!W || !H) return;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(W * dpr);
    const ph = Math.round(H * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const hs = handsAtTime(idx, video.currentTime);
    if (!hs) return;
    for (const h of hs) drawHandOnCanvas(g, h, W, H);
  }

  async function loadHandsPreview(rec) {
    if (!rec || !(rec.ready && rec.ready.hands)) return null;
    const key = `${rec.id}|${rec.hands.frames_with_hands}:${rec.hands.frames_total}`;
    if (S.handsPreviewKey === key && S.handsPreviewIdx) return S.handsPreviewIdx;
    const d = await api("GET", `/api/rec/${encodeURIComponent(rec.id)}/hands/preview`);
    const idx = indexHandsPreview(d);
    S.handsPreviewKey = key;
    S.handsPreviewIdx = idx;
    return idx;
  }

  function drawCoverage(cv, data, video) {
    const W = cv.clientWidth, H = cv.clientHeight, dpr = window.devicePixelRatio || 1;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const ps = (data && data.per_second) || [];
    if (!ps.length) return;
    const bw = W / ps.length;
    for (let i = 0; i < ps.length; i++) {
      const v = Math.max(0, Math.min(1, Number(ps[i]) || 0));
      g.fillStyle = v >= 0.85 ? "#18a999" : v >= 0.3 ? "#f4b860" : "#b0c4d4";
      const bh = Math.max(3, v * (H - 4));
      g.fillRect(i * bw + 0.5, H - bh, Math.max(1, bw - 1), bh);
    }
    if (video && video.duration) {
      const x = (video.currentTime / video.duration) * W;
      g.fillStyle = "#142b46";
      g.fillRect(Math.round(x) - 1, 0, 2, H);
    }
  }

  // ---------------------------------------------------------------- steps of the flow
  const STEPS = [
    { n: 1, name: "Video", done: (r) => !!(r.ready && r.ready.clip) && !!(r.title || "").trim() },
    { n: 2, name: "Hands", done: (r) => !!(r.ready && r.ready.hands) },
    { n: 3, name: "Steps", done: (r) => !!(r.ready && r.ready.steps && r.ready.steps_total > 0 && r.ready.approved === r.ready.steps_total) },
    { n: 4, name: "Consent", done: (r) => !!(r.consent_confirmed && r.checks && r.checks.owned && r.checks.no_private) },
    { n: 5, name: "Review", done: (r) => !!((r.ready || {}).can_activate || r.active) },
    { n: 6, name: "Ready", done: (r) => !!r.active },
  ];
  function firstNeeded(r) {
    const last = STEPS.length;
    const st = STEPS.find((s) => s.n < last && !s.done(r));
    return st ? st.n : last;
  }

  function statusLine(r) {
    const j = r.job;
    if (j && j.state === "running") return `${JOB_LABEL[j.kind] || "Working"}${j.progress != null ? ` ${pct(j.progress)}` : ""}`;
    const rd = r.ready || {};
    if (!rd.clip) return r.upload || r.is_original ? "Video added" : "Needs a video";
    if (!rd.consent) return "Needs consent";
    if (!rd.steps) return "Needs steps";
    if (rd.steps_total && rd.approved < rd.steps_total) return `Steps approved: ${rd.approved} of ${rd.steps_total}`;
    if (!rd.owned || !rd.no_private) return "Needs the two checks";
    if (rd.can_activate) return r.active ? "Ready" : "Ready to use";
    return (rd.why_not && rd.why_not[0]) || "In progress";
  }

  // ---------------------------------------------------------------- rendering
  function renderAll() {
    renderList();
    renderRail();
    renderStep();
    renderPassport();
    const freeEl = $("free");
    if (freeEl) {
      const f = S.list && S.list.free_bytes;
      freeEl.textContent = f ? `${fmtBytes(f)} free on this laptop.` : "";
    }
  }

  function renderList() {
    const box = $("rec-list");
    if (!box) return;
    const recs = (S.list && S.list.recordings) || [];
    const key = JSON.stringify([S.selId, recs.map((r) => [r.id, r.title, r.poster_url, r.active, statusLine(r)])]);
    if (key === S.lastKeys.list) return;
    S.lastKeys.list = key;
    box.textContent = "";
    const btnNew = $("btn-new");
    if (btnNew) btnNew.classList.toggle("ghost", S.selId !== null);
    for (const r of recs) {
      const busy = r.job && r.job.state === "running";
      box.append(h("button", {
        class: `rec-card${r.id === S.selId ? " sel" : ""}`, type: "button", "data-id": r.id,
        onclick: () => select(r.id, r.id === S.selId ? S.step : firstNeeded(r)),
      },
      r.poster_url ? h("img", { class: "thumb", src: r.poster_url, alt: "" }) : h("div", { class: "thumb" }),
      h("div", { class: "rec-text" },
        h("div", { class: "rec-name", text: r.is_original ? "Demo recording" : (r.title || "Untitled") }),
        h("div", { class: `rec-status${busy ? " busy" : ""}`, text: statusLine(r) }),
        r.active ? h("span", { class: "rec-active", text: "In the demo" }) : null)));
    }
  }

  const JOB_STEP = { preview: 1, clip: 1, hands: 2, track2d: 2, draft: 3 };
  const track2dAsked = new Set();
  const draftAsked = new Set();

  function stepsNeedDraft(r) {
    const st = (r && r.steps) || [];
    if (!st.length) return true;
    return !st.some((s) => (s.en || "").trim());
  }

  function startLocalDraft(r, err) {
    if (!r || !stepsNeedDraft(r)) return;
    const d = r.draft || {};
    if (d.mode === "cloud" || !d.allowed) return;
    const j = r.job;
    if (j && j.state === "running" && j.kind === "draft") return;
    if (j && j.kind === "draft" && j.state === "failed") draftAsked.delete(r.id);
    if (draftAsked.has(r.id)) return;
    draftAsked.add(r.id);
    api("POST", `/api/rec/${encodeURIComponent(r.id)}/draft`, {})
      .then((rec) => { mergeRec(rec); if (S.step === 3 && S.rec) renderAll(); })
      .catch((e) => { draftAsked.delete(r.id); if (err) err.textContent = e.message; });
  }
  function railSub(st, r, done) {
    const last = STEPS.length;
    if (!r) return st.n === 1 ? "Start here" : "";
    const j = r.job;
    if (j && j.state === "running" && JOB_STEP[j.kind] === st.n) return j.progress != null ? `Working ${pct(j.progress)}` : "Working";
    if (j && j.state === "failed" && JOB_STEP[j.kind] === st.n) return "Failed, see below";
    if (done) return st.n === last && r.active ? "In the demo" : "Done";
    const rd = r.ready || {};
    if (st.n === 1 && !(r.title || "").trim()) return "Name the job";
    if (st.n === 3 && rd.steps_total) return `${rd.approved || 0} of ${rd.steps_total} approved`;
    if (st.n === 4 && r.consent_confirmed) return "Two checks left";
    if (st.n === 5) return rd.can_activate ? "All set" : "Not yet";
    if (st.n === last) return r.active ? "In the demo" : (rd.can_activate ? "Put in the demo" : "Not yet");
    return "To do";
  }

  function renderRail() {
    const r = S.rec;
    const n = r ? S.step : 1;
    const states = STEPS.map((st) => {
      const done = r ? st.done(r) : false;
      const busy = !!(r && r.job && r.job.state === "running" && JOB_STEP[r.job.kind] === st.n);
      return { st, done, busy, sub: railSub(st, r, done) };
    });
    const key = JSON.stringify([r ? r.id : null, n, states.map((x) => [x.done, x.busy, x.sub])]);
    if (key === S.lastKeys.rail) return;
    S.lastKeys.rail = key;
    const rail = $("rail");
    rail.textContent = "";
    for (const { st, done, busy, sub } of states) {
      rail.append(h("button", {
        type: "button", class: [st.n === n ? "on" : "", done ? "done" : "", busy ? "busy" : ""].join(" ").trim(),
        disabled: !r && st.n !== 1, "data-step": String(st.n),
        "aria-current": st.n === n ? "step" : null, onclick: () => go(st.n),
      },
      h("span", { class: `dot mark ${done ? "done" : "needs"}`, title: done ? "Done" : "Not done yet" },
        done ? svg(ICON.check) : h("b", { text: String(st.n) })),
      h("span", { class: "st-text" }, h("span", { class: "st-name", text: st.name }), h("small", { text: sub }))));
    }
  }

  // ---------------------------------------------------------------- passport
  // The right column: everything about the selected recording at a glance,
  // above all what he agreed to and where the recording may go.
  const ANS = { yes: "Yes", no: "No", unasked: "Not asked" };
  function chip(v, yesText, noText) {
    const k = v === "yes" ? "yes" : v === "no" ? "no" : "unasked";
    return h("span", { class: `chip ${k}`, text: k === "yes" ? (yesText || "Yes") : k === "no" ? (noText || "No") : "Not asked" });
  }
  function fmtDay(d) {
    if (!d) return "";
    const t = new Date(`${d}T12:00:00`);
    return isNaN(t) ? d : t.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }
  function todayIso() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function howItWorks() {
    const items = [
      ["Video", "Upload his first-person video and name the job."],
      ["Hands", "Find his hands in every frame, on this laptop."],
      ["Steps", "Write the lesson, or let AI draft it if he said yes. A person approves every step."],
      ["Consent", "Record his four answers, from a signed form in his language."],
      ["Review", "Look over the video, steps, and his answers."],
      ["Ready", "Put it in the demo."],
    ];
    return [
      h("div", { class: "pp-kicker", text: "How it works" }),
      h("h3", { class: "pp-title", text: "From his hands to a lesson" }),
      h("ol", { class: "pp-how" }, items.map(([t, d], i) =>
        h("li", {}, h("b", { text: String(i + 1) }), h("div", {}, h("strong", { text: t }), h("span", { text: d }))))),
      h("div", { class: "pp-rules" },
        h("div", {}, svg(ICON.lock), h("span", { text: "The video stays on this laptop." })),
        h("div", {}, svg(ICON.spark), h("span", { text: "Pictures go to the AI model only if he said yes and you confirm." })),
        h("div", {}, svg(ICON.robot), h("span", { text: "Robots get it only after a person has learned from it." }))),
    ];
  }

  function renderPassport() {
    const box = $("passport");
    if (!box) return;
    const r = S.rec;
    const key = JSON.stringify(r
      ? [r.id, r.title, r.poster_url, r.clip_duration_s, r.upload && [r.upload.width, r.upload.height], r.trim, r.consent, r.worker, r.checks,
        r.consent_confirmed, r.ready, r.hands, r.has_3d, r.active, r.job && [r.job.kind, r.job.state, r.job.progress],
        (r.consent_log || []).slice(-1), (r.steps || []).map((s) => [!!(s.th || "").trim(), s.th_status, !!s.reviewed])]
      : ["new", !!S.list]);
    if (key === S.lastKeys.passport) return;
    S.lastKeys.passport = key;
    box.textContent = "";
    if (!S.list) return;
    if (!r) { box.append(...howItWorks()); return; }

    const rd = r.ready || {};
    const c = r.consent || {};
    const w = r.worker || {};
    const k = r.checks || {};

    // who and what
    const head = h("div", { class: "pp-head" },
      h("div", { class: "pp-kicker", text: "Recording passport" }),
      h("h3", { class: "pp-title", text: r.is_original ? "Demo recording" : (r.title || "Untitled") }));
    const facts = [];
    if (r.clip_duration_s) facts.push(`${fmtLen(r.clip_duration_s)} clip`);
    else if (r.upload) facts.push(`${fmtLen(r.upload.duration_s)} video, not cut yet`);
    if (r.upload && r.upload.width) facts.push(`${r.upload.width} x ${r.upload.height}`);
    if (r.trim && r.trim.stereo_left) facts.push("stereo, left view");
    if (r.is_original && r.title) facts.push(r.title);
    head.append(h("p", { class: "pp-facts", text: facts.join(", ") }));
    const thumb = h("div", { class: "pp-thumb" },
      r.poster_url ? h("img", { src: r.poster_url, alt: "" }) : null,
      r.active ? h("span", { class: "pp-live", text: "In the demo" }) : null);
    box.append(head, thumb);

    // readiness
    const need = [
      [!!rd.clip, "Clip"], [!!(rd.steps && rd.steps_total > 0 && rd.approved === rd.steps_total), "Steps"],
      [!!rd.hands, "Hands"], [!!rd.consent, "Consent"], [!!rd.owned, "Ours"], [!!rd.no_private, "Private"],
    ];
    const nOk = need.filter((x) => x[0]).length;
    const j = r.job;
    let next;
    if (j && j.state === "running") next = `${JOB_LABEL[j.kind] || "Working"}${j.progress != null ? ` ${pct(j.progress)}` : ""}`;
    else if (r.active) next = "In the demo now.";
    else if (rd.can_activate) next = "Ready to use in the demo.";
    else next = `Next: ${(rd.why_not && rd.why_not[0]) || statusLine(r)}`;
    box.append(h("section", { class: "pp-sec" },
      h("div", { class: "pp-row" }, h("h4", { text: "Ready for the demo" }), h("span", { class: "pp-num", text: `${nOk} of ${need.length}` })),
      h("div", { class: "pp-segs" }, need.map(([ok, t]) => h("div", { class: ok ? "ok" : "" }, h("i"), h("span", { text: t })))),
      h("p", { class: `pp-next${rd.can_activate || r.active ? " good" : ""}`, text: next })));

    // where it may go: the consent travels with the recording
    const routes = [
      ["people", ICON.person, "Teach people", "The lesson on screen 3"],
      ["ai", ICON.spark, "AI drafts the steps", "Pictures from the clip, once"],
      ["robots", ICON.robot, "Robot labs", "Only after a person has learned"],
      ["face", ICON.face, "His name and face", c.face === "yes" ? "Name and face" : "Hands only, no name"],
    ];
    const asked = [];
    if (w.collected_on) asked.push(fmtDay(w.collected_on));
    else asked.push("Date not recorded yet");
    const last = (r.consent_log || []).slice(-1)[0];
    box.append(h("section", { class: "pp-sec" },
      h("div", { class: "pp-row" }, h("h4", { text: "Where it may go" }),
        h("span", { class: `pp-tag ${r.consent_confirmed ? "good" : "wait"}`, text: r.consent_confirmed ? "Consent recorded" : "Consent missing" })),
      h("ul", { class: "pp-routes" }, routes.map(([q, icon, t, sub]) => {
        const v = c[q] || "unasked";
        return h("li", { class: q === "face" && v === "no" ? "hands" : v }, svg(icon), h("div", {}, h("strong", { text: t }), h("span", { text: sub })),
          q === "face" ? chip(v, "Yes", "Hands only") : chip(v));
      })),
      h("p", { class: "pp-small", text: asked.join(", ") + "." }),
      h("div", { class: "pp-checks" },
        h("span", { class: k.owned ? "ok" : "" }, k.owned ? svg(ICON.check) : h("i"), "We own it"),
        h("span", { class: k.no_private ? "ok" : "" }, k.no_private ? svg(ICON.check) : h("i"), "No faces, screens, logos")),
      last ? h("p", { class: "pp-log" }, h("time", { text: fmtWhen(last.at) }), last.change) : null));

    // what the data holds
    const steps = r.steps || [];
    const th = steps.filter((s) => (s.th || "").trim()).length;
    const thDraft = steps.filter((s) => (s.th || "").trim() && s.th_status !== "checked").length;
    const hd = r.hands;
    const rows = [
      ["Hands found", hd && hd.frames_total ? pct(hd.frames_with_hands / hd.frames_total) + " of frames" : "Not run yet"],
      ["Both hands", hd && hd.frames_total ? pct(hd.both / hd.frames_total) + " of frames" : "Not run yet"],
      ["3D joints", r.has_3d ? "Yes, from the stereo cameras" : "No, 2D only"],
      ["Steps", steps.length ? `${steps.length}, ${rd.approved || 0} approved by a person` : "None yet"],
      ["Thai text", steps.length ? `${th} of ${steps.length}${thDraft ? `, ${thDraft} still a draft` : ""}` : "None yet"],
      ["Written by", !steps.length ? "Not yet" : r.draft_source === "ai" ? "AI, then a person"
        : r.draft_source === "placeholder" ? "Placeholder text for rehearsal" : "A person"],
    ];
    box.append(h("section", { class: "pp-sec" },
      h("h4", { text: "What it holds" }),
      h("dl", { class: "pp-data" }, rows.map(([a, b]) => [h("dt", { text: a }), h("dd", { text: b })]))));
  }

  function renderNav() {
    const n = S.rec ? S.step : 1;
    $("btn-back").disabled = n <= 1;
    $("btn-next").disabled = !S.rec || n >= STEPS.length;
    $("btn-next").textContent = n >= STEPS.length || !S.rec ? "Next" : `Next: ${STEPS[n].name}`;
    if (!$("nav-note").dataset.msg) $("nav-note").textContent = S.rec ? `Step ${n} of ${STEPS.length}` : "";
  }
  function navNote(text) {
    const el = $("nav-note");
    el.dataset.msg = "1";
    el.textContent = text;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.dataset.msg = ""; renderNav(); }, 5000);
  }

  let current = null; // {shape, inst}
  function renderStep() {
    const card = $("step-card");
    if (!S.list) {
      if (!current) card.textContent = "Loading";
      return;
    }
    const rec = S.rec;
    const n = rec ? S.step : 1;
    const view = VIEWS[n];
    const shape = `${rec ? rec.id : "new"}|${n}|${view.shape ? view.shape(rec) : ""}`;
    if (!current || current.shape !== shape) {
      if (current && current.inst.leave) current.inst.leave();
      releaseMedia(card);
      card.textContent = "";
      current = { shape, inst: view(card, rec) || {} };
      const who = !rec ? "New recording" : rec.is_original ? "Demo recording" : (rec.title || "").trim();
      const eyebrow = [h("b", { text: `Step ${n} of ${STEPS.length}` })];
      if (who) eyebrow.push(h("span", { text: who }));
      card.prepend(h("div", { class: "eyebrow" }, ...eyebrow));
    }
    if (current.inst.update) current.inst.update(rec);
    renderNav();
  }

  function blurActive() {
    const a = document.activeElement;
    if (a && a !== document.body && a.blur) a.blur(); // fires "change", so typed text is saved
  }

  function updateHash() {
    const hash = S.selId === null ? "#new" : `#rec=${encodeURIComponent(S.selId)}&step=${S.step}`;
    if (location.hash !== hash) history.replaceState(null, "", hash);
  }

  function select(id, step) {
    if (id !== S.selId && S.stepsFlush) S.stepsFlush();
    blurActive();
    S.selId = id;
    S.rec = id === null ? null : find(id);
    S.step = id === null ? 1 : step || 1;
    updateHash();
    renderAll();
    window.scrollTo(0, 0);
  }

  function go(n) {
    if (!S.rec && n !== 1) return;
    blurActive();
    S.step = Math.max(1, Math.min(STEPS.length, n));
    updateHash();
    renderRail();
    renderStep();
    renderPassport();
    window.scrollTo(0, 0);
  }

  // ---------------------------------------------------------------- 1 video
  async function startUpload(file) {
    if (!file || S.uploading) return;
    const lim = S.list && S.list.limits;
    S.uploadErr = "";
    if (lim && file.size > lim.max_upload_bytes) {
      S.uploadErr = `This file is ${fmtBytes(file.size)}. The limit is ${fmtBytes(lim.max_upload_bytes)}.`;
      renderStep();
      return;
    }
    if (S.list && S.list.free_bytes && file.size > S.list.free_bytes) {
      S.uploadErr = "There is not enough free space on this laptop for this file.";
      renderStep();
      return;
    }
    S.uploading = { name: file.name, p: 0, loaded: 0, total: file.size };
    renderStep();
    try {
      const rec = await sendFile(`/api/rec/upload?name=${encodeURIComponent(file.name)}`, file,
        file.type || "application/octet-stream", (p, loaded, total) => {
          S.uploading = { name: file.name, p, loaded, total };
          if (S.selId === null) renderStep();
        });
      S.uploading = null;
      mergeRec(rec);
      const draft = (S.draftTitle || "").trim().slice(0, 120);
      if (draft) {
        try {
          mergeRec(await api("PUT", `/api/rec/${encodeURIComponent(rec.id)}`, { title: draft }));
          S.draftTitle = "";
        } catch (e) { /* the video is in; the title can be set again on this step */ }
      }
      if (S.trainerId) {
        const named = S.rec && S.rec.id === rec.id ? S.rec : rec;
        const fromFile = (named.upload && named.upload.name || "").replace(/\.[^.]+$/, "").trim();
        const title = ((named.title || "").trim() || fromFile || "New session").slice(0, 80);
        api("POST", "/api/sessions", { title, trainer_id: S.trainerId, recording_id: rec.id }).catch(() => {});
      }
      if (S.selId === null) select(rec.id, 1);
      else navNote("The new video is uploaded. Find it in the list.");
    } catch (e) {
      S.uploading = null;
      S.uploadErr = e.message;
      renderStep();
    }
  }

  function titleEditor(rec) {
    const live = !!(rec && rec.id);
    const input = h("input", { type: "text", maxlength: "120", value: live ? (rec.title || "") : (S.draftTitle || ""), id: "title",
      placeholder: "What is done during the record", "aria-label": "What is done during the record" });
    const saved = h("span", { class: "saved" });
    const err = h("p", { class: "err", id: "title-err" });
    const block = h("div", { class: "section" },
      h("h3", { text: "Title" }),
      h("label", { class: "field", style: "max-width: 760px" }, input),
      saved, err);
    if (live) textSaver(input, "title", (v) => ({ title: v.trim() }), saved, err);
    else input.addEventListener("input", () => { S.draftTitle = input.value; });
    return { block, update(r) { if (live) setIfIdle(input, "title", (r && r.title) || ""); } };
  }

  function viewUpload(card) {
    const title = titleEditor(null);
    card.append(h("h2", { text: "Add a work video" }),
      h("p", { class: "lede", text: "Name the job, then upload a first-person video of a skilled worker doing it." }),
      title.block);
    const limits = h("div", { class: "drop-limits" });
    const drop = h("div", { class: "drop", tabindex: "0", role: "button", "aria-label": "Choose a work video", id: "drop-video" },
      h("div", { class: "drop-icon" }, svg(ICON.upload)),
      h("div", { class: "drop-title", text: "Drop a work video here, or choose a file" }),
      h("div", { class: "drop-note", text: "Stays on this laptop. Nothing is sent anywhere." }),
      limits);
    const prog = progress();
    const err = h("p", { class: "err", id: "upload-err" });
    card.append(drop, prog.wrap, err);
    wireDrop(drop, startUpload, $("file-video"));
    return {
      update() {
        const lim = S.list.limits || {};
        limits.textContent = `MP4, MOV, MKV or WebM, up to ${fmtBytes(lim.max_upload_bytes)}.`
          + (S.list.free_bytes ? ` ${fmtBytes(S.list.free_bytes)} free on this laptop.` : "");
        const u = S.uploading;
        if (u) {
          prog.set(u.p >= 1 ? null : u.p, u.p >= 1 ? `Checking ${u.name}`
            : `Uploading ${u.name}: ${pct(u.p)}, ${fmtBytes(u.loaded)} of ${fmtBytes(u.total)}`);
        } else {
          prog.hide();
        }
        drop.classList.toggle("disabled", !!u);
        err.textContent = S.uploadErr || "";
      },
    };
  }

  const clipAsked = new Set();
  const handsAsked = new Set();
  function clipFits(rec) {
    const dur = rec && rec.upload && Number(rec.upload.duration_s);
    const lim = (S.list && S.list.limits) || {};
    const min = lim.clip_min_s == null ? 5 : lim.clip_min_s;
    const max = lim.clip_max_s == null ? 120 : lim.clip_max_s;
    return isFinite(dur) && dur >= min - 0.05 && dur <= max + 0.05;
  }
  // The whole upload is the recording. Later steps read clip.mp4, so a new video
  // is prepared in full, with no trim and no stereo crop.
  function keepWholeVideo(rec) {
    if (!rec || rec.is_original || rec.clip_url || !rec.source_url || !clipFits(rec)) return;
    if (rec.job && rec.job.state === "running") return;
    if (clipAsked.has(rec.id)) return;
    clipAsked.add(rec.id);
    api("POST", `/api/rec/${encodeURIComponent(rec.id)}/clip`, {
      start: 0, end: rec.upload.duration_s, stereo_left: false,
    }).then(mergeRec).catch(() => { clipAsked.delete(rec.id); });
  }

  function viewVideo(card, rec) {
    if (!rec) return viewUpload(card);
    const title = titleEditor(rec);
    card.append(h("h2", { text: "Video" }),
      h("p", { class: "lede", text: "Check the title and the full clip before you continue." }),
      title.block);
    const url = rec.source_url || rec.clip_url;
    if (url) card.append(player(url, { speed: false, fullscreen: false }).wrap);
    else card.append(h("p", { class: "meta", text: "Preparing the video." }));
    keepWholeVideo(rec);
    return { update(r) { title.update(r); } };
  }
  viewVideo.shape = (rec) => (rec ? `${!!rec.upload}|${rec.source_url}|${rec.clip_url}|${rec.is_original}` : "new");

  // ---------------------------------------------------------------- 4 consent
  const QUESTIONS = [
    ["people", "Use his video to teach people"],
    ["ai", "Send pictures from it to an AI service to draft the steps"],
    ["robots", "Let robot labs learn from it, only after a person has learned"],
    ["face", "Show his name and face"],
  ];
  function viewConsent(card, rec) {
    card.append(h("h2", { text: "Consent" }),
      h("p", { class: "lede", text: "Record what the trainer agreed to before the recording is shared." }));
    const saved = h("span", { class: "saved" });
    const err = h("p", { class: "err", id: "consent-err" });
    const on = h("input", { type: "date", id: "c-on" });
    card.append(h("label", { class: "field" }, h("span", { class: "label", text: "Date" }), on));

    const tris = {};
    const qs = h("div", { class: "questions" });
    for (const [key, text] of QUESTIONS) {
      const tri = h("div", { class: "tri", role: "group", "aria-label": text, "data-q": key },
        [["yes", "Yes"], ["no", "No"], ["unasked", "Not asked"]].map(([v, label]) =>
          h("button", { type: "button", "data-v": v, onclick: () => setAnswer(key, v) }, label)));
      tris[key] = tri;
      qs.append(h("div", { class: "q" }, h("div", { class: "q-text", text }), tri));
    }
    card.append(h("h3", { class: "section-head", text: "What the trainner agreed to" }), qs);

    const owned = h("input", { type: "checkbox", id: "c-owned" });
    const priv = h("input", { type: "checkbox", id: "c-private" });
    card.append(
      h("label", { class: "check" }, owned, h("span", { text: "We own this recording. It was not filmed on a client's rig or delivered to a client." })),
      h("label", { class: "check" }, priv, h("span", { text: "I checked: no faces, screens, logos or documents in view" })));
    const status = h("p", { class: "status-line", id: "c-status" });
    card.append(status, saved, err);

    function paintTri(key, v) {
      tris[key].querySelectorAll("button").forEach((b) => {
        b.classList.toggle("on", b.dataset.v === v);
        b.setAttribute("aria-pressed", String(b.dataset.v === v));
      });
    }
    function setAnswer(key, v) {
      paintTri(key, v);
      const patch = { consent: { [key]: v } };
      if (key === "face") {
        patch.worker = { display: "hands_only", name: "" };
      }
      save(patch, `consent.${key}`, saved, err);
    }
    on.addEventListener("change", () => save({ worker: { collected_on: on.value } }, "worker.collected_on", saved, err));
    owned.addEventListener("change", () => save({ checks: { owned: owned.checked } }, "checks.owned", saved, err));
    priv.addEventListener("change", () => save({ checks: { no_private: priv.checked } }, "checks.no_private", saved, err));

    let datePrimed = false;
    return {
      update(r) {
        const w = r.worker || {};
        const c = r.consent || {};
        const k = r.checks || {};
        if (!(w.collected_on || "").trim() && r && r.id && !S.pending.has("worker.collected_on")) {
          const t = todayIso();
          on.value = t;
          if (!datePrimed) {
            datePrimed = true;
            save({ worker: { collected_on: t } }, "worker.collected_on", saved, err);
          }
        } else {
          setIfIdle(on, "worker.collected_on", w.collected_on || "");
        }
        for (const [key] of QUESTIONS) if (!S.pending.has(`consent.${key}`)) paintTri(key, c[key] || "unasked");
        if (!S.pending.has("checks.owned")) owned.checked = !!k.owned;
        if (!S.pending.has("checks.no_private")) priv.checked = !!k.no_private;
        const missing = (r.consent_missing || []).join(", ");
        status.textContent = r.consent_confirmed ? "Consent complete." : `Still missing: ${missing || "some answers"}.`;
        status.className = `status-line ${r.consent_confirmed ? "good" : "wait"}`;
      },
    };
  }

  function startHands(r, err) {
    if (!r || !r.clip_url) return;
    if (r.ready && r.ready.hands) return;
    const j = r.job;
    if (j && j.state === "running" && j.kind === "hands") return;
    if (j && j.kind === "hands" && j.state === "failed") handsAsked.delete(r.id);
    if (handsAsked.has(r.id)) return;
    handsAsked.add(r.id);
    api("POST", `/api/rec/${encodeURIComponent(r.id)}/hands`, {})
      .then(mergeRec)
      .catch((e) => { handsAsked.delete(r.id); if (err) err.textContent = e.message; });
  }

  // ---------------------------------------------------------------- 2 hands
  function viewHands(card, rec) {
    card.append(h("h2", { text: "Hands detection" }),
      h("p", { class: "lede", text: "We find the trainer’s hands on this laptop so the demo can follow them." }));
    const prog = progress();
    const err = h("p", { class: "err", id: "hands-err" });
    const result = h("p", { class: "result", id: "hands-result" });
    card.append(prog.wrap, err, result);
    let pl = null;
    const covCanvas = h("canvas", { class: "cover-c", id: "hands-coverage" });
    const covWrap = h("div", { class: "cover" }, covCanvas,
      h("div", { class: "legend" },
        h("span", {}, h("i", { class: "leg-teal" }), "Hands found"),
        h("span", {}, h("i", { class: "leg-gold" }), "Some frames"),
        h("span", {}, h("i", { class: "leg-muted" }), "Not found"),
        h("span", { class: "cover-note", text: "One bar per second of the clip." })));
    if (rec.clip_url) {
      pl = player(rec.clip_url, { speed: false, fullscreen: false, overlay: true });
      card.append(h("div", { class: "section" }, pl.wrap, covWrap));
    }
    startHands(rec, err);
    let data = null;
    let dataKey = "";
    let handsIdx = null;
    let previewKey = "";
    let raf = 0;
    async function loadHands(r) {
      const key = `${r.id}|${r.hands ? `${r.hands.frames_with_hands}:${r.hands.frames_total}` : "none"}|${r.job && r.job.kind === "hands" ? r.job.finished : ""}`;
      if (key === dataKey) return;
      dataKey = key;
      if (!r.hands) { data = null; return; }
      try {
        const d = await api("GET", `/api/rec/${encodeURIComponent(r.id)}/hands`);
        data = { fps: d.fps || 30, per_second: Array.isArray(d.per_second) ? d.per_second : [] };
      } catch (e) {
        data = null;
      }
    }
    async function loadPreview(r) {
      const key = `${r.id}|${r.hands ? `${r.hands.frames_with_hands}:${r.hands.frames_total}` : "none"}`;
      if (key === previewKey) return;
      previewKey = key;
      if (!(r.ready && r.ready.hands)) { handsIdx = null; return; }
      try {
        handsIdx = await loadHandsPreview(r);
      } catch (e) {
        handsIdx = null;
        if (err) err.textContent = e.message;
      }
    }
    function startTrack2d(r) {
      if (!r || !(r.ready && r.ready.hands) || r.track2d_url || track2dAsked.has(r.id)) return;
      const j = r.job;
      if (j && j.state === "running" && (j.kind === "track2d" || j.kind === "hands")) return;
      track2dAsked.add(r.id);
      api("POST", `/api/rec/${encodeURIComponent(r.id)}/track2d`, {})
        .then(mergeRec)
        .catch(() => track2dAsked.delete(r.id));
    }
    function loop() {
      raf = requestAnimationFrame(loop);
      drawCoverage(covCanvas, data, pl && pl.video);
      if (pl && pl.canvas) drawHandsOverlay(pl.canvas, pl.video, handsIdx);
    }
    raf = requestAnimationFrame(loop);
    return {
      update(r) {
        startHands(r, err);
        showJob(prog, err, r, ["hands", "track2d"]);
        if (r.ready && r.ready.hands) {
          result.textContent = "Hands found";
        } else if (r.job && (r.job.kind === "hands" || r.job.kind === "track2d") && r.job.state === "running") {
          result.textContent = "Finding trainer hands on this laptop.";
        } else if (!r.clip_url) {
          result.textContent = "The video is not ready yet.";
        } else {
          result.textContent = "";
        }
        loadPreview(r);
        startTrack2d(r);
        loadHands(r);
      },
      leave() {
        cancelAnimationFrame(raf);
        if (!(rec.ready && rec.ready.hands)) handsAsked.delete(rec.id);
      },
    };
  }
  viewHands.shape = (rec) => (rec ? `${rec.clip_url}|${rec.track2d_url || ""}|${!!(rec.ready && rec.ready.hands)}` : "");

  // ---------------------------------------------------------------- 3 steps
  function draftRunning(r) {
    const j = r && r.job;
    return !!(j && j.kind === "draft" && j.state === "running");
  }

  function applyStepsFromRec(r) {
    S.stepsFor = r.id;
    S.stepsBase = JSON.stringify(r.steps || []);
    S.stepsDraft = clone(r.steps || []);
    S.stepsDirty = false;
  }

  function viewSteps(card, rec) {
    card.append(h("h2", { text: "Steps" }),
      h("p", { class: "lede", text: "Draft steps with AI, then review and approve each one for learners." }));

    const draftResult = h("p", { class: "result", id: "draft-result" });
    const dprog = progress();
    const derr = h("p", { class: "err", id: "draft-err" });
    const dmsg = h("p", { class: "ok-msg", id: "draft-msg" });
    const dbtn = h("button", { class: "btn ghost small", type: "button", disabled: true, id: "btn-draft" }, "Draft again");
    card.append(h("div", { class: "section" },
      draftResult, dprog.wrap, derr, h("div", { class: "row" }, dbtn)));
    function syncDraftResult(r) {
      const d = r.draft || {};
      const local = d.mode !== "cloud";
      const n = (r.steps || []).filter((s) => (s.en || "").trim()).length;
      if (draftRunning(r)) {
        draftResult.textContent = "Drafting steps with AI on this laptop.";
      } else if (n > 0) {
        draftResult.textContent = `${n} step${n === 1 ? "" : "s"} drafted by AI — review and approve each one below.`;
      } else if (stepsNeedDraft(r) && d.allowed) {
        draftResult.textContent = local ? "Starting AI step draft…" : "Press Draft steps with AI when consent allows.";
      } else if (d.why_not) {
        draftResult.textContent = d.why_not;
      } else {
        draftResult.textContent = "";
      }
    }
    function refreshDraft(r) {
      const d = r.draft || {};
      const running = draftRunning(r);
      const local = d.mode !== "cloud";
      syncDraftResult(r);
      dbtn.hidden = local && (stepsNeedDraft(r) || running);
      dbtn.disabled = !d.allowed || running;
      if (!local) dbtn.textContent = "Draft steps with AI";
    }
    dbtn.addEventListener("click", async () => {
      derr.textContent = "";
      dmsg.textContent = "";
      draftAsked.delete(rec.id);
      dbtn.disabled = true;
      try {
        const body = (S.rec && S.rec.draft && S.rec.draft.mode === "cloud") ? { confirm: true } : {};
        mergeRec(await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/draft`, body));
      } catch (e) {
        derr.textContent = e.message;
      } finally {
        refreshDraft(S.rec);
      }
    });
    startLocalDraft(rec, derr);

    // b) write or edit the steps
    const countLine = h("span", { class: "count-line" });
    const ebox = h("div", { class: "box" }, h("h3", {}, "Step editor", countLine));
    let pl = null;
    const tl = h("div", { class: "timeline" });
    if (rec.clip_url) { pl = player(rec.clip_url, { speed: false, fullscreen: false, overlay: true }); ebox.append(pl.wrap, tl); }
    const rows = h("div", { class: "srows", id: "srows" });
    const addBtn = h("button", { class: "btn ghost", type: "button", id: "btn-add-step" }, "Add step");
    const ssaved = h("span", { class: "saved" });
    const serr = h("p", { class: "err", id: "steps-err" });
    ebox.append(rows, h("div", { class: "editor-foot" }, addBtn, ssaved), serr);
    card.append(h("div", { class: "section" }, ebox));
    if (!rec.clip_url) { addBtn.disabled = true; }
    const dur = rec.clip_duration_s || 0;

    if (S.stepsFor !== rec.id || !S.stepsDirty) {
      S.stepsFor = rec.id;
      S.stepsBase = JSON.stringify(rec.steps || []);
      S.stepsDraft = clone(rec.steps || []);
      S.stepsDirty = false;
    }
    let playUntil = null;
    let head = null;
    let saveTimer = 0;
    let saving = false;
    let stepsHandsIdx = null;
    const paintHands = () => {
      if (pl && pl.canvas) drawHandsOverlay(pl.canvas, pl.video, stepsHandsIdx);
    };

    async function saveStepsNow() {
      if (saving) return;
      const body = JSON.stringify(S.stepsDraft);
      if (body === S.stepsBase) {
        S.stepsDirty = false;
        return;
      }
      for (const [i, s] of S.stepsDraft.entries()) {
        if (!(s.en || "").trim()) { serr.textContent = `Step ${i + 1}: write the instruction in English.`; return; }
        if (!(s.start < s.end)) { serr.textContent = `Step ${i + 1}: the start must be before the end.`; return; }
      }
      saving = true;
      serr.textContent = "";
      try {
        const r = await api("PUT", `/api/rec/${encodeURIComponent(rec.id)}/steps`, { steps: S.stepsDraft });
        S.stepsBase = JSON.stringify(r.steps || []);
        S.stepsDirty = JSON.stringify(S.stepsDraft) !== S.stepsBase;
        S.stepsFor = rec.id;
        mergeRec(r);
        flash(ssaved, "Saved");
      } catch (e) {
        serr.textContent = e.message;
        S.stepsDirty = true;
      } finally {
        saving = false;
      }
    }
    function scheduleSave() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => saveStepsNow(), 400);
    }
    function markDirty() {
      S.stepsDirty = JSON.stringify(S.stepsDraft) !== S.stepsBase;
      const n = S.stepsDraft.length;
      const ok = S.stepsDraft.filter((s) => s.reviewed).length;
      countLine.textContent = n ? `${n} step${n === 1 ? "" : "s"}, ${ok} approved` : "";
      renderTimeline();
      if (S.stepsDirty) scheduleSave();
    }
    function renderTimeline() {
      if (!pl) return;
      tl.textContent = "";
      const D = dur || pl.video.duration || 0;
      if (!D) return;
      S.stepsDraft.forEach((s, i) => {
        tl.append(h("div", {
          class: `seg-step${s.reviewed ? " ok" : ""}`, "data-i": String(i), title: `Step ${i + 1}`,
          style: `left: ${(100 * s.start) / D}%; width: ${(100 * Math.max(0, s.end - s.start)) / D}%`,
          onclick: () => { pl.video.currentTime = s.start; },
        }, String(i + 1)));
      });
      head = h("div", { class: "head" });
      tl.append(head);
      moveHead();
    }
    function moveHead() {
      if (!pl || !head) return;
      const D = dur || pl.video.duration || 0;
      const t = pl.video.currentTime;
      if (D) head.style.left = `${(100 * t) / D}%`;
      const i = S.stepsDraft.findIndex((s) => t >= s.start && t < s.end);
      tl.querySelectorAll(".seg-step").forEach((el) => el.classList.toggle("now", Number(el.dataset.i) === i));
      rows.querySelectorAll(".srow").forEach((el) => el.classList.toggle("now", Number(el.dataset.i) === i));
    }
    if (pl) {
      pl.video.addEventListener("timeupdate", () => {
        if (playUntil != null && pl.video.currentTime >= playUntil) { pl.video.pause(); playUntil = null; }
        moveHead();
        paintHands();
      });
      pl.video.addEventListener("seeked", paintHands);
      pl.video.addEventListener("loadedmetadata", renderTimeline);
      pl.video.addEventListener("loadeddata", paintHands);
    }
    function sortIfNeeded() {
      const before = S.stepsDraft.map((s) => s.id).join(",");
      S.stepsDraft.sort((a, b) => a.start - b.start);
      return S.stepsDraft.map((s) => s.id).join(",") !== before;
    }
    function stepRow(s, i) {
      const st = h("input", { class: "time", type: "text", value: fmt(s.start), "aria-label": `Step ${i + 1} start` });
      const et = h("input", { class: "time", type: "text", value: fmt(s.end), "aria-label": `Step ${i + 1} end` });
      const en = h("input", { type: "text", value: s.en || "", maxlength: "140", class: "s-en", placeholder: "Start with a verb, for example: Push the contact in until it clicks" });
      const th = h("input", { type: "text", value: s.th || "", lang: "th", maxlength: "200", class: "s-th" });
      const ck = h("input", { type: "text", value: s.check || "", maxlength: "160", class: "s-check", placeholder: "What a trainer can see when it is done right" });
      const rv = h("input", { type: "checkbox", checked: !!s.reviewed, class: "s-ok" });
      const tag = h("span", { class: `tag${s.th_status === "checked" ? " checked" : ""}`, text: s.th_status === "checked" ? "Checked" : "Draft" });
      const del = h("button", { class: "btn small ghost", type: "button", title: "Delete this step" }, "Delete");
      const setTime = (key, input, v) => {
        if (!isFinite(v)) { input.classList.add("bad"); return; }
        input.classList.remove("bad");
        s[key] = round1(Math.max(0, dur ? Math.min(v, dur) : v));
        input.value = fmt(s[key]);
        if (sortIfNeeded()) renderRows(); else markDirty();
      };
      st.addEventListener("change", () => setTime("start", st, parseTime(st.value)));
      et.addEventListener("change", () => setTime("end", et, parseTime(et.value)));
      en.addEventListener("input", () => { s.en = en.value; markDirty(); });
      th.addEventListener("input", () => {
        s.th = th.value;
        s.th_status = "draft"; // changed Thai needs a native speaker's check again
        tag.textContent = "Draft";
        tag.classList.remove("checked");
        markDirty();
      });
      ck.addEventListener("input", () => { s.check = ck.value; markDirty(); });
      rv.addEventListener("change", () => { s.reviewed = rv.checked; markDirty(); });
      del.addEventListener("click", () => { S.stepsDraft.splice(S.stepsDraft.indexOf(s), 1); renderRows(); });
      const fromVideo = (key, input) => h("button", {
        class: "btn small ghost", type: "button", disabled: !pl,
        onclick: () => setTime(key, input, pl ? pl.video.currentTime : NaN),
      }, "Set from video");
      return h("div", { class: "srow", "data-i": String(i) },
        h("div", { class: "srow-head" },
          h("b", { text: `Step ${i + 1}` }), st, fromVideo("start", st), h("span", { class: "to", text: "to" }), et, fromVideo("end", et),
          h("span", { class: "spacer" }),
          h("button", {
            class: "btn small ghost", type: "button", disabled: !pl,
            onclick: () => { pl.video.currentTime = s.start; playUntil = s.end; pl.video.play().catch(() => {}); },
          }, svg(ICON.play), "Play"),
          del),
        h("div", { class: "grid3" },
          h("label", { class: "field" }, h("span", { class: "label", text: "Instruction in English" }), en),
          h("label", { class: "field" }, h("span", { class: "label" }, "Instruction in Thai", tag), th),
          h("label", { class: "field wide" }, h("span", { class: "label", text: "What the trainer checks" }), ck)),
        h("label", { class: "check" }, rv, h("span", { text: "Approved by a person" })));
    }
    function renderRows(r) {
      rows.textContent = "";
      const recNow = r || S.rec;
      if (recNow && draftRunning(recNow) && stepsNeedDraft(recNow)) {
        rows.append(h("p", { class: "why", id: "draft-wait", text: "AI is reading the video and writing the steps…" }));
        countLine.textContent = "";
        ebox.classList.add("busy");
        return;
      }
      ebox.classList.remove("busy");
      if (!S.stepsDraft.length) {
        rows.append(h("p", { class: "why", text: "No steps yet. AI draft will fill them in, or add steps one by one." }));
      }
      S.stepsDraft.forEach((s, i) => rows.append(stepRow(s, i)));
      markDirty();
    }
    addBtn.addEventListener("click", () => {
      serr.textContent = "";
      const steps = S.stepsDraft;
      const last = steps.reduce((m, x) => (!m || x.end > m.end ? x : m), null);
      const now = pl ? round1(pl.video.currentTime) : 0;
      let start = last ? last.end : 0;
      // no room after the last step: start where the video is, and let the person fix the times
      if (dur && start >= dur - 0.5) start = round1(Math.max(0, Math.min(now, dur - 1)));
      let end = now > start + 0.5 ? now : round1(Math.min(start + 5, dur || start + 5));
      if (dur) end = Math.min(end, dur);
      const id = steps.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1;
      steps.push({ id, start, end, en: "", th: "", my: "", check: "", check_th: "", th_status: "draft", my_status: "draft", reviewed: false });
      sortIfNeeded();
      renderRows();
      const row = rows.querySelector(`.srow[data-i="${S.stepsDraft.findIndex((x) => x.id === id)}"] .s-en`);
      if (row) row.focus();
    });
    renderRows();
    S.stepsFlush = () => { clearTimeout(saveTimer); saveStepsNow(); };

    let lastDraftJob = rec.job && rec.job.kind === "draft" ? rec.job.finished : null;
    return {
      update(r) {
        refreshDraft(r);
        startLocalDraft(r, derr);
        showJob(dprog, derr, r, ["draft"]);
        if (r.ready && r.ready.hands) {
          loadHandsPreview(r).then((idx) => { stepsHandsIdx = idx; paintHands(); }).catch(() => {});
        } else {
          stepsHandsIdx = null;
          paintHands();
        }
        const j = r.job;
        if (j && j.kind === "draft" && j.state === "failed") {
          draftAsked.delete(r.id);
          syncDraftResult(r);
        }
        if (draftRunning(r)) renderRows(r);
        if (j && j.kind === "draft" && j.state === "done" && j.finished !== lastDraftJob) {
          lastDraftJob = j.finished;
          dmsg.textContent = "AI draft finished. Check every step before you approve it.";
          draftAsked.add(r.id);
          applyStepsFromRec(r);
          syncDraftResult(r);
          renderRows(r);
        }
        const base = JSON.stringify(r.steps || []);
        const serverSteps = (r.steps || []).filter((s) => (s.en || "").trim()).length;
        const localSteps = S.stepsDraft.filter((s) => (s.en || "").trim()).length;
        if (serverSteps > localSteps && !S.stepsDirty) {
          applyStepsFromRec(r);
          syncDraftResult(r);
          renderRows(r);
        } else if (!S.stepsDirty && (S.stepsFor !== r.id || base !== S.stepsBase)) {
          applyStepsFromRec(r);
          renderRows(r);
        } else if (S.stepsDirty && base !== S.stepsBase) {
          S.stepsBase = base;
          markDirty();
        } else if (!draftRunning(r)) {
          renderRows(r);
        }
        const busy = draftRunning(r);
        addBtn.disabled = !r.clip_url || busy;
        refreshDraft(r);
      },
      leave() {
        clearTimeout(saveTimer);
        saveStepsNow();
        S.stepsFlush = null;
        if (S.rec && stepsNeedDraft(S.rec)) draftAsked.delete(S.rec.id);
      },
    };
  }
  viewSteps.shape = (rec) => (rec ? `${rec.clip_url}|${rec.track2d_url || ""}|${!!(rec.ready && rec.ready.hands)}|${(rec.steps || []).length}|${rec.draft_source || ""}` : "");

  // ---------------------------------------------------------------- 5 review
  const TRANS_LANGS = [
    { code: "th", native: "ไทย", name: "Thai" },
    { code: "my", native: "မြန်မာ", name: "Burmese" },
    { code: "km", native: "ខ្មែរ", name: "Khmer" },
    { code: "lo", native: "ລາວ", name: "Lao" },
    { code: "vi", native: "Tiếng Việt", name: "Vietnamese" },
    { code: "zh", native: "中文", name: "Chinese" },
  ];
  function langAttr(code) {
    return code === "zh" ? "zh-Hans" : code;
  }
  function draftBadge(src) {
    if (src === "placeholder") return { text: "Drafted without the clip. Check each step against the video", class: "badge placeholder" };
    if (src === "ai") return { text: "Drafted by AI", class: "badge" };
    if (src === "local") return { text: "Drafted on this laptop", class: "badge" };
    return { text: "Draft", class: "badge" };
  }
  function lessonReviewCard(step, opts) {
    const onApprove = opts && opts.onApprove;
    const card = h("div", {
      class: `rv${step.reviewed ? " approved" : ""}`,
      "data-id": String(step.id),
      "data-start": String(step.start),
      "data-end": String(step.end),
    });
    const main = h("div", { class: "rv-main" });
    main.append(h("div", { class: "rv-num", text: String(step.id) }));
    const text = h("div", { class: "rv-text" });
    text.append(h("div", { class: "rv-en", text: step.en || "" }));
    const tr = h("div", { class: "rv-tr" });
    const th = (step.th || "").trim();
    tr.append(h("span", { class: th ? "" : "missing", lang: "th", text: th || "Thai not written yet" }));
    const pills = h("span", { class: "rv-langs" });
    for (const l of TRANS_LANGS) {
      const written = !!(step[l.code] || "").trim();
      const state = !written ? "missing" : step[`${l.code}_status`] === "checked" ? "checked" : "draft";
      pills.append(h("i", { class: `lp ${state}`, lang: langAttr(l.code), title: l.name }, l.native));
    }
    tr.append(pills);
    text.append(tr);
    main.append(text);
    main.append(h("span", { class: "rv-time", text: `${fmtLen(step.start)} to ${fmtLen(step.end)}` }));
    const approve = h("button", {
      class: "rv-approve", type: "button",
      disabled: !onApprove,
      tabIndex: onApprove ? 0 : -1,
    });
    approve.append(svg(ICON.check), h("span", { text: step.reviewed ? "Approved" : "Approve" }));
    if (onApprove) {
      approve.addEventListener("click", (e) => {
        e.stopPropagation();
        onApprove(step, card, approve);
      });
    }
    main.append(h("div", { class: "rv-actions" }, approve));
    card.append(main);
    return card;
  }

  function consentSummary(card, rec) {
    const c = rec.consent || {};
    const ans = (v) => (v === "yes" ? "Yes" : v === "no" ? "No" : "Not asked");
    const dl = h("dl", { class: "summary" });
    const add = (k, v, no) => dl.append(h("dt", { text: k }), h("dd", { class: no ? "no" : "", text: v }));
    add("Teach people", ans(c.people), c.people === "no");
    add("AI drafting", ans(c.ai), c.ai === "no");
    add("Robots, after a person", ans(c.robots), c.robots === "no");
    add("Name and face", c.face === "yes" ? "Yes" : c.face === "no" ? "No, hands only" : "Not asked, hands only", false);
    card.append(h("h3", { text: "What he agreed to" }), dl);
  }

  function viewReview(card, rec) {
    const rd = rec.ready || {};
    const steps = rec.steps || [];
    const dur = rec.clip_duration_s || 0;
    card.append(h("h2", { text: "Review" }),
      h("p", { class: "lede", text: "Same view as screen 2 in the demo. Click a step to play it." }));

    const badge = draftBadge(rec.draft_source);
    const reviewCount = h("div", { class: "as-count", id: "ob-review-count" });
    const reviewMeter = h("i", { id: "ob-review-meter" });
    const list = h("div", { class: "review-list", id: "review-list" });
    const tlSegs = h("div", { class: "tl-segs", id: "ob-tl-segs" });
    const tlHead = h("div", { class: "tl-head", id: "ob-tl-head" });
    const tlEnd = h("span", { id: "ob-tl-end", text: fmtLen(dur) });
    const video = h("video", { id: "ob-review-video", src: rec.clip_url || "", muted: true, playsinline: true, preload: "metadata" });
    const playBtn = h("button", { class: "play-btn", type: "button", id: "ob-review-play", "aria-label": "Play or pause" });
    playBtn.innerHTML = '<svg viewBox="0 0 24 24" class="i-play"><path d="M8 5v14l11-7z"/></svg>'
      + '<svg viewBox="0 0 24 24" class="i-pause"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';

    const shell = h("div", { class: "ob-s2" },
      h("div", { class: "s2-left" },
        h("div", { class: "s2-video" }, video, playBtn),
        h("div", { class: "timeline", id: "ob-tl" }, tlSegs, tlHead),
        h("div", { class: "tl-scale" }, h("span", { text: "0:00" }), tlEnd),
        h("div", { class: "approve-summary" },
          reviewCount,
          h("div", { class: "meter" }, reviewMeter),
          h("p", { class: "as-note", text: "Steps not yet approved show a Draft tag in the lesson." }))),
      h("div", { class: "s2-right" },
        h("div", { class: "s2-head" },
          h("span", { class: badge.class, text: badge.text }),
          h("span", { class: "s2-hint", text: "Click a step to play it, then Approve when it is right." })),
        list));
    const reviewErr = h("p", { class: "err", id: "review-err" });
    shell.querySelector(".s2-right").prepend(reviewErr);
    card.append(shell);

    const readyItems = [
      [rd.clip, "Video"],
      [rd.hands, "Hands found"],
      [rd.steps, rd.steps_total ? `Steps written: ${rd.steps_total}` : "Steps written"],
      [rd.steps_total > 0 && rd.approved === rd.steps_total, `Steps approved by a person: ${rd.approved || 0} of ${rd.steps_total || 0}`],
      [rd.consent, "Consent recorded"],
      [rd.owned, "We own this recording"],
      [rd.no_private, "No faces, screens, logos or documents in view"],
    ];
    card.append(h("ul", { class: "checklist review-ready", id: "review-ready" }, readyItems.map(([ok, text]) =>
      h("li", { class: ok ? "" : "no" }, h("span", { class: `mark ${ok ? "done" : "needs"}` }, ok ? svg(ICON.check) : null), text))));
    consentSummary(card, rec);
    if (!rd.can_activate && (rd.why_not || []).length) {
      card.append(h("ul", { class: "why-list" }, rd.why_not.map((w) => h("li", { text: w }))));
    } else if (rd.can_activate && !rec.active) {
      card.append(h("p", { class: "ok-msg", text: "Everything needed is in place. Go to Ready to use it in the demo." }));
    }

    let selected = null;
    let playUntil = null;
    let approveBusy = false;

    async function toggleStepApprove(step) {
      if (approveBusy || !S.rec || !S.rec.id) return;
      const stepsCopy = clone(S.rec.steps || []);
      const s = stepsCopy.find((x) => Number(x.id) === Number(step.id));
      if (!s) return;
      s.reviewed = !s.reviewed;
      approveBusy = true;
      reviewErr.textContent = "";
      try {
        mergeRec(await api("PUT", `/api/rec/${encodeURIComponent(S.rec.id)}/steps`, { steps: stepsCopy }));
      } catch (e) {
        reviewErr.textContent = e.message;
      } finally {
        approveBusy = false;
      }
    }

    function paintMeter() {
      const rows = list.querySelectorAll(".rv");
      const ok = list.querySelectorAll(".rv.approved").length;
      reviewCount.textContent = "";
      if (rows.length) {
        reviewCount.append(h("span", { text: `${ok} of ${rows.length}` }), document.createTextNode(" steps approved by a person"));
      } else {
        reviewCount.textContent = "No steps yet";
      }
      reviewMeter.style.width = rows.length ? `${(100 * ok) / rows.length}%` : "0";
      tlSegs.querySelectorAll(".tl-seg").forEach((seg) => {
        const row = list.querySelector(`.rv[data-id="${seg.dataset.id}"]`);
        seg.classList.toggle("approved", !!(row && row.classList.contains("approved")));
      });
    }

    function buildTimeline(D) {
      tlSegs.textContent = "";
      if (!D) return;
      const liveSteps = (S.rec && S.rec.id === rec.id ? S.rec.steps : steps) || [];
      for (const s of liveSteps) {
        const seg = h("button", {
          class: "tl-seg", type: "button", "data-id": String(s.id),
          text: String(s.id),
          style: `left:${(100 * s.start) / D}%;width:${(100 * Math.max(0.2, s.end - s.start)) / D}%`,
        });
        seg.addEventListener("click", () => selectStep(s.id, true));
        tlSegs.append(seg);
      }
      tlEnd.textContent = fmtLen(D);
    }

    function moveHead() {
      const D = dur || video.duration || 0;
      if (!D) return;
      tlHead.style.left = `${(100 * video.currentTime) / D}%`;
    }

    function selectStep(id, play) {
      selected = id;
      list.querySelectorAll(".rv").forEach((r) => r.classList.toggle("sel", Number(r.dataset.id) === id));
      tlSegs.querySelectorAll(".tl-seg").forEach((r) => r.classList.toggle("sel", Number(r.dataset.id) === id));
      const cardEl = list.querySelector(`.rv[data-id="${id}"]`);
      if (play && cardEl) {
        const start = Number(cardEl.dataset.start);
        const end = Number(cardEl.dataset.end);
        video.currentTime = start;
        playUntil = end;
        video.play().catch(() => {});
        playBtn.classList.add("playing");
      }
    }

    function renderSteps() {
      list.textContent = "";
      const liveSteps = (S.rec && S.rec.id === rec.id ? S.rec.steps : steps) || [];
      for (const s of liveSteps) {
        const cardEl = lessonReviewCard(s, { onApprove: toggleStepApprove });
        cardEl.querySelector(".rv-main").addEventListener("click", (e) => {
          if (e.target.closest(".rv-approve")) return;
          selectStep(s.id, true);
        });
        list.append(cardEl);
      }
      if (!steps.length) list.append(h("p", { class: "why", text: "No steps yet. Finish the Steps step first." }));
      buildTimeline(dur || video.duration || 0);
      paintMeter();
      if (selected != null) selectStep(selected, false);
    }

    playBtn.addEventListener("click", () => {
      if (video.paused) { video.play().catch(() => {}); playBtn.classList.add("playing"); }
      else { video.pause(); playBtn.classList.remove("playing"); }
    });
    video.addEventListener("click", () => playBtn.click());
    video.addEventListener("timeupdate", () => {
      if (playUntil != null && video.currentTime >= playUntil) { video.pause(); playUntil = null; playBtn.classList.remove("playing"); }
      moveHead();
    });
    video.addEventListener("loadedmetadata", () => buildTimeline(video.duration || dur));
    video.addEventListener("play", () => playBtn.classList.add("playing"));
    video.addEventListener("pause", () => playBtn.classList.remove("playing"));

    renderSteps();
    return {
      update(r) {
        if (r.id !== rec.id) return;
        renderSteps();
      },
    };
  }
  viewReview.shape = (rec) => (rec ? JSON.stringify([rec.ready, rec.steps, rec.draft_source, rec.clip_url]) : "");

  // ---------------------------------------------------------------- 6 ready
  async function activate(id, btn, err) {
    err.textContent = "";
    btn.disabled = true;
    try {
      const r = await api("POST", `/api/rec/${encodeURIComponent(id)}/activate`, {});
      S.readyMsg = { id: S.selId, text: r.id === "original" ? "The demo recording is back in the demo." : "It's in the demo now. The demo starts again from screen 1." };
      mergeRec(r);
      await refreshNow();
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false;
    }
  }
  function viewReady(card, rec) {
    const rd = rec.ready || {};
    card.append(h("h2", { text: "Ready" }),
      h("p", { class: "lede", text: rec.active ? "This recording is in the demo." : "Put it in the demo when you are satisfied with the review." }));

    const err = h("p", { class: "err", id: "ready-err" });
    const msg = h("p", { class: "ok-msg", id: "ready-msg" });
    if (S.readyMsg && S.readyMsg.id === rec.id) { msg.textContent = S.readyMsg.text; S.readyMsg = null; }
    if (rec.active) {
      card.append(h("p", { class: "big-line", text: "In the demo now." }));
      const row = h("div", { class: "row", style: "margin-top: 12px" });
      if (!rec.is_original) {
        row.append(h("button", { class: "btn", type: "button", id: "btn-switch-back", onclick: (e) => activate("original", e.currentTarget, err) }, "Switch back to the demo recording"));
      }
      row.append(h("a", { class: "btn ghost", href: "/" }, "Open the demo"));
      card.append(row);
    } else {
      card.append(h("div", { class: "row" },
        h("button", { class: "btn big", type: "button", id: "btn-activate", disabled: !rd.can_activate, onclick: (e) => activate(rec.id, e.currentTarget, err) }, "Use in the demo"),
        h("span", { class: "hint", text: "The demo starts again from screen 1 with this recording." })));
      if (!rd.can_activate) {
        card.append(h("p", { class: "why", text: "Finish the steps before this on the Review step." }));
      }
    }
    card.append(msg, err);
    if (!rec.active && !rec.is_original) {
      const del = h("button", { class: "btn danger", type: "button", id: "btn-delete" }, "Delete this recording");
      twoClick(del, "Delete for good?", async () => {
        try {
          await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/delete`, {});
          delete S.trim[rec.id];
          if (S.stepsFor === rec.id) { S.stepsDirty = false; S.stepsFor = null; }
          select(null, 1);
          await refreshNow();
        } catch (e) {
          err.textContent = e.message;
        }
      });
      card.append(h("div", { class: "section" }, del));
    }
    return {};
  }
  viewReady.shape = (rec) => (rec ? JSON.stringify([rec.ready, rec.consent, rec.worker, rec.active, rec.is_original]) : "");

  const VIEWS = { 1: viewVideo, 2: viewHands, 3: viewSteps, 4: viewConsent, 5: viewReview, 6: viewReady };

  // ---------------------------------------------------------------- page wiring
  const btnNew = $("btn-new");
  if (btnNew) btnNew.addEventListener("click", () => select(null, 1));
  $("btn-back").addEventListener("click", () => go(S.step - 1));
  $("btn-next").addEventListener("click", () => go(S.step + 1));
  $("file-video").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (f) startUpload(f);
  });
  // a file dropped outside a drop zone must not open in the tab
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || document.fullscreenElement) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) { t.blur(); return; }
    location.href = "/";
  });
  window.addEventListener("beforeunload", (e) => {
    if (S.stepsDirty || S.uploading) { e.preventDefault(); e.returnValue = ""; }
  });

  // #new, or #rec=<id>&step=<n>
  (() => {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.has("rec")) {
      S.selId = p.get("rec");
      S.step = Math.max(1, Math.min(STEPS.length, Number(p.get("step")) || 1));
    }
  })();

  renderAll();
  pollLoop();
})();
