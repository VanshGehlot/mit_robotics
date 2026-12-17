// Browser test for the "Start here" page and the guided tour (app/static/start.*).
// Runs two throwaway servers on copies of the preview data: a rehearsal copy and
// a live one. Never touches 8790 or 8791. Writes proof/start_flow.md and three
// screenshots in proof/.
//   node tests/start_flow.mjs
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const REH = Number(process.env.MUEKRU_START_TEST_PORT || 8815);
const LIVE = REH + 1;
const ALWAYS = REH + 2;
const PREVIEW = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";
const PREVIEW_MEDIA = process.env.MUEKRU_PREVIEW_MEDIA || "/tmp/muekru_preview/media";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
const results = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${name}\n      ${detail}`);
}
async function check(id, name, fn) {
  try {
    const [ok, detail] = await fn();
    record(id, name, !!ok, detail);
  } catch (e) {
    record(id, name, false, `error: ${e.message}`);
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = new Set();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString());
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`)); else p.resolve(msg.result);
      } else for (const h of this.handlers) h(msg);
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
    this.cdp = cdp; this.sessionId = sessionId; this.requests = []; this.exceptions = [];
    cdp.handlers.add((msg) => {
      if (msg.sessionId !== sessionId) return;
      const p = msg.params || {};
      if (msg.method === "Network.requestWillBeSent") this.requests.push({ url: p.request.url, method: p.request.method });
      else if (msg.method === "Runtime.exceptionThrown") {
        const d = p.exceptionDetails || {};
        this.exceptions.push(`${(d.exception && d.exception.description) || d.text || "exception"} @ ${d.url || ""}`);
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
  async waitFor(expression, timeout = 6000, label = expression) {
    const t0 = Date.now();
    for (;;) {
      let v;
      try { v = await this.eval(expression); } catch { v = undefined; }
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for: ${label}`);
      await sleep(50);
    }
  }
  async goto(url) {
    await this.send("Page.navigate", { url });
    const base = url.split("#")[0];
    await this.waitFor(`location.href.split('#')[0] === ${JSON.stringify(base)} && document.readyState === 'complete'`, 10000, `load ${url}`);
  }
  async shot(file) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(ROOT, file), Buffer.from(data, "base64"));
    return file;
  }
}

async function startServer(port, flags) {
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) });
    throw new Error(`port ${port} is busy; set MUEKRU_START_TEST_PORT to a free port`);
  } catch (e) { if (String(e.message).includes("busy")) throw e; }
  const data = mkdtempSync(join(tmpdir(), "muekru-start-data-"));
  cpSync(PREVIEW, data, { recursive: true });
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const log = [];
  const env = { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: PREVIEW_MEDIA };
  for (const k of ["VOICE_API_KEY", "MUEKRU_COACH_KEY", "MUEKRU_TAP_KEY"]) delete env[k];
  const proc = spawn(PY, [join(ROOT, "app/server.py"), "--port", String(port), ...flags], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (b) => log.push(b.toString()));
  proc.stderr.on("data", (b) => log.push(b.toString()));
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return { data, log }; } catch { /* not up */ }
    if (proc.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`server on ${port} did not start:\n${log.join("")}`);
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), "muekru-start-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1920,1080",
    "--proxy-server=127.0.0.1:9", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--mute-audio",
    "--autoplay-policy=no-user-gesture-required", "about:blank",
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

const api = async (port, path, method = "GET", body) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
};
const state = (port) => api(port, "/api/state");
async function waitState(port, pred, timeout = 5000) {
  const t0 = Date.now();
  for (;;) {
    const s = await state(port);
    if (pred(s)) return s;
    if (Date.now() - t0 > timeout) return s;
    await sleep(100);
  }
}
const text = (id) => `((document.getElementById(${JSON.stringify(id)}) || {}).textContent || '')`;
const framePath = "(() => { try { const l = document.getElementById('frame').contentWindow.location; return l.pathname + l.hash; } catch (e) { return ''; } })()";
// the Robot lab keeps its view in the hash, so compare its path only
const framePathname = "(() => { try { return document.getElementById('frame').contentWindow.location.pathname; } catch (e) { return ''; } })()";
const clickText = (label) => `(() => { const b = [...document.querySelectorAll('#t-try button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true; })()`;
const goStop = (n) => `(document.querySelectorAll('#t-dots button')[${n - 1}].click(), true)`;

async function main() {
  await startServer(REH, ["--simulated", "--stage"]);
  await startServer(LIVE, []);
  const cdp = await launchChrome();
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  for (const d of ["Page", "Runtime", "Network"]) await page.send(`${d}.enable`);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  const R = `http://127.0.0.1:${REH}`;
  const L = `http://127.0.0.1:${LIVE}`;

  // ---------------- rehearsal copy
  await page.goto(`${R}/static/start.html`);
  await check("H1", "Home shows the mode, the six parts, the tools and what is real", async () => {
    await page.waitFor(`${text("mode")}.includes('Rehearsal') && document.querySelectorAll('#flow li').length === 6`, 8000, "mode pill and parts");
    const v = await page.eval(`({
      mode: ${text("mode")},
      parts: document.querySelectorAll('#flow li').length,
      nows: [...document.querySelectorAll('#flow .now')].map((x) => x.textContent),
      tools: [...document.querySelectorAll('#tools li')].map((x) => x.textContent.slice(0, 20)),
      honest: ${text("honest")},
    })`);
    return [v.parts === 6 && v.nows.every(Boolean) && v.honest.includes("We have not trained a robot") && v.tools.length >= 5,
      `mode "${v.mode}"; parts ${v.parts}: ${v.nows.join(" | ")}; tools ${v.tools.length}`];
  });
  await check("H2", "Hero plays his real video and shows both students live", async () => {
    await page.waitFor("(() => { const v = document.getElementById('hero-video'); return v && v.readyState >= 2; })()", 8000, "hero video");
    const v = await page.eval(`({ person: ${text("h-person-v")}, robot: ${text("h-robot-v")}, robotNote: ${text("h-robot-n")}, gate: ${text("gate-now")}, paths: document.querySelectorAll('.path').length,
      offShown: getComputedStyle(document.getElementById('hero-off')).display !== 'none' })`);
    return [v.person === "Learning" && v.robot === "Locked" && v.paths === 3 && v.gate.startsWith("Right now") && !v.offShown,
      `person "${v.person}"; robot "${v.robot}" (${v.robotNote}); paths ${v.paths}; gate "${v.gate}"`];
  });
  await sleep(600);
  await page.shot("proof/start_home.png");

  await check("T1", "Guided tour opens on the real app at screen 1", async () => {
    await page.eval("document.getElementById('go-tour').click()");
    await page.waitFor(`${framePath} === '/lesson'`, 6000, "frame on /");
    const s = await waitState(REH, (x) => x.state.screen === 1);
    const k = await page.eval(text("t-kicker"));
    return [s.state.screen === 1 && k.startsWith("1 of 12"), `kicker "${k}"; frame ${await page.eval(framePath)}; screen ${s.state.screen}`];
  });
  await check("T2", "Next moves the app to Review (screen 2)", async () => {
    await page.eval("document.getElementById('t-next').click(); document.getElementById('t-next').click()");
    const s = await waitState(REH, (x) => x.state.screen === 2);
    return [s.state.screen === 2, `title "${await page.eval(text("t-title"))}"; screen ${s.state.screen}`];
  });
  await check("T3", "Tick the next step works, like the T key", async () => {
    await page.eval(goStop(5));
    await waitState(REH, (x) => x.state.screen === 3);
    const before = await state(REH);
    await page.waitFor(clickText("Tick the next step"), 4000, "tick button");
    const s = await waitState(REH, (x) => x.state.ticks.length === before.state.ticks.length + 1);
    await page.waitFor(`${text("t-msg")}.startsWith('Ticked')`, 4000, "ticked message");
    return [s.state.ticks.length === 1 && s.state.screen === 3, `screen ${s.state.screen} (before ${before.state.screen}); kicker "${await page.eval(text("t-kicker"))}"; ticks ${JSON.stringify(s.state.ticks)}; step now ${s.state.step}; msg "${await page.eval(text("t-msg"))}"`];
  });
  await check("T3b", "A gold box in the app points at the trainer's checklist", async () => {
    const r = await page.waitFor(`(() => {
      const d = document.getElementById('frame').contentDocument;
      const box = d && d.getElementById('mk-spot'); const c = d && d.getElementById('checklist');
      if (!box || box.style.display === 'none' || !c) return null;
      const a = box.getBoundingClientRect(), b = c.getBoundingClientRect();
      return { inside: a.left <= b.left && a.top <= b.top && a.right >= b.right && a.bottom >= b.bottom, w: Math.round(a.width), h: Math.round(a.height) };
    })()`, 5000, "spotlight");
    return [r.inside, `spotlight ${r.w} x ${r.h} px around #checklist`];
  });
  await sleep(400);
  await page.shot("proof/start_tour_spot.png");
  await check("T4", "Tick every step opens the Robot lab, shown in the frame", async () => {
    await page.eval("document.getElementById('t-next').click()");
    await page.waitFor(`${framePathname} === '/static/lab.html'`, 6000, "lab in frame");
    await page.waitFor(clickText("Tick every step"), 4000, "tick all button");
    const s = await waitState(REH, (x) => x.robot_open === true, 8000);
    await page.waitFor(`${text("t-now")}.includes('open')`, 4000, "right now says open");
    return [s.robot_open === true, `frame ${await page.eval(framePath)}; ticks ${s.state.ticks.length} of ${s.steps_total}; robot_open ${s.robot_open}; "${await page.eval(text("t-now"))}"`];
  });
  await sleep(3500);
  await page.shot("proof/start_tour_open.png");
  await check("T5", "Robots off closes it at once; robots on opens it again", async () => {
    await page.eval("document.getElementById('t-next').click()");
    await page.waitFor(clickText("Robots off"), 4000, "robots off");
    const off = await waitState(REH, (x) => x.robot_open === false);
    await page.waitFor(`!document.querySelector('#t-try button').disabled`, 4000, "buttons free");
    await page.waitFor(clickText("Robots on"), 4000, "robots on");
    const on = await waitState(REH, (x) => x.robot_open === true);
    return [off.robot_open === false && on.robot_open === true, `off: robot_open ${off.robot_open} (${off.reason}); on: robot_open ${on.robot_open}`];
  });
  await check("T6", "Robot lab, Worker, Thanks and Proof open the right place", async () => {
    await page.eval("document.getElementById('t-next').click()");
    await page.waitFor(`${framePathname} === '/static/lab.html'`, 6000, "lab in frame");
    await page.eval("document.getElementById('t-next').click()");
    await page.waitFor(`${framePath} === '/lesson'`, 6000, "app in frame");
    const w = await waitState(REH, (x) => x.state.screen === 4);
    await page.eval("document.getElementById('t-next').click()");
    const t = await waitState(REH, (x) => x.state.screen === 5);
    await page.eval("document.getElementById('t-next').click()");
    await page.waitFor(`${framePath} === '/tests#present'`, 6000, "tests in frame");
    return [w.state.screen === 4 && t.state.screen === 5, `lab, then screen ${w.state.screen}, then ${t.state.screen}, then ${await page.eval(framePath)}`];
  });
  await check("T7", "Reset, then Finish leaves the tour", async () => {
    await page.eval("document.getElementById('t-next').click()");
    await page.waitFor(clickText("Reset the demo"), 4000, "reset");
    const s = await waitState(REH, (x) => x.state.ticks.length === 0 && !x.robot_open);
    const fin = await page.eval(text("t-next"));
    await page.eval("document.getElementById('t-next').click()");
    await page.waitFor("document.getElementById('tour').hidden && !document.body.classList.contains('touring')", 4000, "tour closed");
    return [s.state.ticks.length === 0 && fin === "Finish" && (await page.eval("location.hash")) === "",
      `ticks ${s.state.ticks.length}; robot_open ${s.robot_open}; last button "${fin}"; hash cleared`];
  });
  await check("T8", "A deep link opens the tour at that part; arrow keys and Esc work", async () => {
    await page.goto(`${R}/static/start.html#tour-3`);
    await page.waitFor(`${text("t-kicker")}.startsWith('3 of 12')`, 6000, "part 3");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await page.waitFor(`${text("t-kicker")}.startsWith('4 of 12')`, 4000, "part 4");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitFor("document.getElementById('tour').hidden", 4000, "tour closed");
    return [true, "part 3 from #tour-3, ArrowRight to part 4, Esc closed it"];
  });

  // ---------------- live copy (its data is a copy of 8791's, so start it on screen 1)
  await api(LIVE, "/api/screen", "POST", { screen: 1 });
  await page.goto(`${L}/static/start.html`);
  await check("L1", "Live: the home page says so and never moves the shared screen", async () => {
    await page.waitFor(`${text("mode")}.startsWith('Live')`, 6000, "live pill");
    const note = await page.eval(text("flow-note"));
    const before = await state(LIVE);
    await page.eval("document.querySelectorAll('#flow li')[2].click()");
    await page.waitFor("location.pathname === '/lesson'", 6000, "opened the app");
    await sleep(800);
    const after = await state(LIVE);
    return [note.includes("never moves") && after.state.screen === before.state.screen,
      `note "${note.slice(0, 60)}..."; screen ${before.state.screen} before, ${after.state.screen} after clicking Learn`];
  });
  await check("L2", "Live tour: no screen moves and no Try it unless the box is ticked", async () => {
    await page.goto(`${L}/static/start.html#tour-5`);
    await page.waitFor(`${text("t-kicker")}.startsWith('5 of 12')`, 6000, "part 5");
    await sleep(2000);
    const s = await state(LIVE);
    const v = await page.eval(`({
      disabled: [...document.querySelectorAll('#t-try button')].every((b) => b.disabled),
      box: !!document.querySelector('#t-try input[type=checkbox]'),
      look: ${text("t-look")},
    })`);
    return [s.state.screen === 1 && v.disabled && v.box && v.look.includes("on screen 3") && s.state.ticks.length === 0,
      `screen ${s.state.screen}; ticks ${s.state.ticks.length}; buttons disabled ${v.disabled}; box ${v.box}; look "${v.look.slice(0, 70)}..."`];
  });
  await sleep(500);
  await page.shot("proof/start_tour_live.png");
  await check("L3", "Live tour: ticking the box lets it move the screen", async () => {
    await page.eval("document.querySelector('#t-try input[type=checkbox]').click()");
    const s = await waitState(LIVE, (x) => x.state.screen === 3);
    return [s.state.screen === 3, `screen ${s.state.screen} after ticking the box`];
  });
  await check("L4", "Live: the tour never ticked a step or added a pass", async () => {
    const s = await state(LIVE);
    const posts = page.requests.filter((r) => r.method === "POST" && r.url.startsWith(L)).map((r) => r.url.slice(L.length));
    const bad = posts.filter((p) => p !== "/api/screen");
    return [s.state.ticks.length === 0 && (s.taught_count || 0) === 0 && bad.length === 0,
      `ticks ${s.state.ticks.length}; taught ${s.taught_count}; POSTs to the live copy: ${posts.join(", ") || "none"}`];
  });
  await startServer(ALWAYS, ["--robots-always-open", "--stage"]);
  const A = `http://127.0.0.1:${ALWAYS}`;
  await page.goto(`${A}/static/start.html#tour-7`);
  await check("A1", "Always-open copy: the tour says so and offers no fake Robots off", async () => {
    await page.waitFor(`${text("t-kicker")}.startsWith('7 of 12')`, 6000, "part 7");
    await page.waitFor(`${text("mode")}.includes('open for practice')`, 6000, "mode pill");
    const v = await page.eval(`({ body: ${text("t-body")}, buttons: [...document.querySelectorAll('#t-try button')].map((b) => b.textContent), mode: ${text("mode")} })`);
    const hasField = (await state(ALWAYS)).robots_always_open === true;
    const ok = !v.body.includes("locks at once. The download closes too.\n") && (hasField ? v.buttons.length === 0 && v.body.includes("set to stay open") : true);
    return [ok, `mode "${v.mode}"; buttons [${v.buttons.join(", ")}]; server says always open: ${hasField}; body "${v.body.slice(0, 90)}..."`];
  });
  await check("A2", "Always-open copy: the home page never claims a person passed", async () => {
    await page.goto(`${A}/static/start.html`);
    await page.waitFor(`${text("h-robot-v")} === 'Open for practice'`, 6000, "robot chip");
    const v = await page.eval(`({ gate: ${text("gate-now")}, honest: ${text("honest")} })`);
    return [v.gate.includes("without a pass") && v.honest.includes("opens without a pass"), `gate "${v.gate}"`];
  });
  await check("G1", "Nothing leaves this laptop, and start.js threw nothing", async () => {
    const outside = page.requests.filter((r) => !/^(http:\/\/127\.0\.0\.1:|data:|blob:|about:)/.test(r.url));
    const ours = page.exceptions.filter((e) => e.includes("start.js"));
    return [outside.length === 0 && ours.length === 0,
      `${page.requests.length} requests, ${outside.length} outside${outside.length ? `: ${outside.slice(0, 3).map((r) => r.url).join(", ")}` : ""}; start.js errors ${ours.length}; other page errors ${page.exceptions.length - ours.length}${page.exceptions.length ? `: ${page.exceptions.slice(0, 2).join(" / ").slice(0, 200)}` : ""}`];
  });
}

let failed = false;
try {
  await main();
} catch (e) {
  record("SETUP", "test setup", false, e.message);
} finally {
  for (const f of cleanups.reverse()) { try { await f(); } catch { /* best effort */ } }
}
failed = results.some((r) => !r.ok);
const passed = results.filter((r) => r.ok).length;
const md = [
  "# Start here page and guided tour: browser test",
  "",
  `Run ${new Date().toISOString()} on throwaway copies of the preview data (rehearsal on ${REH}, live on ${LIVE}, always-open rehearsal on ${ALWAYS}).`,
  `Result: ${passed} passed, ${results.length - passed} failed.`,
  "",
  ...results.map((r) => `- ${r.ok ? "PASS" : "FAIL"} ${r.id} ${r.name}: ${r.detail}`),
  "",
  "Screenshots: proof/start_home.png, proof/start_tour_spot.png, proof/start_tour_open.png, proof/start_tour_live.png.",
  "",
].join("\n");
writeFileSync(join(ROOT, "proof/start_flow.md"), md);
console.log(`${passed} passed, ${results.length - passed} failed. Report: proof/start_flow.md`);
process.exit(failed ? 1 : 0);
