"use strict";
/* Room devices: Wi-Fi cameras and Wio Terminals, given to the trainees of a session.
   The overview asks /api/devices every 2 s. One trainee (#trainee=<id>) asks
   /api/devices/trainee every second and /api/devices/live five times a second: the
   teacher's clip loops on the current step beside the trainee's live camera, with the
   trainee's own hand points drawn over it. Nothing on this page ticks a step. */
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { overview: null, sig: "" };
  const detail = { id: null, data: null, stepKey: "", range: null, live: null, stepsSig: "", nudgesDone: false, motionBeepAt: undefined };
  let draggingKind = null;  // "camera" | "wio" while a device chip is being dragged
  let pollGen = 0;
  // /devices is the overview; /lesson/trainees?id=<trainee> is one trainee's page.
  const DETAIL_PAGE = /^\/lesson\/trainees?\/?$/.test(location.pathname);
  let audioCtx = null;

  // A short beep on this laptop when the hand path moves the trainee to the next step.
  // The Wio Terminal beeps by itself on the step change.
  function beep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === "suspended") audioCtx.resume();
      const t = audioCtx.currentTime;
      const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t);
      osc.stop(t + 0.25);
    } catch (e) { /* the browser may block sound before the first click */ }
  }

  const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  function showErr(e) { $("err").textContent = (e && e.message) || String(e); }
  function clearErr() { $("err").textContent = ""; }

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "text") node.textContent = v;
      else if (k === "class") node.className = v;
      else if (k === "draggable") node.draggable = !!v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid);
    }
    return node;
  }

  function showTracking(t) {
    const dot = $("track-dot"), note = $("track-note");
    if (!t) return;
    dot.className = t.state === "on" ? "on" : t.state === "off" ? "off" : "";
    note.textContent = t.state === "on" ? "Hand check is running on this laptop"
      : t.state === "off" ? `Hand check is off. ${t.why || ""}`
        : t.state === "starting" ? "Hand check is starting" : "Room devices";
  }

  // ------------------------------------------------------------ overview

  async function overviewLoop() {
    const gen = ++pollGen;
    while (gen === pollGen) {
      try {
        const data = await api("GET", "/api/devices");
        if (gen !== pollGen) return;
        applyOverview(data);
        clearErr();
      } catch (e) {
        if (gen === pollGen) showErr(e);
      }
      await sleep(2000);
    }
  }

  function applyOverview(data, force) {
    state.overview = data;
    showTracking(data.tracking);
    // `age` and `fps` tick every poll; everything else only changes when something real does.
    const sig = JSON.stringify(data, (k, v) => (k === "age" || k === "fps" || k === "uptime" || k === "rssi" ? undefined : v));
    if (!force && sig === state.sig) return;
    state.sig = sig;
    const busy = document.activeElement && ["SELECT", "INPUT"].includes(document.activeElement.tagName);
    if (!draggingKind && (force || !busy)) renderOverview();
  }

  function deviceById(id) {
    return ((state.overview && state.overview.devices) || []).find((d) => d.id === id) || null;
  }

  function takenBy(id) {
    for (const s of (state.overview && state.overview.sessions) || []) {
      for (const p of s.attendees || []) if (p.camera === id || p.wio === id) return p;
    }
    return null;
  }

  function deviceRow(d) {
    const owner = takenBy(d.id);
    const meta = [
      d.id !== d.name ? d.id : "",
      d.ip || "no address",
      d.rssi !== null && d.rssi !== undefined ? `${d.rssi} dBm` : "",
      d.online ? "online" : "offline",
      owner ? `with ${owner.name || owner.id}` : "",
      d.kind === "wio" && d.online && !d.new_firmware ? "older firmware: no beep on messages" : "",
    ].filter(Boolean).join(", ");
    const row = el("li", { class: "dev-item" + (d.online ? "" : " offline"), draggable: d.online },
      el("i", { class: "dot " + (d.online ? "online" : "offline") }),
      el("div", { class: "dev-who" },
        el("b", { text: d.name || d.id }),
        el("span", { text: meta })));
    if (d.online) {
      row.title = `Drag onto a trainee's ${d.kind === "camera" ? "camera" : "Wio"} place, or click that place`;
      row.addEventListener("dragstart", (e) => {
        draggingKind = d.kind;
        e.dataTransfer.setData("text/plain", JSON.stringify({ id: d.id, kind: d.kind }));
        e.dataTransfer.effectAllowed = "move";
        row.classList.add("dragging");
      });
      row.addEventListener("dragend", () => {
        draggingKind = null;
        row.classList.remove("dragging");
        renderOverview();
      });
    }
    return row;
  }

  function renderDeviceList(listId, countId, kind, emptyText) {
    const list = $(listId);
    list.textContent = "";
    const items = ((state.overview && state.overview.devices) || []).filter((d) => d.kind === kind);
    const online = items.filter((d) => d.online).length;
    $(countId).textContent = items.length ? `${online} of ${items.length} online` : "none yet";
    if (!items.length) {
      list.append(el("li", { class: "empty", text: emptyText }));
      return;
    }
    for (const d of items) list.append(deviceRow(d));
  }

  function lessonOptions(select, lessons, chosen) {
    select.textContent = "";
    const open = (lessons || []).find((l) => l.active);
    select.append(el("option", { value: "", text: `The demo's lesson right now${open ? ` (${open.title})` : ""}` }));
    for (const l of lessons || []) select.append(el("option", { value: l.id, text: l.title }));
    select.value = chosen || "";
  }

  function renderOverview() {
    if (!state.overview) return;
    renderDeviceList("cam-list", "cam-count", "camera",
      "No camera yet. It shows up here a few seconds after it joins this Wi-Fi.");
    renderDeviceList("wio-list", "wio-count", "wio",
      "No Wio Terminal yet. It shows up here a few seconds after it joins this Wi-Fi.");
    if (document.activeElement !== $("quick-lesson")) lessonOptions($("quick-lesson"), state.overview.lessons, $("quick-lesson").value);

    const wrap = $("sessions");
    wrap.textContent = "";
    const sessions = state.overview.sessions || [];
    const trainees = state.overview.trainees || [];
    if (!sessions.length) {
      wrap.append(el("div", { class: "card" },
        el("p", { class: "empty", text: "No session yet. Press New practice session to make one with a trainee." })));
      $("quick").hidden = false;
      return;
    }
    for (const s of sessions) wrap.append(sessionCard(s, trainees));
  }

  function sessionCard(s, trainees) {
    const attendees = s.attendees || [];
    const attending = new Set(attendees.map((p) => p.id));
    const choices = trainees.filter((t) => !attending.has(t.id));
    const lesson = s.lesson || {};
    const meta = [
      s.trainer_name ? `Trainer ${s.trainer_name}` : "",
      attendees.length === 1 ? "1 trainee" : `${attendees.length} trainees`,
      lesson.steps ? `${lesson.steps} steps` : "",
    ].filter(Boolean).join(", ");

    // One assigned lesson per session. Choosing another replaces the old assignment.
    const all = state.overview.lessons || [];
    const openNow = all.find((l) => l.active);
    const titleOf = (rid) => rid ? ((all.find((l) => l.id === rid) || {}).title || "Untitled")
      : `The demo's lesson right now${openNow ? ` (${openNow.title})` : ""}`;
    const rids = s.recording_ids && s.recording_ids.length ? s.recording_ids : [s.recording_id || ""];
    const setLesson = async (rid, ctl) => {
      ctl.disabled = true;
      try {
        applyOverview(await api("POST", "/api/devices/lesson", { session_id: s.id, recording_id: rid }), true);
        clearErr();
      } catch (err) { ctl.disabled = false; showErr(err); }
    };
    const assigned = rids[0] || "";
    const select = el("select", { "aria-label": "Lesson assigned to this session" });
    if (!all.some((l) => l.id === assigned)) select.append(el("option", { value: assigned, text: titleOf(assigned) }));
    for (const l of all) select.append(el("option", { value: l.id, text: l.title }));
    select.value = assigned;
    select.addEventListener("change", () => setLesson(select.value, select));
    const pick = el("div", { class: "lesson-pick" }, el("span", { text: "Lesson for everyone in this session" }), select);

    const language = el("select", { "aria-label": "Language for Wio steps in this session" });
    for (const l of state.overview.languages || []) {
      language.append(el("option", { value: l.code, text: `${l.name} · ${l.native}` }));
    }
    language.value = s.language || "en";
    language.addEventListener("change", async () => {
      language.disabled = true;
      try {
        await api("POST", "/api/sessions/language", {
          trainer_id: s.trainer_id, session_id: s.id, language: language.value,
        });
        applyOverview(await api("GET", "/api/devices"), true);
        clearErr();
      } catch (err) { language.value = s.language || "en"; showErr(err); }
      finally { language.disabled = false; }
    });
    const languagePick = el("div", { class: "lesson-pick" }, el("span", { text: "Wio step language for this session" }), language);

    const tags = el("p", { class: "meta" }, meta);
    if (lesson.open === false) tags.append(" ", el("span", { class: "tag rose", text: lesson.why || "Not open" }));
    else if (lesson.rehearsal) tags.append(" ", el("span", { class: "tag", title: "His answers for this recording are not in yet", text: "Rehearsal" }));

    const addRow = el("div", { class: "add-trainee" });
    if (choices.length) {
      const pickTrainee = el("select", { "aria-label": "Trainee to add" });
      for (const t of choices) pickTrainee.append(el("option", { value: t.id, text: t.name }));
      const add = el("button", { class: "btn small ghost", type: "button" }, "Add trainee");
      add.addEventListener("click", async (e) => {
        e.stopPropagation();
        add.disabled = true;
        try {
          await api("POST", "/api/sessions/attend", { session_id: s.id, trainee_id: pickTrainee.value });
          applyOverview(await api("GET", "/api/devices"), true);
          clearErr();
        } catch (err) { add.disabled = false; showErr(err); }
      });
      addRow.append(pickTrainee, add);
    }

    const list = el("ul", { class: "attendee-list" });
    if (!attendees.length) list.append(el("li", { class: "empty", text: "No trainees in this session yet." }));
    for (const p of attendees) list.append(attendeeRow(p));

    return el("div", { class: "card session-card" },
      el("div", { class: "session-head" },
        el("div", {}, el("h2", { text: s.title || "Untitled session" }), tags),
        pick, languagePick),
      choices.length ? addRow : null,
      list);
  }

  function attendeeRow(p) {
    const row = el("li", { class: "trainee-row", tabindex: "0", role: "link", title: "Open this trainee" });
    const open = () => { location.href = "/lesson/trainees?id=" + encodeURIComponent(p.id); };
    row.addEventListener("click", open);
    row.addEventListener("keydown", (e) => {
      if (e.target === row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); open(); }
    });
    const who = el("div", { class: "who" }, el("b", { text: p.name || p.id }));
    if (p.lesson_count > 1) who.append(el("span", { class: "step-pill", title: p.lesson_title || "", text: `Lesson ${p.lesson_number} of ${p.lesson_count}` }));
    if (p.total) who.append(el("span", { class: "step-pill", text: p.done ? "Done" : `Step ${p.step} of ${p.total}` }));
    if (p.camera && p.camera_online && p.status && p.status.code !== "wait") {
      who.append(el("span", { class: "step-pill", "data-level": p.status.level, text: p.status.text }));
    }
    if (p.request) who.append(el("span", { class: "tag", text: p.request.kind === "help" ? "Asks for help" : "Says done" }));
    row.append(who, el("div", { class: "slots" },
      dropSlot(p, "camera", "Camera"), dropSlot(p, "wio", "Wio Terminal")));
    return row;
  }

  async function assign(p, kind, deviceId) {
    try {
      applyOverview(await api("POST", "/api/devices/assign", { trainee_id: p.id, device_id: deviceId, kind }), true);
      clearErr();
    } catch (err) { showErr(err); }
  }

  function dropSlot(p, kind, label) {
    const assignedId = p[kind];
    const dev = assignedId ? deviceById(assignedId) : null;
    const online = kind === "camera" ? !!p.camera_online : !!p.wio_online;
    const free = ((state.overview && state.overview.devices) || []).filter((d) => d.kind === kind && d.online && !takenBy(d.id));
    const slot = el("div", { class: "slot " + (assignedId ? "filled" : free.length ? "can" : "") });

    if (assignedId) {
      slot.title = online ? "Online" : "Offline";
      slot.append(
        el("i", { class: "dot " + (online ? "online" : "offline") }),
        el("span", { class: "chip-name", text: dev ? dev.name : assignedId }));
      if (!online) slot.append(el("span", { class: "offline-tag", text: "offline" }));
      slot.append(el("button", {
        class: "unassign", type: "button", title: "Take it away", "aria-label": `Take the ${label} away`,
        onclick: async (e) => {
          e.stopPropagation();
          try {
            applyOverview(await api("POST", "/api/devices/unassign", { trainee_id: p.id, kind }), true);
            clearErr();
          } catch (err) { showErr(err); }
        },
      }, "\u00d7"));
    } else {
      slot.append(el("span", { text: free.length ? `Give a ${label}` : `No free ${label}` }));
      if (free.length) slot.title = `Click to give ${free[0].name}, or drag one here`;
    }

    slot.addEventListener("click", (e) => {
      e.stopPropagation();  // a click here must not open the trainee
      if (!assignedId && free.length) assign(p, kind, free[0].id);
    });
    slot.addEventListener("dragover", (e) => {
      if (draggingKind !== kind) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      slot.classList.add("over");
    });
    slot.addEventListener("dragleave", (e) => {
      if (e.relatedTarget && slot.contains(e.relatedTarget)) return;
      slot.classList.remove("over");
    });
    slot.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      slot.classList.remove("over");
      if (draggingKind !== kind) return;
      let payload = {};
      try { payload = JSON.parse(e.dataTransfer.getData("text/plain") || "{}"); } catch (err) { payload = {}; }
      draggingKind = null;
      if (payload.id) assign(p, kind, payload.id);
    });
    return slot;
  }

  // One form makes a trainer, a trainee and a session, so a table can start in one step.
  if ($("quick-open")) $("quick-open").addEventListener("click", () => { $("quick").hidden = !$("quick").hidden; });
  if ($("quick")) $("quick").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("quick-go").disabled = true;
    try {
      const all = await api("GET", "/api/accounts");
      let trainer = (all.accounts || []).find((a) => a.role === "trainer");
      if (!trainer) trainer = await api("POST", "/api/accounts", { role: "trainer", name: "Trainer" });
      const name = $("quick-trainee").value.trim();
      let trainee = (all.accounts || []).find((a) => a.role === "trainee" && a.name === name);
      if (!trainee) trainee = await api("POST", "/api/accounts", { role: "trainee", name });
      const session = await api("POST", "/api/sessions", { title: $("quick-title").value.trim(), trainer_id: trainer.id });
      await api("POST", "/api/sessions/attend", { session_id: session.id, trainee_id: trainee.id });
      if ($("quick-lesson").value) {
        await api("POST", "/api/devices/lesson", { session_id: session.id, recording_id: $("quick-lesson").value });
      }
      $("quick").hidden = true;
      applyOverview(await api("GET", "/api/devices"), true);
      clearErr();
    } catch (err) { showErr(err); }
    $("quick-go").disabled = false;
  });

  // ------------------------------------------------------------ one trainee

  function fmtTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  }

  function updateStepButtons(d) {
    const st = d.step;
    $("step-prev").disabled = !st.total || (!st.done && st.index <= 0);
    $("step-next").disabled = !st.total || !!st.done;   // Next on the last step finishes the lesson
  }

  function playExpert() {
    const video = $("expert-video");
    try {
      const p = video.play();
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* autoplay may need a click */ }
  }

  function renderDetail(d) {
    detail.data = d;
    const st = d.step;
    showTracking(d.tracking);
    $("detail-name").textContent = d.trainee.name || d.trainee.id;
    $("detail-session").textContent = d.session ? d.session.title : "Not in a session yet";
    $("detail-step").textContent = st.total ? (st.done ? `Done - all ${st.total} steps` : `Step ${st.number} of ${st.total}`) : "No steps";
    $("action-title").textContent = st.action || "Lesson";
    $("step-desc").textContent = st.description || (d.lesson.open ? "This step has no words yet." : "");
    $("step-th").textContent = st.th || "";
    $("rehearsal").hidden = !(d.lesson.open && d.lesson.rehearsal);
    $("locked").hidden = d.lesson.open;
    $("locked").textContent = d.lesson.open ? "" : (d.lesson.why || "This lesson is not open.");
    $("teacher-words").textContent = d.teacher.words || "";
    updateStepButtons(d);
    $("detail-screen").href = `/trainee/${encodeURIComponent(d.trainee.id)}`;
    if ($("detail-grid-link")) $("detail-grid-link").href = `/lesson/trainee?id=${encodeURIComponent(d.trainee.id)}`;
    const pickLesson = $("detail-lesson");
    const plan = d.lessons || [];
    pickLesson.hidden = plan.length < 2;
    const planSig = JSON.stringify(plan.map((l) => [l.rid, l.title, l.at, l.steps, l.current]));
    if (pickLesson.dataset.sig !== planSig && document.activeElement !== pickLesson) {
      pickLesson.dataset.sig = planSig;
      pickLesson.textContent = "";
      for (const l of plan) {
        pickLesson.append(el("option", { value: l.rid,
          text: `Lesson ${l.number}: ${l.title}${l.steps ? ` (step ${l.at} of ${l.steps})` : ""}` }));
        if (l.current) pickLesson.value = l.rid;
      }
    }

    $("request").hidden = !d.request;
    if (d.request) $("request-text").textContent = d.request.kind === "help" ? "The trainee asks for help." : "The trainee says: done, please check.";

    const wio = d.wio;
    $("assign-note").textContent = d.wio_id
      ? `Wio Terminal: ${wio ? wio.name : d.wio_id}, ${wio && wio.online ? "online" : "offline"}`
        + (wio && wio.online && !wio.new_firmware ? ". Older firmware: messages show, without a beep." : "")
      : "No Wio Terminal with this trainee yet, so messages have nowhere to go.";

    const stepsSig = JSON.stringify(d.steps) + st.index + (st.done ? "done" : "");
    if (stepsSig !== detail.stepsSig) {
      detail.stepsSig = stepsSig;
      const list = $("steps");
      list.textContent = "";
      d.steps.forEach((s, i) => {
        list.append(el("li", {
          class: !st.done && i === st.index ? "on" : "", title: "Go to this step",
          onclick: () => changeStep({ step: s.number }),
        }, el("b", { text: String(s.number) }), el("span", { text: s.description || "No words yet" })));
      });
    }
    if (!detail.nudgesDone) {
      detail.nudgesDone = true;
      for (const n of d.nudges || []) {
        $("nudges").append(el("button", { class: "btn small ghost", type: "button", onclick: () => nudge({ code: n.code }) }, n.text));
      }
    }

    // Teacher clip, looped to the current step
    const video = $("expert-video");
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
    detail.range = { start: Number(st.start) || 0, end: Number(st.end) || 0 };
    $("expert-range").textContent = st.total
      ? `Looping ${fmtTime(st.start)} to ${fmtTime(st.end)} of the teacher's video`
      : (d.lesson.open ? "This lesson has no steps yet" : "");
    const key = `${d.trainee.id}:${d.lesson.rid}:${st.index}:${st.total}:${d.clip_url || ""}`;
    if (key !== detail.stepKey) {
      detail.stepKey = key;
      if (video.readyState >= 1) {
        try { video.currentTime = detail.range.start; } catch (e) { /* not seekable yet */ }
        playExpert();
      }
    }

    // Trainee live camera, passed on by this laptop
    const img = $("live-img");
    const note = $("live-note");
    if (d.stream_url) {
      if (img.dataset.src !== d.stream_url) {
        img.dataset.src = d.stream_url;
        img.src = d.stream_url + "&t=" + Date.now();
      }
      img.hidden = false;
      note.hidden = true;
    } else {
      if (img.dataset.src) {
        img.removeAttribute("src");
        img.dataset.src = "";
      }
      img.hidden = true;
      note.hidden = false;
      note.textContent = d.camera_id ? `Camera offline${d.camera ? ": " + d.camera.name : ""}` : "No camera with this trainee yet";
    }
    if (d.live) renderLive(d.live);
  }

  function renderLive(live) {
    detail.live = live;
    const d = detail.data;
    const status = $("status");
    status.dataset.level = String((live.status && live.status.level) || 0);
    $("status-text").textContent = d && !d.camera_id ? "No camera with this trainee" : live.status.text;
    $("wio-text").textContent = live.alert ? live.alert.text
      : d && d.wio_id ? (d.step.total ? (d.step.done ? `Done: all ${d.step.total} steps finished` : `Step ${d.step.number} of ${d.step.total}: ${d.step.description}`) : "No step to show")
        : "No Wio Terminal";
    const seen = Math.round((live.seen || 0) * 100);
    $("trainee-words").textContent = !d || !d.camera_id ? ""
      : live.status.code === "off" || live.status.code === "wait" ? ""
        : seen < 15 ? "No hands in the picture right now."
          : `Hands in the picture ${seen}% of the last seconds${live.pace ? `, ${live.pace}` : ""}.`;
    renderMotionReadout(live, d);
    const list = $("events");
    const evs = live.events || [];
    const sig = JSON.stringify(evs);
    if (list.dataset.sig !== sig) {
      list.dataset.sig = sig;
      const motionEv = evs.find((ev) => ev.source === "motion" || ev.source === "vqa");
      if (motionEv) {
        const key = `${motionEv.source}:${motionEv.at}`;
        if (detail.motionBeepAt === undefined) detail.motionBeepAt = key;  // no beep for old news
        else if (key !== detail.motionBeepAt) { detail.motionBeepAt = key; beep(); }
      }
      list.textContent = "";
      if (!evs.length) list.append(el("li", { class: "empty", text: "Nothing sent yet." }));
      for (const ev of evs) {
        const who = ev.source === "trainer" ? "you" : ev.source === "wio" ? "trainee"
          : ev.source === "motion" ? "auto step" : ev.source === "vqa" ? "VQA step" : "hand check";
        list.append(el("li", {}, el("time", { text: (ev.at || "").slice(11, 19) }),
          el("span", {}, ev.text, " ", el("span", { class: "src", text: `(${who})` }))));
      }
    }
    drawHands();
  }

  // Hand-movement match accuracy, shown under the trainee's live picture.
  function renderMotionReadout(live, d) {
    const wrap = $("motion-readout");
    if (!wrap) return;
    const m = (live && live.motion) || {};
    const cov = Math.max(0, Math.min(1, Number(m.coverage) || 0));
    const thr = Math.max(0, Math.min(1, Number(m.threshold) || 0));
    const covPct = Math.round(cov * 100), thrPct = Math.round(thr * 100);
    const step = d && d.step ? d.step : { number: 0, total: 0 };
    const tracking = (d && d.tracking) || {};
    const hands = (live && live.hands) || [];
    let state = "waiting", pct = `${covPct}%`, note = "";
    if (tracking.state === "off") {
      state = "off";
      pct = "—";
      note = `Hand check is off: ${tracking.why || "no hand detection is running"}`;
    } else if (!d || !d.camera_id) {
      state = "off"; pct = "—"; note = "No camera with this trainee yet.";
    } else if (m.template === false) {
      state = "none";
      note = `Step ${step.number || "?"} has no teacher hand path in hands.json, so it cannot auto-advance on movement.`;
    } else if (m.auto === false) {
      note = `Auto-advance is off. Match to Step ${step.number || "?"}: ${covPct}% (needs ${thrPct}%).`;
    } else if (step.total && step.done) {
      note = "Lesson done — all steps finished.";
    } else if (step.total && step.number >= step.total) {
      note = `Last step — finish it with Next, right on the Wio, or a passing VQA check.`;
    } else {
      note = `Matches ${covPct}% of Step ${step.number || "?"}'s teacher hand path. Needs ${thrPct}% for `
        + `${Number(m.hold || 0.35).toFixed(2)} s to advance to Step ${(step.number || 0) + 1}.`;
    }
    if (state !== "off" && state !== "none" && m.template !== false && cov >= thr && thr > 0) state = "good";
    if (state === "waiting" && !hands.length) note += " No hands detected right now.";
    wrap.dataset.state = state;
    $("motion-pct").textContent = pct;
    $("motion-note").textContent = note;
    $("motion-fill").style.width = `${covPct}%`;
    $("motion-mark").style.left = `calc(${thrPct}% - 1px)`;
    renderVqaLine(live, step);
  }

  // Claude VQA result: pressing A ("done") on the Wio checks the current picture.
  function renderVqaLine(live, step) {
    const line = $("vqa-line");
    if (!line) return;
    const vq = (live && live.vqa) || {};
    const st = vq.status || {};
    const res = vq.result || null;
    let text = "", state = "";
    if (!st.enabled) {
      text = "VQA (Claude): off.";
      state = "off";
    } else if (!st.ready) {
      text = `VQA (Claude): not ready — ${st.why || "not configured"}`;
      state = "off";
    } else if (vq.busy) {
      text = "VQA (Claude): checking the picture…";
      state = "waiting";
    } else if (res && res.error) {
      text = `VQA (Claude): check failed — ${res.error}`;
      state = "off";
    } else if (res) {
      const pct = Math.round((Number(res.confidence) || 0) * 100);
      const why = res.reason ? `: ${res.reason}` : "";
      if (res.achieved) {
        text = `VQA (Claude): Step ${res.step} looks done — ${pct}% confidence${why}${res.advanced ? " · advanced" : ""}`;
        state = "good";
      } else {
        text = `VQA (Claude): Step ${res.step} not yet — ${pct}% confidence${why}`;
        state = "waiting";
      }
    } else {
      text = `VQA (Claude): press A (done) on the Wio to check Step ${step.number || "?"}.`;
    }
    line.textContent = text;
    line.dataset.state = state;
  }

  // The trainee's own hands, drawn over their live picture. Never saved.
  // Shows: detected hand points and bones, palm centre and picture position, hand boxes,
  // the recent palm path, and how much of the step's teacher hand path is matched.
  function drawHands() {
    const canvas = $("live-overlay");
    const img = $("live-img");
    const box = $("live-box").getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(box.width * ratio) || canvas.height !== Math.round(box.height * ratio)) {
      canvas.width = Math.round(box.width * ratio);
      canvas.height = Math.round(box.height * ratio);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const live = detail.live;
    const hands = (live && live.hands) || [];
    const motion = (live && live.motion) || {};
    const trail = motion.trail || [];
    if (!$("show-points").checked || img.hidden || !img.naturalWidth) return;

    const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
    const x0 = (box.width - w) / 2, y0 = (box.height - h) / 2;
    const toPx = (p) => [x0 + p[0] * w, y0 + p[1] * h];
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    // 1. The recent path of the palm centre (the motion that auto-advance matches).
    if (trail.length > 1) {
      for (let i = 1; i < trail.length; i++) {
        const [ax, ay] = toPx(trail[i - 1]), [bx, by] = toPx(trail[i]);
        ctx.strokeStyle = `rgba(255, 209, 102, ${0.18 + 0.72 * (i / trail.length)})`;
        ctx.lineWidth = 4;
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      }
      const [sx, sy] = toPx(trail[0]);
      ctx.fillStyle = "rgba(255, 209, 102, 0.9)";
      ctx.beginPath(); ctx.arc(sx, sy, 3.5, 0, Math.PI * 2); ctx.fill();
    }

    // 2. Each detected hand: box, bones, joints, palm centre and its picture position.
    let biggest = null;
    for (const hand of hands) {
      const norm = hand.points || [];
      const pts = norm.map(toPx);
      if (pts.length < 21) continue;
      const color = hand.side === "left" ? "#f0b43c" : "#58d1b3";
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const pad = 10;
      const bx = Math.min(...xs) - pad, by = Math.min(...ys) - pad;
      const bw = Math.max(...xs) - bx + pad, bh = Math.max(...ys) - by + pad;
      ctx.fillStyle = hand.side === "left" ? "rgba(240,180,60,0.08)" : "rgba(88,209,179,0.08)";
      ctx.strokeStyle = hand.side === "left" ? "rgba(240,180,60,0.75)" : "rgba(88,209,179,0.75)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 5]);
      ctx.beginPath(); ctx.rect(bx, by, bw, bh); ctx.fill(); ctx.stroke();
      ctx.setLineDash([]);
      const score = typeof hand.score === "number" ? ` ${Math.round(hand.score * 100)}%` : "";
      ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif";
      ctx.textBaseline = "bottom";
      ctx.fillStyle = color;
      ctx.fillText(`Hand ${hand.side || "?"}${score}`, bx, Math.max(12, by - 3));

      // bones and joints
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (const [a, b] of BONES) { ctx.moveTo(pts[a][0], pts[a][1]); ctx.lineTo(pts[b][0], pts[b][1]); }
      ctx.stroke();
      for (let i = 0; i < pts.length; i++) {
        ctx.fillStyle = i === 0 ? "#ffffff" : "#0c1a16";
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(pts[i][0], pts[i][1], i === 0 ? 4.2 : 2.8, 0, Math.PI * 2);
        ctx.fill(); if (i !== 0) ctx.stroke();
      }

      // palm centre: midpoint of wrist (0) and middle-finger base (9), the same point
      // the server uses for the motion trail and hand size.
      const palmNorm = [(norm[0][0] + norm[9][0]) / 2, (norm[0][1] + norm[9][1]) / 2];
      const palmSize = Math.hypot(norm[9][0] - norm[0][0], norm[9][1] - norm[0][1]);
      const [px, py] = toPx(palmNorm);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(px, py, 6, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(px - 10, py); ctx.lineTo(px + 10, py);
      ctx.moveTo(px, py - 10); ctx.lineTo(px, py + 10); ctx.stroke();
      ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif";
      ctx.textBaseline = "middle";
      const label = `palm ${palmNorm[0].toFixed(2)}, ${palmNorm[1].toFixed(2)} · size ${palmSize.toFixed(2)}`;
      const tw = ctx.measureText(label).width;
      const lx = Math.max(4, Math.min(box.width - tw - 10, px + 12));
      const ly = Math.max(14, Math.min(box.height - 14, py - 16));
      ctx.fillStyle = "rgba(8, 20, 18, 0.72)";
      ctx.fillRect(lx - 4, ly - 8, tw + 8, 16);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, lx, ly);
      if (!biggest || palmSize > biggest.size) biggest = { norm: palmNorm, size: palmSize };
    }

    // 3. HUD: detection count, palm position and the hand-path match progress.
    const cov = Math.max(0, Math.min(1, Number(motion.coverage) || 0));
    const thr = Math.max(0, Math.min(1, Number(motion.threshold) || 0));
    const hudW = Math.min(252, box.width - 20), hudH = 92;
    ctx.fillStyle = "rgba(8, 20, 18, 0.78)";
    ctx.strokeStyle = "rgba(255,255,255,0.16)";
    ctx.lineWidth = 1;
    if (ctx.roundRect) {
      ctx.beginPath(); ctx.roundRect(10, 10, hudW, hudH, 10); ctx.fill(); ctx.stroke();
    } else {
      ctx.fillRect(10, 10, hudW, hudH);
    }
    ctx.textBaseline = "top";
    ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif";
    ctx.fillStyle = hands.length ? "#58d1b3" : "#c9d3cf";
    ctx.fillText(`Hand detection: ${hands.length ? `${hands.length} hand${hands.length > 1 ? "s" : ""}` : "no hands"}`, 20, 18);
    ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
    ctx.fillStyle = "#e8efec";
    ctx.fillText(biggest ? `Palm position: x ${biggest.norm[0].toFixed(2)}, y ${biggest.norm[1].toFixed(2)}` : "Palm position: —", 20, 36);
    const pct = Math.round(cov * 100), need = Math.round(thr * 100);
    const note = motion.template === false ? "no teacher hand path for this step"
      : motion.auto === false ? "auto-advance is off" : `needs ${need}%`;
    ctx.fillStyle = motion.template !== false && cov >= thr ? "#58d1b3" : "#ffd166";
    ctx.fillText(`Motion match: ${pct}% (${note})`, 20, 53);
    // progress bar
    const barX = 20, barY = 74, barW = hudW - 20, barH = 8;
    ctx.fillStyle = "rgba(255,255,255,0.14)";
    ctx.fillRect(barX, barY, barW, barH);
    ctx.fillStyle = thr > 0 && cov >= thr ? "#58d1b3" : "#ffd166";
    ctx.fillRect(barX, barY, Math.round(barW * cov), barH);
    if (thr > 0) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(barX + Math.round(barW * thr) - 1, barY - 2, 2, barH + 4);
    }
    ctx.fillStyle = "rgba(201,211,207,0.85)";
    ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
    ctx.fillText("\u2014 palm trail    \u25CF joint    \u2501 bones", 20, barY + barH + 4);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  function keepLooping() {
    if (!detail.range || !detail.data) return;
    const video = $("expert-video");
    if (video.readyState < 1 || !video.dataset.src) return;
    const { start, end } = detail.range;
    if (end <= start) return;
    const t = video.currentTime;
    if (t >= end - 0.04 || t < start - 0.5) {
      try { video.currentTime = start; } catch (e) { /* ignore */ }
      if (video.paused) playExpert();
    }
  }

  let detailRefreshing = false, detailRefreshAgain = false;

  async function refreshDetail() {
    if (detailRefreshing) { detailRefreshAgain = true; return; }
    detailRefreshing = true;
    do {
      detailRefreshAgain = false;
      const id = detail.id;
      if (!id) break;
      try {
        const d = await api("GET", `/api/devices/trainee?id=${encodeURIComponent(id)}`);
        if (detail.id !== id) { detailRefreshAgain = false; break; }
        renderDetail(d);
        clearErr();
      } catch (e) {
        if (detail.id === id) showErr(e);
      }
    } while (detailRefreshAgain);
    detailRefreshing = false;
  }

  async function detailLoop(id) {
    const gen = ++pollGen;
    liveLoop(id, gen);
    while (gen === pollGen && detail.id === id) {
      await refreshDetail();
      await sleep(1000);
    }
  }

  function watchChanges() {
    if (!window.EventSource) return;
    const es = new EventSource("/api/devices/events");
    es.onmessage = () => { if (detail.id) refreshDetail(); };
  }

  async function liveLoop(id, gen) {
    while (gen === pollGen && detail.id === id) {
      if (detail.data && !document.hidden) {
        try {
          const live = await api("GET", `/api/devices/live?id=${encodeURIComponent(id)}`);
          if (gen !== pollGen || detail.id !== id) return;
          renderLive(live);
        } catch (e) { /* the slower loop shows the error */ }
      }
      await sleep(200);
    }
  }

  async function changeStep(body) {
    if (!detail.id) return;
    $("step-prev").disabled = true;
    $("step-next").disabled = true;
    try {
      await api("POST", "/api/devices/step", Object.assign({ trainee_id: detail.id }, body));
      renderDetail(await api("GET", `/api/devices/trainee?id=${encodeURIComponent(detail.id)}`));
      playExpert();
      clearErr();
    } catch (e) {
      showErr(e);
      if (detail.data) updateStepButtons(detail.data);
    }
  }

  async function nudge(body) {
    if (!detail.id) return;
    try {
      const out = await api("POST", "/api/devices/nudge", Object.assign({ trainee_id: detail.id }, body));
      if (out.live) renderLive(out.live);
      clearErr();
    } catch (e) { showErr(e); }
  }

  // ------------------------------------------------------------ routing

  function detailIdFromHash() {
    const m = /^#trainee=(.+)$/.exec(location.hash || "");
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  }

  function stopMedia() {
    const img = $("live-img");
    if (img.dataset.src) {
      img.removeAttribute("src");
      img.dataset.src = "";
    }
    const video = $("expert-video");
    if (video.dataset.src) {
      video.pause();
      video.removeAttribute("src");
      video.dataset.src = "";
      video.load();
    }
  }

  function showOverview() {
    Object.assign(detail, { id: null, data: null, stepKey: "", range: null, live: null, stepsSig: "" });
    if ($("detail")) $("detail").hidden = true;
    if ($("overview")) $("overview").hidden = false;
    stopMedia();
    state.sig = "";
    overviewLoop();
  }

  function showDetail(id) {
    if (detail.id !== id) {
      Object.assign(detail, { data: null, stepKey: "", range: null, live: null, stepsSig: "" });
      stopMedia();
      $("detail-name").textContent = "";
      $("detail-session").textContent = "";
      $("detail-step").textContent = "Step";
      for (const k of ["action-title", "step-desc", "step-th", "expert-range", "assign-note", "teacher-words", "trainee-words", "wio-text"]) $(k).textContent = "";
      $("motion-pct").textContent = "—";
      $("motion-note").textContent = "Waiting for the hand check.";
      $("motion-fill").style.width = "0%";
      $("motion-readout").dataset.state = "idle";
      $("vqa-line").textContent = "VQA (Claude): —";
      $("vqa-line").dataset.state = "";
      $("steps").textContent = "";
      $("live-note").textContent = "Loading";
      $("live-note").hidden = false;
      $("live-img").hidden = true;
    }
    detail.id = id;
    if ($("overview")) $("overview").hidden = true;
    if ($("detail")) $("detail").hidden = false;
    detailLoop(id);
  }

  function route() {
    if (DETAIL_PAGE || !$("overview")) return;
    clearErr();
    // Old links (/devices#trainee=<id>) go to the new page.
    const id = detailIdFromHash();
    if (id) {
      location.replace("/lesson/trainees?id=" + encodeURIComponent(id));
      return;
    }
    showOverview();
  }

  if (DETAIL_PAGE) {
    $("detail-back").addEventListener("click", () => { location.href = "/devices"; });
    $("step-prev").addEventListener("click", () => changeStep({ delta: -1 }));
    $("step-next").addEventListener("click", () => changeStep({ delta: 1 }));
    $("detail-lesson").addEventListener("change", async () => {
      const pick = $("detail-lesson");
      if (!detail.id) return;
      pick.disabled = true;
      try {
        renderDetail(await api("POST", "/api/devices/trainee/lesson", { trainee_id: detail.id, recording_id: pick.value }));
        playExpert();
        clearErr();
      } catch (e) { showErr(e); }
      pick.disabled = false;
      pick.blur();
    });
    $("show-points").addEventListener("change", drawHands);
    $("request-clear").addEventListener("click", async () => {
      if (!detail.id) return;
      try { await api("POST", "/api/devices/ack", { trainee_id: detail.id }); $("request").hidden = true; } catch (e) { showErr(e); }
    });
    $("send-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const text = $("send-text").value.trim();
      if (!text) return;
      nudge({ text });
      $("send-text").value = "";
    });
    document.addEventListener("keydown", (e) => {
      if (!detail.id || e.metaKey || e.ctrlKey || e.altKey || ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (e.key === "ArrowRight") { e.preventDefault(); if (!$("step-next").disabled) changeStep({ delta: 1 }); }
      if (e.key === "ArrowLeft") { e.preventDefault(); if (!$("step-prev").disabled) changeStep({ delta: -1 }); }
    });
    window.addEventListener("resize", drawHands);

    // If the camera's picture stops, ask for it again.
    $("live-img").addEventListener("error", () => {
      const img = $("live-img");
      const src = img.dataset.src;
      if (!src) return;
      setTimeout(() => { if (img.dataset.src === src) img.src = src + "&t=" + Date.now(); }, 1500);
    });

    const video = $("expert-video");
    video.muted = true;
    video.addEventListener("loadedmetadata", () => {
      if (detail.range) {
        try { video.currentTime = detail.range.start; } catch (e) { /* ignore */ }
      }
      playExpert();
    });
    video.addEventListener("timeupdate", keepLooping);
    video.addEventListener("click", () => { if (video.paused) playExpert(); else video.pause(); });
    setInterval(keepLooping, 100);

    watchChanges();
    clearErr();
    const id = new URLSearchParams(location.search).get("id") || "";
    if (id) showDetail(id);
    else {
      $("detail").hidden = false;
      showErr(new Error("Say which trainee: add ?id=<trainee id> to this address."));
    }
  } else {
    window.addEventListener("hashchange", route);
    route();
  }
})();
