"use strict";
/* Step grid: /lesson/trainee?id=<trainee id>. One card per lesson step, each with the
   teacher's recording clip for that step and the step's words; the current step is
   highlighted and plays. Clicking a card moves the trainee to that step. */
(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let tid = params.get("id") || "";
  let data = null;
  let gridSig = "";
  let cards = [];          // [{ el, video, start, end, number }]

  function fmtTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  }
  function showErr(e) { $("err").textContent = (e && e.message) || String(e); }
  function clearErr() { $("err").textContent = ""; }

  async function api(method, path, body) {
    const opts = { method, headers: {}, cache: "no-store" };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(path, opts);
    let d = null;
    try { d = await r.json(); } catch (e) { d = null; }
    if (!r.ok) throw new Error((d && d.error) || "The app did not answer");
    return d;
  }

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "text") node.textContent = v;
      else if (k === "class") node.className = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid);
    }
    return node;
  }

  function playCard(card, active) {
    const v = card.video;
    if (!v) return;
    if (active) {
      if (v.readyState >= 1 && (v.currentTime < card.start - 0.3 || v.currentTime > card.end)) {
        try { v.currentTime = card.start; } catch (e) { /* not seekable yet */ }
      }
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    } else if (!v.paused) {
      v.pause();
    }
  }

  function updateCurrent(number) {
    for (const card of cards) {
      const on = card.number === number;
      card.el.classList.toggle("on", on);
      const badge = card.el.querySelector(".step-current-badge");
      if (badge) badge.hidden = !on;
      playCard(card, on);
    }
  }

  function buildGrid(d) {
    const grid = $("step-grid");
    grid.textContent = "";
    cards = [];
    if (!d.clip_url) {
      grid.append(el("div", { class: "card grid-empty" },
        el("p", { class: "empty", text: d.lesson && d.lesson.open === false
          ? (d.lesson.why || "This lesson is not open.")
          : "This lesson has no steps yet." })));
      return;
    }
    if (!(d.steps || []).length) {
      grid.append(el("div", { class: "card grid-empty" }, el("p", { class: "empty", text: "No steps yet." })));
      return;
    }
    for (const s of d.steps) {
      const video = el("video", { class: "step-clip", muted: true, loop: true, playsinline: true, preload: "metadata",
        src: d.clip_url, poster: d.poster_url || "" });
      const card = el("article", { class: "step-card", tabindex: "0", role: "button",
        title: `Move the trainee to Step ${s.number}`,
        onclick: () => setStep(s.number),
        onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setStep(s.number); } } },
        el("div", { class: "step-card-head" },
          el("span", { class: "step-num", text: `Step ${s.number}` }),
          el("span", { class: "step-current-badge", text: "Current", hidden: true })),
        el("div", { class: "step-clip-box" }, video),
        el("p", { class: "step-card-text", text: s.description || "No words yet" }),
        s.th ? el("p", { class: "step-card-th", lang: "th", text: s.th }) : null,
        el("p", { class: "small muted", text: `Recording ${fmtTime(s.start)} – ${fmtTime(s.end)}` }));
      const entry = { el: card, video, start: Number(s.start) || 0, end: Number(s.end) || 0, number: s.number };
      video.addEventListener("loadedmetadata", () => {
        try { video.currentTime = entry.start; } catch (e) { /* ignore */ }
      });
      video.addEventListener("timeupdate", () => {
        if (entry.end > entry.start && (video.currentTime >= entry.end - 0.04 || video.currentTime < entry.start - 0.5)) {
          try { video.currentTime = entry.start; } catch (e) { /* ignore */ }
        }
      });
      cards.push(entry);
      grid.append(card);
    }
  }

  function render(d) {
    data = d;
    $("g-session").textContent = d.session ? d.session.title : (d.trainee.name || d.trainee.id);
    $("g-title").textContent = (d.lesson && d.lesson.title) || "Steps & recordings";
    $("g-detail").href = `/lesson/trainees?id=${encodeURIComponent(d.trainee.id)}`;
    const n = (d.steps || []).length;
    $("g-note").textContent = n
      ? `${d.trainee.name || d.trainee.id} · ${d.step.done ? "Done" : `Step ${d.step.number || 1} of ${d.step.total || n}`} · click a card to move the trainee to that step.`
      : "Every step of the lesson beside its clip from the teacher's recording.";
    const sig = JSON.stringify([d.trainee.id, d.lesson, d.clip_url, d.poster_url, d.steps]);
    if (sig !== gridSig) { gridSig = sig; buildGrid(d); }
    updateCurrent(d.step.number || 0);
  }

  async function setStep(number) {
    if (!tid) return;
    try {
      await api("POST", "/api/devices/step", { trainee_id: tid, step: number });
      clearErr();
      render(await api("GET", `/api/devices/trainee?id=${encodeURIComponent(tid)}`));
    } catch (e) { showErr(e); }
  }

  async function pickTrainee() {
    try {
      const ov = await api("GET", "/api/devices");
      for (const s of ov.sessions || []) {
        for (const p of s.attendees || []) if (p.id) return p.id;
      }
    } catch (e) { /* shown by caller */ }
    return "";
  }

  async function loop() {
    try {
      if (!tid) {
        tid = await pickTrainee();
        if (!tid) {
          $("g-note").textContent = "No trainee yet. Make a session on /devices, or add ?id=<trainee id> to this address.";
          return;
        }
      }
      render(await api("GET", `/api/devices/trainee?id=${encodeURIComponent(tid)}`));
      clearErr();
    } catch (e) { showErr(e); }
  }

  loop();
  setInterval(loop, 2000);
})();
