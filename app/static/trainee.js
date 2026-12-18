"use strict";
/* A trainee's own screen: /trainee/<id>.
   It shows the step this trainee is on and lets them move to the next step or go
   back one (the same place the trainer sets in the Device hub). It reads only this
   trainee's place (/api/devices/trainee), never the shared demo state in
   /api/state, so it never moves with another trainee or with the stage screen. */
(() => {
  const $ = (id) => document.getElementById(id);
  const POLL_MS = 1000;
  const tid = decodeURIComponent(location.pathname.replace(/^\/trainee\/?/, "").split("/")[0] || "")
    || new URLSearchParams(location.search).get("id") || "";
  let stepKey = "";
  let range = { start: 0, end: 0 };
  let step = { index: 0, total: 0, done: false };
  let moving = false;

  async function get(path) {
    const r = await fetch(path, { cache: "no-store" });
    let d = null;
    try { d = await r.json(); } catch (e) { d = null; }
    if (!r.ok) throw new Error((d && d.error) || "The app did not answer");
    return d;
  }

  function empty(text) {
    $("lesson").hidden = true;
    $("empty").hidden = false;
    $("empty").textContent = text;
  }

  function render(d) {
    $("who").textContent = d.trainee.name || "Trainee";
    if (!d.session) {
      empty("You are not in a session yet. Your trainer will add you.");
      return;
    }
    $("empty").hidden = true;
    $("lesson").hidden = false;

    const st = d.step;
    const L = d.lesson;
    $("lesson-title").textContent = L.count > 1 ? `Lesson ${L.number} of ${L.count}: ${L.title}` : L.title;
    $("rehearsal").hidden = !(L.open && L.rehearsal);
    $("locked").hidden = L.open;
    $("locked").textContent = L.open ? "" : (L.why || "This lesson is not open.");
    $("step-no").textContent = st.total ? (st.done ? `Done — all ${st.total} steps` : `Step ${st.number} of ${st.total}`) : "";
    $("desc").textContent = st.total ? (st.done ? "All steps finished." : (st.description || "This step has no words yet.")) : (L.open ? "This lesson has no steps yet." : "");
    $("desc-th").textContent = st.th || "";

    const a = d.live && d.live.alert;
    $("alert").hidden = !a;
    if (a) {
      $("alert").textContent = a.text;
      $("alert").dataset.level = String(a.level || 1);
    }

    // the teacher's clip loops on the current step only
    const video = $("clip");
    if (d.clip_url && video.dataset.src !== d.clip_url) {
      video.dataset.src = d.clip_url;
      if (d.poster_url) video.poster = d.poster_url;
      video.src = d.clip_url;
      video.load();
    } else if (!d.clip_url && video.dataset.src) {
      video.pause();
      video.removeAttribute("src");
      video.removeAttribute("poster");
      video.dataset.src = "";
      video.load();
    }
    range = { start: Number(st.start) || 0, end: Number(st.end) || 0 };
    step = { index: Number(st.index) || 0, total: Number(st.total) || 0, done: !!st.done };
    updateNav();
    const key = `${L.rid}:${st.index}:${st.done ? 1 : 0}:${d.clip_url || ""}`;
    if (key !== stepKey) {
      stepKey = key;
      if (video.readyState >= 1) seekAndPlay();
    }
  }

  function updateNav() {
    const has = step.total > 0;
    $("step-nav").hidden = !has;
    $("step-back").disabled = moving || !has || (!step.done && step.index <= 0);
    $("step-next").disabled = moving || !has || step.done;   // Next on the last step finishes
  }

  async function move(delta) {
    if (moving || !tid) return;
    moving = true;
    $("nav-err").hidden = true;
    updateNav();
    try {
      const r = await fetch("/api/devices/step", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trainee_id: tid, delta }),
      });
      let out = null;
      try { out = await r.json(); } catch (e) { out = null; }
      if (!r.ok) throw new Error((out && out.error) || "Could not move to that step");
      $("conn").hidden = true;
      render(await get(`/api/devices/trainee?id=${encodeURIComponent(tid)}`));
    } catch (e) {
      $("nav-err").textContent = e.message || "Could not move to that step";
      $("nav-err").hidden = false;
    } finally {
      moving = false;
      updateNav();
    }
  }

  $("step-back").addEventListener("click", () => move(-1));
  $("step-next").addEventListener("click", () => move(1));

  function seekAndPlay() {
    const video = $("clip");
    try { video.currentTime = range.start; } catch (e) { /* not seekable yet */ }
    video.play().catch(() => { /* autoplay may wait for a click */ });
  }

  const video = $("clip");
  video.addEventListener("loadedmetadata", seekAndPlay);
  video.addEventListener("timeupdate", () => {
    if (range.end > range.start && (video.currentTime >= range.end || video.currentTime < range.start - 0.5)) {
      try { video.currentTime = range.start; } catch (e) { /* ignore */ }
    }
  });
  video.addEventListener("ended", seekAndPlay);

  let refreshing = false;
  let refreshAgain = false;

  async function refresh() {
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    do {
      refreshAgain = false;
      try {
        const d = await get(`/api/devices/trainee?id=${encodeURIComponent(tid)}`);
        $("conn").hidden = true;
        render(d);
      } catch (e) {
        if (/No such trainee/.test(e.message)) { empty("This trainee account is gone."); refreshing = false; return; }
        $("conn").hidden = false;
      }
    } while (refreshAgain);
    refreshing = false;
  }

  async function poll() {
    for (;;) {
      await refresh();
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  function watchChanges() {
    if (!window.EventSource) return;
    const es = new EventSource("/api/devices/events");
    es.onmessage = () => refresh();
  }

  if (!tid) empty("This page needs a trainee: /trainee/<id>.");
  else { watchChanges(); poll(); }
})();
