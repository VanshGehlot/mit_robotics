"use strict";
/* Trainer hub: list recordings on this laptop, open Add a recording. */
(() => {
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pct = (x) => `${Math.round((isFinite(x) ? x : 0) * 100)}%`;

  function fmtBytes(b) {
    if (!isFinite(b)) return "";
    if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
    if (b >= 1e6) return `${Math.round(b / 1e6)} MB`;
    return `${Math.max(1, Math.round(b / 1e3))} KB`;
  }

  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return e;
  }

  const JOB_LABEL = {
    preview: "Making a preview", clip: "Preparing the video", hands: "Finding his hands",
    draft: "Drafting the steps",
  };

  // The same 6 steps, in the same order, as Add a recording (onboard.js STEPS).
  const STEPS = [
    { n: 1, done: (r) => !!(r.ready && r.ready.clip) && !!(r.title || "").trim() },
    { n: 2, done: (r) => !!(((r.consent_confirmed && r.checks && r.checks.owned && r.checks.no_private) || (r.ready && r.ready.simulated)) && r.ready && r.ready.hands) },
    { n: 3, done: (r) => !!(r.ready && r.ready.languages) },
    { n: 4, optional: true, done: () => true },  // MueKru engine: a replay, never a task
    { n: 5, done: (r) => !!(r.ready && r.ready.steps && r.ready.steps_total > 0 && (r.ready.approved === r.ready.steps_total || r.ready.simulated)) },
    { n: 6, optional: true, done: (r) => !!(r.sample && r.sample.id) },
    { n: 7, done: (r) => !!r.active },
  ];

  function firstNeeded(r) {
    const last = STEPS.length;
    const st = STEPS.find((s) => s.n < last && !s.optional && !s.done(r));
    return st ? st.n : last;
  }

  function statusLine(r) {
    const j = r.job;
    if (j && j.state === "running") return `${JOB_LABEL[j.kind] || "Working"}${j.progress != null ? ` ${pct(j.progress)}` : ""}`;
    const rd = r.ready || {};
    if (!rd.clip) return r.upload || r.is_original ? "Video added" : "Needs a video";
    if (rd.simulated) return r.active ? "In the demo" : rd.can_activate ? "Ready to use" : ((rd.why_not && rd.why_not[0]) || "In progress");
    if (!rd.consent) return "Needs consent";
    if (!rd.hands) return "Needs hand tracking";
    if (!rd.languages) return "Needs languages";
    if (!rd.steps) return "Needs steps";
    if (rd.steps_total && rd.approved < rd.steps_total) return `Steps approved: ${rd.approved} of ${rd.steps_total}`;
    if (!rd.owned || !rd.no_private) return "Needs the two checks";
    if (rd.can_activate) return r.active ? "Ready" : "Ready to use";
    return (rd.why_not && rd.why_not[0]) || "In progress";
  }

  // His video with hand pose, captions and narration: the thumbnail or "Watch" opens it.
  const canWatch = (r) => !!(r.ready && r.ready.clip && r.ready.steps_total > 0);
  function watchRec(r) {
    location.href = `/static/watch.html#rec=${encodeURIComponent(r.id)}`;
  }

  function openRec(r) {
    const step = firstNeeded(r);
    location.href = `/onboard#rec=${encodeURIComponent(r.id)}&step=${step}`;
  }

  let list = null;
  let listKey = "";

  function renderList() {
    const box = $("rec-list");
    const recs = (list && list.recordings) || [];
    const key = JSON.stringify(recs.map((r) => [r.id, r.title, r.poster_url, r.active, statusLine(r), r.job && r.job.state, canWatch(r)]));
    if (key === listKey) return;
    listKey = key;
    box.textContent = "";
    if (!recs.length) {
      box.append(h("p", { class: "hub-empty", text: "No recordings yet. Add a work video to get started." }));
      return;
    }
    for (const r of recs) {
      const busy = r.job && r.job.state === "running";
      box.append(h("button", {
        class: "rec-card", type: "button", "data-id": r.id,
        onclick: (e) => {
          const t = e.target;
          const watch = canWatch(r) && t && t.closest && (t.classList.contains("thumb") || t.closest(".rec-watch"));
          return watch ? watchRec(r) : openRec(r);
        },
      },
      r.poster_url ? h("img", { class: "thumb", src: r.poster_url, alt: "" }) : h("div", { class: "thumb" }),
      h("div", { class: "rec-text" },
        h("div", { class: "rec-name", text: r.is_original ? "Demo recording" : (r.title || "Untitled") }),
        h("div", { class: `rec-status${busy ? " busy" : ""}`, text: statusLine(r) }),
        canWatch(r) ? h("span", { class: "rec-watch", title: "His video with hand pose, captions and narration" }, "Watch with narration") : null,
        r.active ? h("span", { class: "rec-active", text: "In the demo" }) : null)));
    }
  }

  async function refresh() {
    const r = await fetch("/api/rec");
    let d = null;
    try { d = await r.json(); } catch (e) { d = null; }
    if (!r.ok) throw new Error((d && d.error) || "The app did not answer");
    list = d;
    const conn = $("conn");
    if (conn) conn.hidden = true;
    renderList();
    const freeEl = $("free");
    if (freeEl && list.free_bytes) freeEl.textContent = `${fmtBytes(list.free_bytes)} free on this laptop.`;
  }

  async function pollLoop() {
    for (;;) {
      try { await refresh(); $("list-err").textContent = ""; }
      catch (e) {
        if ($("conn")) $("conn").hidden = false;
        $("list-err").textContent = e.message;
      }
      await sleep(2000);
    }
  }

  pollLoop();
})();