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
  let bodyKey = "", triesKey = "", toolsKey = "", honestKey = "";
  const tried = new Set(); // tour parts where the visitor already did the Try it
  let spotTimer = null;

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
  // A rehearsal copy started with --simulated-open or --robots-always-open opens the
  // robot side before anyone passes. Say so, never pretend the gate did it.
  const openNoPass = () => !!snap && !!snap.robot_open && String(snap.reason || "").startsWith("Open in Simulated mode");
  const alwaysOpen = () => !!snap && snap.robots_always_open === true;
  const saidNo = () => !!snap && !snap.robot_open && /said no|has not agreed/i.test(String(snap.reason || ""));
  const passedNow = () => total() > 0 && ticked() >= total();
  function modeText() {
    if (offline || !snap) return ["The app is not answering", "off"];
    if (snap.mode !== "rehearsal") return ["Live app: passes count as real learners", "live"];
    if (openNoPass()) return ["Rehearsal copy: robot side open for practice", ""];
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
    if (f.n === 4) return [snap.robot_open ? (openNoPass() ? "Open for practice" : "Open") : "Locked", snap.robot_open ? "ok" : "no"];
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
    if (openNoPass()) out.push(["not", "On this copy the robot side opens without a pass, for rehearsal only. The real app keeps the gate."]);
    if (snap.simulated) out.push(["not", "This copy uses simulated consent for rehearsal. His real answers are not in yet."]);
    else if (snap.labels_consent && !snap.labels_consent.confirmed) out.push(["not", "His signed answers are not entered yet."]);
    return out;
  }

  // ---------------------------------------------------------------- home
  function openPart(p) {
    if (p.page) { location.href = p.page; return; }
    // On a live server, opening a part from here never moves the shared screen.
    if (!rehearsal()) { location.href = "/lesson"; return; }
    post("/api/screen", { screen: p.screen }).catch(() => {}).finally(() => { location.href = "/lesson"; });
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
  function renderHero() {
    const v = $("hero-video");
    const show = !!snap && snap.content_open !== false;
    if (show && !v.dataset.on) {
      v.dataset.on = "1";
      v.poster = "/media/poster.jpg";
      v.src = "/media/clip.mp4";
      v.play().catch(() => { /* the poster stays */ });
    } else if (!show && v.dataset.on) {
      delete v.dataset.on;
      v.pause();
      v.removeAttribute("src");
      v.removeAttribute("poster");
      v.load();
    }
    $("hero-off").hidden = show || !snap;
    if (!snap) return;
    if (!show) $("hero-off").textContent = snap.content_reason || "His video is not shown here.";
    let pv, pn, pc = "";
    if (!snap.lesson_open) { pv = "Not shown"; pn = snap.lesson_reason || ""; }
    else if (passedNow()) { pv = "Passed every step"; pn = "Ticked by the trainer, step by step."; pc = "ok"; }
    else { pv = "Learning"; pn = `${ticked()} of ${total()} steps ticked, in ${langName(snap.state.language)}`; }
    $("h-person-v").textContent = pv;
    $("h-person-n").textContent = pn;
    $("h-person").className = `stu ${pc}`.trim();
    let rv, rn, rc = "";
    if (openNoPass()) { rv = "Open for practice"; rn = "Rehearsal copy. The real app waits for a pass."; rc = "open"; }
    else if (snap.robot_open) { rv = "Open"; rn = "It taught a person first."; rc = "open"; }
    else if (saidNo()) { rv = "Closed"; rn = snap.reason; rc = "no"; }
    else { rv = "Locked"; rn = snap.reason || ""; }
    $("h-robot-v").textContent = rv;
    $("h-robot-n").textContent = rn;
    $("h-robot").className = `stu robot ${rc}`.trim();
    $("path-lab").textContent = snap.robot_open ? "Open now" : "Locked now";
    const g = $("gate-now");
    if (openNoPass()) { g.textContent = "This copy: open without a pass, for rehearsal only. The real app keeps the gate."; g.className = "gate-now"; }
    else if (snap.robot_open) { g.textContent = "Right now: open. It taught a person first."; g.className = "gate-now open"; }
    else { g.textContent = `Right now: ${snap.reason}`; g.className = `gate-now ${saidNo() ? "no" : ""}`.trim(); }
  }
  function renderHome() {
    renderHero();
    const [mt, mc] = modeText();
    const m = $("mode");
    m.textContent = mt;
    m.className = `mode ${mc}`.trim();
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
      { href: "/onboard", name: "Add a recording", text: "upload, his answers, steps, and hands." },
      { href: "/static/testrun.html", name: "Test a learner", text: "the trainer's guided test: kit check, try before, lesson, try after." },
      { href: "/tests", name: "Learner tests", text: "every result, before and after." },
      snap && snap.coach && snap.coach.enabled
        ? { name: "Live coach", text: "on screen 3, press K. The learner agrees first. Only the trainer's ticks count." }
        : { name: "Live coach", text: "off on this copy. Start MueKru with --coach." },
    ];
  }
  const CHAPTERS = ["Start", "Record", "Teach a person", "Teach a robot", "Give back", "Proof", "The ask"];
  const STOPS = [
    {
      ch: 0, screen: 1, kicker: "Welcome", title: () => "One recording. Two students.",
      body: () => [
        "A skilled worker's video teaches a person first, in their own language.",
        "A robot may learn from it only after a person has passed, and only if he says yes.",
        "This is the real app, running on this laptop with no internet. Twelve short parts, about two minutes.",
      ],
      look: () => "Use Next or the arrow keys. A gold box shows where to look.",
      now: () => `This copy: ${modeText()[0]}.`,
    },
    {
      ch: 1, screen: 1, spot: ["#perm-lesson", "#perm-robot"], kicker: "The recording", title: () => "He owns the recording",
      body: () => [
        `It starts with a real work session${country() ? ` from ${country()}` : ""}, filmed from his point of view: ${recTitle()}.`,
        "He decides two things, separately: may it teach people, and may it teach robots. He can change his mind later.",
      ],
      look: () => "His two switches: Teach people and Teach robots.",
      now: () => {
        const c = consentLive();
        return `Teach people: ${onOff(c.lesson)}. Teach robots: ${onOff(c.robot)}.${snap.simulated ? " Simulated on this copy." : ""}`;
      },
    },
    {
      ch: 1, screen: 2, spot: ["#review-list"], kicker: "Review",
      title: () => (labels && labels.draft_source === "ai" ? "AI drafts. A person approves." : "A person writes and approves the steps"),
      body: () => [
        labels && labels.draft_source === "ai"
          ? "An AI model looked at still frames from his video and drafted each step: when it starts and ends, the instruction, and how to check it was done right."
          : "A person wrote each step: when it starts and ends, the instruction, and how to check it was done right.",
        "A person fixes what is wrong and approves every step.",
        `Each step is also written in ${langList()}. Translations stay marked Draft until a native speaker checks them.`,
      ],
      look: () => "The steps, each with its own Approve tick.",
      now: () => `${approved()} of ${steps().length} steps approved. ${checkedLangs()} of ${translations().length} languages fully checked by a native speaker.`,
    },
    {
      ch: 2, screen: 3, spot: ["#lang-picker"], kicker: "A person learns", title: () => "One step at a time, in their own language",
      body: () => [
        "The learner sees one step on loop, with one big instruction.",
        `Languages: ${langList()}.${voiceList() ? ` A step can be read aloud in ${voiceList()}.` : ""}`,
        "They can slow the video down, or see it full size. Nothing for robots is shown on this screen.",
      ],
      look: () => "The language picker. Switch it and the instruction changes.",
      now: () => (snap.lesson_open
        ? `Language now: ${langName(snap.state.language)}.${snap.stage && snap.stage.label ? ` ${snap.stage.label}.` : ""}`
        : snap.lesson_reason),
      tries: () => [
        { label: "Next language", run: () => post("/api/language", { cycle: true }), done: "Language changed. Look at the big instruction." },
        { label: "Next step", run: () => post("/api/step", { delta: 1 }), done: "Moved to the next step." },
      ],
    },
    {
      ch: 2, screen: 3, spot: ["#checklist"], kicker: "The trainer ticks", title: () => "A person checks the real work",
      body: () => [
        "The learner does the real task at a table. A trainer watches and ticks each step done right.",
        "No AI decides that a step is done. Only the trainer's tick counts.",
      ],
      look: () => "The trainer's checklist. Each tick marks a step done.",
      now: () => `${ticked()} of ${total()} steps ticked.`,
      tries: () => [
        { label: "Tick the next step", run: tickNext, done: "Ticked. Look at the checklist." },
        { label: "Untick", run: () => post("/api/tick", { action: "undo" }), done: "Unticked the last step." },
      ],
    },
    {
      ch: 3, page: "/static/lab.html", kicker: "The robot side opens", title: () => "It taught a person first",
      body: () => (openNoPass()
        ? [
          "On this rehearsal copy the Robot lab is open before anyone passes, so you can look around.",
          "On the real app it opens only when every step is ticked and he said yes. One check in the code decides it, for the lesson screen, the Robot lab and the download.",
        ]
        : [
          "When every step is ticked, and he said yes to robots, the Robot lab opens.",
          "One check in the code decides it: a person passed AND he agreed. The lesson screen, the Robot lab and the download all use it.",
        ]),
      look: () => (snap && snap.robot_open
        ? "Open: his measured hands next to his video."
        : "Locked now. Press Tick every step and watch it open by itself."),
      now: () => (snap.robot_open ? `Robot side: ${openNoPass() ? "open for practice." : "open."}` : `Robot side: ${snap.reason}`),
      tries: () => (snap && snap.robot_open ? [] : [{ label: "Tick every step", run: tickAll, done: "Every step ticked. The Robot lab opens by itself." }]),
    },
    {
      ch: 3, page: "/static/lab.html", kicker: "He can say no", title: () => "If he says no, the answer is no",
      body: () => (alwaysOpen()
        ? [
          "On this rehearsal copy the Robot lab is set to stay open, so you can look around.",
          "On the real app, Teach robots off locks it at once and the download closes too. Turn it back on and it opens again, because a person already passed.",
        ]
        : [
          "Turn Teach robots off and the Robot lab locks at once. The download closes too.",
          "Turn it back on and it opens again, because a person already passed.",
        ]),
      look: () => "On stage this is one key, C, or the Judge page's big No.",
      now: () => `Teach robots: ${onOff(consentLive().robot)}. Robot side: ${snap.robot_open ? "open" : "closed"}.`,
      tries: () => (alwaysOpen() ? [] : [
        {
          label: "Robots off", run: () => post("/api/consent", { kind: "robot", value: false }), done: "Robots off. The Robot lab locks.",
          after: () => (snap && snap.robot_open ? "On this copy the robot side is set to stay open. On the real app, off locks it at once." : ""),
        },
        { label: "Robots on", run: () => post("/api/consent", { kind: "robot", value: true }), done: "Robots on again.", plain: true },
      ]),
    },
    {
      ch: 3, page: "/static/lab.html", kicker: "What a lab gets", title: () => "Robot-ready data, only through the gate",
      body: () => [
        "His hands as data a robot lab could license: 21 points per hand, measured in 3D from his stereo camera, next to his video.",
        "The download holds the clip, the approved steps, the hand points and his consent record, with a plain README.",
        "We have not trained a robot with it.",
      ],
      look: () => "This page loads hand data only while the robot side is open.",
      now: () => (snap.robot_open ? "Robot side: open, so the data loads." : `Robot side: ${snap.reason} The data stays locked.`),
    },
    {
      ch: 4, screen: 4, spot: ["#w-count", "#w-count-label"], kicker: "The worker's page", title: () => "What his recording did",
      body: () => [
        "How many people his recording taught, who may use it, and what he would earn.",
        "The earnings are a mockup. His share is not decided yet, and this app makes no payments.",
      ],
      look: () => "The count of people taught. It comes from real passes only.",
      now: () => `${count(taught(), "person", "people")} taught so far.`,
    },
    {
      ch: 4, screen: 5, spot: ["#stu-person", "#stu-robot"], kicker: "Thank you", title: () => "The teacher hears back",
      body: () => ["His reaction to someone learning from him, when we have it, and the real count of people taught."],
      look: () => "His two students: people taught, and whether robots may learn.",
      now: () => (snap.reaction_version ? "His reaction video is in." : "His reaction video is not in yet."),
    },
    {
      ch: 5, page: "/tests#present", kicker: "Proof", title: () => "Every learner test result",
      body: () => [
        "Each learner tries the task once with no help, uses one lesson in their own language, then tries again. The same trainer counts the steps done right.",
        "Every result is shown, including anyone who did worse. It is a small test, and some of the gain comes from simply trying twice.",
      ],
      now: () => (testsCount == null ? "" : `${count(testsCount, "result", "results")} recorded so far.`),
    },
    {
      ch: 6, screen: 1, kicker: "The ask", title: () => "One training partner, for two weeks",
      body: () => [
        "We want to run a two week pilot with one training partner: 3 skills and 10 learners. These are pilot goals, not results.",
        "Want to look around more? Each of these opens here:",
        { list: moreLinks() },
      ],
      look: () => "In the app, press H to see every presenter key.",
      tries: () => [{ label: "Reset the demo", run: () => post("/api/reset"), done: "Back to the start.", plain: true }],
    },
  ];

  // ---------------------------------------------------------------- tour
  function say(text, kind) {
    const m = $("t-msg");
    m.textContent = text || "";
    m.classList.toggle("bad", kind === true || kind === "bad");
    m.classList.toggle("good", kind === "good");
  }
  function frameDoc() {
    try { return $("frame").contentDocument; } catch (e) { return null; }
  }
  function framePlace() {
    const f = $("frame");
    try { return { path: f.contentWindow.location.pathname, hash: f.contentWindow.location.hash }; } catch (e) { return { path: "", hash: "" }; }
  }

  // A gold box inside the app around the part this stop talks about. It only
  // draws over elements on the app's active screen, never blocks a click, and
  // is removed when the stop changes or the tour ends.
  function clearSpot() {
    if (spotTimer) clearInterval(spotTimer);
    spotTimer = null;
    const d = frameDoc();
    const b = d && d.getElementById("mk-spot");
    if (b) b.remove();
  }
  function spotlight(sels) {
    clearSpot();
    if (!sels || !sels.length) return;
    const draw = () => {
      const d = frameDoc();
      if (!d || !d.body) return;
      const rects = sels.map((q) => d.querySelector(q)).filter((e) => {
        if (!e) return false;
        const sc = e.closest(".screen");
        return !sc || sc.classList.contains("active");
      }).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 4 && r.height > 4);
      let box = d.getElementById("mk-spot");
      if (!rects.length) { if (box) box.style.display = "none"; return; }
      const r = {
        left: Math.min(...rects.map((x) => x.left)), top: Math.min(...rects.map((x) => x.top)),
        right: Math.max(...rects.map((x) => x.right)), bottom: Math.max(...rects.map((x) => x.bottom)),
      };
      if (!box) {
        box = d.createElement("div");
        box.id = "mk-spot";
        box.setAttribute("aria-hidden", "true");
        box.style.cssText = "position:fixed;z-index:2147483000;pointer-events:none;border:5px solid #f5a81c;border-radius:20px;"
          + "box-shadow:0 0 0 9999px rgba(7,34,25,0.32);transition:left .25s ease,top .25s ease,width .25s ease,height .25s ease";
        const tag = d.createElement("span");
        tag.textContent = "Look here";
        tag.style.cssText = "position:absolute;left:-5px;top:-44px;background:#f5a81c;color:#0d3b2e;padding:9px 14px;border-radius:10px;"
          + "font:700 20px/1 'Bai Jamjuree',system-ui,sans-serif;white-space:nowrap";
        box.appendChild(tag);
        d.body.appendChild(box);
      }
      const pad = 12;
      box.style.display = "block";
      box.style.left = `${r.left - pad}px`;
      box.style.top = `${r.top - pad}px`;
      box.style.width = `${r.right - r.left + pad * 2}px`;
      box.style.height = `${r.bottom - r.top + pad * 2}px`;
      const tag = box.firstChild;
      if (tag) tag.style.top = r.top - pad < 56 ? `${r.bottom - r.top + pad * 2 + 6}px` : "-44px";
    };
    draw();
    spotTimer = setInterval(draw, 300);
  }
  // Screen moves go out one at a time, in order: two quick presses of Next sent two requests at
  // once, and the server could finish them in either order, leaving the app on the earlier screen.
  let moveChain = Promise.resolve();
  const moveTo = (screen) => { moveChain = moveChain.then(() => post("/api/screen", { screen })).catch(() => {}); };
  function showStop(s) {
    // Always send it: the last poll may be up to a second old, and the same screen twice is harmless.
    if (s.screen && mayMove()) moveTo(s.screen);
    const want = s.page || "/lesson";
    const [wantPath, wantHash] = want.split("#");
    const cur = framePlace();
    const same = cur.path === wantPath;
    if (!same || (wantHash && cur.hash !== `#${wantHash}`)) $("frame").src = want;
    spotlight(s.spot);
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
    clearSpot();
    document.body.classList.remove("touring");
    $("tour").hidden = true;
    $("frame").src = "about:blank";
    history.replaceState(null, "", location.pathname);
    bodyKey = ""; triesKey = "";
    render();
  }
  async function runTry(t, btn) {
    if (busy) return;
    if (!rehearsal()) { say("Try it works on a rehearsal copy only.", "bad"); return; }
    busy = true;
    btn.disabled = true;
    say("Working...");
    try {
      await t.run();
      await refresh();
      tried.add(ix);
      const extra = t.after ? t.after() : "";
      say(extra || `${t.done}${ix < STOPS.length - 1 ? " Then press Next." : ""}`, extra ? "bad" : "good");
    } catch (e) {
      say(e.message || String(e), "bad");
    } finally {
      busy = false;
      btn.disabled = false;
      renderTour(true);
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
          a.addEventListener("click", (e) => { e.preventDefault(); clearSpot(); $("frame").src = x.href; });
          li.append(a);
        } else li.append(el("b", "", x.name));
        li.append(document.createTextNode(`: ${x.text}`));
        ul.appendChild(li);
      });
      box.appendChild(ul);
    });
  }
  const stopTries = (s) => (s.tries ? s.tries() : []);
  // The visitor should do the Try it before moving on: it is the main button until done.
  const wantsTry = (s) => rehearsal() && !tried.has(ix) && stopTries(s).some((t) => !t.plain);
  function renderTries(s) {
    const box = $("t-try");
    box.textContent = "";
    if (!snap) return;
    const live = !rehearsal();
    const tries = stopTries(s);
    const lead = wantsTry(s);
    if (tries.length && !live) box.appendChild(el("p", "do", lead ? "Try it yourself" : "Try it again"));
    tries.forEach((t, i) => {
      const b = el("button", lead && i === 0 ? "btn primary" : "btn", t.label);
      b.type = "button";
      b.disabled = live;
      b.addEventListener("click", () => runTry(t, b));
      box.appendChild(b);
    });
    if (live && tries.length) {
      box.appendChild(el("p", "why", "Try it works on a rehearsal copy only, so a tour can never add a learner to the real count. For visitors, run scripts/tour_copy.sh."));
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
    const chap = $("t-chapters");
    if (chap.children.length !== CHAPTERS.length) {
      chap.textContent = "";
      CHAPTERS.forEach((c) => chap.appendChild(el("span", "", c)));
    }
    [...chap.children].forEach((c, i) => { c.classList.toggle("on", i === s.ch); c.classList.toggle("past", i < s.ch); });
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
    const tk = `${ix}|${rehearsal()}|${stopTries(s).map((t) => t.label).join(",")}|${tried.has(ix)}|${moveLive}`;
    if (force || tk !== triesKey) {
      triesKey = tk;
      renderTries(s);
    }
    $("t-back").disabled = ix === 0;
    $("t-next").textContent = ix === STOPS.length - 1 ? "Finish" : "Next";
    $("t-next").className = wantsTry(s) ? "btn soft" : "btn primary";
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
  $("go-tour-2").addEventListener("click", () => startTour(0));
  $("t-back").addEventListener("click", () => go(ix - 1));
  $("t-next").addEventListener("click", () => (ix === STOPS.length - 1 ? leaveTour() : go(ix + 1)));
  $("t-exit").addEventListener("click", leaveTour);
  window.addEventListener("resize", fit);
  // A link like #tour-3 opened while this page is already showing.
  window.addEventListener("hashchange", () => {
    const m = /^#tour(?:-(\d+))?$/.exec(location.hash);
    if (!m) { if (touring) leaveTour(); return; }
    const i = m[1] ? Number(m[1]) - 1 : 0;
    if (!touring) startTour(i); else if (i !== ix) go(i);
  });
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
  // One screen: the home page is laid out on a canvas 1080 design px tall, as wide as the
  // window's shape (at least 1280), and scaled to the window, like the demo screens.
  function fit() {
    const cv = $("canvas");
    const W = window.innerWidth, H = window.innerHeight;
    if (!cv || !W || !H) return;
    let s = H / 1080;
    if (W / s < 1280) s = W / 1280;
    cv.style.width = `${W / s}px`;
    cv.style.height = `${H / s}px`;
    cv.style.transform = Math.abs(s - 1) < 0.001 ? "" : `scale(${s})`;
    document.documentElement.style.setProperty("--s", String(s));
    document.body.classList.toggle("wide", W / H >= 2.4);
  }
  window.addEventListener("resize", fit);
  fit();
  (async () => {
    await Promise.all([pollTests(), pollTap()]);
    await loop();
    setInterval(pollTests, 5000);
    setInterval(pollTap, 30000);
    const m = /^#tour(?:-(\d+))?$/.exec(location.hash);
    if (m) startTour(m[1] ? Number(m[1]) - 1 : 0);
  })();
})();
