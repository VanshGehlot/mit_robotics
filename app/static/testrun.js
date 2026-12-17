// MueKru: test a learner. One page that walks the trainer through a learner test:
// kit check, try before, lesson on screen 3 (ticks + camera checks live), try after, save.
// It only reads the app state and calls the same actions the demo keys use.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  let snap = null, labels = null, tap = null;
  let lang = null, before = 0, after = 0, afterTouched = false, minutesTouched = false;
  let started = null;          // {run, at} once the lesson starts
  let saved = false;

  const KEY = "muekru.testrun";
  try { const k = JSON.parse(localStorage.getItem(KEY) || "null"); if (k && k.run && k.at) started = k; } catch (_) {}
  const keep = () => { try { started ? localStorage.setItem(KEY, JSON.stringify(started)) : localStorage.removeItem(KEY); } catch (_) {} };

  async function get(path) {
    const r = await fetch(path, { cache: "no-store" });
    if (!r.ok) throw new Error(`${path} ${r.status}`);
    return r.json();
  }
  async function post(path, body) {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    let j = null; try { j = await r.json(); } catch (_) {}
    if (!r.ok) throw new Error((j && (j.error || j.message)) || `${path} ${r.status}`);
    return j;
  }

  // ---- the lesson being tested
  function lessonSteps() {
    const all = (labels && labels.steps) || [];
    const ids = snap && snap.stage && Array.isArray(snap.stage.steps) ? snap.stage.steps : null;
    return ids ? all.filter((s) => ids.includes(s.id)) : all;
  }
  const total = () => Math.max(1, lessonSteps().length);
  function langs() {
    const all = (snap && snap.languages) || [];
    const only = snap && snap.stage && snap.stage.languages;
    return only ? all.filter((l) => only.includes(l.code)) : all;
  }
  const ticks = () => {
    const ids = lessonSteps().map((s) => s.id);
    return ((snap && snap.state && snap.state.ticks) || []).filter((t) => ids.includes(t));
  };
  const runId = () => snap && snap.state && snap.state.run_id;
  const live = () => started && started.run === runId();

  // ---- 1. kit
  function kit() {
    const rows = [];
    const add = (cls, title, text) => rows.push(`<div class="k ${cls}"><i>${cls === "ok" ? "✓" : cls === "bad" ? "!" : "–"}</i><div><b>${esc(title)}</b><span>${esc(text)}</span></div></div>`);
    if (!snap) { add("bad", "App", "The server is not answering"); $("kit").innerHTML = rows.join(""); return; }

    const m = snap.mode === "live" ? (snap.simulated ? "Simulated" : "Live") : "Rehearsal";
    add(snap.mode === "live" && !snap.simulated ? "ok" : "opt", "App: " + m,
      snap.mode === "live" && !snap.simulated ? "Results and passes count" : "Practice run: passes here do not count for robots");
    add(snap.lesson_open ? "ok" : "bad", "Lesson", snap.lesson_open ? `Open, ${total()} steps` : (snap.lesson_reason || "Closed"));

    const st = lessonSteps(), ok = st.filter((s) => s.reviewed).length;
    add(ok === st.length ? "ok" : "opt", "Steps approved", ok === st.length ? "All approved" : `${ok} of ${st.length} approved in screen 2 (drafts still teach)`);

    if (!tap || !tap.enabled) {
      add("opt", "Camera check", "Off. The trainer ticks each step by eye (that is enough)");
      add("opt", "Wristband", "Off. Start the server with --tap to use it");
    } else {
      const camOk = !!tap.ready;
      add(camOk ? "ok" : "bad", "Camera check", camOk ? `Set up${tap.config && tap.config.camera ? ": " + tap.config.camera : ""}${tap.fake ? " (fake checker)" : ""}` : "Not set up: open Camera and wristband setup");
      const b = tap.band || {};
      add(b.connected ? "ok" : "bad", "Wristband", b.connected ? `Connected on ${b.port || "USB"}` : "Not found: plug in the Wio, then reload");
      add(tap.agreed ? "ok" : "opt", "Learner agreed to the camera", tap.agreed ? "Yes, for this run" : "Asked on screen 3 when the lesson starts");
    }
    $("kit").innerHTML = rows.join("");
    $("btn-band-test").hidden = !(tap && tap.enabled && tap.band && tap.band.connected);
    $("lnk-tapsetup").hidden = !(tap && tap.enabled);
    const good = snap.lesson_open && (!tap || !tap.enabled || (tap.ready && tap.band && tap.band.connected));
    $("c-kit").classList.toggle("done", !!good);
  }

  // ---- 2. before
  function langSeg() {
    const L = langs();
    if (!lang || !L.some((l) => l.code === lang)) lang = (L[0] && L[0].code) || "th";
    $("lang").innerHTML = L.map((l) => `<button data-l="${esc(l.code)}" class="${l.code === lang ? "on" : ""}">${esc(l.native)}${l.code !== "en" ? ` <small>${esc(l.name)}</small>` : ""}</button>`).join("");
  }
  function counts() {
    const t = total();
    before = Math.min(Math.max(0, before), t);
    if (!afterTouched) after = ticks().length;
    after = Math.min(Math.max(0, after), t);
    $("before").textContent = before; $("before-of").textContent = `of ${t}`;
    $("after").textContent = after; $("after-of").textContent = `of ${t}`;
    $("after-auto").textContent = afterTouched ? "Changed by hand" : "From the ticks on screen 3";
    const d = after - before;
    const r = $("result");
    r.className = "result " + (d > 0 ? "better" : d < 0 ? "worse" : "");
    r.textContent = live() || saved ? `Before ${before} of ${t}, after ${after} of ${t}: ${d > 0 ? "+" + d : d} step${Math.abs(d) === 1 ? "" : "s"}` : "";
  }

  // ---- 3. lesson
  function steps() {
    const st = lessonSteps(), tk = ticks(), cur = snap && snap.state && snap.state.step;
    const log = (tap && tap.log) || [];
    $("steps").innerHTML = st.map((s, i) => {
      const cam = log.filter((r) => r.step === s.id).slice(-1)[0];
      const camTxt = !cam ? "" : cam.result === "right" ? "Camera: right" : cam.result === "not_yet" ? "Camera: not yet" : "Camera: trainer checks";
      const own = lang && lang !== "en" && s[lang] ? `<small lang="${esc(lang)}">${esc(s[lang])}</small>` : "";
      const on = tk.includes(s.id);
      return `<div class="st${on ? " ticked" : ""}${live() && cur === s.id ? " cur" : ""}">
        <span class="n">${i + 1}</span>
        <span class="t">${esc(s.en || "")}${own}</span>
        <span class="cam ${cam ? esc(cam.result) : ""}">${esc(camTxt)}</span>
        <button class="pill ghost tickbtn" data-id="${esc(s.id)}" data-on="${on ? 1 : 0}" ${live() ? "" : "disabled"}>${on ? "✓ Right" : "Tick"}</button>
      </div>`;
    }).join("");
    $("btn-start").textContent = live() ? "Restart this learner" : "Start the lesson";
    $("btn-start").disabled = !(snap && snap.lesson_open);
    $("c-lesson").classList.toggle("done", live() && tk.length === st.length && st.length > 0);
  }
  function clock() {
    if (!live()) { $("clock").textContent = ""; return; }
    const s = Math.max(0, Math.round((Date.now() - started.at) / 1000));
    $("clock").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    if (!minutesTouched) $("minutes").value = Math.round((s / 60) * 2) / 2;
  }

  function render() {
    kit(); langSeg(); steps(); counts(); clock();
    const m = $("mode");
    if (snap) {
      m.textContent = snap.mode === "live" ? (snap.simulated ? "Simulated" : "Live") : "Rehearsal";
      m.className = "mode" + (snap.mode === "live" && !snap.simulated ? "" : " warn");
    }
    $("btn-save").disabled = saved || !lang;
    $("btn-next").disabled = !saved;
  }

  async function poll() {
    try {
      snap = await get("/api/state");
      if (!labels || labels._m !== snap.labels_mtime) { labels = await get("/api/labels"); labels._m = snap.labels_mtime; }
      tap = snap.tap && snap.tap.enabled ? await get("/api/tap/status").catch(() => snap.tap) : null;
    } catch (_) { snap = null; }
    render();
  }

  function msg(t, err) { const m = $("msg"); m.textContent = t || ""; m.className = "msg" + (err ? " err" : ""); }

  // ---- actions
  document.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b || b.disabled) return;
    try {
      if (b.dataset.l) { lang = b.dataset.l; if (live()) await post("/api/language", { language: lang }); render(); return; }
      if (b.closest("#before-box")) { before += +b.dataset.d; counts(); return; }
      if (b.closest("#after-box")) { afterTouched = true; after += +b.dataset.d; counts(); return; }
      if (b.classList.contains("tickbtn")) {
        const id = isNaN(+b.dataset.id) ? b.dataset.id : +b.dataset.id;
        await post("/api/tick", { action: "set", id, ticked: b.dataset.on !== "1" });
        await poll(); return;
      }
      if (b.id === "btn-band-test") { await post("/api/tap/band", { action: "test" }); msg("Test tap sent: the wristband should buzz and show \"Test tap\"."); return; }
      if (b.id === "btn-start") {
        // A fresh run, so the last learner's ticks and camera answer are gone.
        await post("/api/reset");
        await post("/api/language", { language: lang });
        await post("/api/screen", { screen: 3 });
        await poll();
        started = { run: runId(), at: Date.now() }; keep();
        saved = false; afterTouched = false; minutesTouched = false;
        msg("Lesson started on screen 3. Tick each step they do right.");
        render(); return;
      }
      if (b.id === "btn-save") {
        const mins = $("minutes").value === "" ? null : Number($("minutes").value);
        await post("/api/tests/add", { language: lang, before, after, minutes: mins, note: $("note").value, steps_total: total() });
        saved = true; msg("Saved. It is on the All results page.");
        render(); return;
      }
      if (b.id === "btn-next") {
        await post("/api/reset");
        started = null; keep(); saved = false; before = 0; after = 0; afterTouched = false; minutesTouched = false;
        $("note").value = ""; $("minutes").value = "";
        msg("Ready for the next learner.");
        await poll(); window.scrollTo({ top: 0, behavior: "smooth" }); return;
      }
    } catch (err) { msg(err.message, true); }
  });
  $("minutes").addEventListener("input", () => { minutesTouched = true; });

  poll();
  setInterval(poll, 1500);
  setInterval(clock, 1000);
})();
