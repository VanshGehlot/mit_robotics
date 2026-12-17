#!/usr/bin/env node
// MueKru acceptance tests (handoff section 9), run offline in headless Chrome.
//
//   node tests/e2e.mjs
//
// Starts its own servers, so the demo servers on 8790 and 8791 are never touched:
//   8792  copy of data/ (the real consent record, not confirmed), live mode
//   8793  copy of the preview data (fake consent plus a signed record written for
//         this test only, in a throwaway folder), rehearsal mode
// Drives the page with the presenter keys over the Chrome DevTools Protocol.
// Chrome runs with a dead proxy, so any request that leaves 127.0.0.1 fails.
// Writes proof/acceptance.md and screenshots in proof/shots/, then stops
// every process it started and deletes its temp folders.
//
// Optional: MUEKRU_PRIVATE_TERMS="a,b,c" adds words (client names, people)
// that must not appear anywhere in the folder. They are never written to disk.

import { spawn, spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROOF = join(ROOT, "proof");
const SHOTS = join(PROOF, "shots");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const REAL_PORT = 8792;
const PREVIEW_PORT = 8793;
const PREVIEW_SRC = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";

const cleanups = [];
const results = [];
const timings = {};

// ---------------------------------------------------------------- CDP
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Set();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString());
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else {
        for (const h of this.handlers) h(msg);
      }
    });
  }
  static connect(url) {
    return new Promise((res, rej) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => res(new CDP(ws)), { once: true });
      ws.addEventListener("error", (e) => rej(new Error(`CDP connect failed: ${e.message || e.type}`)), { once: true });
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }
  close() { try { this.ws.close(); } catch { /* closed */ } }
}

const KEYS = {
  t: ["t", "KeyT", 84], u: ["u", "KeyU", 85], c: ["c", "KeyC", 67], l: ["l", "KeyL", 76],
  p: ["p", "KeyP", 80], a: ["a", "KeyA", 65], g: ["g", "KeyG", 71], n: ["n", "KeyN", 78],
  b: ["b", "KeyB", 66], r: ["r", "KeyR", 82], e: ["e", "KeyE", 69], esc: ["Escape", "Escape", 27, true],
  1: ["1", "Digit1", 49], 2: ["2", "Digit2", 50], 3: ["3", "Digit3", 51], 4: ["4", "Digit4", 52], 5: ["5", "Digit5", 53], 6: ["6", "Digit6", 54],
};

class Page {
  constructor(cdp, sessionId, label) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.label = label;
    this.requests = [];
    this.failedRequests = [];
    this.exceptions = [];
    this.consoleErrors = [];
    this.networkErrors = [];
    cdp.handlers.add((msg) => {
      if (msg.sessionId !== sessionId) return;
      const p = msg.params || {};
      if (msg.method === "Network.requestWillBeSent") this.requests.push(p.request.url);
      else if (msg.method === "Network.loadingFailed") this.failedRequests.push(`${p.errorText} ${p.requestId}`);
      else if (msg.method === "Runtime.exceptionThrown") {
        const d = p.exceptionDetails || {};
        this.exceptions.push((d.exception && d.exception.description) || d.text || "exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "assert")) {
        this.consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
      } else if (msg.method === "Log.entryAdded" && p.entry && p.entry.level === "error") {
        const e = p.entry;
        (e.source === "network" ? this.networkErrors : this.consoleErrors).push(`${e.text}${e.url ? " " + e.url : ""}`);
      }
    });
  }
  send(method, params) { return this.cdp.send(method, params, this.sessionId); }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`eval: ${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result.value;
  }
  async waitFor(expression, timeout = 8000, label = expression) {
    const t0 = Date.now();
    let last;
    for (;;) {
      try { last = await this.eval(expression); } catch (e) { last = undefined; }
      if (last) return last;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for: ${label}`);
      await sleep(40);
    }
  }
  async key(name, { shift = false } = {}) {
    const [k, code, vk, noText] = KEYS[name];
    const key = shift ? k.toUpperCase() : k;
    const modifiers = shift ? 8 : 0;
    const down = { type: noText ? "rawKeyDown" : "keyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    if (!noText) Object.assign(down, { text: key, unmodifiedText: key });
    await this.send("Input.dispatchKeyEvent", down);
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  }
  async shot(name, clip) {
    const params = { format: "png" };
    if (clip) params.clip = { ...clip, scale: 1 };
    const r = await this.send("Page.captureScreenshot", params);
    const file = join(SHOTS, name);
    writeFileSync(file, Buffer.from(r.data, "base64"));
    return relative(ROOT, file);
  }
  errorCount() { return this.exceptions.length + this.consoleErrors.length; }
  // The fonts Chrome really used to draw the text inside one element.
  async renderedFonts(selector) {
    try {
      await this.send("DOM.enable", {});
      await this.send("CSS.enable", {});
      const { root } = await this.send("DOM.getDocument", { depth: -1 });
      const { nodeId } = await this.send("DOM.querySelector", { nodeId: root.nodeId, selector });
      if (!nodeId) return [];
      const { fonts } = await this.send("CSS.getPlatformFontsForNode", { nodeId });
      return fonts.map((f) => f.familyName + (f.isCustomFont ? " (bundled)" : ""));
    } catch (e) {
      return [`error: ${e.message}`];
    }
  }
}

// The font each lesson language must be drawn with. LastResort means a missing letter.
const FONT_WANT = {
  th: /Bai Jamjuree/, en: /Bai Jamjuree/, vi: /Bai Jamjuree/, my: /Noto Sans Myanmar/,
  km: /Noto Sans Khmer/, lo: /Noto Sans Lao/, zh: /PingFang|蘋方|苹方|Hiragino|Heiti|Noto Sans CJK|YaHei/,
};
function fontOk(lang, fonts) {
  return !!FONT_WANT[lang] && fonts.some((f) => FONT_WANT[lang].test(f)) && !fonts.some((f) => /LastResort|error:/.test(f));
}

// ---------------------------------------------------------------- processes
async function freePort(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) });
    return false;
  } catch { return true; }
}

// The gate needs his record complete and signed, not just labels that say
// "confirmed". The preview copy gets a signed record made for this test only,
// in its throwaway folder, so the unlock path can be tested end to end.
function writeTestSignedRecord(data) {
  const labels = JSON.parse(readFileSync(join(data, "labels.json"), "utf8"));
  const c = labels.consent || {};
  let rid = "original";
  try { rid = JSON.parse(readFileSync(join(data, "active.json"), "utf8")).id || rid; } catch { /* original */ }
  const dir = join(data, "recordings", rid);
  mkdirSync(dir, { recursive: true });
  let rec = {};
  try { rec = JSON.parse(readFileSync(join(dir, "recording.json"), "utf8")); } catch { /* new */ }
  rec = {
    id: rid, created: "2026-12-17T00:00:00", title: "E2E test fixture", upload: null, trim: null,
    job: null, reaction_face: null, consent_log: [], ...rec,
    worker: { display: "hands_only", name: "", collected_by: "E2E test fixture, not real consent",
      collected_on: "2026-12-17", signed: true },
    consent: { people: c.lesson ? "yes" : "no", ai: "no", robots: c.robot ? "yes" : "no", face: "no", share_pct: null },
    checks: { owned: true, no_private: true },
  };
  writeFileSync(join(dir, "recording.json"), JSON.stringify(rec, null, 2));
}

async function startServer(port, srcData, { rehearsal, media, env = {}, signedRecord = false }) {
  if (!(await freePort(port))) throw new Error(`port ${port} is busy; stop whatever runs there first`);
  const data = mkdtempSync(join(tmpdir(), `muekru-e2e-data-${port}-`));
  cpSync(srcData, data, { recursive: true });
  if (signedRecord) writeTestSignedRecord(data);
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const args = [join(ROOT, "app/server.py"), "--port", String(port)];
  if (rehearsal) args.push("--rehearsal");
  const log = [];
  const proc = spawn(PY, args, {
    cwd: ROOT,
    env: { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: media || join(ROOT, "media"), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (b) => log.push(b.toString()));
  proc.stderr.on("data", (b) => log.push(b.toString()));
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return { port, data, proc, log };
    } catch { /* not up yet */ }
    if (proc.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`server on ${port} did not start:\n${log.join("")}`);
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), "muekru-e2e-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--window-size=1920,1080", "--proxy-server=127.0.0.1:9",
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars",
    "--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "about:blank",
  ], { stdio: "ignore" });
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(50);
  if (!existsSync(portFile)) throw new Error("Chrome did not open a debugging port");
  const [port, path] = readFileSync(portFile, "utf8").split("\n");
  const cdp = await CDP.connect(`ws://127.0.0.1:${port.trim()}${path.trim()}`);
  cleanups.push(() => cdp.close());
  return cdp;
}

const READY = `document.readyState === 'complete' && !!document.querySelector('#rail button.on') && !!document.getElementById('robot-panel')`;

async function openPage(cdp, port, label) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, sessionId, label);
  for (const d of ["Page", "Runtime", "Network", "Log"]) await page.send(`${d}.enable`);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/lesson` });
  await page.waitFor(READY, 15000, "app ready");
  return page;
}

// The Robot lab page (lab.html): the only page that shows hand points, after the gate opens.
async function openLab(cdp, port, label) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, sessionId, label);
  for (const d of ["Page", "Runtime", "Network", "Log"]) await page.send(`${d}.enable`);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/static/lab.html` });
  await page.waitFor(`!!document.getElementById('gate-state') && document.getElementById('gate-state').textContent.trim() !== ''`, 15000, "lab ready");
  page.closeTab = () => cdp.send("Target.closeTarget", { targetId }).catch(() => {});
  return page;
}
const LAB = {
  open: `(document.getElementById('gate-state').classList.contains('open') && document.getElementById('locked').hidden)`,
  loaded: `document.getElementById('loading').hidden`,
  saidNo: `(!document.getElementById('locked').hidden && document.getElementById('locked').classList.contains('said-no'))`,
};
// Drawn samples on a canvas: any pixel that is not fully transparent.
const canvasLit = (page, id) => page.eval(`(() => {
  const c = document.getElementById('${id}');
  if (!c || !c.width || !c.height) return { lit: 0, seen: 0, w: 0, h: 0 };
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let lit = 0, seen = 0;
  for (let i = 3; i < d.length; i += 4 * 9) { seen++; if (d[i] > 0) lit++; }
  return { lit, seen, w: c.width, h: c.height };
})()`);
// Every hand data request this page made, with the status it got.
const handFetches = (page) => page.eval(`performance.getEntriesByType('resource')
  .map((e) => ({ path: new URL(e.name).pathname, status: e.responseStatus }))
  .filter((e) => ['/api/hands3d', '/api/hands', '/api/robot'].includes(e.path))`);

// ---------------------------------------------------------------- helpers
const api = async (port, path, method = "GET", body) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
};
const DOM = {
  screen: `Number(document.querySelector('#rail button.on')?.dataset.screen || 0)`,
  open: `document.getElementById('robot-panel').classList.contains('open')`,
  lockText: `document.getElementById('lock-text').textContent`,
  exportDisabled: `document.getElementById('btn-export').disabled`,
  ticksDone: `document.querySelectorAll('#checklist .chip-step.done').length`,
  cover: `getComputedStyle(document.getElementById('lock-cover')).opacity`,
  toast: `document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent`,
};
const panelState = (page) => page.eval(`({
  open: ${DOM.open}, lockText: ${DOM.lockText}, exportDisabled: ${DOM.exportDisabled},
  cover: ${DOM.cover}, ticks: ${DOM.ticksDone}, chip: document.getElementById('consent-chip').textContent,
  sim: !document.getElementById('sim').hidden })`);
const exportFromPage = (page) => page.eval(`fetch('/api/export', { cache: 'no-store' }).then(async (r) => {
  const b = new Uint8Array(await r.arrayBuffer());
  const tail = b.subarray(Math.max(0, b.length - 262144));
  let s = ''; for (const x of tail) s += String.fromCharCode(x);
  return { status: r.status, type: r.headers.get('content-type'), bytes: b.length,
    files: ['clip.mp4', 'labels.json', 'hands.json', 'hands3d.json', 'robot.json', 'consent.json', 'README.md'].filter((f) => s.includes(f)) };
})`);
const twinPixels = (page) => page.eval(`(() => {
  const c = document.getElementById('twin-canvas') || document.querySelector('#robot-stage canvas:not(#robot-canvas)');
  if (!c) return { w: 0, h: 0, lit: 0, seen: 0, pip: false, missing: true };
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const counts = new Map();
  for (let i = 0; i < d.length; i += 4 * 9) { const k = (d[i] >> 3) << 10 | (d[i + 1] >> 3) << 5 | (d[i + 2] >> 3); counts.set(k, (counts.get(k) || 0) + 1); }
  let bgKey = 0, best = -1; for (const [k, n] of counts) if (n > best) { best = n; bgKey = k; }
  const bg = [(bgKey >> 10 & 31) << 3, (bgKey >> 5 & 31) << 3, (bgKey & 31) << 3];
  let lit = 0, seen = 0;
  for (let i = 0; i < d.length; i += 4 * 9) { seen++; if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 60) lit++; }
  return { w: c.width, h: c.height, lit, seen, pip: c.classList.contains('pip'), id: c.id };
})()`);
const voiceState = (page) => page.eval(`(() => { const v = document.getElementById('voice');
  return { src: v.src, paused: v.paused, ended: v.ended, t: v.currentTime, note: document.getElementById('voice-note').textContent }; })()`);

async function waitScreen(page, n) { await page.waitFor(`${DOM.screen} === ${n}`, 5000, `screen ${n}`); }
async function resetTo3(page, port) {
  await page.key("r", { shift: true });
  await page.waitFor(`${DOM.screen} === 1 && ${DOM.ticksDone} === 0`, 5000, "reset");
  await page.key("3");
  await waitScreen(page, 3);
  let st = await api(port, "/api/state");
  if (st.content_open === false) {
    // "Teach people" is off after a reset when his answers are not in. His clip
    // and his steps are then not shown at all, so the presenter turns it on first.
    await api(port, "/api/consent", "POST", { kind: "lesson", value: true });
    await page.waitFor(`document.querySelectorAll("#checklist .chip-step").length > 0`, 5000, "steps shown after Teach people is on");
    st = await api(port, "/api/state");
  }
  return st;
}
async function tickN(page, port, n) {
  const before = (await api(port, "/api/state")).state.ticks.length;
  for (let i = 0; i < n; i++) {
    await page.key("t");
    await page.waitFor(`${DOM.ticksDone} >= ${before + i + 1}`, 5000, `tick ${before + i + 1}`);
  }
}

function record(id, name, pass, evidence, shots = []) {
  results.push({ id, name, pass, evidence, shots });
  console.log(`${pass === null ? "SKIP" : pass ? "PASS" : "FAIL"}  ${id}  ${name}\n      ${evidence}`);
}
async function check(id, name, fn) {
  try {
    await fn();
  } catch (e) {
    const msg = `error: ${e.message.split("\n")[0]}`;
    const done = results.find((r) => r.id === id);
    if (done) { done.pass = false; done.evidence += `; then ${msg}`; } // failed after recording
    else record(id, name, false, msg);
  }
}

// ---------------------------------------------------------------- privacy scan (test 14)
const SKIP_DIRS = new Set([".venv", "node_modules", ".git", "__pycache__", "shots"]);
const BINARY = /\.(mp4|m4a|mp3|wav|jpg|jpeg|png|webp|woff2?|ttf|task|zip|pyc|gif|pdf|bin)$/i;
function* textFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) yield* textFiles(p); }
    else if (!BINARY.test(name) && st.size < 30 * 1024 * 1024) yield p;
  }
}
function privacyScan() {
  const pats = [
    ["API key", new RegExp("sk" + "-[a-z]{2,6}-[A-Za-z0-9_-]{20,}")],
    ["API key assigned in a file", new RegExp("[A-Z]+" + "_API_KEY\\s*[=:]\\s*['\"]?[A-Za-z0-9_-]{12,}")],
    ["AWS access key", new RegExp("AKI" + "A[0-9A-Z]{16}")],
    ["private key block", new RegExp("-----BEGIN [A-Z ]*PRIVATE " + "KEY-----")],
    ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
    ["phone number", /\+(?:66|91|95)[\s-]?\d[\d\s-]{7,}\d/],
  ];
  const terms = (process.env.MUEKRU_PRIVATE_TERMS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const hits = [];
  let files = 0;
  for (const f of textFiles(ROOT)) {
    files++;
    const text = readFileSync(f, "utf8");
    const rel = relative(ROOT, f);
    for (const [what, re] of pats) {
      const m = text.match(re);
      if (m) hits.push({ file: rel, what, sample: what === "email address" ? m[0].replace(/^[^@]+/, "***") : "(hidden)" });
    }
    const lower = text.toLowerCase();
    terms.forEach((t, i) => { if (lower.includes(t.toLowerCase())) hits.push({ file: rel, what: `private term #${i + 1}`, sample: "(hidden)" }); });
  }
  return { files, terms: terms.length, hits };
}

// ---------------------------------------------------------------- tests
async function main() {
  mkdirSync(SHOTS, { recursive: true });
  for (const f of readdirSync(SHOTS)) if (f.endsWith(".png")) rmSync(join(SHOTS, f));
  if (!existsSync(PREVIEW_SRC)) throw new Error(`preview data not found at ${PREVIEW_SRC}`);

  const preview = await startServer(PREVIEW_PORT, PREVIEW_SRC, { rehearsal: true, signedRecord: true });
  const real = await startServer(REAL_PORT, join(ROOT, "data"), { rehearsal: false });
  const cdp = await launchChrome();
  const P = PREVIEW_PORT;

  // ---- preview copy (fake consent), rehearsal mode
  const page = await openPage(cdp, P, "preview");
  await sleep(2500); // let the first frames, fonts and polls settle
  const loadErrors = { exceptions: [...page.exceptions], console: [...page.consoleErrors], network: [...page.networkErrors] };
  const loadShot = await page.shot("01_open.png");
  const total = (await api(P, "/api/state")).steps_total;

  await check("2", "Robot side locked at start", async () => {
    await resetTo3(page, P);
    await sleep(400);
    const s = await panelState(page);
    const ex = await exportFromPage(page);
    const shot = await page.shot("02_locked_at_start.png");
    record("2", "Robot side locked at start", !s.open && s.lockText.startsWith("Locked") && s.exportDisabled && ex.status === 403,
      `open=${s.open}, lock text "${s.lockText}", download button disabled=${s.exportDisabled}, in-page /api/export -> ${ex.status}`, [shot]);
    timings.export_locked_start = ex.status;
  });

  await check("L1", "Robot lab: locked at the start, no hand data on the page", async () => {
    const lab = await openLab(cdp, P, "lab-locked");
    try {
      await lab.waitFor(`!document.getElementById('locked').hidden`, 5000, "lab lock cover");
      await sleep(1500);
      const st = await lab.eval(`({ gate: document.getElementById('gate-state').textContent, title: document.getElementById('lock-title').textContent, open: ${LAB.open} })`);
      const px = await canvasLit(lab, "c3d");
      const got = await handFetches(lab);
      const shot = await lab.shot("L1_lab_locked.png");
      const served = got.filter((g) => g.status === 200);
      record("L1", "Robot lab: locked at the start, no hand data on the page",
        !st.open && px.lit === 0 && served.length === 0 && lab.errorCount() === 0,
        `gate "${st.gate}", cover "${st.title}"; 3D canvas ${px.lit} drawn samples; hand data requests: ${got.map((g) => `${g.path} ${g.status}`).join(", ") || "none"}; page errors ${lab.errorCount()}`, [shot]);
    } finally { await lab.closeTab(); }
  });

  await check("3", "Some ticks keep it locked", async () => {
    await tickN(page, P, 3);
    await sleep(300);
    const s = await panelState(page);
    const ex = await exportFromPage(page);
    const shot = await page.shot("03_three_ticks_still_locked.png");
    record("3", "Some ticks keep it locked", !s.open && s.ticks === 3 && s.exportDisabled && ex.status === 403,
      `${s.ticks} of ${total} ticked, open=${s.open}, lock text "${s.lockText}", in-page /api/export -> ${ex.status}`, [shot]);
    timings.export_partial = ex.status;
  });

  await check("4", "All ticks with permission on unlock it (fake consent copy)", async () => {
    await tickN(page, P, total - 3);
    await page.waitFor(DOM.open, 5000, "robot side open");
    await sleep(1500);
    const s = await panelState(page);
    const px = await twinPixels(page);
    const ex = await exportFromPage(page);
    const shot = await page.shot("04_unlocked_robot_twin.png");
    timings.twin_open = px;
    timings.export_open = ex;
    record("4", "All ticks with permission on unlock it (fake consent copy)",
      s.open && !s.exportDisabled && ex.status === 200 && px.lit > 200,
      `open=${s.open}, chip "${s.chip}", download enabled=${!s.exportDisabled}, in-page /api/export -> ${ex.status} ${ex.type}, ${ex.bytes} bytes, files seen: ${ex.files.join(", ")}; twin canvas ${px.w}x${px.h}, ${px.lit} of ${px.seen} sampled pixels drawn`, [shot]);
  });

  await check("X3", "G swaps robot twin and his video", async () => {
    const before = await twinPixels(page);
    await page.key("g");
    await page.waitFor(`document.getElementById('twin-canvas').classList.contains('pip') !== ${before.pip}`, 3000, "swap");
    await sleep(600);
    const capText = `[...document.getElementById('view-cap').childNodes].map((n) => n.textContent.trim()).filter(Boolean).join(': ')`;
    const cap = await page.eval(capText);
    const shot = await page.shot("x3_swapped_to_video.png");
    await page.key("g");
    await page.waitFor(`document.getElementById('twin-canvas').classList.contains('pip') === ${before.pip}`, 3000, "swap back");
    const back = await page.eval(capText);
    record("X3", "G swaps robot twin and his video", true,
      `twin was ${before.pip ? "inset" : "big"}; after G the caption reads "${cap}"; after G again "${back}"`, [shot]);
  });

  await check("5", "Permission off goes dark at once", async () => {
    await page.eval(`window.__darkP = new Promise((resolve) => {
      const cover = document.getElementById('lock-cover'), panel = document.getElementById('robot-panel');
      let t0 = null; const started = performance.now();
      const onKey = (e) => { if ((e.key || '').toLowerCase() === 'c' && t0 === null) t0 = performance.now(); };
      document.addEventListener('keydown', onKey, true);
      const tick = () => {
        if (t0 !== null) {
          const op = parseFloat(getComputedStyle(cover).opacity);
          if (op >= 0.999 && !panel.classList.contains('open')) {
            document.removeEventListener('keydown', onKey, true);
            return resolve({ ms: +(performance.now() - t0).toFixed(1), opacity: op, text: document.getElementById('lock-text').textContent });
          }
        }
        if (performance.now() - started > 5000) return resolve({ ms: null });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }); true`);
    const t0 = Date.now();
    await page.key("c");
    const dark = await page.eval(`window.__darkP`);
    await page.waitFor(`(${DOM.lockText}) === 'The worker said no.'`, 3000, "said no text");
    const server = await api(P, "/api/state");
    const roundTrip = Date.now() - t0;
    const s = await panelState(page);
    const px = await twinPixels(page);
    const ex = await exportFromPage(page);
    const shot = await page.shot("05_worker_said_no.png");
    timings.dark_ms = dark.ms;
    timings.export_said_no = ex.status;
    record("5", "Permission off goes dark at once",
      dark.ms !== null && dark.ms < 100 && !server.robot_open && px.lit < 20,
      `key C to lock cover fully opaque: ${dark.ms} ms (next frame); server agrees robot_open=${server.robot_open} within ${roundTrip} ms; lock text "${s.lockText}", chip "${s.chip}", SIMULATED tag shown=${s.sim}; twin canvas cleared (${px.lit} lit samples)`, [shot]);
  });

  await check("6", "Download blocked whenever the robot side is locked", async () => {
    const direct = await fetch(`http://127.0.0.1:${P}/api/export`);
    const ok = timings.export_locked_start === 403 && timings.export_partial === 403 && timings.export_said_no === 403 && direct.status === 403
      && timings.export_open && timings.export_open.status === 200;
    record("6", "Download blocked whenever the robot side is locked", ok,
      `in-page fetch('/api/export'): at start ${timings.export_locked_start}, after 3 ticks ${timings.export_partial}, after "said no" ${timings.export_said_no}; direct call from outside the page ${direct.status}; positive control when open ${timings.export_open && timings.export_open.status}`);
  });

  await check("7", "Permission on again reopens (learner already passed)", async () => {
    await page.key("c");
    await page.waitFor(DOM.open, 5000, "reopen");
    await sleep(1200);
    const s = await panelState(page);
    const px = await twinPixels(page);
    const shot = await page.shot("07_reopened.png");
    record("7", "Permission on again reopens (learner already passed)", s.open && !s.exportDisabled && px.lit > 200,
      `open=${s.open}, chip "${s.chip}", download enabled=${!s.exportDisabled}, twin drawn again (${px.lit} lit samples)`, [shot]);
  });

  let labPage = null;
  await check("L2", "Robot lab: open after the pass, his 3D hands drawn", async () => {
    labPage = await openLab(cdp, P, "lab-open");
    await labPage.waitFor(`${LAB.open} && ${LAB.loaded}`, 20000, "lab open and loaded");
    await sleep(1500);
    const px = await canvasLit(labPage, "c3d");
    const gate = await labPage.eval(`document.getElementById('gate-state').textContent`);
    const shot = await labPage.shot("L2_lab_open.png");
    record("L2", "Robot lab: open after the pass, his 3D hands drawn", px.lit > 200 && labPage.errorCount() === 0,
      `gate "${gate}"; 3D canvas ${px.w}x${px.h}, ${px.lit} of ${px.seen} sampled pixels drawn; page errors ${labPage.errorCount()}`, [shot]);
  });

  await check("L3", "Robot lab: C goes dark at once", async () => {
    await labPage.eval(`window.__labDark = new Promise((resolve) => {
      let t0 = null; const started = performance.now();
      document.addEventListener('keydown', (e) => { if ((e.key || '').toLowerCase() === 'c' && t0 === null) t0 = performance.now(); }, true);
      const tick = () => {
        if (t0 !== null && ${LAB.saidNo}) return resolve({ ms: +(performance.now() - t0).toFixed(1) });
        if (performance.now() - started > 5000) return resolve({ ms: null });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }); true`);
    await labPage.key("c");
    const dark = await labPage.eval(`window.__labDark`);
    await sleep(300);
    const server = await api(P, "/api/state");
    const px = await canvasLit(labPage, "c3d");
    const h3 = await labPage.eval(`fetch('/api/hands3d', { cache: 'no-store' }).then((r) => r.status)`);
    const txt = await labPage.eval(`({ title: document.getElementById('lock-title').textContent, tag: document.getElementById('lock-sim').hidden ? '' : document.getElementById('lock-sim').textContent })`);
    const shot = await labPage.shot("L3_lab_said_no.png");
    record("L3", "Robot lab: C goes dark at once",
      dark.ms !== null && dark.ms < 300 && !server.robot_open && px.lit === 0 && h3 === 403,
      `key C to the "${txt.title}" cover: ${dark.ms} ms; server robot_open=${server.robot_open}; 3D canvas cleared (${px.lit} drawn samples); in-page /api/hands3d -> ${h3}; tag "${txt.tag}"`, [shot]);
  });

  await check("L4", "Robot lab: C again reopens and draws his hands again", async () => {
    await labPage.key("c");
    await sleep(800); // the lab reloads itself to fetch the hand data again
    await labPage.waitFor(`${LAB.open} && ${LAB.loaded}`, 20000, "lab reopened");
    await sleep(1500);
    const px = await canvasLit(labPage, "c3d");
    const server = await api(P, "/api/state");
    const shot = await labPage.shot("L4_lab_reopened.png");
    record("L4", "Robot lab: C again reopens and draws his hands again", server.robot_open && px.lit > 200,
      `server robot_open=${server.robot_open}; 3D canvas ${px.lit} of ${px.seen} sampled pixels drawn after the reload`, [shot]);
  });
  if (labPage) await labPage.closeTab();

  await check("8", "Permission off from the start stays locked after a pass", async () => {
    await resetTo3(page, P);
    await page.key("c");
    await page.waitFor(`(${DOM.lockText}) === 'The worker said no.'`, 3000, "said no");
    await tickN(page, P, total);
    await sleep(800);
    const s = await panelState(page);
    const st = await api(P, "/api/state");
    const ex = await exportFromPage(page);
    const shot = await page.shot("08_said_no_from_start_after_pass.png");
    record("8", "Permission off from the start stays locked after a pass",
      !s.open && !!st.run_pass && ex.status === 403 && s.lockText === "The worker said no.",
      `pass recorded (${st.run_pass && st.run_pass.learner}), ${s.ticks} of ${total} ticked, open=${s.open}, lock text "${s.lockText}", in-page /api/export -> ${ex.status}`, [shot]);
    await page.key("c"); // permission back on for the next tests
    await page.waitFor(DOM.open, 5000, "open after permission on");
  });

  await check("9", "Every offered language shows, with its local font", async () => {
    await resetTo3(page, P);
    const offered = await page.eval(`[...document.querySelectorAll('#lang-picker button')].filter((b) => !b.hidden && b.offsetParent !== null).map((b) => b.dataset.lang)`);
    const script = { th: /[\u0E00-\u0E7F]/, my: /[\u1000-\u109F]/, km: /[\u1780-\u17FF]/, lo: /[\u0E80-\u0EFF]/,
      vi: /[\u0102\u0103\u0110\u0111\u01A0\u01A1\u01AF\u01B0\u1EA0-\u1EF9]/, zh: /[\u4E00-\u9FFF]/, en: /^[\x20-\x7E]+$/ };
    const nLangs = ((await api(P, "/api/state")).languages || []).length || 3;
    const seen = [];
    const shots = [];
    const hiddenShots = [];
    for (let i = 0; i < nLangs; i++) {
      const lang = (await api(P, "/api/state")).state.language;
      await sleep(900);
      const info = await page.eval(`(async () => {
        await document.fonts.ready;
        const ins = document.getElementById('instruction');
        const cs = getComputedStyle(ins);
        const text = ins.textContent;
        const faces = [...document.fonts].map((f) => ({ family: f.family.replace(/["']/g, ''), weight: String(f.weight), range: f.unicodeRange, status: f.status }));
        return { text, lang: ins.lang, note: document.getElementById('not-ready').textContent,
          font: cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily,
          check: document.fonts.check(cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily, text),
          thai: faces.filter((f) => f.family === 'Bai Jamjuree' && /E01/i.test(f.range)).map((f) => f.weight + ':' + f.status),
          myan: faces.filter((f) => f.family === 'Noto Sans Myanmar').map((f) => f.weight + ':' + f.status) };
      })()`);
      if (offered.includes(lang)) shots.push(await page.shot(`09_lang_${lang}.png`, { x: 40, y: 150, width: 780, height: 900 }));
      else hiddenShots.push(await page.shot(`09b_${lang}_reached_with_L.png`, { x: 40, y: 150, width: 780, height: 900 }));
      const fonts = await page.renderedFonts("#instruction");
      seen.push({ lang, offered: offered.includes(lang), ok: !!script[lang] && script[lang].test(info.text) && info.check && fontOk(lang, fonts), fonts, ...info });
      await page.key("l");
      await sleep(300);
    }
    const shown = seen.filter((x) => x.offered);
    const ok = offered.length > 0 && shown.length === offered.length && shown.every((x) => x.ok);
    timings.lang = seen;
    record("9", "Every offered language shows, with its local font", ok,
      `picker offers ${offered.join(", ")}. ` + shown.map((x) => `${x.lang}: "${x.text.slice(0, 36)}" (${x.note || "no note"}), drawn with ${x.fonts.join(" + ") || "?"}, fonts.check=${x.check}`).join("; ")
      + `. Thai faces ${seen[0].thai.join(" ")}`, shots);
    const extra = seen.filter((x) => !x.offered).map((x) => x.lang);
    record("9b", "L cycles only through the offered languages", extra.length === 0,
      extra.length ? `BUG: L puts ${extra.map((x) => ({ my: "Burmese", th: "Thai", en: "English" }[x] || x)).join(", ")} on screen although its button is hidden. Repro: screen 3, press L once: the instruction turns Burmese ("${seen.find((x) => !x.offered).text.slice(0, 30)}"). Cause: the L key posts /api/language {cycle:true} and the server cycles LANGS th > my > en` : `L cycles ${seen.map((x) => x.lang).join(" > ")}, all offered`, hiddenShots);
  });

  await check("X1", "P reads a Thai step aloud", async () => {
    const lang = (await api(P, "/api/state")).state.language;
    if (lang !== "th") await api(P, "/api/language", "POST", { language: "th" });
    await page.waitFor(`document.querySelector('#lang-picker button.on')?.dataset.lang === 'th'`, 4000, "thai");
    const v0 = await voiceState(page);
    await page.key("p");
    await page.waitFor(`(() => { const v = document.getElementById('voice'); return v.src !== ${JSON.stringify(v0.src)} && v.currentTime > 0.3; })()`, 8000, "voice playing");
    const v1 = await voiceState(page);
    await sleep(500);
    const v2 = await voiceState(page);
    const shot = await page.shot("x1_voice_playing.png", { x: 40, y: 700, width: 780, height: 350 });
    record("X1", "P reads a Thai step aloud", v2.t > v1.t || v2.ended, `audio currentTime ${v1.t.toFixed(2)} s then ${v2.t.toFixed(2)} s (ended=${v2.ended}); note "${v2.note}"`, [shot]);
  });

  await check("X2", "A reads each new step aloud", async () => {
    await page.key("a");
    await page.waitFor(`document.getElementById('btn-auto-voice').getAttribute('aria-pressed') === 'true'`, 3000, "auto on");
    await sleep(1500);
    const before = await voiceState(page);
    await page.key("n");
    await page.waitFor(`(() => { const v = document.getElementById('voice'); return v.src !== ${JSON.stringify(before.src)} && v.currentTime > 0.2; })()`, 8000, "auto voice on next step");
    const after = await voiceState(page);
    await page.key("a");
    await page.waitFor(`document.getElementById('btn-auto-voice').getAttribute('aria-pressed') === 'false'`, 3000, "auto off");
    record("X2", "A reads each new step aloud", true, `after N the audio switched to a new clip and played to ${after.t.toFixed(2)} s; auto voice turned off again`);
  });

  await check("12", "Reset under 3 seconds", async () => {
    await tickN(page, P, 2);
    await page.eval(`window.__resetP = new Promise((resolve) => {
      let t0 = null; const started = performance.now();
      const onKey = (e) => { if (e.shiftKey && (e.key || '').toLowerCase() === 'r' && t0 === null) t0 = performance.now(); };
      document.addEventListener('keydown', onKey, true);
      const tick = () => {
        if (t0 !== null) {
          const screen = Number(document.querySelector('#rail button.on')?.dataset.screen || 0);
          const done = document.querySelectorAll('#checklist .chip-step.done').length;
          if (screen === 1 && done === 0 && !document.getElementById('robot-panel').classList.contains('open')) {
            document.removeEventListener('keydown', onKey, true);
            return resolve({ ms: +(performance.now() - t0).toFixed(1) });
          }
        }
        if (performance.now() - started > 10000) return resolve({ ms: null });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }); true`);
    await page.key("r", { shift: true });
    const r = await page.eval(`window.__resetP`);
    const st = await api(P, "/api/state");
    const shot = await page.shot("12_after_reset.png");
    timings.reset_ms = r.ms;
    record("12", "Reset under 3 seconds", r.ms !== null && r.ms < 3000 && st.state.ticks.length === 0 && st.state.screen === 1,
      `Shift+R to screen 1 with 0 ticks: ${r.ms} ms; server ticks=${st.state.ticks.length}, screen=${st.state.screen}, language=${st.state.language}`, [shot]);
  });

  await check("11b", "A rehearsal pass adds 0 to the learner count", async () => {
    const before = await api(P, "/api/state");
    const lj = join(preview.data, "learners.json");
    const nBefore = existsSync(lj) ? JSON.parse(readFileSync(lj, "utf8")).length : 0;
    await resetTo3(page, P);
    await tickN(page, P, total);
    await sleep(500);
    const after = await api(P, "/api/state");
    const all = JSON.parse(readFileSync(lj, "utf8"));
    const last = all[all.length - 1];
    record("11b", "A rehearsal pass adds 0 to the learner count",
      after.taught_count === before.taught_count && last.mode === "rehearsal",
      `taught_count ${before.taught_count} -> ${after.taught_count}; learners.json got a "${last.learner}" record marked mode=${last.mode} (${nBefore} -> ${all.length} records), which the count ignores`);
  });

  await check("13", "Full flow three times in a row", async () => {
    const runs = [];
    for (let run = 1; run <= 3; run++) {
      const e0 = page.errorCount();
      const steps = [];
      await page.key("r", { shift: true });
      await page.waitFor(`${DOM.screen} === 1 && ${DOM.ticksDone} === 0`, 5000, "reset");
      steps.push("reset");
      await page.key("2"); await waitScreen(page, 2); steps.push("screen 2");
      await page.key("3"); await waitScreen(page, 3);
      if (await page.eval(DOM.open)) throw new Error(`run ${run}: open before any tick`);
      steps.push("screen 3 locked");
      await tickN(page, P, total);
      await page.waitFor(DOM.open, 5000, "open");
      await sleep(1200);
      const px = await twinPixels(page);
      if (px.lit < 200) throw new Error(`run ${run}: twin not drawn (${px.lit})`);
      steps.push(`unlocked, twin ${px.lit} lit`);
      await page.key("g"); await sleep(500); await page.key("g"); await sleep(300); steps.push("views swapped and back");
      const v0 = await voiceState(page);
      await page.key("p");
      await page.waitFor(`(() => { const v = document.getElementById('voice'); return v.src !== ${JSON.stringify(v0.src)} && v.currentTime > 0.2; })()`, 8000, "voice");
      steps.push("voice played");
      await page.key("c");
      await page.waitFor(`!(${DOM.open}) && (${DOM.lockText}) === 'The worker said no.'`, 3000, "said no");
      steps.push("said no, dark");
      await page.key("c");
      await page.waitFor(DOM.open, 5000, "back on");
      steps.push("back on, open");
      await page.key("5"); await waitScreen(page, 4); // key 5 = Worker (server screen 4)
      const w = await page.eval(`document.getElementById('w-count').textContent`);
      steps.push(`screen 4 count ${w}`);
      await page.key("6"); await waitScreen(page, 5); // key 6 = Thanks (server screen 5)
      await sleep(400);
      const s5 = await page.eval(`document.getElementById('s5-line').textContent`);
      steps.push(`screen 5 "${s5}"`);
      if (run === 3) await page.shot("13_run3_end.png");
      runs.push({ run, errors: page.errorCount() - e0, steps });
    }
    const ok = runs.every((r) => r.errors === 0);
    record("13", "Full flow three times in a row", ok,
      runs.map((r) => `run ${r.run}: ${r.steps.length} checkpoints, ${r.errors} errors`).join("; ") + `. Checkpoints: ${runs[0].steps.join(" > ")}`, ["proof/shots/13_run3_end.png"]);
  });

  await check("X4", "E opens the learner test page, Esc comes back", async () => {
    await resetTo3(page, P);
    const nTests = (await api(P, "/api/tests")).tests.length;
    const e0 = page.errorCount();
    await page.key("e");
    await page.waitFor(`location.pathname === '/tests' && document.readyState === 'complete' && document.body.classList.contains('present')`, 10000, "learner test page");
    await sleep(1500);
    const title = await page.eval(`document.title`);
    timings.testsPageText = await page.eval(`document.body.innerText`);
    const shot = await page.shot("x4_learner_test_page.png");
    await page.key("esc");
    await page.waitFor(`location.pathname === '/lesson' && ${READY}`, 10000, "back to the demo");
    await sleep(1000);
    const screen = await page.eval(DOM.screen);
    const nTests2 = (await api(P, "/api/tests")).tests.length;
    record("X4", "E opens the learner test page, Esc comes back",
      screen === 3 && nTests2 === nTests && page.errorCount() === e0,
      `E opened "${title}" in present mode; Esc went back to the demo on screen ${screen}; learner test records ${nTests} -> ${nTests2}; ${page.errorCount() - e0} errors`, [shot]);
  });

  await check("X5", "No India on any screen", async () => {
    await resetTo3(page, P);
    const found = [];
    const shots = [];
    const scan = (t) => ({ india: /\bIndia(n)?\b/i.test(t) || /อินเดีย/.test(t) });
    for (const [key, n] of [["1", 1], ["2", 2], ["3", 3], ["5", 4], ["6", 5]]) {
      await page.key(key);
      await waitScreen(page, n);
      await sleep(800);
      const hit = scan(await page.eval(`document.body.innerText`));
      if (hit.india) {
        found.push(`screen ${n} (key ${key}): the word India`);
        shots.push(await page.shot(`x5_screen${n}_india.png`));
      }
    }
    if (timings.testsPageText && scan(timings.testsPageText).india) found.push("learner test page: the word India");
    record("X5", "No India on any screen", found.length === 0,
      found.length ? found.join("; ") : "visible text of screens 1 to 5 (keys 1, 2, 3, 5, 6) and the learner test page: no \"India\" (English or Thai)", shots);
  });

  // ---- X6 records into a throwaway media folder, never the real media/voice
  await check("X6", "A native speaker records a step on screen 2", async () => {
    const media = mkdtempSync(join(tmpdir(), "muekru-e2e-media-"));
    cleanups.push(() => rmSync(media, { recursive: true, force: true }));
    for (const f of ["clip.mp4", "poster.jpg", "source"]) {
      if (existsSync(join(ROOT, "media", f))) symlinkSync(join(ROOT, "media", f), join(media, f));
    }
    const port = 8795;
    await startServer(port, PREVIEW_SRC, { rehearsal: true, media, env: { MUEKRU_TTS: "off" } });
    const rp = await openPage(cdp, port, "recorder");
    const sel = (x) => `document.querySelector('.rv[data-id="1"] .rv-voice[data-lang="km"]${x}')`;
    const steps = [];
    await rp.key("2");
    await waitScreen(rp, 2);
    await rp.eval(`document.querySelector('.rv[data-id="1"] .rv-edit').click()`);
    await rp.waitFor(`${sel(" .rv-rec")} && ${sel(" .rv-rec")}.offsetParent !== null`, 5000, "Record button visible");
    const before = (await fetch(`http://127.0.0.1:${port}/api/voice?lang=km&step=1`)).status;
    steps.push(`before: /api/voice km step 1 -> ${before}`);
    await rp.eval(`${sel(" .rv-rec")}.click()`);
    await rp.waitFor(`${sel(".busy")}`, 5000, "recording starts");
    await sleep(1500);
    steps.push(`recording: button says "${(await rp.eval(`${sel(" .rv-rec")}.textContent`)).trim()}"`);
    await rp.eval(`${sel(" .rv-rec")}.click()`);
    await rp.waitFor(`${sel(".has")}`, 10000, "take saved");
    const st = await api(port, "/api/state");
    const km = st.languages.find((x) => x.code === "km");
    const r = await fetch(`http://127.0.0.1:${port}/api/voice?lang=km&step=1`);
    const bytes = (await r.arrayBuffer()).byteLength;
    const kind = r.headers.get("x-voice-kind");
    const file = join(media, "voice", "km_1.m4a");
    const secs = existsSync(file) ? Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]).stdout.toString()) : 0;
    steps.push(`after stop: ${r.status} ${kind}, ${bytes} bytes, ${secs.toFixed(1)} s, state km recorded_steps [${km.recorded_steps}]`);
    const rect = await rp.eval(`(() => { const b = document.querySelector('.rv[data-id="1"]').getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
    const shot = await rp.shot("x6_recorded_row.png", rect);
    await rp.eval(`${sel(" .rv-del")}.click()`);
    await rp.waitFor(`!${sel(".has")}`, 5000, "take removed");
    const after = (await fetch(`http://127.0.0.1:${port}/api/voice?lang=km&step=1`)).status;
    const kept = existsSync(join(media, "voice", "old")) ? readdirSync(join(media, "voice", "old")).filter((f) => f.startsWith("km_1-")).length : 0;
    steps.push(`after Remove: ${after}, ${kept} take kept in voice/old`);
    const realVoice = existsSync(join(ROOT, "media", "voice")) ? readdirSync(join(ROOT, "media", "voice")).filter((f) => f.startsWith("km_")) : [];
    const ok = before === 404 && r.status === 200 && kind === "recorded" && secs > 0.8 && km.recorded_steps.includes(1)
      && after === 404 && kept === 1 && realVoice.length === 0 && rp.errorCount() === 0;
    record("X6", "A native speaker records a step on screen 2", ok,
      steps.join("; ") + `; page errors ${rp.errorCount()}; real media/voice untouched: ${realVoice.length === 0}. Chrome's fake microphone gives a beep`, [shot]);
  });

  // ---- real data copy (consent not confirmed), live mode
  const R = REAL_PORT;
  const realPage = await openPage(cdp, R, "real");
  await sleep(2000);
  const realLoadErrors = { exceptions: [...realPage.exceptions], console: [...realPage.consoleErrors], network: [...realPage.networkErrors] };

  await check("4b", "Real consent record: stays locked, says consent not confirmed", async () => {
    const before = await api(R, "/api/state");
    timings.live_before = before.taught_count;
    const lj = join(real.data, "learners.json");
    timings.live_records_before = existsSync(lj) ? JSON.parse(readFileSync(lj, "utf8")).length : 0;
    await resetTo3(realPage, R);
    await sleep(400);
    const s0 = await panelState(realPage);
    const ex0 = await exportFromPage(realPage);
    const shot0 = await realPage.shot("02b_real_locked_at_start.png");
    await tickN(realPage, R, total);
    await sleep(600);
    await realPage.key("c");
    await realPage.waitFor(`(${DOM.toast}).length > 0`, 3000, "toast");
    const toastText = await realPage.eval(DOM.toast);
    const s1 = await panelState(realPage);
    const ex1 = await exportFromPage(realPage);
    const shot1 = await realPage.shot("04b_real_all_ticked_still_locked.png");
    record("4b", "Real consent record: stays locked, says consent not confirmed",
      !s0.open && !s1.open && s1.lockText === "Consent not confirmed." && ex0.status === 403 && ex1.status === 403 && /Consent not confirmed/.test(toastText),
      `at start: lock text "${s0.lockText}", export ${ex0.status}; after all ${total} ticks: open=${s1.open}, lock text "${s1.lockText}", export ${ex1.status}; pressing C shows "${toastText}" (server refuses with 409)`, [shot0, shot1]);
  });

  await check("11", "A real pass adds exactly 1 to the learner count", async () => {
    const after = await api(R, "/api/state");
    const lj = join(real.data, "learners.json");
    const all = JSON.parse(readFileSync(lj, "utf8"));
    const last = all[all.length - 1];
    // untick and tick again in the same run: must not count twice
    await realPage.key("u");
    await realPage.waitFor(`${DOM.ticksDone} === ${total - 1}`, 4000, "untick");
    await realPage.key("t");
    await realPage.waitFor(`${DOM.ticksDone} === ${total}`, 4000, "tick again");
    await sleep(400);
    const again = await api(R, "/api/state");
    const all2 = JSON.parse(readFileSync(lj, "utf8"));
    const shot = await realPage.shot("11_real_pass_counted.png");
    record("11", "A real pass adds exactly 1 to the learner count",
      after.taught_count === timings.live_before + 1 && all.length === timings.live_records_before + 1 && last.mode === "live"
        && again.taught_count === after.taught_count && all2.length === all.length,
      `live server: taught_count ${timings.live_before} -> ${after.taught_count}, learners.json ${timings.live_records_before} -> ${all.length} records (new: "${last.learner}", mode=${last.mode}, ${last.steps_ticked}/${last.steps_total} steps); untick and tick again in the same run: count stays ${again.taught_count}, records stay ${all2.length}`, [shot]);
  });

  // ---- test 1 needs everything above: requests and errors from both pages
  await check("1", "Opens with no errors, every request stays on 127.0.0.1", async () => {
    const reqs = [...page.requests, ...realPage.requests];
    const outside = reqs.filter((u) => !/^(http:\/\/127\.0\.0\.1:|data:|blob:|about:)/.test(u));
    const deliberate = /\/api\/(export|consent|hands|hands3d|robot)\b/;
    const isFavicon = (t) => /\/favicon\.ico\b/.test(t);
    const allNet = [...page.networkErrors, ...realPage.networkErrors];
    const unexpectedNet = allNet.filter((t) => !deliberate.test(t) && !isFavicon(t));
    timings.favicon = allNet.filter(isFavicon).length;
    const allEx = [...page.exceptions, ...realPage.exceptions];
    const allCon = [...page.consoleErrors, ...realPage.consoleErrors];
    const ok = outside.length === 0 && allEx.length === 0 && allCon.length === 0 && unexpectedNet.length === 0;
    timings.requests = reqs.length;
    record("1", "Opens with no errors, every request stays on 127.0.0.1", ok,
      `on open: ${loadErrors.exceptions.length + realLoadErrors.exceptions.length} exceptions, ${loadErrors.console.length + realLoadErrors.console.length} console errors, ${loadErrors.network.filter((t) => !isFavicon(t)).length + realLoadErrors.network.filter((t) => !isFavicon(t)).length} failed loads (favicon aside, see 1b); whole run: ${reqs.length} requests, ${outside.length} outside 127.0.0.1${outside.length ? " (" + [...new Set(outside)].slice(0, 5).join(", ") + ")" : ""}, ${allEx.length} exceptions, ${allCon.length} console errors, ${unexpectedNet.length} unexpected failed loads${unexpectedNet.length ? " (" + unexpectedNet.slice(0, 3).join(" | ") + ")" : ""}. Deliberate refusals seen: ${[...page.networkErrors, ...realPage.networkErrors].filter((t) => deliberate.test(t)).length} (403 export and robot data while locked, 409 consent). Chrome ran behind a dead proxy, so the app never reached the internet`, [loadShot]);
  });

  record("1b", "No 404 for /favicon.ico", timings.favicon === 0,
    timings.favicon ? `Minor: Chrome asks each page for /favicon.ico and the server answers 404 (${timings.favicon} times this run). It shows as a red line only if DevTools is open, never on the stage screen. Repro: open http://127.0.0.1:8790/ with DevTools, Console tab. Fix: \`<link rel="icon" href="data:,">\` in index.html and tests.html, or answer /favicon.ico with 204` : "no favicon requests failed");

  await check("14", "No API key, client name or personal data in the folder", async () => {
    const scan = privacyScan();
    const unit = spawnSync(PY, ["-m", "unittest", "tests/test_app.py"], { cwd: ROOT, encoding: "utf8" });
    const ran = (unit.stderr.match(/Ran (\d+) tests?/) || [])[1];
    const unitOk = unit.status === 0 && /\nOK/.test(unit.stderr);
    timings.scan = scan;
    record("14", "No API key, client name or personal data in the folder", scan.hits.length === 0 && unitOk,
      `${scan.files} text files scanned (.venv and binaries skipped), ${scan.terms} private terms checked from the environment, ${scan.hits.length} hits${scan.hits.length ? ": " + scan.hits.map((h) => `${h.file} (${h.what} ${h.sample})`).join("; ") : ""}; unit tests: ${ran || "?"} run, ${unitOk ? "OK" : "FAILED"}`);
  });

  record("10", "Hand skeleton lines up at 5 random times", null, "Not run by this script: it is checked by eye in the main session.");
}

const APP_FILES = ["app/server.py", "app/static/app.js", "app/static/index.html", "app/static/style.css",
  "app/static/tests.js", "app/static/tests.html", "app/static/tests.css", "data/labels.json"];
const fileTimes = () => Object.fromEntries(APP_FILES.filter((f) => existsSync(join(ROOT, f))).map((f) => [f, statSync(join(ROOT, f)).mtimeMs]));
const testedTimes = fileTimes();
const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 8);

function videoInfo(rel) {
  const f = join(ROOT, rel);
  if (!existsSync(f)) return null;
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "format=duration:stream=width,height,r_frame_rate", "-of", "json", f], { encoding: "utf8" });
  const j = JSON.parse(r.stdout || "{}");
  const st = (j.streams || [])[0] || {};
  const dur = Number((j.format || {}).duration || 0);
  return { dur, w: st.width, h: st.height, fps: (st.r_frame_rate || "").replace("/1", ""), mtime: statSync(f).mtimeMs, mb: (statSync(f).size / 1e6).toFixed(1) };
}

function writeReport(started, error) {
  const order = ["1", "1b", "2", "L1", "3", "4", "4b", "5", "6", "7", "L2", "L3", "L4", "8", "9", "9b", "10", "11", "11b", "12", "13", "14", "X1", "X2", "X3", "X4", "X5", "X6"];
  const rows = [...results].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const passed = rows.filter((r) => r.pass === true).length;
  const skipped = rows.filter((r) => r.pass === null).length;
  const esc = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
  const now = fileTimes();
  const changed = Object.keys(now).filter((f) => now[f] !== testedTimes[f]);
  const newestApp = Math.max(...Object.values(now));
  const vid = videoInfo("proof/backup_PREVIEW_fake_consent.mp4");
  const bugs = rows.filter((r) => r.pass === false);
  const lines = [
    "# MueKru acceptance tests",
    "",
    `Run ${new Date(started).toString().slice(0, 24)} on this Mac, ${Math.round((Date.now() - started) / 1000)} s. ${passed} of ${rows.length - skipped} checks passed${skipped ? `, ${skipped} skipped` : ""}.${error ? ` The run stopped early: ${esc(error)}` : ""}`,
    "",
    "How it ran: headless Chrome behind a dead proxy, so nothing could load from the internet, and the server code makes no",
    "outbound calls. Two throwaway servers: port 8792 used a copy of data/ (the real consent record, not confirmed, live mode)",
    "and port 8793 used a copy of the preview data (fake consent made for testing, rehearsal mode). The demo servers on 8790",
    "and 8791 were not touched. Keys were pressed the way a presenter presses them. Languages: Thai and English are on screen;",
    "Burmese is hidden by design (its text stays in labels.json), so check 9 covers the languages the picker offers.",
    "One run on the stage laptop with WiFi really off is still worth doing.",
    "",
    "Files tested: " + Object.entries(testedTimes).map(([f, t]) => `${f.replace("app/static/", "")} ${hhmm(t)}`).join(", ") + ".",
    changed.length ? `**Changed during this run, so rerun:** ${changed.join(", ")}.` : "No app file changed during the run.",
    "",
    "| # | Check | Result | Evidence | Screenshot |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${esc(r.name)} | ${r.pass === null ? "SKIP" : r.pass ? "PASS" : "**FAIL**"} | ${esc(r.evidence)} | ${r.shots.map((s) => s.replace(/^proof\//, "")).join("<br>")} |`),
    "",
    "## Bugs found (reported, not fixed)",
    "",
    ...(bugs.length ? bugs.map((r) => `- **${r.id}. ${r.name}.** ${r.evidence}`) : ["None."]),
    "",
    "## Measured",
    "",
    `- Key C to the robot side fully dark: ${timings.dark_ms ?? "n/a"} ms.`,
    `- Shift+R reset to screen 1 with no ticks: ${timings.reset_ms ?? "n/a"} ms.`,
    `- Requests made by the pages: ${timings.requests ?? "n/a"}, all to 127.0.0.1 unless check 1 says otherwise.`,
    "",
    "## Rerun",
    "",
    "```",
    "node tests/e2e.mjs",
    "```",
    "",
    "Ports 8792 and 8793 must be free. To also check private words (client names, people), pass them in the",
    "environment so they are never written to disk: `MUEKRU_PRIVATE_TERMS=\"word1,word2\" node tests/e2e.mjs`.",
    "",
    "## Backup video",
    "",
    vid ? `\`proof/backup_PREVIEW_fake_consent.mp4\`: ${Math.floor(vid.dur / 60)}:${String(Math.round(vid.dur % 60)).padStart(2, "0")}, ${vid.w}x${vid.h}, ${vid.fps} fps, ${vid.mb} MB, silent, made ${hhmm(vid.mtime)}.`
      + (vid.mtime < newestApp ? " **The app changed after this video was made, so re-record it.**" : "")
      : "`proof/backup_PREVIEW_fake_consent.mp4` has not been recorded yet.",
    "",
    "**It shows fake consent and the placeholder steps, and says so on every frame. Do not show it on stage.**",
    "Re-record it once the real steps are reviewed and the worker's signed consent is entered. Use a rehearsal",
    "server so the run does not count as a learner (stop the live app on 8790 first):",
    "",
    "```",
    "./run.sh --rehearsal --no-open        # terminal 1, real data",
    "node scripts/record_demo.mjs --port 8790 --out proof/backup_demo.mp4",
    "```",
    "",
    "The recorder refuses a live-mode server unless you add `--allow-live`, and it never approves steps unless you add",
    "`--approve` (practice only). It runs about 1.5 minutes; `--pace 1.4` makes it about 2 minutes. It covers: screen 1,",
    "the review screen, the Thai lesson ticked step by step, the robot side opening, \"The worker said no\", permission back",
    "on, the swapped view, the worker page, the learner test results (key E) and the thank you screen.",
    "",
    "How the preview video was made (rehearsal server on 8793 with a copy of /tmp/muekru_preview/data):",
    "",
    "```",
    "node scripts/record_demo.mjs --port 8793 --out proof/backup_PREVIEW_fake_consent.mp4 --approve \\",
    "  --watermark \"PREVIEW: fake consent and placeholder steps. Not for the stage.\"",
    "```",
    "",
  ];
  writeFileSync(join(PROOF, "acceptance.md"), lines.join("\n"));
}

const started = Date.now();
let failure = null;
const stop = () => { for (const f of cleanups.reverse()) { try { f(); } catch { /* best effort */ } } };
process.on("SIGINT", () => { stop(); process.exit(130); });
try {
  await main();
} catch (e) {
  failure = e.message.split("\n")[0];
  console.error(`Stopped: ${e.message}`);
} finally {
  mkdirSync(PROOF, { recursive: true });
  writeReport(started, failure);
  stop();
  await sleep(300);
  const failed = results.filter((r) => r.pass === false).length;
  const skippedN = results.filter((r) => r.pass === null).length;
  console.log(`\n${results.length - failed - skippedN} passed, ${failed} failed, ${skippedN} skipped. Report: proof/acceptance.md`);
  process.exit(failure || failed ? 1 : 0);
}
