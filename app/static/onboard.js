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
    camera: '<path d="M4 7h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zM16 10l6-3v10l-6-3z"/>',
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
    step: 1,            // 1 to 7
    seq: 0,             // bumps on every change, so an older poll never overwrites it
    pending: new Set(), // fields being typed or saved
    trim: {},           // recording id -> {start, end, stereo}, kept until "Cut this part"
    uploading: null,    // {name, p, loaded, total} while a new video uploads
    uploadErr: "",
    stepsFor: null, stepsDraft: [], stepsBase: "[]", stepsDirty: false,
    readyMsg: null,     // {id, text} shown once on the Ready step
    onReactionFile: null,
    rate: 1,
    lastKeys: { list: "", rail: "", passport: "" },
  };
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
    preview: "Making a preview", clip: "Cutting the clip", hands: "Finding his hands",
    draft: "Drafting the steps with AI", reaction: "Saving his reaction", thanks: "Saving the thank you clip",
  };
  const JOB_FAIL = {
    preview: "Could not make a preview", clip: "Could not cut the clip", hands: "Could not find the hands",
    draft: "Could not draft the steps", reaction: "Could not save his reaction", thanks: "Could not save the clip",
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
    video.addEventListener("loadedmetadata", () => applyRate(video));
    applyRate(video);
    const canvas = opts.overlay ? h("canvas", { class: "overlay" }) : null;
    const stage = h("div", { class: "stage" }, video, canvas);
    stage.append(h("div", { class: "fs-ctrl" }, speedSeg(),
      h("button", { class: "btn small ghost", type: "button", onclick: () => toggleFs(stage) }, "Exit full screen")));
    const ctrl = h("div", { class: "ctrl" },
      h("span", { class: "ctrl-label", text: "Speed" }), speedSeg(),
      h("button", { class: "btn small ghost fs-btn", type: "button", onclick: () => toggleFs(stage) }, svg(ICON.fs), "Full screen"),
      opts.extra ? [h("span", { class: "spacer" }), opts.extra] : null);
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
    { n: 1, name: "Video", done: (r) => !!(r.ready && r.ready.clip) },
    { n: 2, name: "Skill", done: (r) => !!(r.title || "").trim() },
    { n: 3, name: "Consent", done: (r) => !!(r.consent_confirmed && r.checks && r.checks.owned && r.checks.no_private) },
    { n: 4, name: "Hands", done: (r) => !!(r.ready && r.ready.hands) },
    { n: 5, name: "Steps", done: (r) => !!(r.ready && r.ready.steps && r.ready.steps_total > 0 && r.ready.approved === r.ready.steps_total) },
    { n: 6, name: "Ready", done: (r) => !!r.active },
    { n: 7, name: "Reaction", done: (r) => !!r.reaction || (r.thanks || []).length > 0 },
  ];
  function firstNeeded(r) {
    const st = STEPS.find((s) => s.n <= 5 && !s.done(r));
    return st ? st.n : 6;
  }

  function statusLine(r) {
    const j = r.job;
    if (j && j.state === "running") return `${JOB_LABEL[j.kind] || "Working"}${j.progress != null ? ` ${pct(j.progress)}` : ""}`;
    const rd = r.ready || {};
    if (!rd.clip) return r.upload ? "Needs the part cut" : "Needs a video";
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
    const f = S.list && S.list.free_bytes;
    $("free").textContent = f ? `${fmtBytes(f)} free on this laptop.` : "";
  }

  function renderList() {
    const recs = (S.list && S.list.recordings) || [];
    const key = JSON.stringify([S.selId, recs.map((r) => [r.id, r.title, r.poster_url, r.active, statusLine(r)])]);
    if (key === S.lastKeys.list) return;
    S.lastKeys.list = key;
    const box = $("rec-list");
    box.textContent = "";
    $("btn-new").classList.toggle("ghost", S.selId !== null);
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

  const JOB_STEP = { preview: 1, clip: 1, hands: 4, draft: 5, reaction: 7, thanks: 7 };
  function railSub(st, r, done) {
    if (!r) return st.n === 1 ? "Start here" : "";
    const j = r.job;
    if (j && j.state === "running" && JOB_STEP[j.kind] === st.n) return j.progress != null ? `Working ${pct(j.progress)}` : "Working";
    if (j && j.state === "failed" && JOB_STEP[j.kind] === st.n) return "Failed, see below";
    if (done) return st.n === 6 ? "In the demo" : "Done";
    const rd = r.ready || {};
    if (st.n === 1 && r.upload && !rd.clip) return "Cut the part";
    if (st.n === 3 && r.consent_confirmed) return "Two checks left";
    if (st.n === 5 && rd.steps_total) return `${rd.approved || 0} of ${rd.steps_total} approved`;
    if (st.n === 6) return rd.can_activate ? "Ready to use" : "Not yet";
    if (st.n === 7) return "After a person passes";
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
      ["Video", "Upload his first-person video and cut the part to teach."],
      ["Skill", "Name the job in plain words."],
      ["Consent", "Record his four answers, from a signed form in his language."],
      ["Hands", "Find his hands in every frame, on this laptop."],
      ["Steps", "Write the lesson, or let AI draft it if he said yes. A person approves every step."],
      ["Ready", "Put it in the demo."],
      ["Reaction", "The learner thanks him, and his reaction comes back."],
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

  function renderNav() {
    const n = S.rec ? S.step : 1;
    $("btn-back").disabled = n <= 1;
    $("btn-next").disabled = !S.rec || n >= 7;
    $("btn-next").textContent = n >= 7 || !S.rec ? "Next" : `Next: ${STEPS[n].name}`;
    if (!$("nav-note").dataset.msg) $("nav-note").textContent = S.rec ? `Step ${n} of 7` : "";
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
      card.prepend(h("div", { class: "eyebrow" }, h("b", { text: `Step ${n} of 7` }), h("span", { text: who })));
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
      navNote("Save or discard your step changes first, on step 5.");
      return;
    }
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
    S.step = Math.max(1, Math.min(7, n));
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
      if (S.selId === null) select(rec.id, 1);
      else navNote("The new video is uploaded. Find it in the list.");
    } catch (e) {
      S.uploading = null;
      S.uploadErr = e.message;
      renderStep();
    }
  }

  function viewUpload(card) {
    card.append(h("h2", { text: "Add a work video" }),
      h("p", { class: "lede", text: "Upload a first-person video of a skilled worker doing one job. Then you pick the part to teach, record his consent, and write the steps." }));
    const limits = h("div", { class: "drop-limits" });
    const drop = h("div", { class: "drop", tabindex: "0", role: "button", "aria-label": "Choose a work video", id: "drop-video" },
      svg(ICON.upload),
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

  function viewVideo(card, rec) {
    if (!rec) return viewUpload(card);
    card.append(h("h2", { text: "Video" }));
    if (rec.is_original || !rec.upload) {
      card.append(h("p", { class: "lede", text: "Prepared demo clip, cut earlier from a longer work session." }));
      if (rec.clip_url) card.append(player(rec.clip_url).wrap);
      card.append(h("p", { class: "meta", style: "margin-top: 10px", text: rec.clip_duration_s ? `${fmtLen(rec.clip_duration_s)} long.` : "" }));
      return {};
    }
    const u = rec.upload;
    const lim = S.list.limits;
    card.append(
      h("p", { class: "lede", text: "Pick the part a beginner should copy: one job, start to finish." }),
      h("p", { class: "meta", text: `${u.name}, ${fmtBytes(u.bytes)}, ${fmtLen(u.duration_s)} long, ${u.width} x ${u.height}${u.codec ? `, ${u.codec}` : ""}.` }));
    let t = S.trim[rec.id];
    if (!t) {
      t = S.trim[rec.id] = rec.trim
        ? { start: rec.trim.start, end: rec.trim.end, stereo: !!rec.trim.stereo_left }
        : { start: 0, end: round1(Math.min(u.duration_s, 60, lim.clip_max_s)), stereo: u.height > 0 && u.width / u.height >= 2.4 };
    }
    const prog = progress();
    const err = h("p", { class: "err", id: "cut-err" });
    const sec = h("div", { class: "section" }, h("h3", { text: "Pick the part to teach" }));
    card.append(sec);
    const startIn = h("input", { class: "time", type: "text", value: fmt(t.start), "aria-label": "Start time", id: "trim-start" });
    const endIn = h("input", { class: "time", type: "text", value: fmt(t.end), "aria-label": "End time", id: "trim-end" });
    const len = h("p", { class: "length", id: "trim-length" });
    const stereo = h("input", { type: "checkbox", checked: t.stereo, id: "trim-stereo" });
    const cutBtn = h("button", { class: "btn", type: "button", id: "btn-cut" }, "Cut this part");
    const busy = () => !!(S.rec && S.rec.job && S.rec.job.state === "running");
    if (rec.source_url) {
      const src = player(rec.source_url);
      sec.append(src.wrap, h("div", { class: "trim" },
        h("div", { class: "row" },
          h("button", { class: "btn ghost", type: "button", onclick: () => { t.start = round1(src.video.currentTime); sync(); } }, "Start here"),
          h("button", { class: "btn ghost", type: "button", onclick: () => { t.end = round1(src.video.currentTime); sync(); } }, "End here"),
          h("label", { class: "row" }, h("span", { class: "label", text: "From" }), startIn),
          h("label", { class: "row" }, h("span", { class: "label", text: "to" }), endIn)),
        len,
        h("label", { class: "check" }, stereo, h("span", { text: "Side by side stereo video: keep the left view" })),
        h("div", { class: "row" }, cutBtn,
          rec.trim ? h("span", { class: "hint", text: "Cutting again replaces the clip and clears the hand tracking." }) : null)));
    } else {
      sec.append(h("p", { class: "why", text: "Making a preview first, so you can pick the part." }));
    }
    sec.append(prog.wrap, err);
    if (rec.clip_url) {
      const cs = h("div", { class: "section" }, h("h3", { text: "The cut clip" }));
      cs.append(player(rec.clip_url).wrap);
      cs.append(h("p", { class: "meta", style: "margin-top: 10px", text: rec.trim
        ? `${fmtLen(rec.clip_duration_s)} long, from ${fmt(rec.trim.start)} to ${fmt(rec.trim.end)}${rec.trim.stereo_left ? ", left view" : ""}.`
        : `${fmtLen(rec.clip_duration_s)} long.` }));
      card.append(cs);
    }
    function check() {
      const L = t.end - t.start;
      const ok = isFinite(L) && L >= lim.clip_min_s && L <= lim.clip_max_s && t.start >= 0 && t.end <= u.duration_s + 0.05;
      len.textContent = "";
      len.append("Part length ", h("b", { text: isFinite(L) && L > 0 ? fmtLen(L) : "not set" }),
        `. Allowed ${fmtLen(lim.clip_min_s)} to ${fmtLen(lim.clip_max_s)}.`);
      len.classList.toggle("bad", !ok);
      cutBtn.disabled = !ok || busy();
      return ok;
    }
    function sync() {
      startIn.value = fmt(t.start);
      endIn.value = fmt(t.end);
      startIn.classList.remove("bad");
      endIn.classList.remove("bad");
      check();
    }
    function onTime(input, key) {
      const v = parseTime(input.value);
      if (!isFinite(v)) { input.classList.add("bad"); return; }
      t[key] = round1(Math.min(Math.max(0, v), u.duration_s));
      sync();
    }
    startIn.addEventListener("change", () => onTime(startIn, "start"));
    endIn.addEventListener("change", () => onTime(endIn, "end"));
    for (const i of [startIn, endIn]) i.addEventListener("keydown", (e) => { if (e.key === "Enter") i.blur(); });
    stereo.addEventListener("change", () => { t.stereo = stereo.checked; });
    cutBtn.addEventListener("click", async () => {
      if (!check()) return;
      err.textContent = "";
      cutBtn.disabled = true;
      try {
        mergeRec(await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/clip`, { start: t.start, end: t.end, stereo_left: t.stereo }));
      } catch (e) {
        err.textContent = e.message;
      } finally {
        check();
      }
    });
    check();
    return { update(r) { showJob(prog, err, r, ["preview", "clip"]); check(); } };
  }
  viewVideo.shape = (rec) => (rec ? `${!!rec.upload}|${rec.source_url}|${rec.clip_url}|${rec.is_original}|${JSON.stringify(rec.trim)}` : "new");

  // ---------------------------------------------------------------- 2 skill
  function viewSkill(card, rec) {
    card.append(h("h2", { text: "Skill" }),
      h("p", { class: "lede", text: "Name the job in plain words. It becomes the lesson title." }));
    const input = h("input", { type: "text", maxlength: "120", value: rec.title || "", id: "title",
      placeholder: "For example: fit the contacts into a switch housing" });
    const saved = h("span", { class: "saved" });
    const err = h("p", { class: "err" });
    card.append(h("label", { class: "field", style: "max-width: 760px" },
      h("span", { class: "label", text: "What does he do in this video?" }), input), saved, err);
    textSaver(input, "title", (v) => ({ title: v.trim() }), saved, err);
    return { update(r) { setIfIdle(input, "title", r.title || ""); } };
  }

  // ---------------------------------------------------------------- 3 consent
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
    card.append(
      h("div", { class: "grid2" },
        h("label", { class: "field" }, h("span", { class: "label", text: "Who asked him" }), by),
        h("label", { class: "field" }, h("span", { class: "label", text: "Date" }), on)),
      h("label", { class: "check" }, signed, h("span", { text: "He signed it in his own language" })));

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
    card.append(h("h3", { style: "margin-top: 18px", text: "What he agreed to" }), qs);

    const share = h("input", { type: "number", min: "0", max: "100", step: "1", inputmode: "numeric", id: "c-share" });
    card.append(h("div", { class: "field" }, h("span", { class: "label", text: "His share of earnings" }),
      h("div", { class: "share" }, share, h("span", { text: "%" }), h("span", { class: "mock", text: "Mockup. Not decided yet." }))));
    const owned = h("input", { type: "checkbox", id: "c-owned" });
    const priv = h("input", { type: "checkbox", id: "c-private" });
    card.append(
      h("label", { class: "check" }, owned, h("span", { text: "We own this recording. It was not filmed on a client's rig or delivered to a client." })),
      h("label", { class: "check" }, priv, h("span", { text: "I checked: no faces, screens, logos or documents in view" })));
    const status = h("p", { class: "status-line", id: "c-status" });
    const logList = h("ul", { id: "c-log" });
    card.append(status, saved, err, h("div", { class: "log" }, h("h3", { text: "Changes" }), logList));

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
          if (!items.length) logList.append(h("li", { text: "No changes yet." }));
          for (const e of items) logList.append(h("li", {}, h("time", { text: fmtWhen(e.at) }), e.change));
        }
      },
    };
  }

  // ---------------------------------------------------------------- 4 hands
  function viewHands(card, rec) {
    card.append(h("h2", { text: "Hands" }),
      h("p", { class: "lede", text: "MueKru finds his two hands in every frame, so the lesson and the robot side can follow them." }));
    const btn = h("button", { class: "btn", type: "button", id: "btn-hands" }, rec.hands ? "Find his hands again" : "Find his hands");
    const prog = progress();
    const err = h("p", { class: "err", id: "hands-err" });
    const result = h("p", { class: "result", id: "hands-result" });
    const meta = h("p", { class: "meta" });
    card.append(h("div", { class: "row" }, btn, h("span", { class: "hint", text: "Runs on this laptop. No internet." })),
      prog.wrap, err, result, meta);
    let pl = null;
    const covCanvas = h("canvas", { class: "cover-c", id: "hands-coverage" });
    const covWrap = h("div", { class: "cover" }, covCanvas,
      h("div", { class: "legend" },
        h("span", {}, h("i", { style: "background: #3f8f7c" }), "Hands found"),
        h("span", {}, h("i", { style: "background: #c98a12" }), "Some frames"),
        h("span", {}, h("i", { style: "background: #d9dcd6" }), "Not found"),
        h("span", { class: "cover-note", text: "One bar per second. Only a summary comes to this page, no hand positions." })));
    if (rec.clip_url) {
      pl = player(rec.clip_url, {});
      card.append(h("div", { class: "section" }, pl.wrap, covWrap));
    }
    btn.addEventListener("click", async () => {
      err.textContent = "";
      btn.disabled = true;
      try { mergeRec(await api("POST", `/api/rec/${encodeURIComponent(rec.id)}/hands`, {})); } catch (e) { err.textContent = e.message; renderStep(); }
    });
    let data = null;
    let dataKey = "";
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
    function loop() {
      raf = requestAnimationFrame(loop);
      drawCoverage(covCanvas, data, pl && pl.video);
    }
    raf = requestAnimationFrame(loop);
    return {
      update(r) {
        const running = !!(r.job && r.job.state === "running");
        btn.disabled = !r.clip_url || running;
        btn.textContent = r.hands ? "Find his hands again" : "Find his hands";
        showJob(prog, err, r, ["hands"]);
        if (r.hands && r.hands.frames_total) {
          result.textContent = `Hands found in ${pct(r.hands.frames_with_hands / r.hands.frames_total)} of frames, both hands in ${pct(r.hands.both / r.hands.frames_total)}.`;
        } else {
          result.textContent = r.clip_url ? "Not run yet." : "";
        }
        meta.textContent = !r.clip_url ? "Cut the clip first, on step 1."
          : r.has_3d ? "3D hand joints from the stereo cameras are ready too."
            : "2D hands only. 3D hands need the stereo cameras and their calibration.";
        loadHands(r);
      },
      leave() { cancelAnimationFrame(raf); },
    };
  }
  viewHands.shape = (rec) => (rec ? String(rec.clip_url) : "");

  // ---------------------------------------------------------------- 5 steps
  function viewSteps(card, rec) {
    card.append(h("h2", { text: "Steps" }),
      h("p", { class: "lede", text: "4 to 6 short steps a beginner can copy. AI can draft them, and a person checks and approves every step." }));

    // a) draft with AI
    const dtext = h("p", {});
    const dwhy = h("p", { class: "why", id: "draft-why" });
    const agree = h("input", { type: "checkbox", id: "draft-agree" });
    const agreeRow = h("label", { class: "check" }, agree, h("span", { text: "He agreed in writing to sending pictures to an AI service" }));
    const dbtn = h("button", { class: "btn", type: "button", disabled: true, id: "btn-draft" }, "Send and draft steps");
    const dprog = progress();
    const derr = h("p", { class: "err", id: "draft-err" });
    const dmsg = h("p", { class: "ok-msg", id: "draft-msg" });
    card.append(h("div", { class: "section" }, h("div", { class: "box" },
      h("h3", { text: "Draft with AI" }), dtext, dwhy, agreeRow,
      h("div", { class: "row" }, dbtn, h("span", { class: "hint", text: "This replaces the steps below. Needs the internet." })),
      dprog.wrap, derr, dmsg)));
    function refreshDraft(r) {
      const d = r.draft || {};
      const running = !!(r.job && r.job.state === "running");
      dtext.textContent = r.clip_url
        ? `Sends ${d.frames || 0} pictures from this clip, 2 a second, to an outside AI service. It sends back 4 to 6 steps in English and Thai. About $${(d.cost_usd || 0).toFixed(2)}.`
        : "Cut the clip first, on step 1.";
      dwhy.hidden = !!d.allowed;
      dwhy.textContent = d.allowed ? "" : (d.why_not ? `Not allowed yet: ${d.why_not}` : "Not allowed yet.");
      agreeRow.hidden = !d.allowed;
      dbtn.disabled = !d.allowed || !agree.checked || running;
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

    // b) write or edit the steps
    const countLine = h("span", { class: "count-line" });
    const ebox = h("div", { class: "box" }, h("h3", {}, "Write steps yourself", countLine));
    let pl = null;
    const tl = h("div", { class: "timeline" });
    if (rec.clip_url) { pl = player(rec.clip_url); ebox.append(pl.wrap, tl); }
    const rows = h("div", { class: "srows", id: "srows" });
    const addBtn = h("button", { class: "btn ghost", type: "button", id: "btn-add-step" }, "Add step");
    const saveBtn = h("button", { class: "btn", type: "button", id: "btn-save-steps" }, "Save steps");
    const discardBtn = h("button", { class: "btn ghost", type: "button" }, "Discard changes");
    const dirtyEl = h("span", { class: "dirty" });
    const ssaved = h("span", { class: "saved" });
    const serr = h("p", { class: "err", id: "steps-err" });
    ebox.append(rows, h("div", { class: "editor-foot" }, addBtn, saveBtn, discardBtn, dirtyEl, ssaved), serr);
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

    function markDirty() {
      S.stepsDirty = JSON.stringify(S.stepsDraft) !== S.stepsBase;
      dirtyEl.textContent = S.stepsDirty ? "Unsaved changes" : "";
      saveBtn.disabled = !S.stepsDirty;
      discardBtn.hidden = !S.stepsDirty;
      const n = S.stepsDraft.length;
      const ok = S.stepsDraft.filter((s) => s.reviewed).length;
      countLine.textContent = n ? `${n} step${n === 1 ? "" : "s"}, ${ok} approved` : "";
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
      });
      pl.video.addEventListener("loadedmetadata", renderTimeline);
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
    function renderRows() {
      rows.textContent = "";
      if (!S.stepsDraft.length) rows.append(h("p", { class: "why", text: "No steps yet. Draft them with AI, or add them one by one." }));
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
    saveBtn.addEventListener("click", async () => {
      serr.textContent = "";
      for (const [i, s] of S.stepsDraft.entries()) {
        if (!(s.en || "").trim()) { serr.textContent = `Step ${i + 1}: write the instruction in English.`; return; }
        if (!(s.start < s.end)) { serr.textContent = `Step ${i + 1}: the start must be before the end.`; return; }
      }
      saveBtn.disabled = true;
      try {
        const r = await api("PUT", `/api/rec/${encodeURIComponent(rec.id)}/steps`, { steps: S.stepsDraft });
        S.stepsDirty = false;
        S.stepsFor = null;
        mergeRec(r);
        flash(ssaved, "Saved");
      } catch (e) {
        serr.textContent = e.message;
        markDirty();
      }
    });
    discardBtn.addEventListener("click", () => {
      S.stepsDraft = JSON.parse(S.stepsBase);
      serr.textContent = "";
      dmsg.textContent = "";
      renderRows();
    });
    renderRows();

    let lastDraftJob = rec.job && rec.job.kind === "draft" ? rec.job.finished : null;
    return {
      update(r) {
        refreshDraft(r);
        showJob(dprog, derr, r, ["draft"]);
        const j = r.job;
        if (j && j.kind === "draft" && j.state === "done" && j.finished !== lastDraftJob) {
          lastDraftJob = j.finished;
          dmsg.textContent = S.stepsDirty ? "The AI draft is ready. Discard your changes to see it." : "The AI draft is ready. Check every step before you approve it.";
        }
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
        addBtn.disabled = !r.clip_url;
      },
    };
  }
  viewSteps.shape = (rec) => (rec ? String(rec.clip_url) : "");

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
      h("p", { class: "lede", text: rec.active ? "This recording is in the demo." : "Check everything, then put it in the demo." }));
    const items = [
      [rd.clip, "Clip cut"],
      [rd.steps, rd.steps_total ? `Steps written: ${rd.steps_total}` : "Steps written"],
      [rd.steps_total > 0 && rd.approved === rd.steps_total, `Steps approved by a person: ${rd.approved || 0} of ${rd.steps_total || 0}`],
      [rd.hands, "Hands found"],
      [rd.consent, "Consent recorded"],
      [rd.owned, "We own this recording"],
      [rd.no_private, "No faces, screens, logos or documents in view"],
    ];
    card.append(h("ul", { class: "checklist", id: "ready-list" }, items.map(([ok, text]) =>
      h("li", { class: ok ? "" : "no" }, h("span", { class: `mark ${ok ? "done" : "needs"}` }, ok ? svg(ICON.check) : null), text))));

    const c = rec.consent || {};
    const ans = (v) => (v === "yes" ? "Yes" : v === "no" ? "No" : "Not asked");
    const dl = h("dl", { class: "summary" });
    const add = (k, v, no) => dl.append(h("dt", { text: k }), h("dd", { class: no ? "no" : "", text: v }));
    add("Teach people", ans(c.people), c.people === "no");
    add("AI drafting", ans(c.ai), c.ai === "no");
    add("Robots, after a person", ans(c.robots), c.robots === "no");
    add("Name and face", c.face === "yes" ? `Yes${rec.worker && rec.worker.name ? `, ${rec.worker.name}` : ""}` : c.face === "no" ? "No, hands only" : "Not asked, hands only", false);
    add("His share", c.share_pct == null ? "Not set, mockup" : `${c.share_pct}%, mockup`, false);
    card.append(h("h3", { text: "What he agreed to" }), dl);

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
      if (!rd.can_activate && (rd.why_not || []).length) {
        card.append(h("ul", { class: "why-list" }, rd.why_not.map((w) => h("li", { text: w }))));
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

  // ---------------------------------------------------------------- 7 reaction
  function viewReaction(card, rec) {
    card.append(h("h2", { text: "Reaction" }),
      h("p", { class: "lede", text: "Close the loop. The learner thanks him, and his reaction comes back to the demo." }));

    // a) thank the worker
    const ok = h("input", { type: "checkbox", id: "thanks-ok" });
    const camVideo = h("video", { class: "live", muted: true, playsinline: true, autoplay: true });
    const cam = h("div", { class: "cam", hidden: true }, h("div", { class: "stage" }, camVideo));
    const take = h("div", { class: "cam", hidden: true, id: "thanks-take" });
    const onBtn = h("button", { class: "btn ghost", type: "button", id: "btn-cam-on" }, svg(ICON.camera), "Turn on the camera");
    const recBtn = h("button", { class: "btn", type: "button", id: "btn-rec", hidden: true }, "Record");
    const stopBtn = h("button", { class: "btn", type: "button", id: "btn-stop", hidden: true }, "Stop");
    const saveBtn = h("button", { class: "btn", type: "button", id: "btn-save-thanks", hidden: true }, "Save this clip");
    const againBtn = h("button", { class: "btn ghost", type: "button", hidden: true }, "Record again");
    const offBtn = h("button", { class: "btn ghost", type: "button", id: "btn-cam-off", hidden: true }, "Turn off the camera");
    const count = h("span", { class: "countdown" });
    const tprog = progress();
    const terr = h("p", { class: "err", id: "thanks-err" });
    const tlist = h("ul", { class: "clips", id: "thanks-list" });
    card.append(h("div", { class: "section" }, h("div", { class: "box" },
      h("h3", { text: "Thank the worker" }),
      h("p", { text: "After a learner passes, record a short thank you from them. 30 seconds at most." }),
      h("label", { class: "check" }, ok, h("span", { text: "The learner agrees to be filmed and for this clip to go to the worker." })),
      cam, take,
      h("div", { class: "row", style: "margin-top: 12px" }, onBtn, recBtn, stopBtn, saveBtn, againBtn, offBtn, count),
      tprog.wrap, terr,
      h("p", { class: "hint", text: "Send this to your field team. They show it to him and film his reaction." }),
      tlist)));

    let stream = null;
    let mr = null;
    let chunks = [];
    let blob = null;
    let timer = 0;
    let uploadingThanks = false;
    function camState() {
      const on = !!stream;
      const recording = !!(mr && mr.state === "recording");
      onBtn.hidden = on || !!blob;
      onBtn.disabled = !ok.checked;
      recBtn.hidden = !on || recording || !!blob;
      recBtn.disabled = !ok.checked;
      stopBtn.hidden = !recording;
      saveBtn.hidden = !blob || recording;
      saveBtn.disabled = !ok.checked || uploadingThanks;
      againBtn.hidden = !blob || recording;
      offBtn.hidden = !on || recording;
      cam.hidden = !on || !!blob;
      take.hidden = !blob;
    }
    function stopCam() {
      if (mr && mr.state === "recording") mr.stop();
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null;
      camVideo.srcObject = null;
      clearInterval(timer);
      count.textContent = "";
      camState();
    }
    ok.addEventListener("change", camState);
    onBtn.addEventListener("click", async () => {
      terr.textContent = "";
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { terr.textContent = "This browser cannot use the camera here."; return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
        camVideo.srcObject = stream;
        camVideo.play().catch(() => {});
      } catch (e) {
        stream = null;
        terr.textContent = `Could not open the camera: ${e.message || e.name}`;
      }
      camState();
    });
    offBtn.addEventListener("click", stopCam);
    recBtn.addEventListener("click", () => {
      if (!stream || !ok.checked) return;
      const mime = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
        .find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
      if (!mime) { terr.textContent = "This browser cannot record video."; return; }
      terr.textContent = "";
      chunks = [];
      blob = null;
      mr = new MediaRecorder(stream, { mimeType: mime });
      mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      mr.onstop = () => {
        clearInterval(timer);
        count.textContent = "";
        blob = new Blob(chunks, { type: "video/webm" });
        take.textContent = "";
        const v = h("video", { src: URL.createObjectURL(blob), controls: true, playsinline: true });
        take.append(h("div", { class: "stage" }, v));
        camState();
      };
      mr.start(250);
      const tEnd = Date.now() + 30000;
      timer = setInterval(() => {
        const left = Math.max(0, Math.ceil((tEnd - Date.now()) / 1000));
        count.textContent = `${fmtLen(left)} left`;
        if (left <= 0 && mr && mr.state === "recording") mr.stop();
      }, 200);
      camState();
    });
    stopBtn.addEventListener("click", () => { if (mr && mr.state === "recording") mr.stop(); });
    againBtn.addEventListener("click", () => { blob = null; take.textContent = ""; camState(); });
    saveBtn.addEventListener("click", async () => {
      if (!blob || !ok.checked) return;
      terr.textContent = "";
      uploadingThanks = true;
      camState();
      try {
        const r = await sendFile(`/api/rec/${encodeURIComponent(rec.id)}/thanks?name=thanks.webm&learner_ok=1`, blob, "video/webm",
          (p) => tprog.set(p, `Uploading ${pct(p)}`));
        tprog.hide();
        blob = null;
        take.textContent = "";
        mergeRec(r);
      } catch (e) {
        tprog.hide();
        terr.textContent = e.message;
      } finally {
        uploadingThanks = false;
        camState();
      }
    });

    let thanksKey = null;
    function renderThanks(r) {
      const key = JSON.stringify(r.thanks || []);
      if (key === thanksKey) return;
      thanksKey = key;
      tlist.textContent = "";
      for (const t of r.thanks || []) {
        const v = h("video", { src: t.url, controls: true, playsinline: true, preload: "metadata" });
        v.addEventListener("loadedmetadata", () => applyRate(v));
        const del = h("button", { class: "btn small danger", type: "button" }, "Remove");
        twoClick(del, "Remove for good?", async () => {
          try { mergeRec(await api("POST", `/api/rec/${encodeURIComponent(r.id)}/thanks/delete`, { n: t.n })); } catch (e) { terr.textContent = e.message; }
        });
        tlist.append(h("li", {}, v, h("div", { class: "clip-meta" },
          h("b", { text: `Thank you ${t.n}` }),
          h("span", { class: "meta", text: `${fmtLen(t.duration_s)} long, ${fmtWhen(t.at)}` }),
          h("div", { class: "row" },
            h("a", { class: "btn small ghost", href: t.url, download: `muekru-thank-you-${t.n}.webm` }, "Download"),
            del))));
      }
    }

    // b) his reaction
    const rbody = h("div", { id: "reaction-body" });
    const rprog = progress();
    const rerr = h("p", { class: "err", id: "reaction-err" });
    card.append(h("div", { class: "section" }, h("div", { class: "box" }, h("h3", { text: "His reaction" }), rbody, rprog.wrap, rerr)));
    let reactUploading = false;
    async function uploadReaction(id, file, face) {
      if (reactUploading) return;
      rerr.textContent = "";
      reactUploading = true;
      try {
        const r = await sendFile(`/api/rec/${encodeURIComponent(id)}/reaction?name=${encodeURIComponent(file.name)}&face=${face}`,
          file, file.type || "application/octet-stream", (p) => rprog.set(p, `Uploading ${pct(p)}`));
        rprog.hide();
        mergeRec(r);
      } catch (e) {
        rprog.hide();
        rerr.textContent = e.message;
      } finally {
        reactUploading = false;
      }
    }
    let reactKey = null;
    function renderReaction(r) {
      const faceYes = (r.consent || {}).face === "yes";
      const key = JSON.stringify([r.reaction, faceYes]);
      if (key === reactKey) return;
      reactKey = key;
      releaseMedia(rbody);
      rbody.textContent = "";
      S.onReactionFile = null;
      if (r.reaction) {
        const pl = player(r.reaction.url);
        pl.wrap.classList.add("reaction-player");
        const del = h("button", { class: "btn danger", type: "button", id: "btn-reaction-remove" }, "Remove");
        twoClick(del, "Remove for good?", async () => {
          releaseMedia(pl.wrap); // before the server deletes the file
          try { mergeRec(await api("POST", `/api/rec/${encodeURIComponent(r.id)}/reaction/delete`, {})); }
          catch (e) { rerr.textContent = e.message; reactKey = null; renderReaction(S.rec || r); }
        });
        rbody.append(pl.wrap,
          h("p", { class: "hint", text: "It plays on the Thanks screen when this recording is in the demo." }),
          h("div", { class: "row", style: "margin-top: 10px" }, del));
        return;
      }
      rbody.append(h("p", { text: "When the field team sends his reaction video, add it here. It plays on the Thanks screen when this recording is in the demo." }));
      let noFace = null;
      if (!faceYes) {
        noFace = h("input", { type: "checkbox", id: "reaction-noface" });
        rbody.append(h("p", { class: "why", text: "He has not agreed to show his face." }),
          h("label", { class: "check" }, noFace, h("span", { text: "His face is not in it (only hands or voice)" })));
      }
      const drop = h("div", { class: "drop small", tabindex: "0", role: "button", "aria-label": "Choose his reaction video", id: "drop-reaction" },
        svg(ICON.upload),
        h("div", { class: "drop-title", text: "Choose his reaction video" }),
        h("div", { class: "drop-note", text: "Stays on this laptop." }));
      const sync = () => drop.classList.toggle("disabled", !!(noFace && !noFace.checked));
      if (noFace) noFace.addEventListener("change", sync);
      sync();
      S.onReactionFile = (file) => {
        if (noFace && !noFace.checked) { rerr.textContent = "Tick the box first: his face is not in it."; return; }
        uploadReaction(r.id, file, faceYes ? "yes" : "no_face");
      };
      wireDrop(drop, (f) => S.onReactionFile && S.onReactionFile(f), $("file-reaction"));
      rbody.append(drop);
    }

    camState();
    return {
      update(r) {
        if (!uploadingThanks) showJob(tprog, terr, r, ["thanks"]);
        if (!reactUploading) showJob(rprog, rerr, r, ["reaction"]);
        renderThanks(r);
        renderReaction(r);
      },
      leave() { stopCam(); S.onReactionFile = null; },
    };
  }

  const VIEWS = { 1: viewVideo, 2: viewSkill, 3: viewConsent, 4: viewHands, 5: viewSteps, 6: viewReady, 7: viewReaction };

  // ---------------------------------------------------------------- page wiring
  $("btn-new").addEventListener("click", () => select(null, 1));
  document.querySelectorAll(".screens a[data-screen]").forEach((a) => a.addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await fetch("/api/screen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screen: Number(a.dataset.screen) }) });
    } catch (err) { /* the app opens on its current screen */ }
    location.href = "/";
  }));
  $("btn-back").addEventListener("click", () => go(S.step - 1));
  $("btn-next").addEventListener("click", () => go(S.step + 1));
  $("file-video").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (f) startUpload(f);
  });
  $("file-reaction").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (f && S.onReactionFile) S.onReactionFile(f);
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
      S.step = Math.max(1, Math.min(7, Number(p.get("step")) || 1));
    }
  })();

  renderAll();
  pollLoop();
})();
