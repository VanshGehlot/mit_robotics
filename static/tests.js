"use strict";
/* MueKru learner test page. Plain JavaScript, works offline.
   Results live on the server in data/learner_tests.json. No names, only Learner N. */
(() => {
  // The same seven languages as the lesson. The server's list wins when it loads.
  let LANGS = [
    { code: "th", name: "Thai", native: "ไทย", tag: "th" },
    { code: "my", name: "Burmese", native: "မြန်မာ", tag: "my" },
    { code: "km", name: "Khmer", native: "ខ្មែរ", tag: "km" },
    { code: "lo", name: "Lao", native: "ລາວ", tag: "lo" },
    { code: "vi", name: "Vietnamese", native: "Tiếng Việt", tag: "vi" },
    { code: "zh", name: "Chinese", native: "中文", tag: "zh-Hans" },
    { code: "en", name: "English", native: "English", tag: "en" },
  ];
  let LANG_NAME = {};
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  let lang = "th";
  let total = 1;
  const score = { before: 0, after: 0 };
  let tests = [];
  let sureTimer = null;

  async function api(method, path, body) {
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
  }

  function say(text, bad) {
    const m = $("msg");
    m.textContent = text;
    m.classList.toggle("bad", !!bad);
  }

  // ---------------------------------------------------------------- form
  function renderForm() {
    document.querySelectorAll("#lang button").forEach((b) => b.classList.toggle("on", b.dataset.lang === lang));
    for (const k of ["before", "after"]) {
      score[k] = Math.max(0, Math.min(total, score[k]));
      $(k).textContent = String(score[k]);
    }
    $("of").textContent = `Out of ${total} steps in the task.`;
  }

  function buildLangButtons() {
    LANG_NAME = Object.fromEntries(LANGS.map((l) => [l.code, l.name]));
    const box = $("lang");
    box.textContent = "";
    for (const l of LANGS) {
      const b = el("button", "", l.native);
      b.type = "button";
      b.dataset.lang = l.code;
      b.lang = l.tag || l.code;
      b.title = l.name;
      b.addEventListener("click", () => { lang = l.code; renderForm(); });
      box.append(b);
    }
    if (!LANG_NAME[lang]) lang = LANGS[0].code;
    renderForm();
  }
  async function loadLanguages() {
    try {
      const s = await api("GET", "/api/state");
      const ls = (s && Array.isArray(s.languages)) ? s.languages.filter((l) => l && l.code) : [];
      if (ls.length) {
        LANGS = ls.map((l) => ({ code: l.code, name: l.name || l.code, native: l.native || l.name || l.code, tag: l.tag || l.code }));
        buildLangButtons();
        lastJson = "";
        renderResults();
      }
    } catch (e) { /* keep the built-in list */ }
  }
  buildLangButtons();
  document.querySelectorAll(".stepper").forEach((st) => {
    st.querySelectorAll("button").forEach((b) => {
      b.addEventListener("click", () => {
        score[st.dataset.for] += Number(b.dataset.d);
        renderForm();
      });
    });
  });

  $("btn-save").addEventListener("click", async () => {
    const minutesRaw = $("minutes").value.trim();
    const minutes = minutesRaw === "" ? null : Number(minutesRaw);
    if (minutes !== null && !(minutes >= 0 && minutes <= 180)) { say("Minutes must be a number from 0 to 180", true); return; }
    $("btn-save").disabled = true;
    try {
      await api("POST", "/api/tests/add", {
        language: lang, before: score.before, after: score.after,
        minutes, note: $("note").value, steps_total: total,
      });
      await load();
      const last = tests[tests.length - 1];
      say(last ? `Saved as ${last.learner}.` : "Saved.");
      score.before = 0;
      score.after = 0;
      $("minutes").value = "";
      $("note").value = "";
      renderForm();
    } catch (e) {
      say(e.message, true);
    } finally {
      $("btn-save").disabled = false;
    }
  });

  // ---------------------------------------------------------------- results
  function dumbbell(t) {
    const box = el("div", "dumbbell");
    box.append(el("div", "track"));
    const b = (100 * t.before) / t.steps_total, a = (100 * t.after) / t.steps_total;
    if (a !== b) {
      const span = el("div", "span" + (a < b ? " down" : ""));
      span.style.left = `${Math.min(a, b)}%`;
      span.style.width = `${Math.abs(a - b)}%`;
      box.append(span);
      const before = el("div", "dot before");
      before.style.left = `${b}%`;
      box.append(before);
    }
    const after = el("div", "dot after");
    after.style.left = `${a}%`;
    box.append(after);
    box.title = `Before ${t.before}, after ${t.after}, out of ${t.steps_total}`;
    return box;
  }

  function renderResults() {
    const rows = $("rows");
    rows.textContent = "";
    $("count").textContent = tests.length === 1 ? "1 learner" : `${tests.length} learners`;
    if (!tests.length) {
      rows.append(el("p", "empty", "No results yet. Every result goes here, including anyone who did worse."));
      $("summary").textContent = "";
      return;
    }
    const head = el("div", "row head");
    for (const h of ["Learner", "Language", "Steps right", "Before, after", "Change"]) head.append(el("span", "", h));
    head.append(el("span", "act", ""));
    rows.append(head);
    for (const t of tests) {
      const r = el("div", "row");
      r.append(el("span", "who", t.learner));
      r.append(el("span", "", LANG_NAME[t.language] || t.language));
      r.append(dumbbell(t));
      r.append(el("span", "num", `${t.before} → ${t.after} of ${t.steps_total}`));
      const d = t.after - t.before;
      r.append(el("span", "change " + (d > 0 ? "up" : d < 0 ? "down" : "same"), d > 0 ? `+${d}` : d < 0 ? `−${-d}` : "0"));
      const act = el("span", "act");
      const rm = el("button", "remove", "Remove");
      rm.addEventListener("click", () => removeResult(t, rm));
      act.append(rm);
      r.append(act);
      if (t.minutes != null || t.note) {
        const bits = [];
        if (t.minutes != null) bits.push(`${t.minutes} min with the lesson`);
        if (t.note) bits.push(t.note);
        r.append(el("span", "note", bits.join(". ")));
      }
      rows.append(r);
    }
    const up = tests.filter((t) => t.after > t.before).length;
    const down = tests.filter((t) => t.after < t.before).length;
    const same = tests.length - up - down;
    let line = `${up} did better, ${same} the same, ${down} did worse.`;
    if (tests.every((t) => t.steps_total === tests[0].steps_total)) {
      const avg = (k) => (tests.reduce((s, t) => s + t[k], 0) / tests.length).toFixed(1);
      line += ` Average steps right: ${avg("before")} before, ${avg("after")} after, out of ${tests[0].steps_total}.`;
    }
    $("summary").textContent = line;
  }

  async function removeResult(t, btn) {
    if (!btn.classList.contains("sure")) {
      btn.classList.add("sure");
      btn.textContent = `Remove ${t.learner}?`;
      clearTimeout(sureTimer);
      sureTimer = setTimeout(() => { btn.classList.remove("sure"); btn.textContent = "Remove"; }, 4000);
      return;
    }
    try {
      await api("POST", "/api/tests/remove", { n: t.n });
      say(`Removed ${t.learner}. A copy of the old list was kept in data/backups.`);
      await load();
    } catch (e) {
      say(e.message, true);
    }
  }

  // ---------------------------------------------------------------- present mode
  function setPresent(on) {
    document.body.classList.toggle("present", on);
    $("btn-present").setAttribute("aria-pressed", String(on));
    $("btn-present").textContent = on ? "Back to the form" : "Present results";
    try { localStorage.setItem("muekru.testsPresent", on ? "1" : "0"); } catch (e) { /* storage blocked */ }
  }
  $("btn-present").addEventListener("click", () => setPresent(!document.body.classList.contains("present")));
  try { setPresent(localStorage.getItem("muekru.testsPresent") === "1" || location.hash === "#present"); } catch (e) { setPresent(false); }

  // ---------------------------------------------------------------- load
  let lastJson = "";
  async function load() {
    const d = await api("GET", "/api/tests");
    total = Math.max(1, Number(d.steps_total) || 1);
    const json = JSON.stringify(d.tests);
    tests = d.tests || [];
    if (json !== lastJson) { lastJson = json; renderResults(); }
    renderForm();
  }
  loadLanguages();
  async function poll() {
    for (;;) {
      try { await load(); } catch (e) { /* server busy or stopped; try again */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  // Esc goes back to the demo, unless the trainer is typing in a box.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) { t.blur(); return; }
    location.href = "/lesson";
  });

  renderForm();
  poll();
})();
