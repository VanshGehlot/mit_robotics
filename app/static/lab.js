/* MueKru hand pose lab.
   Shows his measured 3D hands (data/hands3d.json: 21 joints per hand, metres,
   triangulated from the calibrated stereo pair) next to his video, with
   posture numbers and charts over the whole clip.

   Honesty rules for this page:
   - Raw points only. No smoothing, no filling in. A hand that was not
     measured in a frame is not drawn as if it were; the last measured pose
     is shown faded, with how many frames ago it was measured.
   - The mesh is thin tubes of assumed finger widths over measured joints.
   - Posture numbers are computed here from those points. The grasp type is
     a simple rule on the numbers, not a trained model.
   - "His camera" view projects the 3D points back into his video through
     the rig's own calibration (pinhole + plumb_bob), so you can see how
     well the 3D lines up with the picture.
   - The page follows the same gate as the app: locked until a person has
     passed and the worker agreed. No robot is trained here. */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const stage = $("stage");
  const vid = $("vid");
  const c3d = $("c3d"), g3 = c3d.getContext("2d");
  const c2d = $("c2d"), g2 = c2d.getContext("2d");
  const cch = $("charts"), gc = cch.getContext("2d");

  // ---------------------------------------------------------------- constants
  const EDGES = [
    [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
  ];
  const FINGERS = [
    { name: "Thumb", short: "T", idx: [1, 2, 3, 4], r: 0.0095 },
    { name: "Index", short: "I", idx: [5, 6, 7, 8], r: 0.0085 },
    { name: "Middle", short: "M", idx: [9, 10, 11, 12], r: 0.0088 },
    { name: "Ring", short: "R", idx: [13, 14, 15, 16], r: 0.0082 },
    { name: "Pinky", short: "P", idx: [17, 18, 19, 20], r: 0.0072 },
  ];
  const PALM = [[0, 1, 5], [0, 5, 9], [0, 9, 13], [0, 13, 17], [1, 2, 5]];
  const SIDE = { left: [176, 112, 10], right: [26, 120, 100] };
  const AXES = [[206, 62, 52], [52, 150, 86], [48, 104, 206]];
  const GRASPS = ["Pinch", "Power grip", "Partial grip", "Open hand"];
  const GRASP_RGB = [[124, 84, 176], [184, 80, 58], [98, 136, 178], [190, 198, 194]];
  // Left camera (cam0) of the rig, from media/source/calibration.yaml.
  // Calibrated at 1920 x 1200; the clip is 1280 x 800, so scale by 2/3.
  const CAL = {
    fx: 645.525527 * (2 / 3), fy: 646.875174 * (2 / 3), cx: 938.045127 * (2 / 3), cy: 615.774393 * (2 / 3),
    k1: 0.05906984, k2: -0.04476415, p1: 0.00118753, p2: 0.00095985, k3: 0.0050176, W: 1280, H: 800,
  };
  const VIEWS = {
    orbit: { yaw: 0, elev: 56, dist: 0.55 },
    top: { yaw: 0, elev: 89, dist: 0.62 },
    side: { yaw: 90, elev: 10, dist: 0.55 },
  };

  // ---------------------------------------------------------------- math
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const len = (a) => Math.hypot(a[0], a[1], a[2]);
  const norm = (a) => { const n = len(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
  const angle = (a, b) => (Math.acos(Math.max(-1, Math.min(1, dot(norm(a), norm(b))))) * 180) / Math.PI;
  const rgba = (c, a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;
  const rad = (d) => (d * Math.PI) / 180;
  const mmss = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
  const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

  // ---------------------------------------------------------------- data
  let fps = 30, N = 1800, duration = 60;
  let H3 = new Map();     // frame -> { left, right } raw hands (camera frame, metres)
  let H2 = new Map();     // frame -> { left, right } 2D points (fractions)
  let steps = [];
  let meta3 = {};
  let gridZ = 0.37, centre = [0.05, 0.0, 0.32];
  const POST = { left: [], right: [] };
  let robotOpen = false;
  let labels = null;

  // camera frame (x right, y down, z forward) to the drawing frame (z up)
  const wp = (p) => [p[0], -p[1], gridZ - p[2]];
  const wv = (v) => [v[0], -v[1], -v[2]];

  function posture(P, prevP) {
    const flex = FINGERS.map((fg) => {
      const [a, b, c, d] = fg.idx.map((i) => P[i]);
      const bones = [sub(a, P[0]), sub(b, a), sub(c, b), sub(d, c)];
      const j = [angle(bones[0], bones[1]), angle(bones[1], bones[2]), angle(bones[2], bones[3])];
      return { j, total: j[0] + j[1] + j[2] };
    });
    const aperture = len(sub(P[4], P[8]));
    const span = len(sub(P[4], P[20]));
    const four = flex.slice(1);
    const meanPip = four.reduce((s, f) => s + f.j[1], 0) / 4;
    const meanTotal = four.reduce((s, f) => s + f.total, 0) / 4;
    let gi;
    if (aperture < 0.025) gi = 0;
    else if (meanPip > 60) gi = 1;
    else if (meanTotal < 40) gi = 3;
    else gi = 2;
    const speed = prevP ? (len(sub(P[0], prevP[0])) / (6 / fps)) * 100 : null; // over 0.2 s
    const zA = norm(sub(P[9], P[0]));
    let xA = sub(P[5], P[17]);
    xA = norm(sub(xA, mul(zA, dot(xA, zA))));
    const yA = cross(zA, xA);
    return { flex, aperture, span, gi, speed, wrist: P[0], axes: [xA, yA, zA] };
  }

  // Set when the server refuses hand or robot data (403) because it is locked.
  // The page reloads by itself once the gate opens, so the data comes in.
  let feedsLocked = false;
  // text drawn on the canvases (labels, chart axes, 3D tags): 1.35x so it reads when the lab is shrunk
  const TXT = 1.35;
  // ?rec=<id>: one sample recording, read only (the robot step of Add a recording).
  // A sample's hand tracking is public (static/samples/prebaked), so it never waits
  // on the lesson's robot gate and never changes the demo: no consent key, no screen keys.
  const REC = new URLSearchParams(location.search).get("rec");
  let recInfo = null;
  if (REC) {
    addEventListener("keydown", (e) => {
      if (/^[1-6]$/.test(e.key) || e.key === "PageDown" || e.key === "PageUp" || e.key === "c" || e.key === "C") e.stopImmediatePropagation();
    }, true);
  }
  // Screen order (nav.js): Learn is 3, this lab is 4, Worker is 5. Page Down goes
  // on to Worker, Page Up back to the lesson. The 3D views use O, P, S and H.
  document.getElementById("lab-next").addEventListener("click", () => window.MueKruNav.go(5));

  async function getJSON(url) {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) { if (r.status === 403) feedsLocked = true; throw new Error(`${url}: ${r.status}`); }
    return r.json();
  }

  async function load() {
    let base = null;
    if (REC) {
      recInfo = await getJSON(`/api/rec/${encodeURIComponent(REC)}`);
      const slug = recInfo.sample && recInfo.sample.id;
      if (!slug) {
        $("loading").textContent = "Only the sample recordings show their robot data here. His own recording opens in the robot lab once he says yes to robots and a person has passed.";
        return;
      }
      base = `/static/samples/prebaked/${encodeURIComponent(slug)}/`;
      if (recInfo.clip_url) vid.src = recInfo.clip_url;
    }
    const [h3, h2, lab, rob] = await Promise.all(base ? [
      getJSON(base + "hands3d.json").catch(() => ({ frames: [] })), getJSON(base + "hands.json").catch(() => ({ frames: [] })),
      Promise.resolve({ steps: recInfo.steps || [], skill: recInfo.title || "" }), getJSON(base + "robot.json").catch(() => null),
    ] : [
      getJSON("/api/hands3d").catch(() => ({ frames: [] })), getJSON("/api/hands").catch(() => ({ frames: [] })),
      getJSON("/api/labels").catch(() => null), getJSON("/api/robot").catch(() => null),
    ]);
    meta3 = h3;
    fps = h3.fps || h2.fps || 30;
    N = h3.frames_total || h2.frames_total || 1800;
    duration = N / fps;
    for (const f of h3.frames || []) {
      const o = {};
      for (const h of f.hands || []) if (h.points && h.points.length >= 21) o[h.side] = h;
      H3.set(f.frame, o);
    }
    for (const f of h2.frames || []) {
      const o = {};
      for (const h of f.hands || []) o[h.side] = h;
      H2.set(f.frame, o);
    }
    labels = lab;
    steps = (lab && lab.steps) || [];
    if (rob && rob.scene && Array.isArray(rob.scene.centre)) { centre = rob.scene.centre; gridZ = rob.scene.grid_z; }
    else {
      const ws = [];
      for (const o of H3.values()) for (const s of ["left", "right"]) if (o[s]) ws.push(o[s].points[0]);
      if (ws.length) {
        centre = mul(ws.reduce((a, p) => add(a, p), [0, 0, 0]), 1 / ws.length);
        gridZ = Math.max(...ws.map((p) => p[2])) + 0.03;
      }
    }
    for (const side of ["left", "right"]) {
      for (let f = 0; f < N; f++) {
        const h = (H3.get(f) || {})[side];
        const prev = (H3.get(f - 6) || {})[side];
        POST[side][f] = h ? Object.assign(posture(h.points, prev && prev.points), { reproj: h.reproj_px }) : null;
      }
    }
    // For a steady picture: the last measured frame at or before each frame, per hand (3D and 2D).
    for (const side of ["left", "right"]) {
      LAST3[side] = new Int32Array(N); LAST2[side] = new Int32Array(N);
      let a = -1, b = -1;
      for (let f = 0; f < N; f++) {
        if ((H3.get(f) || {})[side]) a = f;
        if ((H2.get(f) || {})[side]) b = f;
        LAST3[side][f] = a; LAST2[side][f] = b;
      }
    }
    computeRobot();
    writeMeta();
    writeSummary();
    if (!H3.size) {
      $("loading").textContent = feedsLocked ? "Robot data is locked. It loads by itself when the gate opens." : "This recording has no 3D hand data yet. Run scripts/hands.py and scripts/hands3d.py for it, then this page reloads by itself.";
      return;
    }
    $("loading").hidden = true;
  }

  function writeMeta() {
    const skill = (labels && labels.skill ? labels.skill : "work clip").replace(/_/g, " ");
    const name = skill.charAt(0).toUpperCase() + skill.slice(1);
    const got = meta3.frames_with_3d != null ? meta3.frames_with_3d : H3.size;
    $("meta").textContent = `${name}   ${duration.toFixed(0)} s   ${fps} fps   3D in ${got} of ${N} frames`;
  }

  function writeSummary() {
    const box = $("summary");
    box.textContent = "";
    if (mode === "robot") {
      const ready = EPISODES.filter((e) => e.ready).length;
      const ev = EVENTS.left.length + EVENTS.right.length;
      box.textContent = `${EPISODES.length} episodes   ${ready} training ready   ${EPISODES.length - ready} need review   ${ev} grasp and release events   action = next frame 6-DoF command`;
      return;
    }
    GRASPS.forEach((name, i) => {
      const sw = document.createElement("i");
      sw.style.cssText = `display:inline-block;width:10px;height:10px;border-radius:2px;margin:0 5px 0 12px;vertical-align:-1px;background:${rgba(GRASP_RGB[i])}`;
      box.append(sw, document.createTextNode(name.toLowerCase()));
    });
    const err = (s) => median(POST[s].filter(Boolean).map((p) => p.reproj).filter((v) => v != null));
    const el = err("left"), er = err("right");
    box.append(document.createTextNode(`      median error  L ${el == null ? "-" : el.toFixed(1)} px  R ${er == null ? "-" : er.toFixed(1)} px`));
  }

  // ---------------------------------------------------------------- stage
  let scale = 1;
  // A very wide screen (the main stage is 3840 x 960) gets a wider stage, still
  // 1080 tall; body.wide switches lab.css to its wide layout.
  function fit() {
    const ar = innerWidth / Math.max(1, innerHeight);
    // Inside Add a recording (?rec=): fill the whole frame, no side margins, and use a canvas
    // only a little taller than the frame so the text stays readable (scale about 0.8).
    const wide = REC ? true : ar >= 2.4;
    const DH = REC ? Math.round(Math.max(620, Math.min(1080, innerHeight / 0.8))) : 1080;
    const W = wide ? Math.round(Math.min(4320, DH * ar)) : 1920;
    document.body.classList.toggle("wide", wide);
    document.body.classList.toggle("short", DH < 1080);
    document.body.classList.toggle("shorter", DH < 800);
    stage.style.width = W + "px";
    stage.style.height = DH + "px";
    scale = Math.min(innerWidth / W, innerHeight / DH);
    stage.style.transform = `scale(${scale})`;
    stage.style.left = `${(innerWidth - W * scale) / 2}px`;
    stage.style.top = `${(innerHeight - DH * scale) / 2}px`;
    for (const c of [c3d, c2d, cch]) sizeCanvas(c);
    chartsDirty = true;
  }
  function sizeCanvas(c) {
    const r = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
    return false;
  }
  const unit = (c) => c.width / c.clientWidth; // canvas pixels per stage pixel
  window.addEventListener("resize", fit);

  // ---------------------------------------------------------------- 3D view
  const layers = { mesh: true, skeleton: true, trails: true, axes: true, follow: true };
  let view = "orbit";
  const cam = { yaw: 0, elev: 56, dist: 0.55 };
  const goal = { ...VIEWS.orbit };
  let target = null;

  function setView(v) {
    view = v;
    if (VIEWS[v]) Object.assign(goal, VIEWS[v]);
    document.querySelectorAll("#views button").forEach((b) => b.classList.toggle("on", b.dataset.view === v));
    $("view-note").textContent = v === "camera"
      ? "His camera: 3D joints projected back into his video with the rig's calibration (pinhole + lens distortion). Where they sit on his hands, the 3D is right."
      : "Raw 3D joints in metres, camera frame, no smoothing. A hand missed for a moment keeps its last measured pose; longer gaps fade and say held. Mesh = assumed finger widths. Grid 1 cm / 5 cm. Axes: x red, y green, z blue.";
  }
  function toggleLayer(name) {
    layers[name] = !layers[name];
    document.querySelectorAll("#layers button").forEach((b) => b.classList.toggle("on", !!layers[b.dataset.layer]));
  }

  function orbitProjector(W, H) {
    const yaw = rad(cam.yaw), el = rad(cam.elev);
    const ce = Math.cos(el);
    const eye = add(target, mul([Math.sin(yaw) * ce, -Math.cos(yaw) * ce, Math.sin(el)], cam.dist));
    const f = norm(sub(target, eye));
    let r = cross(f, [0, 0, 1]);
    r = len(r) < 1e-6 ? [1, 0, 0] : norm(r);
    const u = cross(r, f);
    const F = H / 2 / Math.tan(rad(30) / 2);
    return {
      space: "world",
      proj(p) {
        const d = sub(p, eye);
        const z = dot(d, f);
        if (z < 0.03) return null;
        return [W / 2 + (F * dot(d, r)) / z, H / 2 - (F * dot(d, u)) / z, z];
      },
    };
  }

  // Video sits letterboxed in the 3D panel; points go through the real lens model.
  function cameraRect(W, H) {
    const a = CAL.W / CAL.H;
    let w = W, h = W / a;
    if (h > H) { h = H; w = H * a; }
    return { x: (W - w) / 2, y: (H - h) / 2, w, h };
  }
  function cameraProjector(W, H) {
    const R = cameraRect(W, H);
    return {
      space: "camera", rect: R,
      proj(p) {
        const z = p[2];
        if (z < 0.02) return null;
        const a = p[0] / z, b = p[1] / z;
        const r2 = a * a + b * b;
        const radial = 1 + CAL.k1 * r2 + CAL.k2 * r2 * r2 + CAL.k3 * r2 * r2 * r2;
        const xd = a * radial + 2 * CAL.p1 * a * b + CAL.p2 * (r2 + 2 * a * a);
        const yd = b * radial + CAL.p1 * (r2 + 2 * b * b) + 2 * CAL.p2 * a * b;
        return [R.x + ((CAL.fx * xd + CAL.cx) / CAL.W) * R.w, R.y + ((CAL.fy * yd + CAL.cy) / CAL.H) * R.h, z];
      },
    };
  }

  function seg(g, a, b) { if (a && b) { g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); } }

  function drawGrid(g, P, k) {
    const x0 = Math.round(centre[0] / 0.05) * 0.05, y0 = Math.round(-centre[1] / 0.05) * 0.05;
    const n = 35, s = 0.01;
    for (const major of [false, true]) {
      g.beginPath();
      for (let i = -n; i <= n; i++) {
        if ((i % 5 === 0) !== major) continue;
        seg(g, P.proj([x0 - n * s, y0 + i * s, 0]), P.proj([x0 + n * s, y0 + i * s, 0]));
        seg(g, P.proj([x0 + i * s, y0 - n * s, 0]), P.proj([x0 + i * s, y0 + n * s, 0]));
      }
      g.lineWidth = (major ? 1 : 0.6) * k;
      g.strokeStyle = major ? "rgba(21, 33, 29, 0.13)" : "rgba(21, 33, 29, 0.05)";
      g.stroke();
    }
  }

  function tube(g, P, A, B, rA, rB) {
    const d = norm(sub(B, A));
    let n = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    n = norm(sub(n, mul(d, dot(n, d))));
    const m = cross(d, n);
    const K = 8;
    const ring = (C, r) => Array.from({ length: K }, (_, i) => {
      const t = (2 * Math.PI * i) / K;
      return P.proj(add(C, add(mul(n, r * Math.cos(t)), mul(m, r * Math.sin(t)))));
    });
    const ra = ring(A, rA), rb = ring(B, rB);
    for (let i = 0; i < K; i++) { seg(g, ra[i], rb[i]); seg(g, ra[i], ra[(i + 1) % K]); seg(g, rb[i], rb[(i + 1) % K]); }
  }

  function tag(g, text, x, y, k, rgb, W) {
    g.font = `500 ${12 * TXT * k}px ui-monospace, "SF Mono", Menlo, monospace`;
    const w = g.measureText(text).width;
    x = Math.max(4 * k, Math.min(x, W - w - 8 * k));
    g.fillStyle = "rgba(255, 255, 255, 0.88)";
    g.fillRect(x - 4 * k, y - 12 * k, w + 8 * k, 17 * k);
    g.fillStyle = rgb ? rgba(rgb) : "rgba(21, 33, 29, 0.9)";
    g.textAlign = "left";
    g.fillText(text, x, y);
  }

  function drawHand(g, P, side, raw, post, k, W, alpha, note) {
    const space = P.space === "world" ? raw.map(wp) : raw;
    const vec = P.space === "world" ? wv : (v) => v;
    const pr = space.map((p) => P.proj(p));
    const rgb = SIDE[side];
    if (layers.mesh) {
      for (const [i, j, l] of PALM) {
        if (!pr[i] || !pr[j] || !pr[l]) continue;
        g.beginPath(); g.moveTo(pr[i][0], pr[i][1]); g.lineTo(pr[j][0], pr[j][1]); g.lineTo(pr[l][0], pr[l][1]); g.closePath();
        g.fillStyle = rgba(rgb, 0.08 * alpha); g.fill();
        g.strokeStyle = rgba(rgb, 0.35 * alpha); g.lineWidth = 0.7 * k; g.stroke();
      }
      g.beginPath();
      for (const fg of FINGERS) {
        const ch = fg.idx.map((i) => space[i]);
        for (let s = 0; s < 3; s++) tube(g, P, ch[s], ch[s + 1], fg.r * (1 - 0.12 * s), fg.r * (1 - 0.12 * (s + 1)));
      }
      g.strokeStyle = rgba(rgb, (P.space === "camera" ? 0.45 : 0.28) * alpha); g.lineWidth = 0.6 * k; g.stroke();
    }
    if (layers.skeleton) {
      g.beginPath();
      for (const [i, j] of EDGES) seg(g, pr[i], pr[j]);
      seg(g, pr[5], pr[9]); seg(g, pr[9], pr[13]);
      g.strokeStyle = rgba(rgb, 0.95 * alpha); g.lineWidth = 1.8 * k; g.lineCap = "round"; g.stroke();
      pr.forEach((p, i) => {
        if (!p) return;
        const tip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
        g.beginPath(); g.arc(p[0], p[1], (tip ? 3.6 : 2.9) * k, 0, Math.PI * 2);
        g.fillStyle = tip ? rgba(rgb, alpha) : `rgba(255, 255, 255, ${alpha})`; g.fill();
        g.strokeStyle = rgba(rgb, alpha); g.lineWidth = 1.3 * k; g.stroke();
      });
    }
    if (layers.axes && post && alpha > 0.5) {
      post.axes.forEach((ax, i) => {
        g.beginPath(); seg(g, pr[0], P.proj(add(space[0], mul(vec(ax), 0.03))));
        g.strokeStyle = rgba(AXES[i], 0.9); g.lineWidth = 2 * k; g.stroke();
      });
    }
    if (post && alpha > 0.5 && pr[4] && pr[8]) {
      g.setLineDash([3 * k, 3 * k]);
      g.beginPath(); seg(g, pr[4], pr[8]);
      g.strokeStyle = "rgba(21, 33, 29, 0.75)"; g.lineWidth = 1 * k; g.stroke();
      g.setLineDash([]);
    }
    if (pr[0]) {
      const text = `${side === "left" ? "L" : "R"}  ${note || (post ? GRASPS[post.gi].toLowerCase() : "")}`;
      // when the two hands meet, the second tag moves down a line instead of printing over the first
      g.font = `500 ${12 * TXT * k}px ui-monospace, "SF Mono", Menlo, monospace`;
      const tw = g.measureText(text).width;
      const tx = Math.max(4 * k, Math.min(pr[0][0] + 14 * k, W - tw - 8 * k));
      let ty = pr[0][1] + 22 * k;
      for (let i = 0; i < 4 && TAGS3.some((r) => tx < r.x + r.w + 8 * k && r.x < tx + tw + 8 * k && Math.abs(r.y - ty) < 19 * k); i++) ty += 20 * k;
      TAGS3.push({ x: tx, y: ty, w: tw });
      g.globalAlpha = Math.max(0.6, alpha);
      tag(g, text, tx, ty, k, rgb, W);
      g.globalAlpha = 1;
    }
  }

  function drawTrails(g, P, frame, k) {
    for (const side of ["left", "right"]) {
      for (const tip of [4, 8]) {
        let prev = null, prevF = -99;
        for (let f = frame - 30; f <= frame; f++) {
          const h = (H3.get(f) || {})[side];
          if (!h) continue;
          const p = P.space === "world" ? wp(h.points[tip]) : h.points[tip];
          if (prev && f - prevF <= HOLD && len(sub(p, prev)) < 0.03) {
            g.beginPath(); seg(g, P.proj(prev), P.proj(p));
            g.strokeStyle = rgba(SIDE[side], (0.55 * (30 - (frame - f))) / 30);
            g.lineWidth = 1.4 * k; g.stroke();
          }
          prev = p; prevF = f;
        }
      }
    }
  }

  function lastMeasured(side, frame, maxBack) {
    for (let b = 1; b <= maxBack; b++) {
      const h = (H3.get(frame - b) || {})[side];
      if (h) return { h, back: b };
    }
    return null;
  }

  // ---------------------------------------------------------------- steady display (no flicker)
  // A hand that drops out for a moment keeps its last measured pose on screen, so the picture does
  // not blink. Nothing is made up: what is drawn is always a real measurement, only held. Short gaps
  // (0.4 s) hold at full strength; longer ones fade to a faint ghost marked "held from", which stays
  // put until the next measurement. The data, the charts and the download are not changed.
  const HOLD = 12, FADE = 24, GHOST = 0.3, HOLD2D = 8;
  const LAST3 = { left: null, right: null }, LAST2 = { left: null, right: null };
  const TAGS3 = []; // wrist tags drawn in this 3D frame, so two never print on top of each other
  function shownHand(side, frame) {
    const at = LAST3[side] ? LAST3[side][frame] : -1;
    if (at == null || at < 0) return null;
    const h = (H3.get(at) || {})[side];
    if (!h) return null;
    const back = frame - at;
    const alpha = back <= HOLD ? 1 : Math.max(GHOST, 1 - ((1 - GHOST) * (back - HOLD)) / FADE);
    return { h, post: POST[side][at], at, back, alpha };
  }
  // The grasp name changes only when the new one lasts 4 frames, so one noisy frame does not flash it.
  const GSTATE = { left: { gi: null, cand: null, n: 0, f: -99 }, right: { gi: null, cand: null, n: 0, f: -99 } };
  function steadyGrasp(side, frame, gi) {
    const s = GSTATE[side];
    if (gi == null) return s.gi;
    if (s.gi == null || frame < s.f || frame - s.f > 3) { Object.assign(s, { gi, cand: null, n: 0, f: frame }); return gi; }
    if (frame !== s.f) {
      s.f = frame;
      if (gi === s.gi) { s.cand = null; s.n = 0; }
      else if (gi === s.cand) { if (++s.n >= 4) Object.assign(s, { gi, cand: null, n: 0 }); }
      else { s.cand = gi; s.n = 1; }
    }
    return s.gi;
  }

  function draw3D(frame) {
    sizeCanvas(c3d);
    const W = c3d.width, H = c3d.height, k = unit(c3d);
    const g = g3;
    TAGS3.length = 0;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = "#f4f5f2"; g.fillRect(0, 0, W, H);
    const now = H3.get(frame) || {};
    // ease the orbit toward its goal
    if (view !== "camera") for (const key of ["yaw", "elev", "dist"]) cam[key] += (goal[key] - cam[key]) * 0.18;
    // where to look: the hands as shown (a held hand counts while it is strong), so the view does not
    // swing away and back each time a hand drops out for a moment; with no hand in view it stays put
    const vis = { left: shownHand("left", frame), right: shownHand("right", frame) };
    const present = ["left", "right"].map((s) => vis[s]).filter((v) => v && v.alpha > 0.6).map((v) => v.h);
    let want = [centre[0], -centre[1], Math.max(0.02, (gridZ - centre[2]) * 0.7)];
    if (layers.follow && present.length) {
      const m = mul(present.reduce((a, h) => add(a, wp(h.points[9])), [0, 0, 0]), 1 / present.length);
      want = [m[0], m[1], Math.max(0.02, m[2] * 0.7)];
    } else if (layers.follow && target) want = target;
    target = target ? add(target, mul(sub(want, target), 0.06)) : want;

    let P;
    if (view === "camera") {
      P = cameraProjector(W, H);
      const R = P.rect;
      try { g.drawImage(vid, R.x, R.y, R.w, R.h); } catch (e) { /* not ready */ }
      g.fillStyle = "rgba(244, 245, 242, 0.25)"; g.fillRect(R.x, R.y, R.w, R.h);
    } else {
      P = orbitProjector(W, H);
      drawGrid(g, P, k);
    }
    if (layers.trails) drawTrails(g, P, frame, k);
    for (const side of ["left", "right"]) {
      const v = vis[side];
      if (!v) continue;
      const gi = v.post ? steadyGrasp(side, frame, v.post.gi) : null;
      const note = v.back > HOLD ? `held from ${mmss(v.at / fps)}` : gi != null ? GRASPS[gi].toLowerCase() : "";
      drawHand(g, P, side, v.h.points, v.alpha > 0.6 ? v.post : null, k, W, v.alpha, note);
    }
  }

  // ---------------------------------------------------------------- 2D video overlay
  function draw2D(frame) {
    sizeCanvas(c2d);
    const W = c2d.width, H = c2d.height, k = unit(c2d);
    g2.setTransform(1, 0, 0, 1, 0, 0);
    g2.clearRect(0, 0, W, H);
    for (const side of ["left", "right"]) {
      const at = LAST2[side] ? LAST2[side][frame] : -1;
      if (at == null || at < 0 || frame - at > HOLD2D) continue;
      const h = (H2.get(at) || {})[side];
      if (!h) continue;
      const pts = h.points.map(([x, y]) => [x * W, y * H]);
      g2.beginPath();
      for (const [i, j] of EDGES) seg(g2, pts[i], pts[j]);
      g2.strokeStyle = rgba(side === "left" ? [240, 170, 40] : [70, 200, 170], 0.95);
      g2.lineWidth = 2 * k; g2.lineCap = "round"; g2.stroke();
      for (const p of pts) { g2.beginPath(); g2.arc(p[0], p[1], 2.6 * k, 0, Math.PI * 2); g2.fillStyle = "#fff"; g2.fill(); }
    }
  }

  // ---------------------------------------------------------------- hand cards
  const cardKey = { left: "", right: "" };
  function handCard(side, frame) {
    const box = $(`hand-${side}`);
    const title = side === "left" ? "Left hand" : "Right hand";
    const v = shownHand(side, frame);
    if (!v || v.back > HOLD) {
      const key = `none|${v ? v.at : -1}`;
      if (cardKey[side] === key) return;
      cardKey[side] = key;
      box.className = `hand ${side}`;
      box.innerHTML = `<h3>${title}<small>not measured</small></h3><div class="none">${v ? `Not seen in 3D since ${mmss(v.at / fps)}.` : "Not seen in 3D yet."} Nothing is filled in.</div>`;
      return;
    }
    // While playing, the numbers change at most 5 times a second so they can be read, and a short
    // gap keeps the last measured values instead of blinking to "not measured".
    const key = `on|${vid.paused ? v.at : Math.floor(v.at / 6)}`;
    if (cardKey[side] === key) return;
    cardKey[side] = key;
    box.className = `hand ${side}`;
    const post = v.post;
    const gi = steadyGrasp(side, frame, post.gi);
    const f1 = (v) => (v * 100).toFixed(1);
    const rows = FINGERS.map((fg, i) => {
      const fl = post.flex[i];
      return `<tr><td>${fg.name}</td><td>${fl.j[0].toFixed(0)}°</td><td>${fl.j[1].toFixed(0)}°</td><td>${fl.j[2].toFixed(0)}°</td><td>${fl.total.toFixed(0)}°</td></tr>`;
    }).join("");
    box.innerHTML = `
      <h3>${title}<small>${post.reproj != null ? post.reproj.toFixed(1) + " px error" : ""}</small></h3>
      <div class="grasp" style="color:${rgba(GRASP_RGB[gi].map((c) => c * 0.8))}">${GRASPS[gi]}</div>
      <div class="kv">
        <span>thumb-index</span><span>${f1(post.aperture)} cm</span>
        <span>thumb-pinky</span><span>${f1(post.span)} cm</span>
        <span>wrist xyz</span><span class="wide">${post.wrist.map(f1).join("  ")} cm</span>
        <span>wrist speed</span><span class="wide" title="over 0.2 s">${post.speed == null ? "-" : post.speed.toFixed(0) + " cm/s"}</span>
      </div>
      <table><tr><th></th><th>MCP</th><th>PIP</th><th>DIP</th><th>sum</th></tr>${rows}</table>`;
  }

  function stepAt(t) { return steps.find((s) => t >= s.start && t < s.end) || null; }
  function stepLine(t) {
    const s = stepAt(t);
    const box = $("step");
    const sid = s ? String(s.id) : "";
    if (box.dataset.sid === sid) return;
    box.dataset.sid = sid;
    if (!s) { box.textContent = ""; return; }
    box.innerHTML = "";
    const b = document.createElement("b"); b.textContent = `Step ${s.id}`;
    const tm = document.createElement("span"); tm.className = "tm"; tm.textContent = `${mmss(s.start)} to ${mmss(s.end)}`;
    const th = document.createElement("span"); th.className = "th"; th.lang = "th"; th.textContent = s.th || "";
    const en = document.createElement("span"); en.className = "en"; en.textContent = s.en || "";
    box.append(b, tm, th, en);
  }

  // ---------------------------------------------------------------- charts
  let chartsDirty = true;
  let chartsImg = null;
  const GUTTER = 186;
  function chartLayout(k, H) {
    const lanes = [];
    let y = 22 * k;
    const lane = (name, h, gap = 6) => { lanes.push({ name, y, h: h * k }); y += (h + gap) * k; };
    lane("steps", 20);
    lane("graspL", 14, 3);
    lane("graspR", 14, 10);
    const rest = (H - y) / k - 30;
    lane("aperture", Math.round(rest * 0.4), 14);
    lane("speed", Math.round(rest * 0.33), 14);
    lane("error", Math.round(rest * 0.27), 0);
    return Object.fromEntries(lanes.map((l) => [l.name, l]));
  }
  function xOf(frame, k, W) { const x0 = GUTTER * k, w = W - x0 - 14 * k; return x0 + (w * frame) / Math.max(1, N - 1); }

  function renderCharts() {
    if (mode === "robot") return renderRobotCharts();
    sizeCanvas(cch);
    const W = cch.width, H = cch.height, k = unit(cch);
    const off = document.createElement("canvas");
    off.width = W; off.height = H;
    const g = off.getContext("2d");
    const L = chartLayout(k, H);
    const x0 = GUTTER * k, x1 = W - 14 * k;
    const mono = (sz, wt = 400) => `${wt} ${sz * TXT * k}px ui-monospace, "SF Mono", Menlo, monospace`;
    // time axis
    g.font = mono(11); g.fillStyle = "rgba(21, 33, 29, 0.55)"; g.textAlign = "center";
    for (let s = 0; s <= duration + 0.01; s += 5) {
      const x = xOf(s * fps, k, W);
      g.fillText(`${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`, x, 14 * k);
      g.fillStyle = "rgba(21, 33, 29, 0.06)"; g.fillRect(x, 18 * k, 1 * k, H - 22 * k); g.fillStyle = "rgba(21, 33, 29, 0.5)";
    }
    const label = (text, lane, sub) => {
      g.textAlign = "left"; g.font = mono(11.5, 600); g.fillStyle = "rgba(21, 33, 29, 0.8)";
      g.fillText(text, 12 * k, lane.y + 15 * k);
      if (sub && lane.h >= 36 * k) { g.font = mono(10.5); g.fillStyle = "rgba(21, 33, 29, 0.55)"; g.fillText(sub, 12 * k, lane.y + 31 * k); }
    };
    // steps
    label("steps", L.steps);
    for (const s of steps) {
      const a = xOf(s.start * fps, k, W), b = xOf(s.end * fps, k, W);
      g.fillStyle = "#e4e7e3"; g.fillRect(a + 1 * k, L.steps.y, b - a - 2 * k, L.steps.h);
      g.fillStyle = "rgba(21, 33, 29, 0.7)"; g.font = mono(10.5, 600); g.textAlign = "center";
      if (b - a > 14 * k) g.fillText(String(s.id), (a + b) / 2, L.steps.y + L.steps.h - 6 * k);
    }
    // grasp strips
    g.textAlign = "left"; g.font = mono(11.5, 600); g.fillStyle = "rgba(21, 33, 29, 0.8)";
    g.fillText("grasp", 12 * k, L.graspL.y + 22 * k);
    for (const [side, lane, name] of [["left", L.graspL, "L"], ["right", L.graspR, "R"]]) {
      g.textAlign = "right"; g.font = mono(10, 700); g.fillStyle = rgba(SIDE[side], 0.95);
      g.fillText(name, x0 - 8 * k, lane.y + lane.h - 2 * k);
      for (let f = 0; f < N; f++) {
        const p = POST[side][f];
        const a = xOf(f, k, W), b = xOf(f + 1, k, W);
        g.fillStyle = p ? rgba(GRASP_RGB[p.gi]) : "rgba(21, 33, 29, 0.04)";
        g.fillRect(a, lane.y, Math.max(1, b - a + 0.5), lane.h);
      }
    }
    // line charts
    const lineChart = (lane, name, unitText, get, maxV, ticks, limit) => {
      label(name, lane, unitText);
      g.strokeStyle = "rgba(21, 33, 29, 0.10)"; g.lineWidth = 1 * k;
      g.strokeRect(x0, lane.y, x1 - x0, lane.h);
      g.font = mono(10.5); g.fillStyle = "rgba(21, 33, 29, 0.55)"; g.textAlign = "right";
      const tks = lane.h >= 72 * k ? ticks : [ticks[0], ticks[ticks.length - 1]];
      for (const t of tks) {
        const y = lane.y + lane.h - (lane.h * t) / maxV;
        // each number stays inside its own row, so rows never print over each other
        g.fillText(String(t), x0 - 8 * k, Math.min(lane.y + lane.h - 1 * k, Math.max(lane.y + 13 * k, y + 5 * k)));
        g.fillStyle = "rgba(21, 33, 29, 0.05)"; g.fillRect(x0, y, x1 - x0, 1 * k); g.fillStyle = "rgba(21, 33, 29, 0.55)";
      }
      if (limit != null) {
        const y = lane.y + lane.h - (lane.h * limit) / maxV;
        g.setLineDash([4 * k, 4 * k]); g.strokeStyle = "rgba(179, 42, 68, 0.6)";
        g.beginPath(); g.moveTo(x0, y); g.lineTo(x1, y); g.stroke(); g.setLineDash([]);
      }
      for (const side of ["left", "right"]) {
        g.beginPath();
        let pen = false;
        for (let f = 0; f < N; f++) {
          const p = POST[side][f];
          const v = p ? get(p) : null;
          if (v == null || !isFinite(v)) { pen = false; continue; }
          const x = xOf(f, k, W), y = lane.y + lane.h - (lane.h * Math.min(v, maxV)) / maxV;
          if (pen) g.lineTo(x, y); else { g.moveTo(x, y); pen = true; }
        }
        g.strokeStyle = rgba(SIDE[side], 0.9); g.lineWidth = 1.3 * k; g.stroke();
      }
    };
    lineChart(L.aperture, "thumb to index", "cm, L and R", (p) => p.aperture * 100, 12, [0, 4, 8, 12]);
    const speeds = [];
    for (const s of ["left", "right"]) for (const p of POST[s]) if (p && p.speed != null) speeds.push(p.speed);
    speeds.sort((a, b) => a - b);
    const p95 = speeds.length ? speeds[Math.floor(speeds.length * 0.95)] : 50;
    const vmax = Math.max(10, Math.ceil(p95 / 10) * 10);
    lineChart(L.speed, "wrist speed", "cm/s, 0.2 s", (p) => p.speed, vmax, [0, vmax / 2, vmax]);
    lineChart(L.error, "stereo error", "px, limit 6", (p) => p.reproj, 8, [0, 4, 8], 6);
    chartsImg = { img: off, L };
    chartsDirty = false;
  }

  function drawCharts(frame) {
    if (chartsDirty || !chartsImg) renderCharts();
    const W = cch.width, H = cch.height, k = unit(cch);
    gc.setTransform(1, 0, 0, 1, 0, 0);
    gc.clearRect(0, 0, W, H);
    gc.drawImage(chartsImg.img, 0, 0);
    const L = chartsImg.L;
    const s = stepAt(frame / fps);
    if (s) {
      const a = xOf(s.start * fps, k, W), b = xOf(s.end * fps, k, W);
      gc.fillStyle = "rgba(15, 74, 58, 0.85)"; gc.fillRect(a + 1 * k, L.steps.y, b - a - 2 * k, L.steps.h);
      gc.fillStyle = "#fff"; gc.font = `600 ${10.5 * TXT * k}px ui-monospace, Menlo, monospace`; gc.textAlign = "center";
      let txt = String(s.id);
      const ep = mode === "robot" ? episodeAt(frame) : null;
      if (ep && b - a > 90 * k) txt = `${ep.index + 1}  ${ep.ready ? "ready" : "review"}`;
      if (b - a > 14 * k) gc.fillText(txt, (a + b) / 2, L.steps.y + L.steps.h - 6 * k);
    }
    const x = xOf(frame, k, W);
    gc.fillStyle = "rgba(21, 33, 29, 0.85)";
    gc.fillRect(x - 0.75 * k, 18 * k, 1.5 * k, H - 22 * k);
  }

  // ---------------------------------------------------------------- robot learning mode
  // Turns the measured hands into what a robot learning lab would train on:
  // - Retargeting: each hand mapped onto a generic 6-DoF humanoid robot hand
  //   (thumb rotation, thumb, index, middle, ring, pinky; 0 open, 1 closed)
  //   by a joint-angle mapping. Not run on hardware.
  // - Events: grasp and release, from the thumb to index distance with
  //   hysteresis (closes below 2.5 cm, opens above 3.5 cm) and a 5 frame
  //   hold, so one noisy frame is not an event.
  // - Episodes: one per lesson step, with 3D coverage, median stereo error
  //   and a ready or review verdict (ready: each active hand seen in 85% of
  //   the step and median error at most 4 px, two thirds of the 6 px limit).
  // - Download: one episode as observation (joints) and action (next frame's
  //   6-DoF command) pairs. No policy is trained here.
  const DOF = ["thumb rot", "thumb", "index", "middle", "ring", "pinky"];
  const RT = { left: [], right: [] };
  const EVENTS = { left: [], right: [] };
  let EPISODES = [];
  let mode = "pose";
  const clamp01 = (v) => Math.max(0, Math.min(1, v));

  function retarget(P, post) {
    const f = post.flex;
    const curl = (i) => clamp01((f[i].j[0] + f[i].j[1]) / 170);
    const thumb = clamp01((f[0].j[1] + f[0].j[2]) / 120);
    const opp = clamp01(1 - (len(sub(P[4], P[5])) - 0.02) / 0.08); // thumb tip toward index base
    return [opp, thumb, curl(1), curl(2), curl(3), curl(4)];
  }

  function computeRobot() {
    for (const side of ["left", "right"]) {
      RT[side] = [];
      EVENTS[side] = [];
      let closed = null, run = 0, runStart = 0;
      const HOLD = 5;
      for (let f = 0; f < N; f++) {
        const h = (H3.get(f) || {})[side], p = POST[side][f];
        RT[side][f] = h && p ? retarget(h.points, p) : null;
        if (!p) continue;
        const a = p.aperture;
        if (closed === null) { closed = a < 0.025; continue; }
        const flips = closed ? a > 0.035 : a < 0.025;
        if (flips) { if (run === 0) runStart = f; run++; } else run = 0;
        if (run >= HOLD) {
          closed = !closed; run = 0;
          EVENTS[side].push({ frame: runStart, kind: closed ? "grasp" : "release" });
        }
      }
    }
    EPISODES = steps.map((s, i) => {
      const f0 = Math.max(0, Math.round(s.start * fps)), f1 = Math.min(N, Math.round(s.end * fps));
      const n = Math.max(1, f1 - f0);
      const per = {};
      for (const side of ["left", "right"]) {
        let got = 0; const errs = [], grasps = [0, 0, 0, 0];
        for (let f = f0; f < f1; f++) {
          const p = POST[side][f];
          if (!p) continue;
          got++; if (p.reproj != null) errs.push(p.reproj); grasps[p.gi]++;
        }
        const ev = EVENTS[side].filter((e) => e.frame >= f0 && e.frame < f1);
        per[side] = { coverage: got / n, err: median(errs), grasp: got ? GRASPS[grasps.indexOf(Math.max(...grasps))] : null, events: ev.length };
      }
      // the ready rule lives in episodes.js, shared with the Thanks screen
      const { active, ready, problems } = window.MueKruEpisodes.verdict(per);
      return { index: i, step: s, f0, f1, per, active, ready, problems };
    });
  }

  function episodeAt(frame) { return EPISODES.find((e) => frame >= e.f0 && frame < e.f1) || null; }

  function setMode(m) {
    mode = m;
    stage.classList.toggle("mode-robot", m === "robot");
    document.querySelectorAll("#modes button").forEach((b) => b.classList.toggle("on", b.dataset.mode === m));
    $("dl").textContent = m === "robot" ? "Download this episode" : "Download this frame";
    $("vcap").textContent = m === "robot" ? "Observation: his camera, left eye" : "His camera, left eye, 2D points";
    chartsDirty = true;
    cardKey.left = cardKey.right = ""; rlKey.left = rlKey.right = rlKey.ep = "";
    lastFrame = -1;
    writeSummary();
  }

  const rlKey = { left: "", right: "", ep: "" };
  function robotCards(frame) {
    for (const side of ["left", "right"]) {
      const box = $(`rl-${side}`);
      // a short gap keeps the last command (as a robot controller would); a longer one says so, once
      const at = LAST3[side] ? LAST3[side][frame] : -1;
      const use = at != null && at >= 0 && frame - at <= HOLD ? at : -1;
      const q = use >= 0 ? RT[side][use] : null;
      const title = side === "left" ? "Left robot hand" : "Right robot hand";
      if (!q) {
        const nk = `none|${at}`;
        if (rlKey[side] === nk) continue;
        rlKey[side] = nk;
        box.innerHTML = `<h3 class="${side}">${title}<small>no command</small></h3><div class="none">${at != null && at >= 0 ? `No command since ${mmss(at / fps)}: the hand was not measured.` : "No command yet: the hand was not measured."} Nothing is filled in.</div>`;
        continue;
      }
      const ok = `on|${vid.paused ? use : Math.floor(use / 6)}`;
      if (rlKey[side] === ok) continue;
      rlKey[side] = ok;
      const rows = DOF.map((name, i) => `<div class="dof"><span>${name}</span><i><b style="width:${(q[i] * 100).toFixed(1)}%"></b></i><em>${q[i].toFixed(2)}</em></div>`).join("");
      const p = POST[side][use];
      box.innerHTML = `<h3 class="${side}">${title}<small>6-DoF, 0 open to 1 closed</small></h3>${rows}
        <div class="dof-foot"><span>gripper equivalent</span><em>${clamp01(1 - p.aperture / 0.09).toFixed(2)}</em></div>`;
    }
    const e = episodeAt(frame);
    const box = $("episode");
    const ek = e ? `e${e.index}` : "none";
    if (rlKey.ep === ek) return;
    rlKey.ep = ek;
    if (!e) { box.innerHTML = `<div class="none">No lesson step at this time.</div>`; return; }
    const pct = (v) => `${Math.round(v * 100)}%`;
    const cell = (sd) => {
      const r = e.per[sd];
      return `<td>${pct(r.coverage)}</td><td>${r.err == null ? "-" : r.err.toFixed(1) + " px"}</td><td>${r.grasp ? r.grasp.toLowerCase() : "-"}</td><td>${r.events}</td>`;
    };
    box.innerHTML = `
      <div class="ep-head">
        <div><b>Episode ${e.index + 1} of ${EPISODES.length}</b><span>${mmss(e.f0 / fps)} to ${mmss(e.f1 / fps)}, ${e.f1 - e.f0} frames</span></div>
        <span class="verdict ${e.ready ? "ok" : "warn"}">${e.ready ? "Training ready" : "Needs review"}</span>
      </div>
      <div class="ep-task"><span lang="th">${e.step.th || ""}</span> <em>${e.step.en || ""}</em></div>
      <table><tr><th></th><th>3D seen</th><th>error</th><th>main grasp</th><th>events</th></tr>
        <tr><td class="left">Left</td>${cell("left")}</tr><tr><td class="right">Right</td>${cell("right")}</tr></table>
      ${e.ready ? "" : `<div class="ep-why">${e.problems.join(", ")}</div>`}`;
  }

  function renderRobotCharts() {
    sizeCanvas(cch);
    const W = cch.width, H = cch.height, k = unit(cch);
    const off = document.createElement("canvas");
    off.width = W; off.height = H;
    const g = off.getContext("2d");
    const mono = (sz, wt = 400) => `${wt} ${sz * TXT * k}px ui-monospace, "SF Mono", Menlo, monospace`;
    const x0 = GUTTER * k, x1 = W - 14 * k;
    let y = 22 * k;
    const L = {};
    const lane = (name, h, gap = 4) => { L[name] = { y, h: h * k }; y += (h + gap) * k; };
    lane("steps", 20);
    lane("events", 14, 6);
    const rowsH = Math.max(6, Math.floor(((H / k) - y / k - 30) / 12));
    lane("hmL", rowsH * 6, 6);
    lane("hmR", rowsH * 6, 6);
    lane("quality", 10, 0);
    // time axis
    g.font = mono(10.5); g.textAlign = "center";
    for (let s = 0; s <= duration + 0.01; s += 5) {
      const x = xOf(s * fps, k, W);
      g.fillStyle = "rgba(21, 33, 29, 0.5)";
      g.fillText(`${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`, x, 14 * k);
    }
    const label = (text, yy, sz = 11, wt = 500, a = 0.75) => {
      g.textAlign = "left"; g.font = mono(sz, wt); g.fillStyle = `rgba(21, 33, 29, ${a})`; g.fillText(text, 12 * k, yy);
    };
    // episodes with verdicts
    label("episodes", L.steps.y + 14 * k);
    for (const e of EPISODES) {
      const a = xOf(e.f0, k, W), b = xOf(e.f1, k, W);
      g.fillStyle = e.ready ? "rgba(15, 74, 58, 0.12)" : "rgba(201, 138, 18, 0.16)";
      g.fillRect(a + 1 * k, L.steps.y, b - a - 2 * k, L.steps.h);
      g.fillStyle = e.ready ? "rgba(15, 74, 58, 0.9)" : "rgba(150, 100, 10, 0.95)";
      g.font = mono(10, 600); g.textAlign = "center";
      const txt = b - a > 90 * k ? `${e.index + 1}  ${e.ready ? "ready" : "review"}` : String(e.index + 1);
      if (b - a > 14 * k) g.fillText(txt, (a + b) / 2, L.steps.y + L.steps.h - 6 * k);
    }
    // grasp and release events
    label("events", L.events.y + 11 * k);
    for (const side of ["left", "right"]) {
      const rgb = SIDE[side];
      const yy = L.events.y + (side === "left" ? 3.5 : 10.5) * k;
      for (const ev of EVENTS[side]) {
        const x = xOf(ev.frame, k, W);
        g.fillStyle = rgba(rgb, 0.95);
        g.beginPath();
        if (ev.kind === "grasp") { g.moveTo(x - 3 * k, yy - 3 * k); g.lineTo(x + 3 * k, yy - 3 * k); g.lineTo(x, yy + 3 * k); }
        else { g.moveTo(x - 3 * k, yy + 3 * k); g.lineTo(x + 3 * k, yy + 3 * k); g.lineTo(x, yy - 3 * k); }
        g.closePath(); g.fill();
      }
    }
    // command heatmaps, one row per joint
    for (const [side, ln] of [["left", L.hmL], ["right", L.hmR]]) {
      const rgb = SIDE[side];
      const rh = ln.h / 6;
      const named = rh / k >= 15;
      if (!named) label(`${side === "left" ? "Left" : "Right"} joints`, ln.y + ln.h / 2 + 5 * k, 10.5, 600, 0.75);
      DOF.forEach((name, r) => {
        if (named) label(`${side === "left" ? "L" : "R"} ${name}`, ln.y + rh * r + rh * 0.78, Math.min(10, (0.8 * rh) / k / TXT), 400, 0.65);
        for (let f = 0; f < N; f++) {
          const q = RT[side][f];
          const a = xOf(f, k, W), b = xOf(f + 1, k, W);
          if (!q) { g.fillStyle = "rgba(21, 33, 29, 0.035)"; }
          else { const v = q[r]; g.fillStyle = `rgb(${Math.round(250 - (250 - rgb[0]) * v)}, ${Math.round(250 - (250 - rgb[1]) * v)}, ${Math.round(248 - (248 - rgb[2]) * v)})`; }
          g.fillRect(a, ln.y + rh * r, Math.max(1, b - a + 0.5), rh - 0.6 * k);
        }
      });
    }
    // per-frame coverage: both hands, one hand, none
    label("3D seen", L.quality.y + 9 * k, 9.5, 400, 0.6);
    for (let f = 0; f < N; f++) {
      const n = (POST.left[f] ? 1 : 0) + (POST.right[f] ? 1 : 0);
      g.fillStyle = n === 2 ? "rgba(15, 74, 58, 0.55)" : n === 1 ? "rgba(15, 74, 58, 0.22)" : "rgba(179, 42, 68, 0.6)";
      const a = xOf(f, k, W), b = xOf(f + 1, k, W);
      g.fillRect(a, L.quality.y, Math.max(1, b - a + 0.5), L.quality.h);
    }
    // episode borders across every lane
    g.fillStyle = "rgba(21, 33, 29, 0.18)";
    for (const e of EPISODES) g.fillRect(xOf(e.f0, k, W), L.steps.y, 1 * k, L.quality.y + L.quality.h - L.steps.y);
    void x0; void x1;
    chartsImg = { img: off, L };
    chartsDirty = false;
  }

  function downloadEpisode() {
    const e = episodeAt(currentFrame());
    if (!e) return;
    const frames = [];
    for (let f = e.f0; f < e.f1; f++) {
      const o = H3.get(f) || {};
      const obs = {}, act = {};
      for (const side of ["left", "right"]) {
        obs[side] = o[side] ? o[side].points : null;
        const nxt = RT[side][Math.min(f + 1, N - 1)];
        act[side] = nxt ? nxt.map((v) => Number(v.toFixed(4))) : null;
      }
      frames.push({ frame: f, t: Number((f / fps).toFixed(4)), observation: { hand_joints_m: obs }, action: { hand_6dof: act } });
    }
    const out = {
      format: "muekru-episode-v1, LeRobot style fields",
      episode_index: e.index,
      task: e.step.en || "", task_th: e.step.th || "",
      fps, frame_start: e.f0, frame_end: e.f1,
      features: {
        "observation.hand_joints_m": "per hand 21 x 3 joints in metres, left camera frame, null when not measured",
        "action.hand_6dof": `per hand [${DOF.join(", ")}], 0 open to 1 closed, taken from the next frame`,
      },
      quality: { ready: e.ready, problems: e.problems, per_hand: e.per },
      events: ["left", "right"].flatMap((sd) => EVENTS[sd].filter((v) => v.frame >= e.f0 && v.frame < e.f1).map((v) => ({ hand: sd, ...v }))),
      notes: "Raw stereo hand points. Retargeting is a joint-angle mapping onto a generic 6-DoF humanoid hand, not run on a robot. No policy was trained.",
      frames,
    };
    const blob = new Blob([JSON.stringify(out)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `muekru-episode-${String(e.index + 1).padStart(2, "0")}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---------------------------------------------------------------- frame + time
  let lastFrame = -1;
  function currentFrame() { return Math.max(0, Math.min(N - 1, Math.floor(vid.currentTime * fps + 1e-3))); }
  function seekFrame(f) { f = Math.max(0, Math.min(N - 1, f)); vid.currentTime = (f + 0.5) / fps; }
  function updateClock(frame) {
    $("clock").textContent = `${mmss(frame / fps)} / ${mmss(duration)}   frame ${String(frame).padStart(4, " ")}`;
  }

  function loop() {
    if (!$("loading").hidden || !robotOpen) { requestAnimationFrame(loop); return; }
    const frame = currentFrame();
    draw3D(frame);
    if (frame !== lastFrame) {
      draw2D(frame);
      if (mode === "robot") robotCards(frame);
      else { handCard("left", frame); handCard("right", frame); }
      stepLine(frame / fps);
      updateClock(frame);
      lastFrame = frame;
    }
    drawCharts(frame);
    $("play").classList.toggle("playing", !vid.paused);
    requestAnimationFrame(loop);
  }

  // ---------------------------------------------------------------- input
  function togglePlay() {
    if (!robotOpen) return;
    if (vid.paused) vid.play().catch(() => {}); else vid.pause();
  }
  $("play").addEventListener("click", togglePlay);
  $("prev").addEventListener("click", () => { vid.pause(); seekFrame(currentFrame() - 1); });
  $("next").addEventListener("click", () => { vid.pause(); seekFrame(currentFrame() + 1); });
  document.querySelectorAll("#speeds button").forEach((b) => b.addEventListener("click", () => {
    vid.playbackRate = Number(b.dataset.rate);
    document.querySelectorAll("#speeds button").forEach((x) => x.classList.toggle("on", x === b));
  }));
  document.querySelectorAll("#views button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
  document.querySelectorAll("#layers button").forEach((b) => b.addEventListener("click", () => toggleLayer(b.dataset.layer)));
  vid.addEventListener("ended", () => { vid.currentTime = 0; vid.play().catch(() => {}); });

  // orbit with the mouse
  let drag = null;
  c3d.addEventListener("pointerdown", (e) => {
    drag = { x: e.clientX, y: e.clientY };
    c3d.setPointerCapture(e.pointerId);
    c3d.classList.add("dragging");
    if (view === "camera") { Object.assign(cam, VIEWS.orbit); setView("orbit"); }
  });
  c3d.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = (e.clientX - drag.x) / scale, dy = (e.clientY - drag.y) / scale;
    drag = { x: e.clientX, y: e.clientY };
    goal.yaw += dx * 0.35;
    goal.elev = Math.max(5, Math.min(89, goal.elev + dy * 0.3));
    cam.yaw = goal.yaw; cam.elev = goal.elev;
    document.querySelectorAll("#views button").forEach((b) => b.classList.remove("on"));
  });
  const endDrag = () => { drag = null; c3d.classList.remove("dragging"); };
  c3d.addEventListener("pointerup", endDrag);
  c3d.addEventListener("pointercancel", endDrag);
  c3d.addEventListener("wheel", (e) => {
    e.preventDefault();
    goal.dist = Math.max(0.18, Math.min(1.6, goal.dist * Math.exp(e.deltaY * 0.001)));
  }, { passive: false });
  c3d.addEventListener("dblclick", () => setView(view === "camera" ? "camera" : "orbit"));

  // seek on the charts
  let scrubbing = false;
  const scrub = (e) => {
    const r = cch.getBoundingClientRect();
    const k = cch.width / r.width;
    const x = (e.clientX - r.left) * k;
    const x0 = GUTTER * unit(cch), x1 = cch.width - 14 * unit(cch);
    const f = Math.round(((x - x0) / (x1 - x0)) * (N - 1));
    vid.pause();
    seekFrame(f);
  };
  cch.addEventListener("pointerdown", (e) => { scrubbing = true; cch.setPointerCapture(e.pointerId); scrub(e); });
  cch.addEventListener("pointermove", (e) => { if (scrubbing) scrub(e); });
  cch.addEventListener("pointerup", () => { scrubbing = false; });

  // download the current frame, only while the robot side is open
  $("dl").addEventListener("click", () => {
    if (!robotOpen) return;
    if (mode === "robot") { downloadEpisode(); return; }
    const frame = currentFrame();
    const o = H3.get(frame) || {};
    const hands = ["left", "right"].filter((s) => o[s]).map((s) => {
      const p = POST[s][frame];
      return {
        side: s,
        reprojection_error_px: o[s].reproj_px,
        joints_m: o[s].points,
        posture: {
          grasp_rule: GRASPS[p.gi],
          thumb_index_m: p.aperture,
          thumb_pinky_m: p.span,
          wrist_m: p.wrist,
          wrist_speed_cm_s: p.speed,
          flexion_deg: Object.fromEntries(FINGERS.map((fg, i) => [fg.name.toLowerCase(), { mcp: p.flex[i].j[0], pip: p.flex[i].j[1], dip: p.flex[i].j[2] }])),
          palm_axes: { x: p.axes[0], y: p.axes[1], z: p.axes[2] },
        },
      };
    });
    const out = {
      clip: labels && labels.clip ? labels.clip : null,
      frame, t: frame / fps,
      units: "metres", frame_def: meta3.frame || "left camera optical frame",
      joints: "21 MediaPipe hand landmarks",
      notes: "Raw stereo points, no smoothing. Grasp is a simple rule. No robot was trained.",
      hands,
    };
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `muekru-hands-frame-${String(frame).padStart(4, "0")}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (k === "Escape") { location.href = "/lesson"; return; }
    if (k === " ") { e.preventDefault(); togglePlay(); return; }
    if (k === "ArrowRight") { e.preventDefault(); vid.pause(); seekFrame(currentFrame() + (e.shiftKey ? fps : 1)); return; }
    if (k === "ArrowLeft") { e.preventDefault(); vid.pause(); seekFrame(currentFrame() - (e.shiftKey ? fps : 1)); return; }
    if (k === "r" || k === "R") { setMode(mode === "robot" ? "pose" : "robot"); return; }
    if (k === "PageDown") { e.preventDefault(); window.MueKruNav.go(5); return; }
    if (k === "PageUp") { e.preventDefault(); window.MueKruNav.go(3); return; }
    if (k === "c" || k === "C") {
      // the worker's robot switch, same as key C in the app
      fetch("/api/consent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "robot", toggle: true }) })
        .then(pollGate).catch(() => {});
      return;
    }
    // keys 1 to 6 change screens on every page (nav.js), so the views use letters
    const views = { o: "orbit", p: "top", s: "side", h: "camera" };
    if (views[k.toLowerCase()]) { setView(views[k.toLowerCase()]); return; }
    const lay = { m: "mesh", k: "skeleton", t: "trails", a: "axes", f: "follow" };
    if (lay[k.toLowerCase()]) toggleLayer(lay[k.toLowerCase()]);
  });

  // top bar: screens 1 to 5 go back to the app on that screen
  document.querySelectorAll(".rail a[data-screen]").forEach((a) => a.addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await fetch("/api/screen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screen: Number(a.dataset.screen) }) });
    } catch (err) { /* the app still opens */ }
    location.href = "/lesson";
  }));

  // ---------------------------------------------------------------- gate
  // When the recording or its hand data changes (a new clip switched in,
  // hands re-run), reload the page in the same view so nothing old is shown.
  let dataKey = null;
  function checkData(s) {
    const key = JSON.stringify([s.clip_version, s.hands3d_mtime, s.hands_mtime, s.robot_mtime, s.labels_mtime]);
    if (dataKey === null) {
      dataKey = key;
      if (s.clip_version != null) {
        const want = `/media/clip.mp4?v=${encodeURIComponent(s.clip_version)}`;
        if (!vid.getAttribute("src").endsWith(want)) vid.src = want;
      }
      return;
    }
    if (key !== dataKey) {
      history.replaceState(null, "", `${location.pathname}#${mode === "robot" ? "robot" : view}`);
      location.reload();
    }
  }

  // While robot data is shut, no hand number may stay on the page behind the cover.
  function clearNumbers() {
    for (const id of ["hand-left", "hand-right", "rl-left", "rl-right", "episode", "summary", "meta", "clock", "step", "view-note"]) {
      const n = document.getElementById(id);
      if (n && n.textContent) n.textContent = "";
    }
    for (const id of ["c3d", "c2d", "charts"]) {
      const cv = document.getElementById(id);
      if (cv && cv.width) cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
    }
    cardKey.left = cardKey.right = ""; rlKey.left = rlKey.right = rlKey.ep = "";
    const st = document.getElementById("step"); if (st) delete st.dataset.sid;
    lastFrame = -1;
  }

  async function pollGate() {
    if (REC) {
      robotOpen = true;
      $("locked").hidden = true;
      $("sim-tag").hidden = true;
      const gs = $("gate-state");
      gs.textContent = recInfo && !recInfo.sample ? "Not a sample" : "Sample recording";
      gs.title = "A sample: its hand tracking is public, so nothing here waits on the lesson's robot gate";
      gs.className = "gate open";
      return;
    }
    try {
      const s = await getJSON("/api/state");
      checkData(s);
      const wasOpen = robotOpen;
      robotOpen = !!s.robot_open;
      if (!robotOpen) clearNumbers();
      if (wasOpen && !robotOpen) {
        // the gate shut: drop the hand data from this page; it loads again on reopen
        H3.clear(); H2.clear(); POST.left = []; POST.right = [];
        feedsLocked = true;
        $("loading").textContent = "Robot data is locked. It loads by itself when the gate opens.";
        $("loading").hidden = false;
      }
      if (robotOpen && feedsLocked) {
        history.replaceState(null, "", `${location.pathname}#${mode === "robot" ? "robot" : view}`);
        location.reload();
        return;
      }
      $("locked").hidden = robotOpen;
      const saidNo = !robotOpen && (s.reason === "The worker said no." || s.reason === "The worker has not agreed.");
      $("locked").classList.toggle("said-no", saidNo);
      $("lock-title").textContent = saidNo ? s.reason : "Robot data is locked";
      $("lock-reason").textContent = saidNo ? "Robots get nothing from his recording. The lesson for people is not affected." : (s.reason || "");
      // How far the learner is, so a locked lab says what is still missing.
      const doneSteps = ((s.state && s.state.ticks) || []).length;
      const allSteps = s.steps_total || 0;
      $("lock-sub").innerHTML = saidNo ? "Press <kbd>C</kbd> when he changes his mind."
        : "It opens only after a person has passed the lesson and the worker has agreed."
          + (allSteps ? `<span class="lock-progress">${doneSteps} of ${allSteps} steps passed by a learner</span>` : "");
      // In Simulated mode no answer is confirmed: only "Simulated on stage".
      const realYes = !s.simulated && s.labels_consent && s.labels_consent.confirmed && s.labels_consent.robot;
      $("lock-sim").hidden = !(saidNo && (s.simulated || realYes));
      $("lock-sim").textContent = s.simulated ? "Simulated on stage" : "His recorded answer is yes.";
      $("sim-tag").hidden = !s.simulated;
      $("sim-tag").title = s.simulated_reason || "";
      const gs = $("gate-state");
      // Short, so the top bar stays on one line at 1920 wide. Simulated never says he agreed.
      gs.textContent = !robotOpen ? "Robot data locked"
        : s.simulated ? "Open in Simulated mode" : "Open: a person passed, he agreed";
      gs.title = !robotOpen ? (s.reason || "")
        : s.simulated ? "Robot data open in Simulated mode: a person passed, his answers are simulated"
        : "Robot data open: a person passed and the worker agreed";
      gs.className = robotOpen ? "gate open" : "gate";
      if (!robotOpen && !vid.paused) vid.pause();
    } catch (e) {
      $("gate-state").textContent = "Server not answering";
    }
  }

  // ---------------------------------------------------------------- start
  fit();
  // a link like /static/lab.html#camera opens that view
  const startView = location.hash.slice(1);
  setView(["orbit", "top", "side", "camera"].includes(startView) ? startView : "orbit");
  document.querySelectorAll("#modes button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  if (startView === "robot") setMode("robot");
  pollGate();
  setInterval(pollGate, 700);
  load().then(() => {
    fit();
    requestAnimationFrame(loop);
    if (robotOpen) vid.play().catch(() => {});
  }).catch((e) => {
    $("loading").textContent = `Could not load hand data: ${e.message}`;
  });
})();
