"use strict";
/* The teacher's tap, main app side. Does nothing unless the server runs with --tap:
   it asks /api/tap/status once and stops on "off" (or on a server without the tap).

   On screen 3, when it is on:
     Space   take the photo of the part in the square (the learner agrees first)
     W       the trainer sends the tap by hand ("Trainer's tap")
     Q       stop the band now
   It never ticks a step. The trainer presses T. */
(() => {
  let on = false, camOpen = false;
  window.MueKruTap = { active: () => on && camOpen };

  const $el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let st = null, busy = false, herUrl = "", runId = null, noteTimer = 0;
  let pill = null, note = null, full = null, notice = null;

  async function api(path, body, ms) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms || 8000);
    try {
      const r = await fetch(path, body === undefined ? { cache: "no-store", signal: ctl.signal }
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
      const d = await r.json().catch(() => null);
      return { ok: r.ok, status: r.status, body: d };
    } catch (e) { return { ok: false, status: 0, body: null }; }
    finally { clearTimeout(timer); }
  }

  function load(tag, attrs) {
    return new Promise((resolve) => {
      const e = Object.assign(document.createElement(tag), attrs);
      e.onload = () => resolve(true); e.onerror = () => resolve(false);
      document.head.appendChild(e);
    });
  }

  const cam = () => window.MueKruTapCam;
  const onScreen3 = () => { const s = document.querySelector("section.screen.active"); return !!s && s.dataset.screen === "3"; };
  const coachLive = () => !!(window.MueKruCoachUI && typeof window.MueKruCoachUI.isLive === "function" && window.MueKruCoachUI.isLive());
  const lang = () => (st && st.language) || "en";

  function forgetPhoto() { if (herUrl) URL.revokeObjectURL(herUrl); herUrl = ""; }
  function closeCam() { if (cam()) cam().close(); camOpen = false; }
  function closeFull() { if (full) { full.remove(); full = null; } }
  function closeNote() { clearTimeout(noteTimer); if (note) { note.remove(); note = null; } }

  // ---- small label on screen 3 ----
  function drawPill() {
    if (!pill) { pill = $el("div", "tap-pill"); document.body.appendChild(pill); }
    pill.hidden = !onScreen3() || !!full || !!notice;
    pill.textContent = "";
    pill.appendChild($el("b", "", busy ? "Checking the part" : "Camera check"));
    if (!busy) pill.appendChild($el("span", "tap-key", st && st.ready ? "Space" : "not set up"));
    if (st && st.band && !st.band.connected) pill.appendChild($el("span", "tap-band-off", "Band off"));
  }

  function showNote(main, sub, who, cls, ms) {
    closeNote();
    note = $el("div", `tap-note ${cls || ""}`);
    note.appendChild($el("div", "tap-main", main));
    if (sub) note.appendChild($el("div", "tap-sub", sub));
    if (who) note.appendChild($el("div", "tap-who", who));
    document.body.appendChild(note);
    noteTimer = setTimeout(closeNote, ms || 6000);
  }

  // ---- the camera notice: she agrees before the first photo ----
  function showNotice() {
    if (notice) return;
    const l = lang(), texts = (st && st.notice) || {};
    notice = $el("div", "tap-notice");
    const card = $el("div", "tap-card");
    const big = $el("div", "tap-big", texts[l] || texts.en || "");
    big.lang = l;
    card.appendChild(big);
    if (l !== "en") card.appendChild($el("div", "tap-en", texts.en || ""));
    const btns = $el("div", "tap-btns");
    const yes = $el("button", "", { th: "ตกลง", my: "သဘောတူသည်", en: "I agree" }[l] || "I agree");
    const no = $el("button", "no", { th: "ไม่", my: "မလုပ်ပါ", en: "No" }[l] || "No");
    yes.addEventListener("click", () => answer(true));
    no.addEventListener("click", () => answer(false));
    btns.append(yes, no);
    card.appendChild(btns);
    card.appendChild($el("div", "tap-hint", "Y agree   N no"));
    notice.appendChild(card);
    document.body.appendChild(notice);
    drawPill();
  }
  async function answer(yes) {
    if (notice) { notice.remove(); notice = null; }
    if (!yes) { await api("/api/tap/agree", { ok: false }); closeCam(); await refresh(); return; }
    const r = await api("/api/tap/agree", { ok: true });
    if (!r.ok) { showNote((r.body && r.body.error) || "The camera check is not available.", "", "", "", 5000); return; }
    st = r.body;
    await openCam();
    drawPill();
  }
  async function openCam() {
    if (coachLive()) return false;  // the live coach holds the camera
    try {
      await cam().open(st && st.config ? st.config.camera_label : "");
      camOpen = true;
      return true;
    } catch (e) {
      camOpen = false;
      showNote("The camera did not open.", "Check the cable, then press Space again.", "", "", 6000);
      return false;
    }
  }

  // ---- one check ----
  async function capture() {
    if (busy || !st) return;
    if (coachLive()) { showNote("Stop the live coach first.", "It is using the camera.", "", "", 4000); return; }
    if (!st.ready) { showNote("The camera is not set up.", "Open /static/tapsetup.html once and mark the square.", "", "", 6000); return; }
    if (!st.agreed) { showNotice(); return; }
    busy = true; closeNote(); closeFull(); drawPill();
    try {
      if (!cam().isOpen() && !(await openCam())) return;
      let result = null, last = null;
      for (let attempt = 0; attempt < 3 && !result; attempt++) {
        if (attempt) await sleep(900);
        last = await cam().shot(st.config.crop);
        window.MueKruTap.lastShot = { ms: last.ms, lit: last.lit, sharp: Math.round(last.sharp) };
        const r = await api("/api/tap/check", { jpeg: cam().jpeg(last.canvas) }, 9000);
        if (r.ok && r.body && r.body.retake) {
          showNote("Hands away from the square.", "Taking the photo again.", "", "", 2500);
          continue;
        }
        if (r.status === 409) { await refresh(); showNote((r.body && r.body.error) || "Not now.", "", "", "", 5000); return; }
        result = (r.ok && r.body) ? r.body : { result: "cant_tell", please_check: (st.please_check || "Trainer, please check"), band: st.band };
      }
      forgetPhoto();
      if (!result) {  // a hand stayed in the square three times: the photo was never sent
        showNote(st.please_check || "Trainer, please check", "", "", "", 8000);
        return;
      }
      if (last && result.result === "not_yet") herUrl = await cam().blobUrl(last.canvas);
      show(result);
    } finally { busy = false; drawPill(); }
  }

  function show(r) {
    if (r.band && st) st.band = r.band;
    if (r.by === "trainer") { showNote("Trainer's tap", "", r.checked_by || "Checked by trainer", "", 6000); return; }
    if (r.result === "right") { showNote("Looks right", "Trainer presses T to pass the step.", r.checked_by || "Checked by camera", "right", 7000); return; }
    if (r.result !== "not_yet") { showNote(r.please_check || "Trainer, please check", "", "", "", 9000); return; }
    showCompare(r);
  }

  // Wrong: his picture and hers, side by side, and one sentence. Nothing else.
  function showCompare(r) {
    closeFull(); closeNote();
    const l = lang();
    full = $el("div", "tap-full");
    const pair = $el("div", "tap-pair");
    const step = ((st && st.steps) || []).find((s) => s.id === r.step);
    const his = $el("div", "tap-side");
    his.appendChild($el("h3", "", "His"));
    const hisPic = $el("div", "tap-pic");
    const v = document.createElement("video");  // a frame of his video, shown on this laptop only
    v.muted = true; v.playsInline = true; v.preload = "auto";
    v.addEventListener("loadedmetadata", () => { try { v.currentTime = Math.max(0, ((step && step.end) || v.duration) - 0.3); } catch (e) { /* stays at 0 */ } });
    v.addEventListener("error", () => { his.remove(); pair.classList.add("one"); });  // "Teach people" is off
    v.src = "/media/clip.mp4";
    hisPic.appendChild(v); his.appendChild(hisPic);
    const hers = $el("div", "tap-side");
    hers.appendChild($el("h3", "", "Yours"));
    const herPic = $el("div", "tap-pic");
    if (herUrl) { const img = document.createElement("img"); img.alt = ""; img.src = herUrl; herPic.appendChild(img); }
    hers.appendChild(herPic);
    pair.append(his, hers);
    const fix = $el("div", "tap-fix", (r.fix && (r.fix[l] || r.fix.en)) || "");
    fix.lang = l;
    const foot = $el("div", "tap-foot");
    foot.appendChild($el("span", "", r.checked_by || "Checked by camera"));
    if (r.band && !r.band.connected) foot.appendChild($el("span", "", "Band off"));
    full.append(pair, fix, foot);
    full.addEventListener("click", () => { closeFull(); drawPill(); });
    document.body.appendChild(full);
    drawPill();
  }

  async function manual() {
    const r = await api("/api/tap/manual", {});
    if (r.ok && r.body) show(r.body);
  }

  // ---- keys: only on screen 3, only when the tap is on ----
  function onKey(e) {
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const eat = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (notice) {  // nothing else works until she answers
      eat();
      if (k === "y" || k === "Enter") answer(true);
      else if (k === "n" || k === "Escape") answer(false);
      return;
    }
    if (full) {
      if (k === "Escape" || k === "Enter" || k === " ") { eat(); closeFull(); drawPill(); if (k === " ") capture(); return; }
      if (k === "q") { eat(); api("/api/tap/band", { action: "stop" }); return; }
      if (k === "w") { eat(); manual(); return; }
      if (k !== "t" && k !== "u") { eat(); return; }  // the trainer can still tick or undo
      closeFull(); drawPill();
      return;
    }
    if (!onScreen3()) return;
    if (k === " ") { eat(); capture(); }
    else if (k === "w") { eat(); manual(); }
    else if (k === "q") { eat(); api("/api/tap/band", { action: "stop" }); }
  }

  async function refresh() {
    const r = await api("/api/tap/status");
    if (!r.ok || !r.body || !r.body.enabled) return;
    st = r.body;
    if (runId !== null && st.run_id !== runId) {  // a new learner: nothing of the last one stays
      forgetPhoto(); closeFull(); closeNote();
      if (notice) { notice.remove(); notice = null; }
    }
    runId = st.run_id;
    if (!st.agreed && camOpen) closeCam();
    if (camOpen && cam() && !cam().isOpen()) camOpen = false;  // unplugged
    if (camOpen && coachLive()) closeCam();
    drawPill();
  }

  async function boot() {
    const r = await api("/api/tap/status");
    if (!r.ok || !r.body || !r.body.enabled) return;  // off: this file does nothing more
    st = r.body; runId = st.run_id;
    await Promise.all([
      load("link", { rel: "stylesheet", href: "/static/tap.css" }),
      load("script", { src: "/static/tapcam.js" }),
    ]);
    if (!cam()) return;
    on = true;
    document.addEventListener("keydown", onKey, true);
    addEventListener("pagehide", () => { forgetPhoto(); closeCam(); });
    drawPill();
    setInterval(refresh, 1200);
  }
  boot();
})();
