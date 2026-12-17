// A real live coach session through a WebSocket relay (the hackathon's), with a real key.
// Run it through scripts/coach_try.sh test, which asks for the key without showing it.
//
// Starts its own MueKru server on 8807 (--coach --simulated --stage, throwaway copy of the preview
// data) with the key in its environment, and headless Chrome with Chrome's fake camera (a test
// pattern, nobody is filmed) and fake mic (a beep). Chrome has no key and sits behind a dead proxy:
// the page only talks to this laptop, and this laptop's server talks to the relay. Flow: start with
// the mic off, the coach's first words, a trainer tick, 6 s with the mic on, the session check.
// Writes proof/coach_relay_live.md (the coach's words, speed, tokens, cost), key hidden.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const PORT = Number(process.env.MUEKRU_COACH_LIVE_PORT || 8807);
const PREVIEW = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";
const PREVIEW_MEDIA = process.env.MUEKRU_PREVIEW_MEDIA || "/tmp/muekru_preview/media";
const KEY = process.env.MUEKRU_COACH_KEY || "";
const BASE = process.env.MUEKRU_COACH_BASE || "";
const PRICE = { audio_in: 32, audio_out: 64, text_in: 4, text_out: 24, image_in: 5, cached_in: 0.4 };

if (!KEY || !/^wss?:\/\//i.test(BASE)) {
  console.log("Run this through scripts/coach_try.sh test (it needs the key and a ws:// relay address).");
  process.exit(2);
}
const hide = (s) => String(s).split(KEY).join("[key hidden]");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];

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

async function startServer() {
  try {
    await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(500) });
    throw new Error(`port ${PORT} is busy; set MUEKRU_COACH_LIVE_PORT to a free port`);
  } catch (e) { if (/busy/.test(e.message)) throw e; }
  const data = mkdtempSync(join(tmpdir(), "muekru-relaylive-data-"));
  cpSync(PREVIEW, data, { recursive: true });
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const log = [];
  const proc = spawn(PY, [join(ROOT, "app/server.py"), "--port", String(PORT), "--simulated", "--stage", "--coach"], {
    cwd: ROOT,
    env: (() => { const e = { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: PREVIEW_MEDIA, MUEKRU_COACH_MAX_S: "150" };
      delete e.VOICE_API_KEY; return e; })(), // only the typed key (MUEKRU_COACH_KEY) reaches the server
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (b) => log.push(b.toString()));
  proc.stderr.on("data", (b) => log.push(b.toString()));
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) return log; } catch { /* not up */ }
    if (proc.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`server did not start: ${hide(log.join(""))}`);
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), "muekru-relaylive-chrome-"));
  const env = { ...process.env };
  delete env.VOICE_API_KEY; // the browser never has a key
  delete env.MUEKRU_COACH_KEY;
  const proc = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1280,800",
    "--proxy-server=127.0.0.1:9", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required", "about:blank",
  ], { stdio: "ignore", env });
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(50);
  if (!existsSync(portFile)) throw new Error("Chrome did not open a debugging port");
  const [dport, dpath] = readFileSync(portFile, "utf8").split("\n");
  const cdp = await CDP.connect(`ws://127.0.0.1:${dport.trim()}${dpath.trim()}`);
  cleanups.push(() => cdp.close());
  return cdp;
}

const SPY = `(() => {
  window.__log = { lines: [], states: [], pushes: [], recv: {}, sent: {}, errors: [], session: null };
  const A = window.MueKruAudio;
  const realPlayer = A.player.bind(A);
  A.player = (...args) => {
    const p = realPlayer(...args);
    const push = p.push.bind(p);
    p.push = (b64) => { __log.pushes.push({ t: Date.now(), len: b64.length }); return push(b64); };
    return p;
  };
  const RealWS = window.WebSocket;
  function SpyWS(url, protocols) {
    const ws = protocols === undefined ? new RealWS(url) : new RealWS(url, protocols);
    ws.addEventListener('message', (m) => {
      try {
        const e = JSON.parse(m.data);
        __log.recv[e.type] = (__log.recv[e.type] || 0) + 1;
        if (e.type === 'error') __log.errors.push(String((e.error && (e.error.message || e.error.code)) || 'error'));
      } catch (x) { /* not json */ }
    });
    const send = ws.send.bind(ws);
    ws.send = (d) => {
      try { const e = JSON.parse(d); __log.sent[e.type] = (__log.sent[e.type] || 0) + 1; } catch (x) { /* not json */ }
      return send(d);
    };
    return ws;
  }
  SpyWS.prototype = RealWS.prototype;
  Object.assign(SpyWS, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = SpyWS;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (u, o) => {
    const r = await realFetch(u, o);
    if (String(u).includes('/api/coach/session')) {
      try { const d = await r.clone().json(); __log.session = { status: r.status, transport: d.transport, format: d.format, model: d.model, error: d.error, timing: d.timing }; } catch (x) { /* not json */ }
    }
    return r;
  };
  const v = document.createElement('video');
  document.body.appendChild(v);
  window.__start = (mic) => MueKruCoach.start({ video: v, mic,
    onLine: (t, w) => __log.lines.push({ who: w, text: t, t: Date.now() }),
    onState: (s, i) => __log.states.push({ s, t: Date.now(), msg: (i && (i.message || '')) || '' }) });
  return true;
})()`;

let out = { steps: [] };
let error = null;
async function main() {
  const serverLog = await startServer();
  const cdp = await launchChrome();
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (m, p) => cdp.send(m, p, sessionId);
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, timeout, label) => {
    const t0 = Date.now();
    for (;;) {
      let v; try { v = await evaluate(expression); } catch { v = undefined; }
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out (${timeout / 1000} s) waiting for: ${label}`);
      await sleep(100);
    }
  };
  for (const d of ["Page", "Runtime"]) await send(`${d}.enable`);
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/api/health` });
  await waitFor("document.readyState === 'complete'", 10000, "blank page");
  await evaluate(`new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/static/coach.js';
    s.onload = () => res(true); s.onerror = () => rej(new Error('coach.js did not load')); document.head.appendChild(s); })`);
  await waitFor("!!window.MueKruAudio && !!window.MueKruCoach", 5000, "coach scripts");
  await evaluate(SPY);
  const coach = (await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json()).coach;
  out.coach = coach;
  if (!coach.ready) throw new Error(`the coach is not ready: ${coach.why_not}`);
  const step = (label) => { out.steps.push(label); console.log(label); };

  const tStart = Date.now();
  out.started = await evaluate("__start(false)");
  out.session = await evaluate("__log.session");
  if (!out.started) {
    const st = await evaluate("__log.states");
    throw new Error(`the coach did not start: ${(st.find((x) => x.s === "error") || {}).msg || "no reason given"}`);
  }
  step(`Started in ${((Date.now() - tStart) / 1000).toFixed(1)} s (event format: ${out.session && out.session.format}).`);
  const l1 = await waitFor("__log.lines.find((l) => l.who === 'coach')", 30000, "the coach's first words");
  const pushes = await evaluate("__log.pushes");
  out.firstSoundS = pushes.length ? (pushes[0].t - tStart) / 1000 : null;
  out.firstWordsS = (l1.t - tStart) / 1000;
  step(`First sound after ${out.firstSoundS === null ? "n/a" : out.firstSoundS.toFixed(1) + " s"}: "${l1.text}"`);
  await waitFor(`__log.states.some((x) => x.s === 'live' && x.t > ${l1.t})`, 40000, "the first reply to finish playing");

  const tTick = Date.now();
  const tick = await fetch(`http://127.0.0.1:${PORT}/api/tick`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"action":"next"}' });
  out.tickStatus = tick.status;
  const l2 = await waitFor(`__log.lines.find((l) => l.who === 'coach' && l.t > ${tTick})`, 30000, "an answer to the tick");
  step(`Tick ${tick.status}, answered after ${((l2.t - tTick) / 1000).toFixed(1)} s: "${l2.text}"`);
  await waitFor(`__log.states.some((x) => x.s === 'live' && x.t > ${l2.t})`, 40000, "the tick answer to finish playing");

  const sent0 = await evaluate("__log.sent['input_audio_buffer.append'] || 0");
  const tMic = Date.now();
  await evaluate("MueKruCoach.mic(true)");
  await sleep(6000);
  await evaluate("MueKruCoach.mic(false)");
  out.micPieces = (await evaluate("__log.sent['input_audio_buffer.append'] || 0")) - sent0;
  out.heard = await evaluate(`__log.states.some((x) => x.s === 'listening' && x.t > ${tMic})`);
  step(`Mic on for 6 s (Chrome's fake beep): ${out.micPieces} pieces sent; the relay heard speech: ${out.heard}`);
  // if it is answering the beep, let that finish (at most 25 s)
  try {
    await waitFor("(() => { const s = __log.states[__log.states.length - 1]; return s && s.s === 'live'; })()", 25000, "quiet");
  } catch { /* carry on */ }

  const tc = Date.now();
  await evaluate("MueKruCoach.sessionCheck()");
  const stopped = await waitFor(`__log.states.find((x) => x.s === 'stopped' && x.t > ${tc})`, 90000, "the session check to finish");
  const lines = await evaluate("__log.lines");
  const check = lines.filter((l) => l.who === "coach" && l.t > tc).pop();
  step(`Session check after ${((stopped.t - tc) / 1000).toFixed(1)} s: "${check ? check.text : "(no words)"}" then: ${stopped.msg}`);
  out.totalS = (Date.now() - tStart) / 1000;
  out.lines = lines;
  out.states = await evaluate("__log.states");
  out.pushes = await evaluate("__log.pushes");
  out.recv = await evaluate("__log.recv");
  out.sent = await evaluate("__log.sent");
  out.errors = await evaluate("__log.errors");
  out.usage = await evaluate("MueKruCoach.usage()");
  out.serverLog = serverLog;
}

const t0 = Date.now();
try {
  await main();
} catch (e) {
  error = e.message;
  console.log(`Stopped: ${hide(error)}`);
} finally {
  for (const f of cleanups.reverse()) { try { await f(); } catch { /* best effort */ } }
}
const u = out.usage || {};
const cost = ((u.input_audio || 0) * PRICE.audio_in + (u.output_audio || 0) * PRICE.audio_out
  + Math.max(0, (u.input_text || 0) - (u.input_cached || 0)) * PRICE.text_in + (u.output_text || 0) * PRICE.text_out
  + (u.input_image || 0) * PRICE.image_in + (u.input_cached || 0) * PRICE.cached_in) / 1e6;
const coachLines = (out.lines || []).filter((l) => l.who === "coach");
const thai = coachLines.filter((l) => /[฀-๿]/.test(l.text)).length;
const audioS = (out.pushes || []).reduce((a, p) => a + p.len * 0.75, 0) / 48000;
const host = (() => { try { return new URL(BASE.replace(/^ws/i, "http")).host; } catch { return BASE; } })();
const md = `# Live coach through the relay: real run

Run ${new Date().toISOString()} with \`scripts/coach_try.sh test\`, ${((Date.now() - t0) / 1000).toFixed(0)} s.
Chrome's fake camera (a test pattern, nobody filmed) and fake mic (a beep). The page talked only to
this laptop; this laptop's server talked to ${host}${/^ws:/i.test(BASE) ? " (not encrypted)" : ""}.
${error ? `\n**Stopped with an error:** ${error}\n` : ""}
- Model: ${(out.coach && out.coach.model) || "?"}; event format: ${(out.session && out.session.format) || "?"}; transport: ${(out.session && out.session.transport) || "?"}
- Relay setup: ${out.session && out.session.timing ? `connect ${out.session.timing.connect_s} s, session ${out.session.timing.session_s} s, settings ${out.session.timing.settings_s} s` : "n/a"}
- Started: ${out.started ? "yes" : "no"}${out.session && out.session.error ? ` (${out.session.error})` : ""}; first sound after ${out.firstSoundS ? out.firstSoundS.toFixed(1) + " s" : "n/a"}; whole run ${out.totalS ? out.totalS.toFixed(0) + " s" : "n/a"}
- Trainer tick: ${out.tickStatus || "n/a"}; coach replies: ${coachLines.length}, in Thai: ${thai}
- Mic test (6 s, fake beep): ${out.micPieces ?? "n/a"} pieces sent; the relay heard speech: ${out.heard ?? "n/a"}
- Coach audio received: ${audioS.toFixed(1)} s in ${(out.pushes || []).length} pieces
- Errors from the relay: ${(out.errors || []).length ? out.errors.join("; ") : "none"}
- Tokens: ${JSON.stringify(u)}
- Cost at the voice service list price: about $${cost.toFixed(3)} (the organisers' relay may bill differently)
- Event types received: ${Object.entries(out.recv || {}).map(([k, v]) => `${k} x${v}`).join(", ") || "n/a"}
- Event types sent by the page: ${Object.entries(out.sent || {}).map(([k, v]) => `${k} x${v}`).join(", ") || "n/a"}

## Steps
${out.steps.map((s) => `- ${s}`).join("\n") || "(none)"}

## What the coach said
${coachLines.map((l, i) => `${i + 1}. ${l.text}`).join("\n") || "(nothing)"}

## States
${(out.states || []).map((s) => s.s + (s.msg ? ` (${s.msg})` : "")).join(" > ") || "n/a"}
`;
writeFileSync(join(ROOT, "proof/coach_relay_live.md"), hide(md));
console.log(`\n${error ? "NOT OK" : "OK"}. Report: proof/coach_relay_live.md. Cost about $${cost.toFixed(3)} at list price.`);
process.exit(error ? 1 : 0);
