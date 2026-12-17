"use strict";
/* Device hub: Wi-Fi cameras and Wio Terminals, dragged onto trainees of a session.
   Overview polls /api/devices every 2 s; a trainee's detail (#trainee=<id>)
   polls /api/devices/trainee every 1 s and loops the expert clip to the step. */
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { overview: null, sig: "" };
  const detail = {
    id: null,
    data: null,
    stepKey: "",
    range: null,       // { start, end } for the expert clip loop
  };
  let draggingKind = null;  // "camera" | "wio" while a device chip is being dragged
  let pollGen = 0;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function api(method, path, body) {
    const opts = { method, headers: {} };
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
    for (const kid of kids) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid);
    }
    return node;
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
    // `age` ticks every poll; everything else only changes when something real does.
    const sig = JSON.stringify(data, (k, v) => (k === "age" ? undefined : v));
    if (!force && sig === state.sig) return;
    state.sig = sig;
    if (!draggingKind) renderOverview();
  }

  function deviceById(id) {
    return ((state.overview && state.overview.devices) || []).find((d) => d.id === id) || null;
  }

  function deviceRow(d) {
    const meta = [
      d.id !== d.name ? d.id : "",
      d.ip || "no IP",
      d.rssi !== null && d.rssi !== undefined ? `${d.rssi} dBm` : "",
      d.online ? "online" : "offline",
    ].filter(Boolean).join(" · ");
    const row = el("li", { class: "dev-item" + (d.online ? "" : " offline"), draggable: d.online },
      el("i", { class: "dot " + (d.online ? "online" : "offline") }),
      el("div", { class: "dev-who" },
        el("b", { text: d.name || d.id }),
        el("span", { text: meta })));
    if (d.online) {
      row.title = `Drag onto a trainee's ${d.kind === "camera" ? "Camera" : "Wio"} slot`;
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
    $(countId).textContent = items.length ? `${online} online / ${items.length}` : "none";
    if (!items.length) {
      list.append(el("li", { class: "empty", text: emptyText }));
      return;
    }
    for (const d of items) list.append(deviceRow(d));
  }

  function renderOverview() {
    if (!state.overview) return;
    renderDeviceList("cam-list", "cam-count", "camera",
      "No camera yet. Flash firmware/camera/camera.ino; it appears here once it joins the Wi-Fi.");
    renderDeviceList("wio-list", "wio-count", "wio",
      "No Wio Terminal yet. Flash firmware/wio_terminal/wio_terminal.ino; it appears here once it joins the Wi-Fi.");

    const wrap = $("sessions");
    wrap.textContent = "";
    const sessions = state.overview.sessions || [];
    const trainees = state.overview.trainees || [];
    if (!sessions.length) {
      wrap.append(el("div", { class: "card" },
        el("p", { class: "empty", text: "No session yet. A trainer creates one on the home page; it shows up here." })));
      return;
    }
    for (const s of sessions) wrap.append(sessionCard(s, trainees));
  }

  function sessionCard(s, trainees) {
    const attendees = s.attendees || [];
    const attending = new Set(attendees.map((p) => p.id));
    const choices = trainees.filter((t) => !attending.has(t.id));

    const meta = [
      s.trainer_name ? `Trainer ${s.trainer_name}` : "",
      s.recording_title || "The lesson that is open now",
      attendees.length === 1 ? "1 trainee" : `${attendees.length} trainees`,
    ].filter(Boolean).join(" · ");

    // Add a trainee to the session (the same call the desks use).
    const addRow = el("div", { class: "add-trainee" });
    if (choices.length) {
      const select = el("select", { "aria-label": "Trainee to add" });
      for (const t of choices) select.append(el("option", { value: t.id, text: t.name }));
      const add = el("button", { class: "btn small ghost", type: "button" }, "Add trainee");
      add.addEventListener("click", async (e) => {
        e.stopPropagation();
        add.disabled = true;
        try {
          await api("POST", "/api/sessions/attend", { session_id: s.id, trainee_id: select.value });
          const data = await api("GET", "/api/devices");
          applyOverview(data, true);
          clearErr();
        } catch (err) {
          add.disabled = false;
          showErr(err);
        }
      });
      addRow.append(select, add);
    } else {
      const hint = trainees.length
        ? "Every trainee is already in this session."
        : "No trainee accounts yet. Add one on the home page.";
      addRow.append(el("span", { class: "small muted", text: hint }));
    }

    const list = el("ul", { class: "attendee-list" });
    if (!attendees.length) {
      list.append(el("li", { class: "empty", text: "No trainees in this session yet." }));
    }
    for (const p of attendees) list.append(attendeeRow(s, p));

    return el("div", { class: "card session-card" },
      el("div", { class: "session-head" },
        el("div", {},
          el("h2", { text: s.title || "Untitled session" }),
          el("p", { class: "meta", text: meta }))),
      addRow,
      list);
  }

  function attendeeRow(session, p) {
    const row = el("li", { class: "trainee-row", tabindex: "0", role: "link" });
    const open = () => { location.hash = "trainee=" + encodeURIComponent(p.id); };
    row.addEventListener("click", open);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); }
    });

    const who = el("div", { class: "who" }, el("b", { text: p.name || p.id }));
    if (p.camera && p.camera_online) {
      const label = p.total ? `Step ${p.step} / ${p.total}` : "Live";
      who.append(el("span", { class: "step-pill", title: p.action || "", text: label }));
    }

    const slots = el("div", { class: "slots" },
      dropSlot(p, "camera", "Drop camera here"),
      dropSlot(p, "wio", "Drop Wio here"));

    row.append(who, slots);
    return row;
  }

  function dropSlot(p, kind, emptyLabel) {
    const assignedId = p[kind];
    const dev = assignedId ? deviceById(assignedId) : null;
    const online = kind === "camera" ? !!p.camera_online : !!p.wio_online;
    const slot = el("div", { class: "slot " + (kind === "camera" ? "camera-slot" : "wio-slot") + (assignedId ? " filled" : "") });

    if (assignedId) {
      slot.title = online ? "Online" : "Offline";
      slot.append(
        el("i", { class: "dot " + (online ? "online" : "offline") }),
        el("span", { class: "chip-name", text: dev ? dev.name : assignedId }),
        online ? null : el("span", { class: "offline-tag", text: "offline" }),
        el("button", {
          class: "unassign", type: "button", title: "Unassign", "aria-label": "Unassign",
          onclick: async (e) => {
            e.stopPropagation();
            try {
              const data = await api("POST", "/api/devices/unassign", { trainee_id: p.id, kind });
              applyOverview(data, true);
              clearErr();
            } catch (err) { showErr(err); }
          },
        }, "×"));
    } else {
      slot.append(el("span", { text: emptyLabel }));
    }

    // Clicks inside a slot must not open the trainee page.
    slot.addEventListener("click", (e) => e.stopPropagation());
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
    slot.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      slot.classList.remove("over");
      if (draggingKind !== kind) return;
      let payload = {};
      try { payload = JSON.parse(e.dataTransfer.getData("text/plain") || "{}"); } catch (err) { payload = {}; }
      draggingKind = null;
      if (!payload.id) return;
      try {
        const data = await api("POST", "/api/devices/assign", {
          trainee_id: p.id, device_id: payload.id, kind,
        });
        applyOverview(data, true);
        clearErr();
      } catch (err) { showErr(err); }
    });
    return slot;
  }

  // ------------------------------------------------------------ trainee detail

  function fmtTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = Math.floor(s % 60);
    return `${m}:${String(r).padStart(2, "0")}`;
  }

  function updateStepButtons(d) {
    $("step-prev").disabled = !d.step.total || d.step.index <= 0;
    $("step-next").disabled = !d.step.total || d.step.index >= d.step.total - 1;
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
    const st = d.step || { number: 0, total: 0, index: 0, action: "", description: "", start: 0, end: 0 };
    $("detail-name").textContent = d.trainee.name || d.trainee.id;
    $("detail-session").textContent = d.session ? d.session.title : "Not in a session yet";
    $("detail-step").textContent = st.total ? `Step ${st.number} / ${st.total}` : "No steps";
    $("action-title").textContent = st.action || "Lesson";
    $("step-desc").textContent = st.description || "No step description in the active lesson.";
    updateStepButtons(d);

    // Wio Terminal status
    const wio = d.wio;
    $("assign-note").textContent = d.wio_id
      ? `Wio Terminal: ${wio ? wio.name : d.wio_id} · ${wio && wio.online ? "online" : "offline"}`
      : "No Wio Terminal assigned to this trainee.";

    // Expert clip, looped to the current step
    const video = $("expert-video");
    if (d.clip_url && video.dataset.src !== d.clip_url) {
      video.dataset.src = d.clip_url;
      if (d.poster_url) video.poster = d.poster_url;
      video.src = d.clip_url;
      video.load();
    }
    detail.range = { start: Number(st.start) || 0, end: Number(st.end) || 0 };
    $("expert-range").textContent = st.total
      ? `Loops the step range ${fmtTime(st.start)} – ${fmtTime(st.end)} of the expert clip`
      : "No steps in the active lesson";
    const key = `${d.trainee.id}:${st.index}:${st.total}:${d.clip_url || ""}`;
    if (key !== detail.stepKey) {
      detail.stepKey = key;
      const v = video;
      if (v.readyState >= 1) {
        try { v.currentTime = detail.range.start; } catch (e) { /* not seekable yet */ }
        playExpert();
      }
    }

    // Trainee live camera (MJPEG)
    const img = $("live-img");
    const note = $("live-note");
    const cam = d.camera;
    if (cam && cam.online && cam.stream_url) {
      if (img.dataset.src !== cam.stream_url) {
        img.dataset.src = cam.stream_url;
        img.src = cam.stream_url;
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
      note.textContent = d.camera_id
        ? `Camera offline${cam ? " · " + cam.name : ""}`
        : "No camera assigned";
    }
  }

  function keepLooping() {
    if (!detail.range || !detail.data) return;
    const video = $("expert-video");
    if (video.readyState < 1) return;
    const { start, end } = detail.range;
    const t = video.currentTime;
    if (t >= end - 0.04 || t < start - 0.5) {
      try { video.currentTime = start; } catch (e) { /* ignore */ }
      if (video.paused) playExpert();
    }
  }

  async function detailLoop(id) {
    const gen = ++pollGen;
    while (gen === pollGen && detail.id === id) {
      try {
        const d = await api("GET", `/api/devices/trainee?id=${encodeURIComponent(id)}`);
        if (gen !== pollGen || detail.id !== id) return;
        renderDetail(d);
        clearErr();
      } catch (e) {
        if (gen === pollGen) showErr(e);
      }
      await sleep(1000);
    }
  }

  async function changeStep(delta) {
    if (!detail.id) return;
    $("step-prev").disabled = true;
    $("step-next").disabled = true;
    try {
      await api("POST", "/api/devices/step", { trainee_id: detail.id, delta });
      const d = await api("GET", `/api/devices/trainee?id=${encodeURIComponent(detail.id)}`);
      renderDetail(d);
      playExpert();
      clearErr();
    } catch (e) {
      showErr(e);
      if (detail.data) updateStepButtons(detail.data);
    }
  }

  // ------------------------------------------------------------ routing

  function detailIdFromHash() {
    const m = /^#trainee=(.+)$/.exec(location.hash || "");
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  }

  function showOverview() {
    detail.id = null;
    detail.data = null;
    detail.stepKey = "";
    detail.range = null;
    $("detail").hidden = true;
    $("overview").hidden = false;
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
    overviewLoop();
  }

  function showDetail(id) {
    const fresh = detail.id !== id;
    detail.id = id;
    if (fresh) {
      detail.data = null;
      detail.stepKey = "";
      detail.range = null;
      $("detail-name").textContent = "…";
      $("detail-session").textContent = "";
      $("detail-step").textContent = "Step –";
      $("action-title").textContent = "";
      $("step-desc").textContent = "";
      $("expert-range").textContent = "";
      $("assign-note").textContent = "";
      $("live-note").textContent = "Loading…";
      $("live-note").hidden = false;
    }
    $("overview").hidden = true;
    $("detail").hidden = false;
    detailLoop(id);
  }

  function route() {
    clearErr();
    const id = detailIdFromHash();
    if (id) showDetail(id);
    else showOverview();
  }

  $("detail-back").addEventListener("click", () => { location.hash = ""; });
  $("step-prev").addEventListener("click", () => changeStep(-1));
  $("step-next").addEventListener("click", () => changeStep(1));
  window.addEventListener("hashchange", route);

  // The expert clip loop: check often so a 5 s step loops tightly.
  const video = $("expert-video");
  video.muted = true;
  video.addEventListener("loadedmetadata", () => {
    if (detail.range) {
      try { video.currentTime = detail.range.start; } catch (e) { /* ignore */ }
    }
    playExpert();
  });
  video.addEventListener("timeupdate", keepLooping);
  video.addEventListener("click", () => {
    if (video.paused) playExpert(); else video.pause();
  });
  setInterval(keepLooping, 100);

  route();
})();
