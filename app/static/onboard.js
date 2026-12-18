"use strict";
/* MueKru "Add a recording" page. Plain JavaScript, works offline.
   It talks only to this app's own server (/api/rec...). A video uploaded here
   stays on this laptop. Pictures go to the AI model only when someone presses
   "Send and draft steps" after the worker's written consent is recorded. */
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
    next: '<path d="M5 12h14M13 6l6 6-6 6"/>',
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
    draftTitle: "",     // title typed before a video exists, saved with the upload
    sampleLoading: null, // title of the sample video being loaded, before its upload starts
    samplePicked: null,  // title of the sample being added, until its upload ends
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
    preview: "Making a preview", clip: "Preparing the video", hands: "Finding his hands",
    draft: "Transcribing the video", reaction: "Saving his reaction", thanks: "Saving the thank you clip",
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
      prog.set(j.progress, `${JOB_LABEL[j.kind] || "Working"}${j.progress != null ? ` ${pct(j.progress)}` : ""}`);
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
  // His hands drawn over his video on the Hands step: 21 points and the bones between them,
  // per hand, for the frame on screen. 2D only, on this laptop.
  const HAND_BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
  function drawHandsOutline(cv, outline, video) {
    if (!cv) return;
    const W = cv.clientWidth, H = cv.clientHeight, dpr = window.devicePixelRatio || 1;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!outline || !video) return;
    const vw = video.videoWidth || outline.width || 16, vh = video.videoHeight || outline.height || 9;
    const k = Math.min(W / vw, H / vh), w = vw * k, hh = vh * k, x0 = (W - w) / 2, y0 = (H - hh) / 2;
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
        for (const [a, b] of HAND_BONES) { const p = P(a), q = P(b); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
        g.stroke();
      }
      for (let i = 0; i < 21; i++) {
        const p = P(i);
        g.beginPath(); g.arc(p[0], p[1], lw * 1.25, 0, Math.PI * 2);
        g.fillStyle = "#fff"; g.fill(); g.lineWidth = Math.max(1.5, lw * 0.6); g.strokeStyle = col; g.stroke();
      }
    }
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
      g.fillStyle = v >= 0.85 ? "#3f8f7c" : v >= 0.3 ? "#c98a12" : "#d9dcd6";
      const bh = Math.max(3, v * (H - 4));
      g.fillRect(i * bw + 0.5, H - bh, Math.max(1, bw - 1), bh);
    }
    if (video && video.duration) {
      const x = (video.currentTime / video.duration) * W;
      g.fillStyle = "#16201c";
      g.fillRect(Math.round(x) - 1, 0, 2, H);
    }
  }

  // ---------------------------------------------------------------- steps of the flow
  const STEPS = [
    { n: 1, name: "Video", done: (r) => !!(r.ready && r.ready.clip) && !!(r.title || "").trim() },
    { n: 2, name: "Consent", done: (r) => !!(r.consent_confirmed && r.checks && r.checks.owned && r.checks.no_private) },
    { n: 3, name: "Hands", done: (r) => !!(r.ready && r.ready.clip) },
    { n: 4, name: "Languages", done: (r) => !!(r.ready && r.ready.languages) },
    { n: 5, name: "Transcribe", done: (r) => !!(r.ready && r.ready.clip) },
    { n: 6, name: "Check", done: (r) => !!(r.ready && r.ready.steps && r.ready.steps_total > 0 && r.ready.approved === r.ready.steps_total) },
    { n: 7, name: "Review", done: (r) => !!((r.ready || {}).can_activate || r.active) },
    { n: 8, name: "Ready", done: (r) => !!r.active },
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

  const JOB_STEP = { preview: 1, clip: 1, hands: 3, draft: 5 };
  function railSub(st, r, done) {
    const last = STEPS.length;
    if (!r) return st.n === 1 ? "Start here" : "";
    const j = r.job;
    if (j && j.state === "running" && JOB_STEP[j.kind] === st.n) return j.progress != null ? `Working ${pct(j.progress)}` : "Working";
    if (j && j.state === "failed" && JOB_STEP[j.kind] === st.n) return "Failed, see below";
    if (done) return st.n === last ? "In the demo" : "Done";
    const rd = r.ready || {};
    if (st.n === 1 && !(r.title || "").trim()) return "Name the job";
    if (st.n === 2 && r.consent_confirmed) return "Two checks left";
    if (st.n === 4) return "Pick languages";
    if (st.n === 6 && rd.steps_total) return `${rd.approved || 0} of ${rd.steps_total} approved`;
    if (st.n === 7 && rd.steps_total) return "Preview";
    if (st.n === last) return rd.can_activate ? "Ready to use" : "Not yet";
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

  function howItWorks() {
    const items = [
      ["Video", "Upload his first-person video and name the job."],
      ["Consent", "Record his four answers, from a signed form in his language."],
      ["Hands", "Find his hands in every frame, on this laptop."],
      ["Steps", "Write the lesson, or let AI draft it if he said yes. A person approves every step."],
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
      ["face", ICON.face, "His name and face", c.face === "yes" ? (w.name ? `Shown as ${w.name}` : "Name not written yet") : "Hands only, no name"],
    ];
    const asked = [];
    if (w.collected_by) asked.push(`Asked by ${w.collected_by}`);
    if (w.collected_on) asked.push(fmtDay(w.collected_on));
    asked.push(w.signed ? "signed in his language" : "not signed yet");
    if (!w.collected_by && !w.collected_on) asked[0] = w.signed ? "Signed in his language" : "Who asked him and when is not recorded yet";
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
      h("div", { class: "pp-row pp-share" }, h("span", { text: "His share of earnings" }),
        h("b", { text: c.share_pct == null ? "Not set" : `${c.share_pct}%` }), h("em", { text: "mockup" })),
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

  // The footer: Back, where you are, and Next. Next turns green only once this step's own
  // work is done, so there is one green button to press at a time, and it pulses once
  // when the step finishes. On the last step the card's own button is the action.
  function renderNav() {
    const r = S.rec;
    const n = r ? S.step : 1;
    const last = STEPS.length;
    const next = $("btn-next");
    const row = $("nav-row") || document.querySelector(".nav-row");
    if (row) row.hidden = !r;
    $("btn-back").disabled = n <= 1;
    next.hidden = !!r && n >= last;
    next.disabled = !r || n >= last;
    const label = r && n < last ? `Next: ${STEPS[n].name}` : "Next";
    if (next.dataset.label !== label) {
      next.dataset.label = label;
      next.textContent = label;
      next.append(svg(ICON.next));
    }
    const rd = (r && r.ready) || {};
    const primary = !!r && n < last && (STEPS[n - 1].done(r) || n === 4); // Next saves the languages
    next.classList.toggle("ghost", !primary);
    const key = r ? `${r.id}|${n}` : "";
    if (primary && S.navWaiting === key) {
      next.classList.remove("nudge");
      void next.offsetWidth; // restart the pulse
      next.classList.add("nudge");
    }
    S.navWaiting = r && !primary ? key : null;
    if (!$("nav-note").dataset.msg) $("nav-note").textContent = r ? `Step ${n} of ${last}` : "";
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
      const who = !rec ? "New recording" : rec.is_original ? "Demo recording" : (rec.title || "Untitled");
      card.prepend(h("div", { class: "eyebrow" }, h("b", { text: `Step ${n} of ${STEPS.length}` }), h("span", { text: who })));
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
    if (id !== S.selId && S.stepsDirty) {
      navNote("Save or discard your step changes first, on step 6.");
      return;
    }
    blurActive();
    S.selId = id;
    S.rec = id === null ? null : find(id);
    S.step = id === null ? 1 : step || 1;
    updateHash();
    renderAll();
    toTop();
  }

  // A step can finish its work on the way out (the language choice, edited steps):
  // its beforeLeave() saves, and returns false to stay when the save failed.
  async function go(n) {
    if (!S.rec && n !== 1) return;
    blurActive();
    const to = Math.max(1, Math.min(STEPS.length, n));
    const inst = current && current.inst;
    if (to !== S.step && inst && inst.beforeLeave) {
      if (S.leaving) return;
      S.leaving = true;
      let stay = false;
      try { stay = (await inst.beforeLeave(to)) === false; } finally { S.leaving = false; }
      if (stay) return;
    }
    S.step = to;
    updateHash();
    renderRail();
    renderStep();
    renderPassport();
    toTop();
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

  // Sample work videos kept on this laptop in app/static/samples (see samples.json).
  // Picking one sends it through startUpload, exactly like a file the user chose.
  let samplesList = null;
  function loadSamples() {
    if (!samplesList) {
      samplesList = fetch("/static/samples/samples.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : { samples: [] }))
        .then((d) => (Array.isArray(d && d.samples) ? d.samples : []))
        .catch(() => []);
    }
    return samplesList;
  }
  async function useSample(s) {
    if (S.uploading || S.sampleLoading) return;
    S.uploadErr = "";
    S.sampleLoading = s.title;
    S.samplePicked = s.title;
    renderStep();
    try {
      if (!(S.draftTitle || "").trim()) {
        S.draftTitle = s.title;
        const t = $("title");
        if (t) t.value = s.title;
      }
      const r = await fetch(`/static/samples/${encodeURIComponent(s.file)}`);
      if (!r.ok) throw new Error(`The sample video did not load (${r.status}).`);
      const blob = await r.blob();
      S.sampleLoading = null;
      await startUpload(new File([blob], s.file, { type: "video/mp4" }));
    } catch (e) {
      S.uploadErr = e.message || String(e);
    } finally {
      S.sampleLoading = null;
      S.samplePicked = null;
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
    const tHead = title.block.querySelector("h3");
    if (tHead) tHead.textContent = "Job name";
    const tInput = title.block.querySelector("input");
    if (tInput) tInput.placeholder = "For example: Tightening a terminal screw";
    card.append(h("h2", { text: "Add a work video" }),
      h("p", { class: "lede", text: "Upload a first-person video of a skilled worker at work, or pick a sample to see how it works." }));
    const limits = h("div", { class: "drop-limits" });
    const drop = h("div", { class: "drop", tabindex: "0", role: "button", "aria-label": "Choose a work video", id: "drop-video" },
      svg(ICON.upload),
      h("div", { class: "drop-title", text: "Drop a work video here" }),
      h("span", { class: "btn drop-btn", text: "Choose a file" }),
      h("div", { class: "drop-note", text: "Stays on this laptop. Nothing is sent anywhere." }),
      limits);
    const prog = progress();
    const err = h("p", { class: "err", id: "upload-err" });
    const left = h("section", { class: "up-col up-file", "aria-label": "Upload your video" },
      h("h3", { class: "up-head", text: "Upload your video" }), title.block, drop);
    const grid = h("div", { class: "sample-grid", id: "sample-grid" });
    const right = h("section", { class: "up-col samples", hidden: true, "aria-label": "Try a sample video" },
      h("h3", { class: "up-head", text: "Try a sample" }),
      h("p", { class: "meta", text: "Real work sessions from Embodied AI Labs. No file needed." }),
      grid);
    const split = h("div", { class: "upload-split", id: "upload-split" },
      left, h("div", { class: "or", "aria-hidden": "true" }, h("span", { text: "or" })), right);
    card.append(split, prog.wrap, err);
    wireDrop(drop, startUpload, $("file-video"));
    loadSamples().then((list) => {
      if (!list.length || !right.isConnected) return;
      list.forEach((smp) => grid.append(h("button", { class: "sample", type: "button", "data-title": smp.title, onclick: () => useSample(smp) },
        h("img", { src: `/static/samples/${encodeURIComponent(smp.poster)}`, alt: "" }),
        h("span", { class: "sample-text" },
          h("span", { class: "sample-title", text: smp.title }),
          h("span", { class: "sample-meta", text: `${smp.kind} · ${smp.seconds} s` })),
        h("span", { class: "sample-go", text: "Use this \u2192" }))));
      right.hidden = false;
      split.classList.add("with-samples");
    });
    return {
      update() {
        const lim = S.list.limits || {};
        limits.textContent = `MP4, MOV, MKV or WebM, up to ${fmtBytes(lim.max_upload_bytes)}.`
          + (S.list.free_bytes ? ` ${fmtBytes(S.list.free_bytes)} free on this laptop.` : "");
        const u = S.uploading;
        if (u) {
          prog.set(u.p >= 1 ? null : u.p, u.p >= 1 ? `Checking ${u.name}`
            : `Uploading ${u.name}: ${pct(u.p)}, ${fmtBytes(u.loaded)} of ${fmtBytes(u.total)}`);
        } else if (S.sampleLoading) {
          prog.set(null, `Loading the sample: ${S.sampleLoading}`);
        } else {
          prog.hide();
        }
        const busy = !!u || !!S.sampleLoading;
        drop.classList.toggle("disabled", busy);
        right.classList.toggle("disabled", busy);
        for (const b of grid.children) {
          const on = !!S.samplePicked && b.dataset.title === S.samplePicked;
          b.classList.toggle("busy", on);
          const go = b.querySelector(".sample-go");
          if (go) go.textContent = on ? "Adding\u2026" : "Use this \u2192";
        }
        err.textContent = S.uploadErr || "";
      },
    };
  }

  const clipAsked = new Set();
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
    card.append(h("h2", { text: "Video" }), title.block);
    const url = rec.source_url || rec.clip_url;
    if (url) { const p = player(url, { speed: false, fullscreen: false }); p.wrap.classList.add("v-player"); card.append(p.wrap); }
    else card.append(h("p", { class: "meta", text: "Preparing the video." }));
    keepWholeVideo(rec);
    return { update(r) { title.update(r); } };
  }
  viewVideo.shape = (rec) => (rec ? `${!!rec.upload}|${rec.source_url}|${rec.clip_url}|${rec.is_original}` : "new");

  // ---------------------------------------------------------------- 2 consent
  const QUESTIONS = [
    ["people", "Use his video to teach people"],
    ["ai", "Send pictures from it to an AI service to draft the steps"],
    ["robots", "Let robot labs learn from it, only after a person has learned"],
    ["face", "Show his name and face"],
  ];
  function viewConsent(card, rec) {
    card.append(h("h2", { text: "Consent" }),
      h("p", { class: "note", text: "Record only what he agreed to in writing, in his own language. He can say no to any of these, and nothing changes for his job or pay." }));
    const saved = h("span", { class: "saved" });
    const err = h("p", { class: "err", id: "consent-err" });
    const by = h("input", { type: "text", maxlength: "80", id: "c-by", placeholder: "Someone who is not his employer" });
    const on = h("input", { type: "date", id: "c-on" });
    const signed = h("input", { type: "checkbox", id: "c-signed" });

    const tris = {};
    const nameIn = h("input", { type: "text", maxlength: "60", id: "c-name", placeholder: "As he wants it shown" });
    const nameRow = h("label", { class: "field q-extra", hidden: true }, h("span", { class: "label", text: "His name" }), nameIn);
    const qs = h("div", { class: "questions" });
    for (const [key, text] of QUESTIONS) {
      const tri = h("div", { class: "tri", role: "group", "aria-label": text, "data-q": key },
        [["yes", "Yes"], ["no", "No"], ["unasked", "Not asked"]].map(([v, label]) =>
          h("button", { type: "button", "data-v": v, onclick: () => setAnswer(key, v) }, label)));
      tris[key] = tri;
      const row = h("div", { class: "q" }, h("div", { class: "q-text", text }), tri);
      if (key === "face") row.append(nameRow);
      qs.append(row);
    }
    const share = h("input", { type: "number", min: "0", max: "100", step: "1", inputmode: "numeric", id: "c-share" });
    const owned = h("input", { type: "checkbox", id: "c-owned" });
    const priv = h("input", { type: "checkbox", id: "c-private" });
    const status = h("p", { class: "status-line", id: "c-status" });
    const logList = h("ul", { id: "c-log" });
    const logN = h("span", { class: "log-n" });
    // Left: his answers. Right: the signed form and our two checks. One screen, no scrolling.
    card.append(h("div", { class: "consent-split" },
      h("div", { class: "c-left" },
        h("h3", { class: "up-head", text: "What he agreed to" }), qs,
        h("div", { class: "field c-share" }, h("span", { class: "label", text: "His share of earnings" }),
          h("div", { class: "share" }, share, h("span", { text: "%" }), h("span", { class: "mock", text: "Mockup. Not decided yet." })))),
      h("div", { class: "c-right" },
        status,
        h("div", { class: "box c-box" }, h("h3", { text: "The signed form" }),
          h("div", { class: "grid2" },
            h("label", { class: "field" }, h("span", { class: "label", text: "Who asked him" }), by),
            h("label", { class: "field" }, h("span", { class: "label", text: "Date" }), on)),
          h("label", { class: "check" }, signed, h("span", { text: "He signed it in his own language" }))),
        h("div", { class: "box c-box" }, h("h3", { text: "Our two checks" }),
          h("label", { class: "check" }, owned, h("span", { text: "We own this recording. It was not filmed on a client's rig or delivered to a client." })),
          h("label", { class: "check" }, priv, h("span", { text: "I checked: no faces, screens, logos or documents in view" }))),
        saved, err,
        h("details", { class: "log" }, h("summary", {}, "Changes", logN), logList))));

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
        nameRow.hidden = v !== "yes";
        if (v !== "yes") nameIn.value = "";
        patch.worker = v === "yes" ? { display: "name", name: nameIn.value.trim() } : { display: "hands_only", name: "" };
      }
      save(patch, `consent.${key}`, saved, err);
    }
    textSaver(by, "worker.collected_by", (v) => ({ worker: { collected_by: v.trim() } }), saved, err);
    on.addEventListener("change", () => save({ worker: { collected_on: on.value } }, "worker.collected_on", saved, err));
    signed.addEventListener("change", () => save({ worker: { signed: signed.checked } }, "worker.signed", saved, err));
    textSaver(nameIn, "worker.name", (v) => ({ worker: { display: "name", name: v.trim() } }), saved, err);
    share.addEventListener("input", () => S.pending.add("consent.share_pct"));
    share.addEventListener("change", () => {
      const raw = share.value.trim();
      const n = raw === "" ? null : Number(raw);
      if (n !== null && !(Number.isInteger(n) && n >= 0 && n <= 100)) {
        share.classList.add("bad");
        err.textContent = "The share must be a whole number from 0 to 100.";
        S.pending.delete("consent.share_pct");
        return;
      }
      share.classList.remove("bad");
      save({ consent: { share_pct: n } }, "consent.share_pct", saved, err);
    });
    owned.addEventListener("change", () => save({ checks: { owned: owned.checked } }, "checks.owned", saved, err));
    priv.addEventListener("change", () => save({ checks: { no_private: priv.checked } }, "checks.no_private", saved, err));

    let lastLog = null;
    return {
      update(r) {
        const w = r.worker || {};
        const c = r.consent || {};
        const k = r.checks || {};
        setIfIdle(by, "worker.collected_by", w.collected_by || "");
        setIfIdle(on, "worker.collected_on", w.collected_on || "");
        if (!S.pending.has("worker.signed")) signed.checked = !!w.signed;
        for (const [key] of QUESTIONS) if (!S.pending.has(`consent.${key}`)) paintTri(key, c[key] || "unasked");
        if (!S.pending.has("consent.face")) nameRow.hidden = c.face !== "yes";
        setIfIdle(nameIn, "worker.name", w.name || "");
        setIfIdle(share, "consent.share_pct", c.share_pct == null ? "" : String(c.share_pct));
        if (!S.pending.has("checks.owned")) owned.checked = !!k.owned;
        if (!S.pending.has("checks.no_private")) priv.checked = !!k.no_private;
        const missing = (r.consent_missing || []).join(", ");
        status.textContent = r.consent_confirmed ? "Consent complete." : `Still missing: ${missing || "some answers"}.`;
        status.className = `status-line ${r.consent_confirmed ? "good" : "wait"}`;
        const lj = JSON.stringify(r.consent_log || []);
        if (lj !== lastLog) {
          lastLog = lj;
          logList.textContent = "";
          const items = (r.consent_log || []).slice().reverse();
          logN.textContent = items.length ? ` (${items.length})` : "";
          if (!items.length) logList.append(h("li", { text: "No changes yet." }));
          for (const e of items) logList.append(h("li", {}, h("time", { text: fmtWhen(e.at) }), e.change));
        }
      },
    };
  }

  // ---------------------------------------------------------------- 3 hands
  function viewHands(card, rec) {
    card.append(h("h2", { text: "Hands (optional)" }),
      h("p", { class: "lede", text: "Hand tracking adds the hand preview and motion matching. You can skip it and continue; the lesson can still be published." }));
    const btn = h("button", { class: `btn big${rec.hands ? " ghost" : ""}`, type: "button", id: "btn-hands" }, rec.hands ? "Find his hands again" : "Find his hands");
    const prog = progress();
    const err = h("p", { class: "err", id: "hands-err" });
    const result = h("p", { class: "result", id: "hands-result" });
    const meta = h("p", { class: "meta" });
    const right = h("div", { class: "hd-right" });
    const labLink = h("a", { class: "btn small ghost", href: "/static/lab.html", id: "hands-lab-link", hidden: true }, "Open the Robot lab");
    // Left: the button and what it found. Right: his video, with the seconds where hands were found.
    card.append(h("div", { class: "hands-split" },
      h("div", { class: "hd-left" },
        h("div", { class: "box hd-box" },
          h("div", { class: "row" }, btn, h("span", {
            class: "hint", id: "hands-hint",
            text: rec.sample ? "Sample video: its hand tracking was saved on this laptop earlier and is already loaded." : "Runs on this laptop. No internet.",
          })), prog.wrap, err),
        h("div", { class: "hd-result" }, result, meta, labLink),
        h("div", { class: "box hd-where" }, h("h3", { text: "Where his hands go" }),
          h("ul", { class: "hd-list" },
            h("li", {}, svg(ICON.person), h("span", {}, h("b", { text: "The lesson" }), "shows his real hands, in the learner's language.")),
            h("li", {}, svg(ICON.robot), h("span", {}, h("b", { text: "The robot lab" }), "gets the 3D hand path only after a person has learned, and only if he said yes.")),
            h("li", {}, svg(ICON.lock), h("span", {}, h("b", { text: "This laptop" }), "is where the hands are found. Nothing is sent."))))),
      right));
    let pl = null;
    // One note line under the coverage bar. When the outline is refused, the server's reason
    // replaces the second sentence, so the step stays on one screen.
    const NOTE = "One bar per second. His hands are drawn over the video only while the robot side is open, on this laptop only.";
    const coverNote = h("span", { class: "cover-note", id: "hands-outline-note", text: NOTE });
    const covCanvas = h("canvas", { class: "cover-c", id: "hands-coverage" });
    const covWrap = h("div", { class: "cover" }, covCanvas,
      h("div", { class: "legend" },
        h("span", {}, h("i", { style: "background: #3f8f7c" }), "Hands found"),
        h("span", {}, h("i", { style: "background: #c98a12" }), "Some frames"),
        h("span", {}, h("i", { style: "background: #d9dcd6" }), "Not found"),
        h("span", {}, h("i", { style: "background: #1f9d7a" }), "Left hand"),
        h("span", {}, h("i", { style: "background: #e0a020" }), "Right hand"),
        coverNote));
    if (rec.clip_url) {
      pl = player(rec.clip_url, { overlay: true });
      right.append(pl.wrap, covWrap);
    } else {
      right.append(h("p", { class: "meta", text: "The video is not ready yet." }));
    }
    btn.addEventListener("click", async () => {
      err.textContent = "";
      btn.disabled = true;
      try { mergeRec(await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/hands`, {})); } catch (e) { err.textContent = e.message; renderStep(); }
    });
    let data = null;
    let outline = null;
    let dataKey = "";
    let raf = 0;
    async function loadHands(r) {
      const key = `${r.id}|${r.hands ? `${r.hands.frames_with_hands}:${r.hands.frames_total}` : "none"}|${r.job && r.job.kind === "hands" ? r.job.finished : ""}|${r.outline ? r.outline.open : ""}`;
      if (key === dataKey) return;
      dataKey = key;
      if (!r.hands) { data = null; outline = null; return; }
      try {
        const d = await api("GET", `/api/rec/${encodeURIComponent(r.id)}/hands`);
        data = { fps: d.fps || 30, per_second: Array.isArray(d.per_second) ? d.per_second : [] };
      } catch (e) {
        data = null;
      }
      if (r.outline && !r.outline.open) {  // robot side shut: do not ask, say why
        outline = null;
        coverNote.textContent = r.outline.why ? `One bar per second. ${String(r.outline.why).replace(/\.$/, "")}.` : NOTE;
        return;
      }
      try {
        const o = await api("GET", `/api/rec/${encodeURIComponent(r.id)}/hands/outline`);
        outline = o && o.frames ? o : null;
        // Show it at once: jump to the first second where a hand was found.
        if (outline && pl && pl.video && pl.video.paused && pl.video.currentTime < 0.05) {
          const first = Math.min(...Object.keys(outline.frames).map(Number));
          if (Number.isFinite(first) && first > 0) pl.video.currentTime = first / outline.fps;
        }
        coverNote.textContent = NOTE;
      } catch (e) {
        outline = null;
        coverNote.textContent = e && e.message ? `One bar per second. ${e.message}.` : NOTE;  // the server says why, in plain words
      }
    }
    function loop() {
      raf = requestAnimationFrame(loop);
      drawHandsOutline(pl && pl.canvas, outline, pl && pl.video);
      drawCoverage(covCanvas, data, pl && pl.video);
    }
    raf = requestAnimationFrame(loop);
    return {
      update(r) {
        const running = !!(r.job && r.job.state === "running");
        btn.disabled = !r.clip_url || running;
        btn.textContent = r.hands ? "Find his hands again" : "Find his hands";
        btn.classList.toggle("ghost", !!r.hands);
        showJob(prog, err, r, ["hands"]);
        if (r.hands && r.hands.frames_total) {
          result.textContent = `Hands found in ${pct(r.hands.frames_with_hands / r.hands.frames_total)} of frames, both hands in ${pct(r.hands.both / r.hands.frames_total)}.`;
        } else {
          result.textContent = r.clip_url ? "Not run yet." : "";
        }
        meta.textContent = !r.clip_url ? "The video is not ready yet."
          : r.has_3d ? "3D hand poses from the stereo cameras are ready too. They are not drawn here: they show in the Robot lab once this recording is in the demo and the robot side opens."
            : "2D hands only. 3D hands need the stereo cameras and their calibration.";
        labLink.hidden = !(r.active && r.hands);
        loadHands(r);
      },
      leave() { cancelAnimationFrame(raf); },
    };
  }
  viewHands.shape = (rec) => (rec ? String(rec.clip_url) : "");

  // ---------------------------------------------------------------- 5 AI transcription
  const clock = (t) => `${Math.floor((t || 0) / 60)}:${String(Math.floor((t || 0) % 60)).padStart(2, "0")}`;
  // "Thai, Burmese and Hindi": the languages picked on step 4, or the six drafted when none were picked
  function pickedNames(r) {
    const info = r.languages || {};
    const codes = (info.chosen || []).filter((c) => c !== "en");
    const names = codes.length ? codes.map((c) => ((info.rows || []).find((x) => x.code === c) || {}).name).filter(Boolean)
      : ["Thai", "Burmese", "Khmer", "Lao", "Vietnamese", "Chinese"];
    if (!names.length) return "no other language";
    return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  }

  function viewTranscribe(card, rec) {
    card.append(h("h2", { text: "Optional AI transcription" }),
      h("p", { class: "lede", text: "You can draft steps from the video here, or skip this and write the steps yourself on the next screen. A person checks every step before the lesson is ready." }));
    const dtext = h("p", { id: "draft-text" });
    const dwhy = h("p", { class: "why", id: "draft-why" });
    const agree = h("input", { type: "checkbox", id: "draft-agree" });
    const agreeRow = h("label", { class: "check" }, agree, h("span", { text: "He agreed in writing to sending pictures to an AI service" }));
    const dbtn = h("button", { class: "btn big", type: "button", disabled: true, id: "btn-draft" }, "Transcribe the video");
    const dhint = h("span", { class: "hint" });
    const dprog = progress();
    const derr = h("p", { class: "err", id: "draft-err" });
    const dmsg = h("p", { class: "ok-msg", id: "draft-msg" });
    const head = h("h3", {});
    const left = h("div", { class: "tx-left" }, h("div", { class: "box tx-box" }, head, dtext, dwhy, agreeRow,
      h("div", { class: "row" }, dbtn, dhint), dprog.wrap, derr, dmsg));
    let pl = null;
    let playUntil = null;
    if (rec.clip_url) { pl = player(rec.clip_url); left.append(h("div", { class: "section" }, pl.wrap)); }
    const list = h("ol", { class: "tx-steps", id: "tx-steps" });
    const count = h("span", { class: "count-line" });
    const note = h("p", { class: "meta tx-note", id: "tx-note" });
    card.append(h("div", { class: "tx-split" }, left,
      h("div", { class: "tx-right" }, h("h3", { class: "up-head" }, "His steps", count), list, note)));

    function refreshDraft(r) {
      const d = r.draft || {};
      const running = !!(r.job && r.job.state === "running");
      const n = (r.steps || []).length;
      head.textContent = d.saved ? "Saved AI draft for this sample" : "Draft with AI";
      dtext.textContent = !r.clip_url ? "The video is not ready yet."
        : d.saved ? `This sample's AI draft is saved on this laptop: every step with its times, already in ${pickedNames(r)}. It loads at once.`
          : `Sends ${d.frames || 0} pictures from this clip, 2 a second, to an outside AI service. It sends back 4 or 5 steps in English and ${pickedNames(r)}. About $${(d.cost_usd || 0).toFixed(2)}.`;
      dhint.textContent = d.saved ? "Instant. Works offline. Nothing is sent." : "This replaces the steps. Needs the internet.";
      dwhy.hidden = !!d.allowed;
      dwhy.textContent = d.allowed ? "" : (d.why_not ? `Not allowed yet: ${d.why_not}` : "Not allowed yet.");
      agreeRow.hidden = !d.allowed || !!d.saved;
      dbtn.textContent = d.saved ? (n ? "Transcribe again" : "Transcribe the video") : "Send and draft steps";
      dbtn.classList.toggle("ghost", n > 0);
      dbtn.disabled = !d.allowed || (!d.saved && !agree.checked) || running;
    }
    agree.addEventListener("change", () => refreshDraft(S.rec));
    dbtn.addEventListener("click", async () => {
      derr.textContent = "";
      dmsg.textContent = "";
      dbtn.disabled = true;
      try {
        mergeRec(await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/draft`, { confirm: true }));
        agree.checked = false;
      } catch (e) {
        derr.textContent = e.message;
      } finally {
        refreshDraft(S.rec);
      }
    });

    let listKey = null;
    let fresh = false;
    function renderList(r) {
      const steps = r.steps || [];
      const key = JSON.stringify(steps.map((x) => [x.id, x.start, x.end, x.en]));
      if (key === listKey) return;
      listKey = key;
      list.textContent = "";
      count.textContent = steps.length ? `${steps.length} step${steps.length === 1 ? "" : "s"}` : "";
      if (!steps.length) list.append(h("li", { class: "tx-empty", text: "No steps yet. Press Transcribe and they appear here." }));
      steps.forEach((x, i) => list.append(h("li", {
        class: `tx-step${fresh ? " fresh" : ""}`, style: `--i: ${i}`, "data-i": String(i), title: "Play this step",
        onclick: () => { if (pl) { pl.video.currentTime = x.start; playUntil = x.end; pl.video.play().catch(() => {}); } },
      }, h("span", { class: "tx-n", text: String(i + 1) }),
        h("span", { class: "tx-body" },
          h("span", { class: "tx-en", text: x.en || "" }),
          h("span", { class: "tx-t", text: `${clock(x.start)} to ${clock(x.end)}` })))));
      fresh = false;
      note.textContent = steps.length ? (r.draft_note || "") : "";
    }
    if (pl) {
      pl.video.addEventListener("timeupdate", () => {
        const t = pl.video.currentTime;
        if (playUntil != null && t >= playUntil) { pl.video.pause(); playUntil = null; }
        const i = (S.rec && S.rec.steps || []).findIndex((x) => t >= x.start && t < x.end);
        list.querySelectorAll(".tx-step").forEach((el) => el.classList.toggle("now", Number(el.dataset.i) === i));
      });
    }
    let lastDraftJob = rec.job && rec.job.kind === "draft" ? rec.job.finished : null;
    return {
      update(r) {
        refreshDraft(r);
        showJob(dprog, derr, r, ["draft"]);
        const j = r.job;
        if (j && j.kind === "draft" && j.state === "done" && j.finished !== lastDraftJob) {
          lastDraftJob = j.finished;
          fresh = true;
          listKey = null;
          dmsg.textContent = r.draft && r.draft.saved ? "Done. Next, check every step." : "The AI draft is ready. Next, check every step.";
        }
        renderList(r);
      },
    };
  }
  viewTranscribe.shape = (rec) => (rec ? `${rec.clip_url}|${!!(rec.draft && rec.draft.saved)}` : "");

  // ---------------------------------------------------------------- 4 languages
  const LANG_GROUP_NAMES = { workplace: "Spoken by workers in Thailand", more: "More languages" };
  function viewLanguages(card, rec) {
    card.append(h("h2", { text: "Languages" }),
      h("p", { class: "lede", text: "Pick the languages this lesson is taught in. The AI drafts every step in them on the next step. On the lesson screen the learner switches between them, and hears each step read aloud where this laptop has a voice." }));
    const info0 = rec.languages || {};
    if (info0.fixed) {
      const names = (info0.rows || []).filter((x) => (info0.lesson || []).includes(x.code)).map((x) => `${x.name} (${x.native})`);
      card.append(h("p", { class: "result", id: "lang-fixed", text: `The demo recording keeps its languages: ${names.join(", ")}.` }));
      return { update() {} };
    }
    const full = (r, code) => {
      const row = ((r.languages || {}).rows || []).find((x) => x.code === code);
      return !!(row && row.total && row.written === row.total);
    };
    const hasSteps = (r) => (r.steps || []).length > 0;
    function startPick(r) {
      const chosen = (r.languages || {}).chosen;
      if (chosen && chosen.length) return new Set(chosen);
      if (!hasSteps(r)) return new Set(["th", "my", "en"]); // before transcribing: Thai and Burmese to start
      const pick = new Set(["en"]);
      ["th", "my"].forEach((c) => { if (full(r, c)) pick.add(c); });
      return pick;
    }
    let picked = startPick(rec);
    let base = JSON.stringify([...picked].sort());
    let at = 0;
    const groups = h("div", { class: "lang-groups", id: "lang-groups" });
    const prevHead = h("div", { class: "lang-prev-head" });
    const prevRows = h("div", { class: "lang-prev-rows", id: "lang-prev" });
    const saveBtn = h("button", { class: "btn big", type: "button", id: "btn-save-langs" }, "Save languages");
    const saved = h("span", { class: "saved" });
    const lerr = h("p", { class: "err", id: "lang-err" });
    const lwait = h("p", { class: "why", id: "lang-waiting" });
    card.append(h("div", { class: "lang-split" },
      h("div", { class: "lang-left" }, groups),
      h("div", { class: "lang-right" },
        h("div", { class: "box lang-prev" }, prevHead, prevRows,
          h("p", { class: "meta", text: "Every translation is a draft until a native speaker checks it." })),
        h("div", { class: "row lang-save" }, saveBtn, saved), lwait, lerr)));

    function opt(r, row) {
      // Before transcribing, any language can be picked: the draft writes it. After, a language
      // with no text yet can still be picked, but joins the lesson only once every step has it.
      const ok = row.code === "en" || !hasSteps(r) || full(r, row.code);
      const on = picked.has(row.code);
      return h("button", {
        type: "button", class: `lang-opt${on ? " on" : ""}${row.code === "en" ? " fixed" : ""}`, "data-code": row.code,
        role: "checkbox", "aria-checked": on ? "true" : "false", disabled: row.code === "en",
        title: row.code === "en" ? "English is the source text and is always in" : ok ? "" : `Not every step has ${row.name} text yet`,
        onclick: () => { if (picked.has(row.code)) picked.delete(row.code); else picked.add(row.code); draw(S.rec); },
      }, h("span", { class: "lo-tick" }, svg(ICON.check)),
        h("span", { class: "lo-native", lang: row.tag, style: `font-family: ${row.script_font}`, text: row.native }),
        h("span", { class: "lo-name", text: row.code === "en" ? "English, always in" : row.name }),
        h("span", { class: "lo-badges" },
          !ok ? h("i", { class: "lo-b none", text: "No text yet" }) : null,
          ok && row.voice ? h("i", { class: "lo-b voice", text: "Voice" }) : null));
    }
    function draw(r) {
      const rows = ((r.languages || {}).rows) || [];
      groups.textContent = "";
      for (const g of ["workplace", "more"]) {
        const mine = rows.filter((x) => x.group === g);
        if (!mine.length) continue;
        groups.append(h("section", { class: "lang-group" }, h("h3", { class: "up-head", text: LANG_GROUP_NAMES[g] }),
          h("div", { class: "lang-grid" }, mine.map((x) => opt(r, x)))));
      }
      const en = rows.find((x) => x.code === "en");
      if (en) groups.append(h("div", { class: "lang-grid lang-en" }, opt(r, en)));
      const steps = r.steps || [];
      at = Math.max(0, Math.min(at, steps.length - 1));
      const s = steps[at];
      prevHead.textContent = "";
      prevRows.textContent = "";
      if (!s) {
        // nothing drafted yet: show the plan, the picked languages and whether each has a voice
        prevHead.append(h("h3", { text: "Your lesson languages" }));
        rows.filter((x) => picked.has(x.code)).sort((a, b) => (a.code === "en") - (b.code === "en")).forEach((x) => {
          prevRows.append(h("div", { class: "lp-row" },
            h("span", { class: "lp-name", text: x.name }),
            h("span", { class: "lp-text", lang: x.tag, style: `font-family: ${x.script_font}`, text: x.native }),
            h("span", { class: `tag${x.voice ? " checked" : ""}`, text: x.code === "en" ? "Source" : x.voice ? "Voice" : "Text only" })));
        });
        prevRows.append(h("p", { class: "why", text: "Transcribe drafts every step in these languages on the next step." }));
      } else {
        prevHead.append(h("h3", {}, `Step ${at + 1} of ${steps.length}`),
          h("span", { class: "spacer" }),
          h("button", { class: "btn small ghost", type: "button", disabled: at === 0, onclick: () => { at -= 1; draw(S.rec); } }, "Back"),
          h("button", { class: "btn small ghost", type: "button", disabled: at >= steps.length - 1, onclick: () => { at += 1; draw(S.rec); } }, "Next step"));
        rows.filter((x) => picked.has(x.code)).sort((a, b) => (a.code === "en") - (b.code === "en")).forEach((x) => {
          const text = (s[x.code] || "").trim();
          const checked = x.code === "en" ? !!s.reviewed : s[`${x.code}_status`] === "checked";
          prevRows.append(h("div", { class: "lp-row" },
            h("span", { class: "lp-name", text: x.name }),
            h("span", { class: "lp-text", lang: x.tag, style: `font-family: ${x.script_font}`, text: text || "No text yet" }),
            h("span", { class: `tag${checked ? " checked" : ""}`, text: x.code === "en" ? (checked ? "Approved" : "Source") : (checked ? "Checked" : "Draft") })));
        });
      }
      // Many languages: the preview goes to two columns, so the step stays on one screen.
      prevRows.classList.toggle("many", prevRows.querySelectorAll(".lp-row").length > 8);
      const n = picked.size;
      const dirty = JSON.stringify([...picked].sort()) !== base;
      const chosenNow = (r.languages || {}).chosen;
      saveBtn.textContent = !dirty && chosenNow ? `Saved: ${n} language${n === 1 ? "" : "s"}` : `Save ${n} language${n === 1 ? "" : "s"}`;
      saveBtn.disabled = !dirty && !!chosenNow;
      const waitNames = steps.length ? rows.filter((x) => x.code !== "en" && picked.has(x.code) && !full(r, x.code)).map((x) => x.name) : [];
      lwait.textContent = waitNames.length ? `No text yet in ${waitNames.join(", ")}: not in the lesson until every step has it. Transcribe again to draft it.` : "";
    }
    saveBtn.addEventListener("click", async () => {
      lerr.textContent = "";
      saveBtn.disabled = true;
      try {
        const r = await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/languages`, { languages: [...picked] });
        base = JSON.stringify([...picked].sort());
        mergeRec(r);
        flash(saved, "Saved");
      } catch (e) {
        lerr.textContent = e.message;
        draw(S.rec);
      }
    });
    let serverKey = JSON.stringify((rec.languages || {}).chosen || null);
    draw(rec);
    return {
      update(r) {
        const k = JSON.stringify((r.languages || {}).chosen || null);
        if (k !== serverKey) {  // saved here or elsewhere: show what the server holds
          serverKey = k;
          picked = startPick(r);
          base = JSON.stringify([...picked].sort());
        }
        draw(r);
      },
      async beforeLeave(to) {
        const r = S.rec;
        if (!r) return true;
        const dirty = JSON.stringify([...picked].sort()) !== base;
        if (!dirty && (r.languages || {}).chosen) return true;
        lerr.textContent = "";
        try {
          const res = await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/languages`, { languages: [...picked] });
          base = JSON.stringify([...picked].sort());
          mergeRec(res);
          return true;
        } catch (e) {
          lerr.textContent = e.message;
          return to < S.step; // a failed save stops Next, never Back
        }
      },
    };
  }
  viewLanguages.shape = (rec) => (rec ? `${rec.id}|${!!(rec.languages && rec.languages.fixed)}` : "");

  // ---------------------------------------------------------------- 6 check the steps
  function viewSteps(card, rec) {
    const info = rec.languages || {};
    const second = ((info.chosen || info.lesson || []).find((c) => c !== "en")) || "th";
    const L = ((info.rows || []).find((x) => x.code === second)) || { code: "th", name: "Thai", tag: "th" };
    card.append(h("h2", { text: "Check the steps" }),
      h("p", { class: "lede", text: "A person checks every step: the times, the English and the translation. Fix what is wrong, then approve each one. You can type custom times even if the clip preview is not ready." }));

    // Left: his video, the step timeline and how many are approved (stays in view).
    // Right: the steps to check, each with one Approve switch.
    const countLine = h("span", { class: "count-line" });
    let pl = null;
    const tl = h("div", { class: "timeline" });
    const apText = h("span", { class: "ap-text", id: "approved-line" });
    const apBar = h("i");
    const left = h("div", { class: "ck-left" });
    const playableUrl = rec.clip_url || rec.source_url;
    if (playableUrl) { pl = player(playableUrl); left.append(pl.wrap, tl); }
    left.append(h("div", { class: "ap" }, apText, h("div", { class: "bar-track" }, apBar)));
    const rows = h("div", { class: "srows", id: "srows" });
    const addBtn = h("button", { class: "btn ghost", type: "button", id: "btn-add-step" }, "Add step");
    const saveBtn = h("button", { class: "btn", type: "button", id: "btn-save-steps" }, "Save steps");
    const discardBtn = h("button", { class: "btn ghost", type: "button" }, "Discard changes");
    const dirtyEl = h("span", { class: "dirty" });
    const ssaved = h("span", { class: "saved" });
    const serr = h("p", { class: "err", id: "steps-err" });
    const right = h("div", { class: "ck-right" },
      h("div", { class: "ck-head" }, h("h3", { class: "up-head" }, "His steps", countLine),
        h("div", { class: "editor-foot" }, addBtn, saveBtn, discardBtn, dirtyEl, ssaved)),
      serr, rows);
    card.append(h("div", { class: "check-split" }, left, right));
    const dur = rec.clip_duration_s || (rec.upload && rec.upload.duration_s) || 0;
    if (!dur) addBtn.disabled = true;

    if (S.openFor !== rec.id) { S.openFor = rec.id; S.openStep = 0; }
    if (S.stepsFor !== rec.id || !S.stepsDirty) {
      S.stepsFor = rec.id;
      S.stepsBase = JSON.stringify(rec.steps || []);
      S.stepsDraft = clone(rec.steps || []);
      S.stepsDirty = false;
    }
    let playUntil = null;
    let head = null;

    function markDirty() {
      S.stepsDirty = JSON.stringify(S.stepsDraft) !== S.stepsBase;
      dirtyEl.textContent = S.stepsDirty ? "Unsaved changes" : "";
      saveBtn.disabled = !S.stepsDirty;
      discardBtn.hidden = !S.stepsDirty;
      const n = S.stepsDraft.length;
      const ok = S.stepsDraft.filter((s) => s.reviewed).length;
      countLine.textContent = n ? `${n} step${n === 1 ? "" : "s"}` : "";
      apText.textContent = !n ? "No steps yet"
        : `${ok === n ? `All ${n} steps approved by a person` : `${ok} of ${n} approved`}${S.stepsDirty ? ", not saved yet" : ""}`;
      apBar.style.width = n ? `${(100 * ok) / n}%` : "0%";
      right.classList.toggle("dirty-on", S.stepsDirty);
      renderTimeline();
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
          onclick: () => { pl.video.currentTime = s.start; openRow(i, false); },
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
      });
      pl.video.addEventListener("loadedmetadata", renderTimeline);
    }
    // One step is open for editing; the others are one line with their Approve switch.
    function openRow(i, seek) {
      S.openStep = i;
      rows.querySelectorAll(".srow").forEach((el) => el.classList.toggle("open", Number(el.dataset.i) === i));
      const s = S.stepsDraft[i];
      if (seek && pl && s) pl.video.currentTime = s.start;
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
      const th = h("input", { type: "text", value: s[L.code] || "", lang: L.tag || L.code, maxlength: "200", class: "s-th", "data-lang": L.code });
      const ck = h("input", { type: "text", value: s.check || "", maxlength: "160", class: "s-check", placeholder: "What a trainer can see when it is done right" });
      const rv = h("input", { type: "checkbox", checked: !!s.reviewed, class: "s-ok" });
      const tag = h("span", { class: `tag${s[`${L.code}_status`] === "checked" ? " checked" : ""}`, text: s[`${L.code}_status`] === "checked" ? "Checked" : "Draft" });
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
        s[L.code] = th.value;
        s[`${L.code}_status`] = "draft"; // a changed translation needs a native speaker's check again
        tag.textContent = "Draft";
        tag.classList.remove("checked");
        markDirty();
      });
      ck.addEventListener("input", () => { s.check = ck.value; markDirty(); });
      rv.addEventListener("change", () => { s.reviewed = rv.checked; markDirty(); });
      del.addEventListener("click", () => { S.stepsDraft.splice(S.stepsDraft.indexOf(s), 1); renderRows(); });
      const fromVideo = (key, input) => h("button", {
        class: "btn small ghost", type: "button", disabled: !pl, title: "Use the time the video is at now",
        onclick: () => setTime(key, input, pl ? pl.video.currentTime : NaN),
      }, "Set", h("span", { class: "long", text: " from video" }));
      const sum = h("span", { class: "srow-sum" });
      const sumText = () => { sum.textContent = ""; sum.append(h("span", { class: "t", text: `${fmtLen(s.start)} to ${fmtLen(s.end)}` }), s.en || "No English yet"); };
      sumText();
      en.addEventListener("input", sumText);
      const approve = h("label", { class: `approve${s.reviewed ? " on" : ""}`, title: "A person checked this step" }, rv,
        h("span", { class: "ap-off", text: "Approve" }), h("span", { class: "ap-on", text: "Approved" }));
      const row = h("div", { class: `srow${s.reviewed ? " ok" : ""}${i === S.openStep ? " open" : ""}`, "data-i": String(i) },
        h("div", { class: "srow-head" },
          h("b", { text: `Step ${i + 1}` }), sum, st, fromVideo("start", st), h("span", { class: "to", text: "to" }), et, fromVideo("end", et),
          h("span", { class: "spacer" }),
          h("button", {
            class: "btn small ghost", type: "button", disabled: !pl,
            onclick: () => { pl.video.currentTime = s.start; playUntil = s.end; pl.video.play().catch(() => {}); },
          }, svg(ICON.play), "Play"),
          del),
        h("div", { class: "grid3" },
          h("label", { class: "field" }, h("span", { class: "label", text: "Instruction in English" }), en),
          h("label", { class: "field" }, h("span", { class: "label" }, `Instruction in ${L.name}`, tag), th)),
        h("div", { class: "srow-foot" },
          h("label", { class: "field" }, h("span", { class: "label", text: "What the trainer checks" }), ck),
          approve));
      rv.addEventListener("change", () => { approve.classList.toggle("on", rv.checked); row.classList.toggle("ok", rv.checked); });
      row.addEventListener("click", (e) => {
        if (row.classList.contains("open") || e.target.closest(".approve")) return;
        openRow(i, true);
      });
      row.title = "";
      return row;
    }
    function renderRows() {
      rows.textContent = "";
      if (S.openStep >= S.stepsDraft.length) S.openStep = Math.max(0, S.stepsDraft.length - 1);
      if (!S.stepsDraft.length) rows.append(h("p", { class: "why", text: "No steps yet. Add them here one by one, or go back to step 5 to draft them with AI." }));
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
      S.openStep = S.stepsDraft.findIndex((x) => x.id === id);
      renderRows();
      const row = rows.querySelector(`.srow[data-i="${S.openStep}"] .s-en`);
      if (row) row.focus();
    });
    async function saveSteps() {
      serr.textContent = "";
      for (const [i, s] of S.stepsDraft.entries()) {
        const bad = !(s.en || "").trim() ? `Step ${i + 1}: write the instruction in English.`
          : !(s.start < s.end) ? `Step ${i + 1}: the start must be before the end.` : "";
        if (bad) {
          openRow(i, false);
          serr.textContent = bad;
          serr.scrollIntoView({ block: "nearest" });
          return false;
        }
      }
      saveBtn.disabled = true;
      try {
        const r = await api("PUT", `/api/rec/${encodeURIComponent(rec.id)}/steps`, { steps: S.stepsDraft });
        S.stepsDirty = false;
        S.stepsFor = null;
        mergeRec(r);
        flash(ssaved, "Saved");
        return true;
      } catch (e) {
        serr.textContent = e.message;
        markDirty();
        return false;
      }
    }
    saveBtn.addEventListener("click", () => { saveSteps(); });
    discardBtn.addEventListener("click", () => {
      S.stepsDraft = JSON.parse(S.stepsBase);
      serr.textContent = "";
      renderRows();
    });
    renderRows();

    return {
      update(r) {
        const base = JSON.stringify(r.steps || []);
        if (!S.stepsDirty && (S.stepsFor !== r.id || base !== S.stepsBase)) {
          S.stepsFor = r.id;
          S.stepsBase = base;
          S.stepsDraft = clone(r.steps || []);
          renderRows();
        } else if (S.stepsDirty && base !== S.stepsBase) {
          S.stepsBase = base; // the saved version moved on; keep the edits on screen
          markDirty();
        }
        addBtn.disabled = !(r.clip_duration_s || (r.upload && r.upload.duration_s));
      },
      beforeLeave() { return S.stepsDirty ? saveSteps() : true; },
    };
  }
  viewSteps.shape = (rec) => (rec ? `${rec.clip_url}|${JSON.stringify((rec.languages || {}).chosen || null)}` : "");

  // ---------------------------------------------------------------- 8 ready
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
  // ---------------------------------------------------------------- 7 review
  // Ported from Steven's onboarding: the steps the way the demo's Review screen shows them.
  // Read only, approving is on Check. Each picked language has a tag: no text yet, draft,
  // or checked by a native speaker. Click a step or a timeline block to play that step.
  function viewReview(card, rec) {
    let steps = rec.steps || [];
    const info = rec.languages || {};
    const rows = info.rows || [];
    const picked = (info.chosen || info.lesson || []).filter((c) => c !== "en")
      .map((c) => rows.find((x) => x.code === c)).filter(Boolean);
    const first = picked[0] || null;
    card.append(h("h2", { text: "Review" }),
      h("p", { class: "lede", text: "The lesson the way the learner gets it, the same view as screen 2 in the demo. Click a step to play it." }));
    const src = rec.draft_source;
    const badge = src === "saved_sample" ? "Saved AI draft" : src === "manual" ? "Written by a person" : src === "fake" ? "Test draft" : src ? "AI draft" : "Draft";
    const count = h("div", { class: "as-count", id: "ob-review-count" });
    const meter = h("i", { id: "ob-review-meter" });
    const list = h("div", { class: "review-list", id: "review-list" });
    const segs = h("div", { class: "tl-segs", id: "ob-tl-segs" });
    const head = h("div", { class: "tl-head", id: "ob-tl-head" });
    const endLbl = h("span", { id: "ob-tl-end", text: fmtLen(rec.clip_duration_s || 0) });
    const video = h("video", { id: "ob-review-video", src: rec.clip_url || "", muted: true, playsinline: true, preload: "metadata" });
    const playBtn = h("button", { class: "play-btn", type: "button", id: "ob-review-play", "aria-label": "Play or pause" });
    playBtn.innerHTML = '<svg viewBox="0 0 24 24" class="i-play"><path d="M8 5v14l11-7z"/></svg>'
      + '<svg viewBox="0 0 24 24" class="i-pause"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';
    const waiting = (info.waiting || []).map((c) => (rows.find((x) => x.code === c) || {}).name).filter(Boolean);
    const rvErr = h("p", { class: "err", id: "review-err" });
    card.append(h("div", { class: "ob-s2" },
      h("div", { class: "s2-left" },
        h("div", { class: "s2-video" }, video, playBtn),
        h("div", { class: "rv-tl", id: "ob-tl" }, segs, head),
        h("div", { class: "tl-scale" }, h("span", { text: "0:00" }), endLbl),
        h("div", { class: "approve-summary" }, count, h("div", { class: "meter" }, meter),
          h("p", { class: "as-note", text: "Steps not yet approved show a Draft tag in the lesson." }))),
      h("div", { class: "s2-right" },
        h("div", { class: "s2-head" }, h("span", { class: "badge", text: badge }),
          h("span", { class: "s2-hint", text: "Click a step to play it. Approve it when it is right." })),
        waiting.length ? h("p", { class: "why rv-waiting", text: `Not in the lesson until every step has text: ${waiting.join(", ")}.` }) : null,
        rvErr, list)));

    let selI = -1;
    function mark(i) {
      selI = i;
      list.querySelectorAll(".rv").forEach((el) => el.classList.toggle("sel", Number(el.dataset.i) === i));
      segs.querySelectorAll(".tl-seg").forEach((el) => el.classList.toggle("sel", Number(el.dataset.i) === i));
    }
    let playUntil = null;
    function playStep(i) {
      const s = steps[i];
      if (!s) return;
      mark(i);
      video.currentTime = s.start;
      playUntil = s.end;
      video.play().catch(() => {});
    }
    const dur = () => rec.clip_duration_s || video.duration || 0;
    function buildTimeline() {
      segs.textContent = "";
      const d = dur();
      if (!d) return;
      steps.forEach((s, i) => {
        const seg = h("button", {
          class: `tl-seg${s.reviewed ? " approved" : ""}`, type: "button", "data-i": String(i), title: s.en || "",
          style: `left:${(100 * s.start) / d}%;width:${(100 * Math.max(0.2, s.end - s.start)) / d}%`,
        }, String(i + 1));
        seg.addEventListener("click", () => playStep(i));
        segs.append(seg);
      });
      endLbl.textContent = fmtLen(d);
    }
    // More than 6 languages: one tag per step that counts them, with every language in its tooltip.
    function langSummary(s) {
      const st = picked.map((x) => {
        const t = (s[x.code] || "").trim();
        return !t ? "missing" : s[`${x.code}_status`] === "checked" ? "checked" : "draft";
      });
      const n = (k) => st.filter((v) => v === k).length;
      const total = picked.length;
      let label;
      if (n("missing") === total) label = `${total} languages, no text yet`;
      else if (n("draft") === total) label = `${total} languages, all drafts`;
      else if (n("checked") === total) label = `${total} languages, all checked`;
      else {
        const bits = [];
        if (n("checked")) bits.push(`${n("checked")} checked`);
        if (n("draft")) bits.push(`${n("draft")} draft${n("draft") === 1 ? "" : "s"}`);
        if (n("missing")) bits.push(`${n("missing")} with no text`);
        label = `${total} languages: ${bits.join(", ")}`;
      }
      const cls = n("missing") ? "missing" : n("draft") ? "draft" : "checked";
      const tip = picked.map((x, i) => `${x.name}: ${st[i] === "missing" ? "no text yet" : st[i] === "checked" ? "checked by a native speaker" : "draft"}`).join("\n");
      return [h("i", { class: `lp lp-sum ${cls}`, title: tip }, label)];
    }
    // Approve or un-approve one step here; it saves the same steps as Check.
    let busy = false;
    async function toggle(i) {
      if (busy || !steps[i]) return;
      const copy = clone(steps);
      copy[i].reviewed = !copy[i].reviewed;
      busy = true;
      rvErr.textContent = "";
      try {
        mergeRec(await api("PUT", `/api/rec/${encodeURIComponent(rec.id)}/steps`, { steps: copy }));
      } catch (e) {
        rvErr.textContent = e.message;
      } finally {
        busy = false;
      }
    }
    function renderList() {
    list.textContent = "";
    steps.forEach((s, i) => {
      const tr = first ? (s[first.code] || "").trim() : "";
      list.append(h("div", { class: `rv${s.reviewed ? " approved" : ""}${i === selI ? " sel" : ""}`, "data-i": String(i) },
        h("div", { class: "rv-main", title: "Play this step", onclick: () => playStep(i) },
          h("div", { class: "rv-num", text: String(i + 1) }),
          h("div", { class: "rv-text" },
            h("div", { class: "rv-en", text: s.en || "" }),
            h("div", { class: "rv-tr" }, first ? h("span", {
              class: tr ? "" : "missing", lang: first.tag, style: `font-family: ${first.script_font}`,
              text: tr || `No ${first.name} text yet`,
            }) : null,
            picked.length ? h("div", { class: "rv-langs" }, picked.length > 6 ? langSummary(s) : picked.map((x) => {
              const t = (s[x.code] || "").trim();
              const state = !t ? "missing" : s[`${x.code}_status`] === "checked" ? "checked" : "draft";
              return h("i", { class: `lp ${state}`, lang: x.tag, style: `font-family: ${x.script_font}`,
                title: `${x.name}: ${state === "missing" ? "no text yet" : state === "checked" ? "checked by a native speaker" : "draft"}` }, x.native);
            })) : null)),
          h("span", { class: "rv-time", text: `${fmtLen(s.start)} to ${fmtLen(s.end)}` }),
          h("button", {
            class: `rv-approve${s.reviewed ? " on" : ""}`, type: "button", "aria-pressed": s.reviewed ? "true" : "false",
            title: s.reviewed ? "Approved by a person. Click to take it back." : "Approve this step",
            onclick: (e) => { e.stopPropagation(); toggle(i); },
          }, svg(ICON.check), s.reviewed ? "Approved" : "Approve"))));
    });
    if (!steps.length) list.append(h("p", { class: "why", text: "No steps yet. Transcribe them on step 5." }));
    const ok = steps.filter((s) => s.reviewed === true).length;
    count.textContent = "";
    if (steps.length) count.append(h("span", { text: `${ok} of ${steps.length}` }), document.createTextNode(" steps approved by a person"));
    else count.textContent = "No steps yet";
    meter.style.width = steps.length ? `${(100 * ok) / steps.length}%` : "0";
    }
    renderList();

    playBtn.addEventListener("click", () => { if (video.paused) video.play().catch(() => {}); else video.pause(); });
    video.addEventListener("click", () => playBtn.click());
    video.addEventListener("play", () => playBtn.classList.add("playing"));
    video.addEventListener("pause", () => playBtn.classList.remove("playing"));
    video.addEventListener("loadedmetadata", buildTimeline);
    video.addEventListener("timeupdate", () => {
      const t = video.currentTime;
      if (playUntil != null && t >= playUntil) { video.pause(); playUntil = null; }
      const d = dur();
      if (d) head.style.left = `${(100 * t) / d}%`;
      const i = steps.findIndex((s) => t >= s.start && t < s.end);
      if (i >= 0 && !video.paused) mark(i);
    });
    buildTimeline();
    let okKey = JSON.stringify(steps.map((s) => !!s.reviewed));
    return {
      update(r) {
        const k = JSON.stringify((r.steps || []).map((s) => !!s.reviewed));
        if (k === okKey) return;
        okKey = k;
        steps = r.steps || [];
        renderList();
        buildTimeline();
      },
    };
  }
  // An approval alone does not rebuild the step (the video keeps playing); update() repaints it.
  viewReview.shape = (rec) => (rec ? JSON.stringify([(rec.steps || []).map(({ reviewed, ...x }) => x), rec.draft_source, rec.clip_url,
    (rec.languages || {}).chosen, (rec.languages || {}).waiting]) : "");

  function viewReady(card, rec) {
    const rd = rec.ready || {};
    card.append(h("h2", { text: "Ready" }),
      h("p", { class: "lede", text: rec.active ? "This recording is in the demo." : "Check everything, then put it in the demo." }));
    const items = [
      [rd.clip, "Video"],
      [rd.steps, rd.steps_total ? `Steps written: ${rd.steps_total}` : "Steps written"],
      [rd.steps_total > 0 && rd.approved === rd.steps_total, `Steps approved by a person: ${rd.approved || 0} of ${rd.steps_total || 0}`],
      [rd.hands, "Hands found"],
      [rd.consent, "Consent recorded"],
      [rd.owned, "We own this recording"],
      [rd.no_private, "No faces, screens, logos or documents in view"],
    ];
    const list = h("ul", { class: "checklist", id: "ready-list" }, items.map(([ok, text]) =>
      h("li", { class: ok ? "" : "no" }, h("span", { class: `mark ${ok ? "done" : "needs"}` }, ok ? svg(ICON.check) : null), text)));

    const c = rec.consent || {};
    const ans = (v) => (v === "yes" ? "Yes" : v === "no" ? "No" : "Not asked");
    const dl = h("dl", { class: "summary" });
    const add = (k, v, no) => dl.append(h("dt", { text: k }), h("dd", { class: no ? "no" : "", text: v }));
    add("Teach people", ans(c.people), c.people === "no");
    add("AI drafting", ans(c.ai), c.ai === "no");
    add("Robots, after a person", ans(c.robots), c.robots === "no");
    add("Name and face", c.face === "yes" ? `Yes${rec.worker && rec.worker.name ? `, ${rec.worker.name}` : ""}` : c.face === "no" ? "No, hands only" : "Not asked, hands only", false);
    add("His share", c.share_pct == null ? "Not set, mockup" : `${c.share_pct}%, mockup`, false);

    const err = h("p", { class: "err", id: "ready-err" });
    const msg = h("p", { class: "ok-msg", id: "ready-msg" });
    if (S.readyMsg && S.readyMsg.id === rec.id) { msg.textContent = S.readyMsg.text; S.readyMsg = null; }

    // The card on the right: what goes into the demo, and the one button that puts it there.
    const info = rec.languages || {};
    const codes = info.chosen || info.lesson || [];
    const langs = (info.rows || []).filter((x) => codes.includes(x.code)).map((x) => x.name);
    const facts = [
      rec.clip_duration_s ? `${Math.round(rec.clip_duration_s)} s video` : null,
      rd.steps_total ? `${rd.steps_total} step${rd.steps_total === 1 ? "" : "s"}` : null,
      rec.hands && rec.hands.frames_total ? `hands in ${pct(rec.hands.frames_with_hands / rec.hands.frames_total)} of frames` : null,
    ].filter(Boolean).join(" · ");
    const cta = h("div", { class: "rc-cta" });
    if (rec.active) {
      cta.append(h("p", { class: "big-line", text: "In the demo now." }),
        h("div", { class: "row" },
          h("a", { class: "btn big", href: "/lesson", id: "btn-open-demo" }, "Open the demo", svg(ICON.next)),
          rec.is_original ? null : h("button", { class: "btn ghost", type: "button", id: "btn-switch-back", onclick: (e) => activate("original", e.currentTarget, err) }, "Switch back to the demo recording")));
    } else {
      cta.append(h("button", { class: "btn big wide", type: "button", id: "btn-activate", disabled: !rd.can_activate, onclick: (e) => activate(rec.id, e.currentTarget, err) }, "Use in the demo"),
        h("p", { class: "hint", text: "The demo starts again from screen 1 with this recording." }));
      if (!rd.can_activate && (rd.why_not || []).length) {
        cta.append(h("p", { class: "why-head", text: "Before it can go in the demo:" }),
          h("ul", { class: "why-list" }, rd.why_not.map((w) => h("li", { text: w }))));
      }
    }
    cta.append(msg, err);
    const right = h("div", { class: "box ready-card" },
      rec.poster_url ? h("div", { class: "rc-thumb" }, h("img", { src: rec.poster_url, alt: "" }),
        rec.active ? h("span", { class: "pp-live", text: "In the demo" }) : null) : null,
      h("div", { class: "rc-title", text: rec.is_original ? "Demo recording" : (rec.title || "Untitled") }),
      facts ? h("div", { class: "rc-facts", text: facts }) : null,
      langs.length ? h("div", { class: "rc-langs" }, h("span", { class: "label", text: "Lesson in" }), langs.join(", ")) : null,
      cta);
    const left = h("div", { class: "ready-left" },
      h("h3", { class: "up-head", text: "Checklist" }), list,
      h("h3", { class: "up-head", text: "What he agreed to" }), dl);
    if (!rec.active && !rec.is_original) {
      const del = h("button", { class: "btn danger small", type: "button", id: "btn-delete" }, "Delete this recording");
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
      left.append(h("div", { class: "section" }, del));
    }
    card.append(h("div", { class: "ready-split" }, left, right));
    return {};
  }
  viewReady.shape = (rec) => (rec ? JSON.stringify([rec.ready, rec.consent, rec.worker, rec.active, rec.is_original]) : "");

  const VIEWS = { 1: viewVideo, 2: viewConsent, 3: viewHands, 4: viewLanguages, 5: viewTranscribe, 6: viewSteps, 7: viewReview, 8: viewReady };

  // ---------------------------------------------------------------- page wiring
  const btnNew = $("btn-new");
  if (btnNew) btnNew.addEventListener("click", () => select(null, 1));
  document.querySelectorAll(".screens a[data-screen]").forEach((a) => a.addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await fetch("/api/screen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screen: Number(a.dataset.screen) }) });
    } catch (err) { /* the app opens on its current screen */ }
    location.href = "/lesson";
  }));
  $("btn-back").addEventListener("click", () => go(S.step - 1));
  $("btn-next").addEventListener("click", () => go(S.step + 1));
  // Left and right arrows move between steps, unless a field, video or switch has the keys.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || document.fullscreenElement || !S.rec) return;
    const t = e.target;
    if (t && t.closest && t.closest("input, textarea, select, video, [contenteditable], .tri, .seg")) return;
    e.preventDefault();
    if (e.key === "ArrowRight") {
      const b = $("btn-next");
      if (!b.hidden && !b.disabled) go(S.step + 1);
    } else if (!$("btn-back").disabled) {
      go(S.step - 1);
    }
  });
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
    location.href = "/lesson";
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
  // A changed address hash (a link, or typed by hand) opens that recording and step.
  window.addEventListener("hashchange", () => {
    if (location.hash === "#new") { if (S.selId !== null) select(null, 1); return; }
    const p = new URLSearchParams(location.hash.slice(1));
    if (!p.has("rec")) return;
    const id = p.get("rec");
    const step = Math.max(1, Math.min(STEPS.length, Number(p.get("step")) || 1));
    if (id !== S.selId) select(id, step);
    else if (step !== S.step) go(step);
  });

  // ---------------------------------------------------------------- one screen
  // Every step fits on one screen, with no page scrolling, at any window size: the 3840x960
  // stage screen, a 1920x1080 projector, a laptop window. The page is laid out on a canvas
  // 1080 design px tall, as wide as the window's shape, and scaled to the window, like the demo
  // screens. Narrow windows get a canvas at least 1280 wide. 2.4:1 and wider puts the step
  // rail in a column on the left (body.wide).
  const DESIGN_H = 1080, MIN_W = 1280, WIDE = 2.4;
  function fit() {
    const cv = $("canvas");
    if (!cv) return;
    const W = window.innerWidth, H = window.innerHeight;
    if (!W || !H) return;
    let s = H / DESIGN_H;
    if (W / s < MIN_W) s = W / MIN_W;
    const dw = W / s, dh = H / s;
    cv.style.width = `${dw}px`;
    cv.style.height = `${dh}px`;
    cv.style.transform = Math.abs(s - 1) < 0.001 ? "" : `scale(${s})`;
    document.documentElement.style.setProperty("--H", `${dh}px`);
    document.body.classList.toggle("wide", W / H >= WIDE);
  }
  function toTop() {
    window.scrollTo(0, 0);
    const card = $("step-card");
    if (card) card.scrollTop = 0;
  }
  window.addEventListener("resize", fit);
  fit();

  renderAll();
  pollLoop();
})();
