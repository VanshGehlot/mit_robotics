"use strict";
/* I am a trainer, or I am a trainee. Accounts and sessions stay on this laptop. */
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { data: null, role: null, account: null };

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

  function roleName(role) {
    return role === "trainer" ? "trainer" : "trainee";
  }

  function accountsOf(role) {
    return ((state.data && state.data.accounts) || []).filter((a) => a.role === role);
  }

  function show(which) {
    $("gate").hidden = which !== "gate";
    $("accounts").hidden = which !== "accounts";
    $("desk").hidden = which !== "desk";
  }

  async function refresh() {
    state.data = await api("GET", "/api/accounts");
    if (state.account) {
      state.account = (state.data.accounts || []).find((a) => a.id === state.account.id) || null;
      if (!state.account) {
        show("gate");
        return;
      }
      state.role = state.account.role;
    }
    if (!$("desk").hidden) renderDesk();
    if (!$("accounts").hidden) renderAccounts();
  }

  function renderAccounts() {
    const role = state.role;
    $("accounts-title").textContent = role === "trainer" ? "Trainer accounts" : "Trainee accounts";
    $("accounts-lede").textContent = role === "trainer"
      ? "Add yourself, then create a training session."
      : "Add yourself, then attend a session.";
    const list = $("people");
    list.textContent = "";
    const people = accountsOf(role);
    if (!people.length) {
      list.append(el("li", { class: "empty" }, "No one yet. Add a name."));
      return;
    }
    for (const a of people) {
      const open = el("button", { class: "btn small", type: "button" }, "Continue");
      const del = el("button", { class: "btn small danger", type: "button" }, "Remove");
      open.addEventListener("click", () => enter(a));
      twoClick(del, async () => {
        await api("POST", "/api/accounts/delete", { id: a.id });
        await refresh();
      });
      list.append(el("li", {},
        el("div", { class: "who" }, el("b", { text: a.name }), el("span", { text: roleName(role) })),
        el("div", { class: "row" }, open, del)));
    }
  }

  function renderSessions(into, sessions, mine) {
    into.textContent = "";
    if (!sessions.length) {
      into.append(el("li", { class: "empty" }, mine
        ? "None yet. Create one above."
        : "No session yet. A trainer creates one, and it shows up here."));
      return;
    }
    for (const s of sessions) {
      const n = (s.attendees || []).length;
      const meta = [
        s.trainer_name ? `Trainer ${s.trainer_name}` : "",
        (s.lessons || []).length > 1
          ? `${s.lessons.length} lessons: ${s.lessons.map((l) => l.title || "The lesson open now").join(", ")}`
          : (s.recording_title || "The lesson that is open now"),
        n === 1 ? "1 trainee" : `${n} trainees`,
      ].filter(Boolean).join(" · ");
      const actions = el("div", { class: "row" });
      if (mine) {
        const open = el("button", { class: "btn small ghost", type: "button" }, "Continue");
        const del = el("button", { class: "btn small danger", type: "button" }, "Remove");
        open.addEventListener("click", () => {
          location.href = s.recording_id
            ? `/onboard#rec=${encodeURIComponent(s.recording_id)}&step=1`
            : "/onboard";
        });
        twoClick(del, async () => {
          await api("POST", "/api/sessions/delete", { id: s.id, trainer_id: state.account.id });
          await refresh();
        });
        actions.append(open, del);
      } else {
        const gone = (s.attendees || []).some((p) => p.id === state.account.id);
        const go = el("button", { class: "btn small", type: "button" }, gone ? "Attend again" : "Attend");
        go.addEventListener("click", () => attend(s, go));
        actions.append(go);
      }
      into.append(el("li", {},
        el("div", { class: "sess" }, el("b", { text: s.title }), el("span", { text: meta })),
        actions));
    }
  }

  function renderDesk() {
    const a = state.account;
    $("desk-role").textContent = roleName(a.role);
    $("desk-name").textContent = a.name;
    $("trainer-desk").hidden = a.role !== "trainer";
    $("trainee-desk").hidden = a.role !== "trainee";
    if (a.role === "trainer") {
      const mine = (state.data.sessions || []).filter((s) => s.trainer_id === a.id);
      renderSessions($("trainer-sessions"), mine, true);
    } else {
      renderSessions($("trainee-sessions"), state.data.sessions || [], false);
    }
  }

  function enter(account) {
    state.account = account;
    state.role = account.role;
    $("accounts-err").textContent = "";
    $("session-err").textContent = "";
    $("attend-err").textContent = "";
    show("desk");
    renderDesk();
  }

  async function attend(session, button) {
    $("attend-err").textContent = "";
    button.disabled = true;
    try {
      await api("POST", "/api/sessions/attend", { session_id: session.id, trainee_id: state.account.id });
      // The trainee's own page: their own place in their own lessons. It does not
      // switch the demo's recording or screen, so nobody else's page moves.
      location.href = `/trainee/${encodeURIComponent(state.account.id)}`;
    } catch (e) {
      button.disabled = false;
      $("attend-err").textContent = e.message;
      try { await refresh(); } catch (err) { /* the message above stays */ }
    }
  }

  function twoClick(button, action) {
    const label = button.textContent;
    button.addEventListener("click", async () => {
      if (button.dataset.sure !== "1") {
        button.dataset.sure = "1";
        button.textContent = "Remove for good?";
        setTimeout(() => { button.dataset.sure = ""; button.textContent = label; }, 4000);
        return;
      }
      button.disabled = true;
      try { await action(); }
      catch (e) {
        button.disabled = false;
        const box = $("desk").hidden ? $("accounts-err") : $("session-err");
        box.textContent = e.message;
      }
    });
  }

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "text") node.textContent = v;
      else if (k === "class") node.className = v;
      else node.setAttribute(k, v);
    }
    for (const kid of kids) if (kid) node.append(kid);
    return node;
  }

  $("pick-trainer").addEventListener("click", () => openRole("trainer"));
  $("pick-trainee").addEventListener("click", () => openRole("trainee"));
  $("accounts-back").addEventListener("click", () => { state.role = null; show("gate"); });
  $("desk-back").addEventListener("click", () => {
    state.account = null;
    show("accounts");
    renderAccounts();
  });
  $("add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("accounts-err").textContent = "";
    const name = $("add-name").value;
    try {
      const account = await api("POST", "/api/accounts", { name, role: state.role });
      $("add-name").value = "";
      await refresh();
      enter(account);
    } catch (err) {
      $("accounts-err").textContent = err.message;
    }
  });
  $("btn-new-session").addEventListener("click", () => {
    try { sessionStorage.setItem("muekru.trainer", state.account.id); } catch (e) { /* storage blocked */ }
  });

  let picked = false;
  async function openRole(role) {
    picked = true;
    if (!state.data) {
      try { await refresh(); }
      catch (e) { $("accounts-err").textContent = e.message; }
    }
    state.role = role;
    state.account = null;
    show("accounts");
    renderAccounts();
    $("add-name").focus();
  }

  refresh().then(() => { if (!picked) show("gate"); }).catch((e) => {
    show("gate");
    const note = document.createElement("p");
    note.className = "err";
    note.textContent = e.message;
    $("gate").append(note);
  });
})();
