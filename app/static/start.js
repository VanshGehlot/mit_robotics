"use strict";
/* MueKru: start here, and the guided tour.

   One page for a judge, a visitor or a new teammate: who uses MueKru, the
   whole flow in order, the tools around the lesson, and what is real today.
   The guided tour shows the real app in a frame and explains each part.

   Rules for this page:
   - Every number here comes from the app's own state. Nothing is typed in.
   - It never changes a live run by itself. On a live server it does not move
     the shared screen (the projector and the table view follow that screen)
     unless the person ticks "Let the tour move the shared screen", and its
     "Try it" buttons only work on a rehearsal copy, so a tour can never add
     a learner to the real count.
   - Works offline. Nothing on this page leaves this laptop. */
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const POLL_MS = 1000;
  // The app's own order: keys 1 to 6. Server screens 4 and 5 are keys 5 and 6.
  const KEY_OF_SCREEN = { 1: 1, 2: 2, 3: 3, 4: 5, 5: 6 };

  let snap = null, labels = null, labelsMtime = null, offline = false;
  let testsCount = null, tapOn = false;
  let touring = false, ix = 0, busy = false, moveLive = false;
  let bodyKey = "", triesFor = -1, toolsKey = "", honestKey = "";

  async function getJSON(path) {
    const r = await fetch(path, { cache: "no-store" });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json();
  }
  async function post(path, body) {
    const r = await fetch(path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
    });
    let d = null;
    try { d = await r.json(); } catch (e) { /* no body */ }
    if (!r.ok) throw new Error((d && d.error) || `The app answered ${r.status}.`);
    return d;
  }

  // ---------------------------------------------------------------- facts
  const rehearsal = () => !!snap && snap.mode === "rehearsal";
  const mayMove = () => rehearsal() || moveLive;
  const steps = () => (labels && Array.isArray(labels.steps) ? labels.steps : []);
  const approved = () => steps().filter((s) => s.reviewed).length;
  const langs = () => (snap && Array.isArray(snap.languages) ? snap.languages : []);
  const translations = () => langs().filter((l) => l.code !== "en");
  const checkedLangs = () => translations().filter((l) => !l.draft).length;
  const ticked = () => (snap ? snap.state.ticks.length : 0);
  const total = () => (snap ? snap.steps_total || 0 : 0);
  const taught = () => (snap ? snap.taught_count || 0 : 0);
  const consentLive = () => (snap && snap.state && snap.state.consent_live) || { lesson: false, robot: false };
  const onOff = (v) => (v ? "on" : "off");
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const andList = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const langList = () => andList(langs().map((l) => l.name));
  const voiceList = () => andList(langs().filter((l) => l.voice).map((l) => l.name));
  const langName = (code) => { const l = langs().find((x) => x.code === code); return l ? l.name : String(code || ""); };
  const country = () => (labels && labels.source && labels.source.country) || "";
  function recTitle() {
    const r = snap && snap.active_recording;
    return (r && r.title) || (labels && labels.title_en) || "his work video";
  }
  function lessonIds(s) {
    if (s && s.stage && Array.isArray(s.stage.steps) && s.stage.steps.length) return s.stage.steps;
    return steps().map((x) => x.id);
  }
  function modeText() {
    if (offline || !snap) return ["The app is not answering", "off"];
    if (snap.mode !== "rehearsal") return ["Live app: passes count as real learners", "live"];
    if (snap.simulated) return ["Rehearsal copy with simulated consent", ""];
    return ["Rehearsal copy: passes are not counted", ""];
  }

  // ---------------------------------------------------------------- actions (rehearsal only)
  // The same as the app's T key: tick the next step, then show the step after it.
  async function tickNext() {
    const before = await getJSON("/api/state");
    const s = await post("/api/tick", { action: "next" });
    const id = s.state.ticks.find((x) => !before.state.ticks.includes(x));
    if (id == null || s.state.step !== id) return;
    const ids = lessonIds(s);
    const next = ids.slice(ids.indexOf(id) + 1).find((x) => !s.state.ticks.includes(x));
    if (next != null) await post("/api/step", { step: next });
  }
  async function tickAll() {
    for (let i = 0; i < 30; i++) {
      const s = await getJSON("/api/state");
      if (!s.steps_total || s.state.ticks.length >= s.steps_total) return;
      await tickNext();
    }
  }

  // ---------------------------------------------------------------- the flow and the tools
  const FLOW = [
    { n: 1, name: "Recording", screen: 1, what: "His work video. He says yes or no to teaching people and to teaching robots, separately." },
    { n: 2, name: "Review", screen: 2, what: "AI drafts the steps. A person fixes and approves each one." },
    { n: 3, name: "Learn", screen: 3, what: "One step at a time, in the learner's language. A trainer ticks each step done right. Nothing for robots here." },
    { n: 4, name: "Robot lab", page: "/static/lab.html", what: "Robot-ready data, only after a person passed and he agreed." },
    { n: 5, name: "Worker", screen: 4, what: "How many people he taught, who may use it, and what he would earn." },
    { n: 6, name: "Thanks", screen: 5, what: "His reaction, and the real count of people taught." },
  ];
  function flowNow(f) {
    if (!snap) return ["", ""];
    const c = consentLive();
    if (f.n === 1) return [`People ${onOff(c.lesson)}, robots ${onOff(c.robot)}`, ""];
    if (f.n === 2) {
      const n = steps().length, a = approved();
      return [n ? `${a} of ${n} steps approved` : "No steps yet", n && a === n ? "ok" : ""];
    }
    if (f.n === 3) return [`${ticked()} of ${total()} steps ticked`, total() && ticked() >= total() ? "ok" : ""];
    if (f.n === 4) return [snap.robot_open ? "Open" : "Locked", snap.robot_open ? "ok" : "no"];
    if (f.n === 5) return [`${count(taught(), "person", "people")} taught`, ""];
    return [snap.reaction_version ? "His reaction is in" : "No reaction video yet", ""];
  }
  function toolItems() {
    const items = [
      { href: "/static/table.html", name: "Table view", text: "His hands, life size, on black, for a projector over the learner's table." },
      { href: "/static/testrun.html", name: "Test a learner", text: "A guided learner test for the trainer: kit check, try before, the lesson with ticks, try after." },
      { href: "/tests", name: "Learner tests", text: "Every result, before and after one lesson, including anyone who did worse." },
      { href: "/static/judge.html", name: "Judge page", text: "Full screen Yes or No for robots. A press on stage, never his recorded answer." },
      { href: "/onboard", name: "Add a recording", text: "Upload a work video, enter his answers, draft and approve the steps, find his hands." },
    ];
    if (snap && snap.coach && snap.coach.enabled) {
      items.push({ name: "Live coach", text: "On screen 3, press K. A voice coach in the learner's language. The learner agrees first, and only the trainer's ticks count." });
    } else {
      items.push({ name: "Live coach", text: "Off on this copy. Start MueKru with --coach to use it.", off: true });
    }
    if (tapOn) items.push({ name: "Teacher's tap", text: "On screen 3: Space takes a photo of the part (the learner agrees first), W sends the trainer's tap. It never ticks a step." });
    items.push({ name: "Presenter keys", text: "In the demo, press H to see every key." });
    return items;
  }
  function honestItems() {
    if (!snap) return [];
    const n = steps().length, a = approved();
    const out = [];
    out.push(["yes", labels && labels.draft_source === "ai"
      ? `AI drafted the steps from still frames of his video. A person approves each one: ${a} of ${n} so far.`
      : `A person wrote the steps and approves each one: ${a} of ${n} so far.`]);
    out.push(["yes", "The gate is one check in the code: a person passed AND he agreed. The screen and the download both use it."]);
    out.push(["yes", "His hands are found on this laptop with MediaPipe. The 3D points come from his stereo camera, with OpenCV."]);
    out.push(["yes", `People taught so far: ${taught()}. Only real passes count. Rehearsal passes never do.`]);
    out.push(["not", "We have not trained a robot. The robot lab shows the data a lab would license."]);
    out.push(["not", `Translations are drafts until a native speaker checks them: ${checkedLangs()} of ${translations().length} languages fully checked.`]);
    out.push(["not", "Earnings on the worker page are a mockup. His share is not decided yet."]);
    if (snap.simulated) out.push(["not", "This copy uses simulated consent for rehearsal. His real answers are not in yet."]);
    else if (snap.labels_consent && !snap.labels_consent.confirmed) out.push(["not", "His signed answers are not entered yet."]);
    return out;
  }

  // ---------------------------------------------------------------- home
  function openPart(p) {
    if (p.page) { location.href = p.page; return; }
    // On a live server, opening a part from here never moves the shared screen.
    if (!rehearsal()) { location.href = "/"; return; }
    post("/api/screen", { screen: p.screen }).catch(() => {}).finally(() => { location.href = "/"; });
  }
  function buildFlow() {
    const ol = $("flow");
    if (ol.children.length) return;
    FLOW.forEach((f) => {
      const li = el("li");
      li.tabIndex = 0;
      li.setAttribute("role", "link");
      li.append(el("span", "n", String(f.n).padStart(2, "0")), el("span", "name", f.name), el("span", "what", f.what), el("span", "now"));
      li.addEventListener("click", () => openPart(f));
      li.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); openPart(f); } });
      ol.appendChild(li);
    });
  }
  function renderHome() {
    const [mt, mc] = modeText();
    const m = $("mode");
    m.textContent = mt;
    m.className = `mode ${mc}`.trim();
    const lock = $("role-lock");
    lock.textContent = snap ? (snap.robot_open ? "Open now" : "Locked now") : "";
    lock.classList.toggle("open", !!(snap && snap.robot_open));
    $("flow-note").textContent = snap && !rehearsal()
      ? "Live app: this page never moves the shared screen. Each part opens the app as it is now. In the app, press 1 to 6."
      : "";
    buildFlow();
    [...$("flow").children].forEach((li, i) => {
      const [t, cls] = flowNow(FLOW[i]);
      const now = li.querySelector(".now");
      now.textContent = t;
      now.className = `now ${cls}`.trim();
    });
    const tools = toolItems();
    const tk = JSON.stringify(tools);
    if (tk !== toolsKey) {
      toolsKey = tk;
      const ul = $("tools");
      ul.textContent = "";
      tools.forEach((t) => {
        const li = el("li", t.off ? "off" : "");
        if (t.href) { const a = el("a", "", t.name); a.href = t.href; li.append(a); } else li.append(el("b", "", t.name));
        li.append(el("span", "k", `  ${t.text}`));
        ul.appendChild(li);
      });
    }
    const honest = honestItems();
    const hk = JSON.stringify(honest);
    if (hk !== honestKey) {
      honestKey = hk;
      const ul = $("honest");
      ul.textContent = "";
      honest.forEach(([kind, text]) => {
        const li = el("li", kind);
        li.append(el("b", "", kind === "yes" ? "Real" : "Not yet"), document.createTextNode(` ${text}`));
        ul.appendChild(li);
      });
    }
  }
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[data-screen]");
    if (!a || touring) return;
    e.preventDefault();
    openPart({ screen: Number(a.dataset.screen) });
  });

  // ---------------------------------------------------------------- tour stops
  function moreLinks() {
    return [
      { href: "/static/table.html", name: "Table view", text: "his hands, life size, for a projector over the learner's table." },
      { href: "/static/judge.html", name: "Judge page", text: "full screen Yes or No for robots, for the moment he says no." },
      { href: "/onboard", name: "Add a recording", text: "upload, his answers, steps, hands, and his reaction." },
      { href: "/static/testrun.html", name: "Test a learner", text: "the trainer's guided test: kit check, try before, lesson, try after." },
      { href: "/tests", name: "Learner tests", text: "every result, before and after." },
      snap && snap.coach && snap.coach.enabled
        ? { name: "Live coach", text: "on screen 3, press K. The learner agrees first. Only the trainer's ticks count." }
        : { name: "Live coach", text: "off on this copy. Start MueKru with --coach." },
    ];
  }
  const STOPS = [
    {
      screen: 1, kicker: "Welcome", title: () => "One recording. Two students.",
      body: () => [
        "A skilled worker's video teaches a person first, in their own language.",
        "Only after a person has passed, and only if he agrees, may a robot learn from it.",
        "This tour walks through the real app, part by part. It runs on this laptop, with no internet.",
      ],
      look: () => "Use Next or the arrow keys. You can also click inside the app.",
      now: () => `This copy: ${modeText()[0]}.`,
    },
    {
      screen: 1, kicker: "The recording", title: () => "He owns the recording",
      body: () => [
        `It starts with a real work session${country() ? ` from ${country()}` : ""}, filmed from his point of view: ${recTitle()}.`,
        "He decides two things, separately: may it teach people, and may it teach robots. He can change his mind later.",
      ],
      look: () => "The two permission switches, Teach people and Teach robots.",
      now: () => {
        const c = consentLive();
        return `Teach people: ${onOff(c.lesson)}. Teach robots: ${onOff(c.robot)}.${snap.simulated ? " Simulated on this copy." : ""}`;
      },
    },
    {
      screen: 2, kicker: "Review",
      title: () => (labels && labels.draft_source === "ai" ? "AI drafts. A person approves." : "A person writes and approves the steps"),
      body: () => [
        labels && labels.draft_source === "ai"
          ? "An AI model looked at still frames from his video and drafted each step: when it starts and ends, the instruction, and how to check it was done right."
          : "A person wrote each step: when it starts and ends, the instruction, and how to check it was done right.",
        "A person fixes what is wrong and approves every step.",
        `Each step is also written in ${langList()}. Translations stay marked Draft until a native speaker checks them.`,
      ],
      look: () => "The list of steps, each with its own Approve tick.",
      now: () => `${approved()} of ${steps().length} steps approved. ${checkedLangs()} of ${translations().length} languages fully checked by a native speaker.`,
    },
    {
      screen: 3, kicker: "A person learns", title: () => "One step at a time, in their own language",
      body: () => [
        "The learner sees one step on loop, with one big instruction.",
        `Languages: ${langList()}.${voiceList() ? ` A step can be read aloud in ${voiceList()}.` : ""}`,
        "They can slow the video down, or see it full size.",
      ],
      look: () => "His video on the left, the lesson on the right. Nothing for robots is shown here: that lives in the Robot lab, behind the gate.",
      now: () => (snap.lesson_open
        ? `Language now: ${langName(snap.state.language)}.${snap.stage && snap.stage.label ? ` ${snap.stage.label}.` : ""}`
        : snap.lesson_reason),
      tries: [
        { label: "Next language", run: () => post("/api/language", { cycle: true }), done: "Language changed. Look at the big instruction." },
        { label: "Next step", run: () => post("/api/step", { delta: 1 }), done: "Moved to the next step." },
      ],
    },
    {
      screen: 3, kicker: "The trainer ticks", title: () => "A person checks the real work",
      body: () => [
        "The learner does the real task at a table. A trainer watches and ticks each step done right.",
        "No AI decides that a step is done. Only the trainer's tick counts.",
      ],
      look: () => "Each tick marks a step done in the list. The Robot lab stays locked until the last one.",
      now: () => `${ticked()} of ${total()} steps ticked.`,
      tries: [
        { label: "Tick the next step", run: tickNext, done: "Ticked. Look at the step list." },
        { label: "Untick", run: () => post("/api/tick", { action: "undo" }), done: "Unticked the last step." },
      ],
    },
    {
      page: "/static/lab.html", kicker: "The robot side opens", title: () => "It taught a person first",
      body: () => [
        "When every step is ticked, and he said yes to robots, the Robot lab opens.",
        "One check in the code decides it: a person passed AND he agreed. The Robot lab, the download and the lesson screen all use the same check.",
      ],
      look: () => (snap && snap.robot_open
        ? "Open: his measured hands next to his video."
        : "The Robot lab is locked now. It opens by itself when the gate opens."),
      now: () => (snap.robot_open ? "Robot side: open." : `Robot side: ${snap.reason}`),
      tries: [{ label: "Tick every step", run: tickAll, done: "Every step ticked. The Robot lab opens by itself." }],
    },
    {
      page: "/static/lab.html", kicker: "He can say no", title: () => "If he says no, the answer is no",
      body: () => [
        "Turn Teach robots off and the Robot lab locks at once. The download closes too.",
        "Turn it back on and it opens again, because a person already passed.",
      ],
      look: () => "On stage this is one key, C, or the Judge page's big No.",
      now: () => `Teach robots: ${onOff(consentLive().robot)}. Robot side: ${snap.robot_open ? "open" : "closed"}.`,
      tries: [
        { label: "Robots off", run: () => post("/api/consent", { kind: "robot", value: false }), done: "Robots off. The right half is dark." },
        { label: "Robots on", run: () => post("/api/consent", { kind: "robot", value: true }), done: "Robots on again." },
      ],
    },
    {
      page: "/static/lab.html", kicker: "What a lab gets", title: () => "Robot-ready data, only through the gate",
      body: () => [
        "His hands as data a robot lab could license: 21 points per hand, measured in 3D from his stereo camera, next to his video.",
        "The download holds the clip, the approved steps, the hand points and his consent record, with a plain README.",
        "We have not trained a robot with it.",
      ],
      look: () => "This page loads hand data only while the robot side is open.",
      now: () => (snap.robot_open ? "Robot side: open, so the data loads." : `Robot side: ${snap.reason} The data stays locked.`),
    },
    {
      screen: 4, kicker: "The worker's page", title: () => "What his recording did",
      body: () => [
        "How many people his recording taught, who may use it, and what he would earn.",
        "The earnings are a mockup. His share is not decided yet, and this app makes no payments.",
      ],
      look: () => "The count of people taught. It comes from real passes only.",
      now: () => `${count(taught(), "person", "people")} taught so far.`,
    },
    {
      screen: 5, kicker: "Thank you", title: () => "The teacher hears back",
      body: () => ["His reaction to someone learning from him, when we have it, and the real count of people taught."],
      now: () => (snap.reaction_version ? "His reaction video is in." : "His reaction video is not in yet."),
    },
    {
      page: "/tests#present", kicker: "Proof", title: () => "Every learner test result",
      body: () => [
        "Each learner tries the task once with no help, uses one lesson in their own language, then tries again. The same trainer counts the steps done right.",
        "Every result is shown, including anyone who did worse. It is a small test, and some of the gain comes from simply trying twice.",
      ],
      now: () => (testsCount == null ? "" : `${count(testsCount, "result", "results")} recorded so far.`),
    },
    {
      screen: 1, kicker: "More", title: () => "Tools around the lesson",
      body: () => [{ list: moreLinks() }],
      look: () => "In the demo, press H to see every presenter key.",
      tries: [{ label: "Reset the demo", run: () => post("/api/reset"), done: "Back to the start." }],
    },
  ];

  // ---------------------------------------------------------------- tour
  function say(text, bad) {
    const m = $("t-msg");
    m.textContent = text || "";
    m.classList.toggle("bad", !!bad);
  }
  function framePlace() {
    const f = $("frame");
    try { return { path: f.contentWindow.location.pathname, hash: f.contentWindow.location.hash }; } catch (e) { return { path: "", hash: "" }; }
  }
  function showStop(s) {
    if (s.screen && mayMove() && snap && snap.state.screen !== s.screen) {
      post("/api/screen", { screen: s.screen }).catch(() => {});
    }
    const want = s.page || "/";
    const [wantPath, wantHash] = want.split("#");
    const cur = framePlace();
    const same = cur.path === wantPath || (wantPath === "/" && cur.path === "/index.html");
    if (!same || (wantHash && cur.hash !== `#${wantHash}`)) $("frame").src = want;
  }
  function go(i) {
    ix = Math.max(0, Math.min(STOPS.length - 1, i));
    history.replaceState(null, "", `#tour-${ix + 1}`);
    say("");
    showStop(STOPS[ix]);
    renderTour();
  }
  function startTour(i) {
    touring = true;
    document.body.classList.add("touring");
    $("tour").hidden = false;
    fit();
    go(i || 0);
    $("t-next").focus();
  }
  function leaveTour() {
    touring = false;
    document.body.classList.remove("touring");
    $("tour").hidden = true;
    $("frame").src = "about:blank";
    history.replaceState(null, "", location.pathname);
    bodyKey = ""; triesFor = -1;
    render();
  }
  async function runTry(t, btn) {
    if (busy) return;
    if (!rehearsal()) { say("Try it works on a rehearsal copy only.", true); return; }
    busy = true;
    btn.disabled = true;
    say("Working...");
    try {
      await t.run();
      await refresh();
      say(t.done);
    } catch (e) {
      say(e.message || String(e), true);
    } finally {
      busy = false;
      btn.disabled = false;
    }
  }
  function renderBody(items) {
    const box = $("t-body");
    box.textContent = "";
    items.forEach((it) => {
      if (typeof it === "string") { box.appendChild(el("p", "", it)); return; }
      const ul = el("ul");
      it.list.forEach((x) => {
        const li = el("li");
        if (x.href) {
          const a = el("a", "", x.name);
          a.href = x.href;
          a.addEventListener("click", (e) => { e.preventDefault(); $("frame").src = x.href; });
          li.append(a);
        } else li.append(el("b", "", x.name));
        li.append(document.createTextNode(`: ${x.text}`));
        ul.appendChild(li);
      });
      box.appendChild(ul);
    });
  }
  function renderTries(s) {
    const box = $("t-try");
    box.textContent = "";
    if (!snap) return;
    const live = !rehearsal();
    (s.tries || []).forEach((t) => {
      const b = el("button", "btn", t.label);
      b.type = "button";
      b.disabled = live;
      b.addEventListener("click", () => runTry(t, b));
      box.appendChild(b);
    });
    if (live && (s.tries || []).length) {
      box.appendChild(el("p", "why", "Try it works on a rehearsal copy only, so a tour can never add a learner to the real count. Start one with ./run.sh --rehearsal."));
    }
    if (live && s.screen) {
      const lab = el("label", "why");
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = moveLive;
      cb.addEventListener("change", () => {
        moveLive = cb.checked;
        if (moveLive) showStop(STOPS[ix]);
        renderTour(true);
      });
      lab.append(cb, document.createTextNode(" Let the tour move the shared screen. On this live app that moves it for everyone watching, including the projector and the table view."));
      box.appendChild(lab);
    }
  }
  function renderTour(force) {
    if (!touring) return;
    const s = STOPS[ix];
    const dots = $("t-dots");
    if (dots.children.length !== STOPS.length) {
      dots.textContent = "";
      STOPS.forEach((_, i) => {
        const b = el("button");
        b.type = "button";
        b.title = `Part ${i + 1}: ${STOPS[i].kicker}`;
        b.addEventListener("click", () => go(i));
        dots.appendChild(b);
      });
    }
    [...dots.children].forEach((b, i) => { b.classList.toggle("on", i === ix); b.classList.toggle("past", i < ix); });
    $("t-kicker").textContent = `${ix + 1} of ${STOPS.length}  ·  ${s.kicker}`;
    $("t-title").textContent = s.title();
    const items = s.body();
    const key = `${ix}|${JSON.stringify(items)}`;
    if (key !== bodyKey) { bodyKey = key; renderBody(items); }
    let look = s.look ? s.look() : "";
    if (s.screen && snap && !mayMove() && snap.state.screen !== s.screen) {
      look = `The frame shows the live app as it is now. This part is on screen ${KEY_OF_SCREEN[s.screen]}.${look ? ` ${look}` : ""}`;
    }
    $("t-look").textContent = look;
    $("t-now").textContent = "";
    if (offline || !snap) {
      $("t-now").textContent = "The app is not answering.";
    } else {
      const now = s.now ? s.now() : "";
      if (now) $("t-now").append(el("b", "", "Right now: "), document.createTextNode(now));
    }
    if (force || triesFor !== ix || $("t-try").dataset.mode !== String(rehearsal())) {
      triesFor = ix;
      $("t-try").dataset.mode = String(rehearsal());
      renderTries(s);
    }
    $("t-back").disabled = ix === 0;
    $("t-next").textContent = ix === STOPS.length - 1 ? "Finish" : "Next";
  }
  function fit() {
    const top = document.querySelector(".top").offsetHeight;
    $("tour").style.top = `${top}px`;
    if (!touring) return;
    const box = $("stagebox"), f = $("frame"), pad = 24;
    const sc = Math.max(0.2, Math.min((box.clientWidth - pad * 2) / 1920, (box.clientHeight - pad * 2) / 1080));
    f.style.transform = `scale(${sc})`;
    f.style.left = `${Math.round((box.clientWidth - 1920 * sc) / 2)}px`;
    f.style.top = `${Math.round((box.clientHeight - 1080 * sc) / 2)}px`;
  }

  $("go-tour").addEventListener("click", () => startTour(0));
  $("t-back").addEventListener("click", () => go(ix - 1));
  $("t-next").addEventListener("click", () => (ix === STOPS.length - 1 ? leaveTour() : go(ix + 1)));
  $("t-exit").addEventListener("click", leaveTour);
  window.addEventListener("resize", fit);
  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (touring) {
      if (e.key === "ArrowRight" || e.key === "PageDown") { e.preventDefault(); go(ix + 1); }
      else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); go(ix - 1); }
      else if (e.key === "Escape") { e.preventDefault(); leaveTour(); }
      return;
    }
    if (e.key === "Enter" && (!t || t === document.body)) { e.preventDefault(); startTour(0); }
  });

  // ---------------------------------------------------------------- polling
  function render() {
    renderHome();
    renderTour();
  }
  async function refresh() {
    try {
      snap = await getJSON("/api/state");
      offline = false;
    } catch (e) {
      offline = true;
      render();
      return;
    }
    if (!labels || snap.labels_mtime !== labelsMtime) {
      try {
        labels = await getJSON("/api/labels");
        labelsMtime = snap.labels_mtime;
      } catch (e) { /* steps not shown right now: keep what we had */ }
    }
    render();
  }
  async function pollTests() {
    try {
      const d = await getJSON("/api/tests");
      testsCount = Array.isArray(d.tests) ? d.tests.length : null;
    } catch (e) { testsCount = null; }
  }
  async function pollTap() {
    try {
      const r = await fetch("/api/tap/status", { cache: "no-store" });
      tapOn = false;
      if (r.ok) { const d = await r.json(); tapOn = !!(d && d.enabled); }
    } catch (e) { tapOn = false; }
  }
  async function loop() {
    await refresh();
    setTimeout(loop, POLL_MS);
  }
  (async () => {
    await Promise.all([pollTests(), pollTap()]);
    await loop();
    setInterval(pollTests, 5000);
    setInterval(pollTap, 30000);
    const m = /^#tour(?:-(\d+))?$/.exec(location.hash);
    if (m) startTour(m[1] ? Number(m[1]) - 1 : 0);
  })();
})();
