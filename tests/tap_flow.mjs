// Teacher's tap test (app/tap.py, app/static/tap.js), with no real key and no real person.
//
//   node tests/tap_flow.mjs            the checks, then 10 full stage runs
//   node tests/tap_flow.mjs --runs 3   fewer runs
//
// Starts its own MueKru servers on 8807 (--simulated --stage, on a throwaway copy of the
// preview data): first WITHOUT --tap, to prove nothing changes, then with it. Chrome is
// headless with its fake camera, behind a dead proxy. The model's answers are faked
// (MUEKRU_TAP_FAKE), except in the "no internet" runs, where the real code path runs
// against a dead address. The wristband is a stand-in (tests/fake_band.py).
// Writes proof/tap_flow.md, then stops everything it started.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const PORT = Number(process.env.MUEKRU_TAP_TEST_PORT || 8807);
const PREVIEW = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";
const PREVIEW_MEDIA = process.env.MUEKRU_PREVIEW_MEDIA || "/tmp/muekru_preview/media";
const FAKE_KEY = "sk-fake-tap-test-key-9999";
const RUNS = Number((process.argv.find((a, i) => process.argv[i - 1] === "--runs")) || 10);
const BASE = `http://127.0.0.1:${PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
const results = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${name}\n      ${detail}`);
}

// ---------------------------------------------------------------- CDP (as in tests/e2e.mjs)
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

class Page {
  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.requests = [];
    this.exceptions = [];
    this.consoleErrors = [];
    cdp.handlers.add((msg) => {
      if (msg.sessionId !== sessionId) return;
      const p = msg.params || {};
      if (msg.method === "Network.requestWillBeSent") this.requests.push(p.request.url);
      else if (msg.method === "Runtime.exceptionThrown") {
        const d = p.exceptionDetails || {};
        this.exceptions.push((d.exception && d.exception.description) || d.text || "exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "assert")) {
        this.consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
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
  async key(key, code, vk) {
    const down = { type: "keyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: key, unmodifiedText: key };
    if (key.length !== 1) { down.type = "rawKeyDown"; delete down.text; delete down.unmodifiedText; }
    await this.send("Input.dispatchKeyEvent", down);
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }
  async shot(name) {
    const r = await this.send("Page.captureScreenshot", { format: "png" });
    mkdirSync(join(ROOT, "proof/shots"), { recursive: true });
    writeFileSync(join(ROOT, "proof/shots", name), Buffer.from(r.data, "base64"));
  }
  async waitFor(expression, timeout = 5000, label = expression) {
    const t0 = Date.now();
    for (;;) {
      let v;
      try { v = await this.eval(expression); } catch { v = undefined; }
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for: ${label}`);
      await sleep(40);
    }
  }
}

// ---------------------------------------------------------------- processes
function jpegFile(file) {
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xc8c8c8:s=96x96", "-frames:v", "1", file]);
}

async function startServer({ tap, env = {} }) {
  let busy = false;
  try { await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(500) }); busy = true; } catch { /* free */ }
  if (busy) throw new Error(`port ${PORT} is busy; set MUEKRU_TAP_TEST_PORT to a free port`);
  const data = mkdtempSync(join(tmpdir(), "muekru-tap-data-"));
  cpSync(PREVIEW, data, { recursive: true });
  if (tap) {
    mkdirSync(join(data, "tap"), { recursive: true });
    writeFileSync(join(data, "tap", "tap_config.json"), JSON.stringify({ camera_label: "", crop: { x: 0.3, y: 0.2, w: 0.4, h: 0.6 } }));
    const st = JSON.parse(readFileSync(join(data, "labels.json"), "utf8"));
    for (const s of st.steps) {
      const d = join(data, "tap", "tap_refs", `step${s.id}`);
      mkdirSync(d, { recursive: true });
      for (const n of ["right_1", "right_2", "wrong_1", "wrong_2"]) jpegFile(join(d, `${n}.jpg`));
    }
  }
  const log = [];
  const args = [join(ROOT, "app/server.py"), "--port", String(PORT), "--simulated", "--stage"];
  if (tap) args.push("--tap");
  const proc = spawn(PY, args, {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: PREVIEW_MEDIA, MUEKRU_TTS: "off",
      MUEKRU_BAND_PORT: "/dev/null-no-band", ...env },
  });
  proc.stdout.on("data", (b) => log.push(b.toString()));
  proc.stderr.on("data", (b) => log.push(b.toString()));
  const stop = async () => {
    try { proc.kill("SIGTERM"); } catch { /* gone */ }
    for (let i = 0; i < 50 && proc.exitCode === null && proc.signalCode === null; i++) await sleep(100);
    rmSync(data, { recursive: true, force: true });
  };
  cleanups.push(stop);
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return { data, log, stop }; } catch { /* not up yet */ }
    if (proc.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`server on ${PORT} did not start:\n${log.join("")}`);
}

async function startBand() {
  const proc = spawn(PY, [join(ROOT, "tests/fake_band.py")], { stdio: ["pipe", "pipe", "ignore"] });
  const got = [];
  let port = "";
  proc.stdout.on("data", (b) => {
    for (const line of b.toString().split("\n").map((x) => x.trim()).filter(Boolean)) {
      if (!port) port = line; else got.push(line);
    }
  });
  const unplug = () => { try { proc.kill("SIGKILL"); } catch { /* gone */ } };
  cleanups.push(unplug);
  for (let i = 0; i < 50 && !port; i++) await sleep(50);
  if (!port) throw new Error("the stand-in band did not start");
  return { port, got, unplug };
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), "muekru-tap-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--window-size=1600,900", "--proxy-server=127.0.0.1:9",
    "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    // on stage both windows are visible; headless would slow the hidden one's timers to 1 per second
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "about:blank",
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

async function newPage(cdp, url) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  for (const d of ["Page", "Runtime", "Network", "Log"]) await page.send(`${d}.enable`);
  await page.send("Page.navigate", { url });
  await page.waitFor(`document.readyState === 'complete'`, 15000, `load ${url}`);
  return page;
}

const api = async (path, method = "GET", body) => {
  const r = await fetch(`${BASE}${path}`, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await r.json(); } catch { /* not json */ }
  return { status: r.status, json };
};

function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const f = join(dir, name);
    const st = statSync(f);
    if (st.isDirectory()) out.push(...filesUnder(f));
    else out.push(f);
  }
  return out;
}

async function check(id, name, fn) {
  try {
    const [ok, detail] = await fn();
    record(id, name, !!ok, detail);
  } catch (e) { record(id, name, false, e.message); }
}

const SPACE = [" ", "Space", 32];
const onScreen3 = `(() => { const s = document.querySelector('section.screen.active'); return !!s && s.dataset.screen === '3'; })()`;

async function toScreen3(page) {
  await api("/api/reset", "POST", {});
  let s = null;
  for (let i = 0; i < 20 && !s; i++) { s = (await api("/api/state")).json; if (!s) await sleep(150); }
  if (s.content_open === false) await api("/api/consent", "POST", { kind: "lesson", value: true });
  await page.send("Page.reload");
  await page.waitFor(`document.readyState === 'complete' && !!document.querySelector('section.screen')`, 15000, "app loaded");
  await page.key("3", "Digit3", 51);
  await page.waitFor(onScreen3, 6000, "screen 3");
  await sleep(400);
}

// One full stage run: every lesson step gets a part check (when the tap is on), then the
// trainer presses T. Returns what the app ended with.
async function stageRun(page, { tap, midway }) {
  const t0 = Date.now();
  await toScreen3(page);
  const ids = ((await api("/api/state")).json.state.lesson_ids) || null;
  const st0 = (await api("/api/state")).json;
  const total = st0.steps_total || (ids ? ids.length : 3);
  const seen = [];
  for (let i = 0; i < total; i++) {
    const before = (await api("/api/state")).json.state.ticks.length;
    if (tap) {
      await page.key(...SPACE);
      if (i === 0) {
        await page.waitFor(`!!document.querySelector('.tap-notice')`, 4000, "the camera notice");
        seen.push("notice");
        await page.key("y", "KeyY", 89);
        try {
          await page.waitFor(`window.MueKruTap && MueKruTap.active()`, 8000, "camera open after she agrees");
        } catch (e) {
          const why = await page.eval(`JSON.stringify({ note: (document.querySelector('.tap-note') || {}).innerText || '', notice: !!document.querySelector('.tap-notice'), coach: !!(window.MueKruCoachUI && MueKruCoachUI.isLive && MueKruCoachUI.isLive()) })`);
          const st = (await api("/api/tap/status")).json;
          throw new Error(`${e.message}; page ${why}; agreed ${st.agreed}, lesson_open ${st.lesson_open}`);
        }
        await page.key(...SPACE);
      }
      await page.waitFor(`!!document.querySelector('.tap-full') || (!!document.querySelector('.tap-note') && !document.querySelector('.tap-pill b').textContent.includes('Checking'))`, 9000, `an answer for step ${i + 1}`);
      const ui = await page.eval(`(() => {
        const f = document.querySelector('.tap-full'), n = document.querySelector('.tap-note');
        return f ? { kind: 'compare', text: f.innerText, his: !!f.querySelector('video'), hers: !!f.querySelector('img') }
                 : { kind: 'note', text: n ? n.innerText : '' };
      })()`);
      seen.push(ui.kind === "compare" ? `not yet (${ui.his ? "His" : "no His"} + ${ui.hers ? "Yours" : "no Yours"})` : ui.text.split("\n")[0]);
      if (ui.kind === "compare") {
        if (!ui.hers || !/Yours/.test(ui.text) || !/Checked by camera/.test(ui.text)) throw new Error(`compare screen is incomplete: ${ui.text}`);
        await page.key("Escape", "Escape", 27);
      }
      const mid = (await api("/api/state")).json.state.ticks.length;
      if (mid !== before) throw new Error("the check changed the ticks");
      if (midway && i === 0) await midway();
    }
    await page.key("t", "KeyT", 84);
    await page.waitFor(`fetch('/api/state').then(r => r.json()).then(s => s.state.ticks.length === ${before + 1})`, 5000, `tick ${i + 1}`);
    await sleep(250);
  }
  const end = (await api("/api/state")).json;
  return { ticks: end.state.ticks.length, total, passed: !!end.run_pass, robot_open: !!end.robot_open,
    seconds: (Date.now() - t0) / 1000, seen };
}

// ---------------------------------------------------------------- the test
async function main() {
  const cdp = await launchChrome();

  // ---- A. with the switch OFF, nothing changes
  let srv = await startServer({ tap: false });
  let page = await newPage(cdp, `${BASE}/lesson`);
  let baseline = null;
  await check("T01", "Off by default: the state says off, every tap route answers off", async () => {
    const s = (await api("/api/state")).json;
    const st = await api("/api/tap/status");
    const c = await api("/api/tap/check", "POST", { jpeg: "x" });
    return [s.tap && s.tap.enabled === false && st.json.enabled === false && c.status === 409,
      `state.tap ${JSON.stringify(s.tap)}; status ${JSON.stringify(st.json)}; check ${c.status}`];
  });
  await check("T02", "Off: no tap label, no camera code loaded, Space still plays and pauses the lesson video", async () => {
    await toScreen3(page);
    const before = await page.eval(`document.getElementById('v3').paused`);
    await page.key(...SPACE);
    await sleep(400);
    const after = await page.eval(`document.getElementById('v3').paused`);
    const pill = await page.eval(`!!document.querySelector('.tap-pill')`);
    const loaded = page.requests.some((u) => u.includes("tapcam.js") || u.includes("tap.css"));
    const active = await page.eval(`window.MueKruTap.active()`);
    return [before !== after && !pill && !loaded && active === false,
      `video paused ${before} -> ${after}; label ${pill}; camera code loaded ${loaded}; camera active ${active}`];
  });
  await check("T03", "Off: a full stage run with T only (the baseline)", async () => {
    baseline = await stageRun(page, { tap: false });
    return [baseline.ticks === baseline.total && baseline.passed,
      `${baseline.ticks} of ${baseline.total} ticks, pass ${baseline.passed}, robot side open ${baseline.robot_open}, ${baseline.seconds.toFixed(1)} s`];
  });
  await check("T04", "Off: no page errors", async () => [page.exceptions.length === 0 && page.consoleErrors.length === 0,
    `exceptions ${page.exceptions.length}; console errors ${page.consoleErrors.length}${page.consoleErrors[0] ? ": " + page.consoleErrors[0] : ""}`]);
  await srv.stop();

  // ---- B. with the switch ON, faked answers, a stand-in band
  const band = await startBand();
  srv = await startServer({ tap: true, env: { MUEKRU_TAP_FAKE: "seq:not_yet,right,cant_tell", MUEKRU_TAP_FAKE_GUARD: "clear",
    MUEKRU_BAND_PORT: band.port, MUEKRU_TAP_KEY: FAKE_KEY } });
  page = await newPage(cdp, `${BASE}/lesson`);
  const table = await newPage(cdp, `${BASE}/static/table.html`);

  await check("T05", "On: the label shows on screen 3, and the band is found", async () => {
    await toScreen3(page);
    await page.waitFor(`!!document.querySelector('.tap-pill') && !document.querySelector('.tap-pill').hidden`, 5000, "label");
    for (let i = 0; i < 60; i++) { if ((await api("/api/tap/status")).json.band.connected) break; await sleep(100); }
    await sleep(1400);
    const text = await page.eval(`document.querySelector('.tap-pill').innerText`);
    return [/Camera check/.test(text) && !/Band off/.test(text), text.replace(/\n/g, " ")];
  });
  await check("T06", "Space first shows the camera notice; No means no camera and no photo", async () => {
    await page.key(...SPACE);
    await page.waitFor(`!!document.querySelector('.tap-notice')`, 4000, "notice");
    const text = await page.eval(`document.querySelector('.tap-notice').innerText`);
    await page.shot("tap_notice.png");
    await page.key("t", "KeyT", 84);  // swallowed while the notice is up
    await page.key("n", "KeyN", 78);
    await sleep(500);
    const s = (await api("/api/tap/status")).json;
    const st = (await api("/api/state")).json;
    const active = await page.eval(`MueKruTap.active()`);
    return [text.includes("The photo goes to the AI model, then is deleted here.") && !s.agreed && !active && st.state.ticks.length === 0 && !existsSync(join(srv.data, "tap", "tap_log.json")),
      `notice has the sentence ${text.includes("The photo goes to the AI model, then is deleted here.")}; agreed ${s.agreed}; camera ${active}; ticks ${st.state.ticks.length}`];
  });
  let first = null;
  await check("T07", "Agree, Space: his hands fade, the square is lit, 3 photos, under 1 second", async () => {
    await page.key(...SPACE);
    await page.waitFor(`!!document.querySelector('.tap-notice')`, 4000, "notice");
    await page.key("y", "KeyY", 89);
    await page.waitFor(`MueKruTap.active()`, 8000, "camera open");
    await table.eval(`(() => { window.__flash = []; new MutationObserver(() => __flash.push(document.body.classList.contains('tap-flash'))).observe(document.body, { attributes: true, attributeFilter: ['class'] }); return true; })()`);
    await page.key(...SPACE);
    await page.waitFor(`!!document.querySelector('.tap-full')`, 9000, "the compare screen");
    first = await page.eval(`MueKruTap.lastShot`);
    const flash = await table.eval(`__flash`);
    const back = await table.eval(`!document.body.classList.contains('tap-flash')`);
    return [first.lit && first.ms < 1000 && flash.includes(true) && back,
      `photo took ${first.ms} ms, square lit ${first.lit}, table flashed ${flash.includes(true)}, his hands back ${back}`];
  });
  await check("T08", "Not yet: His and Yours side by side, one sentence in her language, who decided, the band tapped", async () => {
    const ui = await page.eval(`(() => { const f = document.querySelector('.tap-full'); return { text: f.innerText, his: !!f.querySelector('video'), hers: !!f.querySelector('img'), fix: f.querySelector('.tap-fix').textContent, lang: f.querySelector('.tap-fix').lang, kids: f.children.length }; })()`);
    await sleep(600);
    await page.shot("tap_compare.png");
    const banned = /\bAI\b|%|score|confidence/.test(ui.text);
    return [ui.his && ui.hers && ui.fix.length > 3 && /Checked by camera/.test(ui.text) && !banned && band.got.includes("N"),
      `His ${ui.his}, Yours ${ui.hers}, sentence (${ui.lang}) "${ui.fix}", band got ${JSON.stringify(band.got.filter((x) => x !== "P180"))}`];
  });
  await check("T09", "The check never ticks: T still does", async () => {
    const before = (await api("/api/state")).json.state.ticks.length;
    await page.key("t", "KeyT", 84);
    await page.waitFor(`fetch('/api/state').then(r => r.json()).then(s => s.state.ticks.length === ${before + 1})`, 5000, "tick");
    const gone = await page.eval(`!document.querySelector('.tap-full')`);
    return [before === 0 && gone, `ticks before T ${before}, after T ${before + 1}; compare screen closed ${gone}`];
  });
  await check("T10", "Right: a small note, two soft taps, no tick. Can't tell: Trainer, please check, no tap", async () => {
    const n0 = band.got.length;
    await sleep(300);
    await page.key(...SPACE);
    await page.waitFor(`!!document.querySelector('.tap-note.right')`, 9000, "the right note");
    const right = await page.eval(`document.querySelector('.tap-note').innerText`);
    await page.shot("tap_right.png");
    const gotR = band.got.slice(n0).includes("R");
    const n1 = band.got.length;
    await page.key(...SPACE);
    await page.waitFor(`!!document.querySelector('.tap-note') && document.querySelector('.tap-note').innerText.includes('Trainer, please check')`, 9000, "please check");
    await sleep(300);
    const tapped = band.got.slice(n1).some((x) => x === "N" || x === "R");
    const ticks = (await api("/api/state")).json.state.ticks.length;
    return [/Looks right/.test(right) && /Checked by camera/.test(right) && gotR && !tapped && ticks === 1,
      `right note "${right.replace(/\n/g, " / ")}", band R ${gotR}; can't tell tapped ${tapped}; ticks still ${ticks}`];
  });
  await check("T11", "W is the trainer's tap: the screen says Trainer's tap, never AI. Q stops the band", async () => {
    const n0 = band.got.length;
    await page.key("w", "KeyW", 87);
    await page.waitFor(`!!document.querySelector('.tap-note') && document.querySelector('.tap-note').innerText.includes("Trainer's tap")`, 5000, "trainer's tap");
    const text = await page.eval(`document.querySelector('.tap-note').innerText`);
    await page.key("q", "KeyQ", 81);
    await sleep(500);
    const got = band.got.slice(n0);
    return [/Checked by trainer/.test(text) && !/\bAI\b|camera/.test(text) && got.includes("N") && got.includes("S"),
      `"${text.replace(/\n/g, " / ")}"; band got ${JSON.stringify(got)}`];
  });
  await check("T12", "Only the result is saved: no photo on disk, the log has time, step, result, who", async () => {
    const files = filesUnder(srv.data).filter((f) => /\.(jpe?g|png)$/i.test(f) && !f.includes("tap_refs") && statSync(f).mtimeMs > Date.now() - 120000);
    const rows = JSON.parse(readFileSync(join(srv.data, "tap", "tap_log.json"), "utf8"));
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))].sort().join(",");
    return [files.length === 0 && keys === "at,by,result,step" && rows.length === 4,
      `new pictures on disk ${files.length}; ${rows.length} log rows with fields ${keys}: ${rows.map((r) => `${r.result} by ${r.by}`).join(", ")}`];
  });
  await check("T13", "A new learner (reset): her agreement and photo are gone, the camera closes", async () => {
    await api("/api/reset", "POST", {});
    await page.waitFor(`!MueKruTap.active()`, 5000, "camera closed");
    const s = (await api("/api/tap/status")).json;
    return [!s.agreed && s.last === null, `agreed ${s.agreed}; last answer ${JSON.stringify(s.last)}; camera active false`];
  });
  await check("T13b", "The setup page loads and lists the lesson steps", async () => {
    const setup = await newPage(cdp, `${BASE}/static/tapsetup.html`);
    await setup.waitFor(`document.querySelectorAll('#steps tbody tr').length > 0`, 6000, "steps on the setup page");
    const rows = await setup.eval(`document.querySelectorAll('#steps tbody tr').length`);
    const band = await setup.eval(`document.getElementById('band-state').textContent`);
    await setup.shot("tap_setup.png");
    return [rows === 3 && setup.exceptions.length === 0, `${rows} steps listed; band "${band}"; exceptions ${setup.exceptions.length}`];
  });
  await check("T14", "The key is never written to disk or printed", async () => {
    const hits = filesUnder(srv.data).filter((f) => statSync(f).size < 5_000_000 && readFileSync(f).includes(FAKE_KEY));
    const inLog = srv.log.join("").includes(FAKE_KEY);
    const st = JSON.stringify((await api("/api/tap/status")).json) + JSON.stringify((await api("/api/state")).json);
    return [hits.length === 0 && !inLog && !st.includes(FAKE_KEY), `files with the key ${hits.length}; in the server log ${inLog}; in any answer ${st.includes(FAKE_KEY)}`];
  });

  // ---- C. full stage runs
  const plan = [];
  for (let i = 0; i < RUNS; i++) plan.push(i >= RUNS - 1 ? "unplug" : (i >= RUNS - 4 && i < RUNS - 1 ? "offline" : "online"));
  const runRows = [];
  let n = 0;
  const doRun = async (mode, midway) => {
    n++;
    const id = `R${String(n).padStart(2, "0")}`;
    const name = { online: "Stage run", offline: "Stage run with no internet", unplug: "Stage run, band unplugged mid way" }[mode];
    try {
      const errs0 = page.exceptions.length + page.consoleErrors.length;
      const r = await stageRun(page, { tap: true, midway });
      const errs = page.exceptions.length + page.consoleErrors.length - errs0;
      const same = r.ticks === baseline.ticks && r.passed === baseline.passed && r.robot_open === baseline.robot_open;
      const ok = same && errs === 0;
      runRows.push({ id, mode, ok, r });
      record(id, name, ok, `${r.ticks} of ${r.total} ticks, pass ${r.passed}, robot side open ${r.robot_open} (same as with the tap off: ${same}), page errors ${errs}, ${r.seconds.toFixed(1)} s. Saw: ${r.seen.join("; ")}`);
    } catch (e) {
      runRows.push({ id, mode, ok: false });
      record(id, name, false, e.message);
    }
  };
  for (const mode of plan.filter((m) => m === "online")) await doRun(mode);
  await srv.stop();

  // no internet: the real check code, pointed at a dead address
  srv = await startServer({ tap: true, env: { MUEKRU_BAND_PORT: band.port, MUEKRU_TAP_KEY: FAKE_KEY, MUEKRU_TAP_BASE: "http://127.0.0.1:9" } });
  await page.send("Page.reload");
  for (const mode of plan.filter((m) => m === "offline")) await doRun(mode);
  await srv.stop();

  srv = await startServer({ tap: true, env: { MUEKRU_TAP_FAKE: "seq:not_yet,not_yet,right", MUEKRU_TAP_FAKE_GUARD: "clear", MUEKRU_BAND_PORT: band.port, MUEKRU_TAP_KEY: FAKE_KEY } });
  await page.send("Page.reload");
  for (let i = 0; i < 60; i++) { if ((await api("/api/tap/status")).json.band.connected) break; await sleep(100); }
  for (const mode of plan.filter((m) => m === "unplug")) {
    await doRun(mode, async () => { band.unplug(); await sleep(300); });
    const s = (await api("/api/tap/status")).json;
    await sleep(1500);
    const pill = await page.eval(`(document.querySelector('.tap-pill') || {}).innerText || ''`);
    record("R-band", "After the unplug the app says Band off and carries on", !s.band.connected && /Band off/.test(pill), `band connected ${s.band.connected}; label "${pill.replace(/\n/g, " ")}"`);
  }
  await check("T15", "No page errors with the tap on", async () => [page.exceptions.length === 0 && page.consoleErrors.length === 0 && table.exceptions.length === 0,
    `exceptions ${page.exceptions.length}${page.exceptions[0] ? ": " + page.exceptions[0] : ""}; console errors ${page.consoleErrors.length}${page.consoleErrors[0] ? ": " + page.consoleErrors[0] : ""}; table view exceptions ${table.exceptions.length}`]);
  const good = runRows.filter((r) => r.ok).length;
  record("RUNS", `Stage runs passed: ${good} of ${runRows.length}`, good >= Math.ceil(runRows.length * 0.9), `needs 9 of 10. ${runRows.map((r) => `${r.id} ${r.mode} ${r.ok ? "ok" : "FAIL"}`).join(", ")}`);
}

const t0 = Date.now();
try {
  await main();
} catch (e) {
  record("SETUP", "Test setup", false, e.stack || e.message);
} finally {
  for (const f of cleanups.reverse()) {
    try { await f(); } catch { /* best effort */ }
  }
}
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
const rows = results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? "PASS" : "**FAIL**"} | ${r.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`).join("\n");
mkdirSync(join(ROOT, "proof"), { recursive: true });
writeFileSync(join(ROOT, "proof/tap_flow.md"), `# Teacher's tap test (no real key, no real person)

Run ${new Date().toISOString()} with \`node tests/tap_flow.mjs\`, ${((Date.now() - t0) / 1000).toFixed(0)} s.
Chrome's fake camera, faked model answers (real code against a dead address in the "no internet" runs),
a stand-in wristband. This checks MueKru's side only. Real photos, the real model and the real band
are separate tests (scripts/tap_try.sh).

**${passed} passed, ${failed} failed.**

| # | Check | Result | What happened |
|:--|:--|:--|:--|
${rows}
`);
console.log(`\n${passed} passed, ${failed} failed. Report: proof/tap_flow.md`);
process.exit(failed ? 1 : 0);
