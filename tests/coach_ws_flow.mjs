// Live coach test over a WebSocket relay (the hackathon's kind), with no real relay and no real key.
//
//   node tests/coach_ws_flow.mjs
//
// Starts a fake relay (tests/fake_relay.py) and its own MueKru server on 8809 (--coach --simulated
// --stage, on a throwaway copy of the preview data, MUEKRU_COACH_BASE=ws://...), then drives
// coach.js and coachaudio.js in headless Chrome with Chrome's fake camera and mic (a test pattern
// and a beep), behind a dead proxy. Checks what reaches the relay, what the page shows, and that
// the mic is never sent while the coach talks. Writes proof/coach_ws_flow.md, then stops
// everything it started.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const PORT = Number(process.env.MUEKRU_COACH_WS_TEST_PORT || 8809);
const PREVIEW = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";
const PREVIEW_MEDIA = process.env.MUEKRU_PREVIEW_MEDIA || "/tmp/muekru_preview/media";
const FAKE_KEY = "sk-fake-relay-test-key-7777";
const MAX_S = 90;
const REPLY_MS = 600; // each fake coach reply is 600 ms of audio
const VAD_AFTER = 25; // the fake relay "hears" the learner once, after 25 mic chunks
const RATE_GAP = 3200; // the server allows one coach start every 3 seconds
const CHUNK_B64 = 6400; // 100 ms of 24 kHz PCM16 = 4800 bytes = 6400 base64 characters
const NOTE = "[Note from MueKru]";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
const results = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${name}\n      ${detail}`);
}

// ---------------------------------------------------------------- CDP (as in tests/coach_flow.mjs)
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
    this.sockets = [];
    this.exceptions = [];
    this.consoleErrors = [];
    cdp.handlers.add((msg) => {
      if (msg.sessionId !== sessionId) return;
      const p = msg.params || {};
      if (msg.method === "Network.requestWillBeSent") this.requests.push(p.request.url);
      else if (msg.method === "Network.webSocketCreated") this.sockets.push(p.url);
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
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`eval: ${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result.value;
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
async function startRelay() {
  const dir = mkdtempSync(join(tmpdir(), "muekru-relay-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, "events.jsonl");
  const proc = spawn(PY, [join(ROOT, "tests/fake_relay.py"), "--key", FAKE_KEY, "--log", logFile,
    "--reply-ms", String(REPLY_MS), "--vad-after", String(VAD_AFTER)], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  const errs = [];
  proc.stderr.on("data", (b) => errs.push(b.toString()));
  const port = await new Promise((res, rej) => {
    let buf = "";
    const t = setTimeout(() => rej(new Error(`fake relay did not start: ${errs.join("")}`)), 10000);
    proc.stdout.on("data", (b) => {
      buf += b.toString();
      const m = buf.match(/PORT (\d+)/);
      if (m) { clearTimeout(t); res(Number(m[1])); }
    });
    proc.on("exit", (c) => { clearTimeout(t); rej(new Error(`fake relay exited (${c}): ${errs.join("")}`)); });
  });
  const events = () => {
    if (!existsSync(logFile)) return [];
    const out = [];
    for (const l of readFileSync(logFile, "utf8").split("\n")) {
      if (!l) continue;
      try { out.push(JSON.parse(l)); } catch { /* a line still being written */ }
    }
    return out;
  };
  return { port, url: `ws://127.0.0.1:${port}/v1`, events, drop: () => proc.kill("SIGUSR1") };
}

async function startServer(relayUrl) {
  let busy = false;
  try {
    await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(500) });
    busy = true;
  } catch { /* free */ }
  if (busy) throw new Error(`port ${PORT} is busy; set MUEKRU_COACH_WS_TEST_PORT to a free port`);
  const data = mkdtempSync(join(tmpdir(), "muekru-coachws-data-"));
  cpSync(PREVIEW, data, { recursive: true });
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const log = [];
  const env = { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: PREVIEW_MEDIA, VOICE_API_KEY: FAKE_KEY,
    MUEKRU_COACH_BASE: relayUrl, MUEKRU_COACH_MAX_S: String(MAX_S), MUEKRU_COACH_RETRY_S: "0.05" };
  delete env.MUEKRU_COACH_TRANSPORT; // the ws:// address alone must pick the bridge
  const proc = spawn(PY, [join(ROOT, "app/server.py"), "--port", String(PORT), "--simulated", "--stage", "--coach"], {
    cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (b) => log.push(b.toString()));
  proc.stderr.on("data", (b) => log.push(b.toString()));
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (r.ok) return { data, log };
    } catch { /* not up yet */ }
    if (proc.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`server on ${PORT} did not start:\n${log.join("")}`);
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), "muekru-coachws-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--window-size=1280,800", "--proxy-server=127.0.0.1:9",
    "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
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

const api = async (path, method = "GET", body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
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
    else if (st.size < 5_000_000) out.push(f);
  }
  return out;
}

// Spies on coachaudio.js (the peer's file) so the test can see what was played and captured.
const SPY = `(() => {
  window.__log = { lines: [], states: [], pushes: [], mics: [], enabled: [], idle: [], chunks: 0, chunkLens: {} };
  const A = window.MueKruAudio;
  const realPlayer = A.player.bind(A), realMic = A.mic.bind(A);
  A.player = (...args) => {
    const p = realPlayer(...args);
    const push = p.push.bind(p), onIdle = p.onIdle.bind(p);
    p.push = (b64) => { __log.pushes.push({ t: Date.now(), len: b64.length }); return push(b64); };
    p.onIdle = (cb) => onIdle(() => { __log.idle.push(Date.now()); cb(); });
    return p;
  };
  A.mic = async (stream, onChunk, o) => {
    __log.mics.push({ audio: stream.getAudioTracks().length, video: stream.getVideoTracks().length });
    const m = await realMic(stream, (b64) => {
      __log.chunks += 1;
      __log.chunkLens[b64.length] = (__log.chunkLens[b64.length] || 0) + 1;
      onChunk(b64);
    }, o);
    const en = m.enabled.bind(m);
    m.enabled = (v) => { if (typeof v === 'boolean') __log.enabled.push(v); return en(v); };
    return m;
  };
  const v = document.createElement('video');
  document.body.appendChild(v);
  window.__start = (mic) => MueKruCoach.start({ video: v, mic,
    onLine: (t, w) => __log.lines.push({ who: w, text: t, t: Date.now() }),
    onState: (s, i) => __log.states.push({ s, t: Date.now(), msg: (i && (i.message || i.partial)) || '',
      fatal: !!(i && i.fatal), mic: i ? i.mic : undefined, max_s: i ? i.max_s : undefined }) });
  return true;
})()`;

// ---------------------------------------------------------------- the test
async function main() {
  const relay = await startRelay();
  const srv = await startServer(relay.url);
  const cdp = await launchChrome();
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  for (const d of ["Page", "Runtime", "Network", "Log"]) await page.send(`${d}.enable`);
  await page.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/api/health` });
  await page.waitFor("document.readyState === 'complete'", 10000, "blank page");
  await page.eval(`new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = '/static/coach.js';
    s.onload = () => res(true);
    s.onerror = () => rej(new Error('coach.js did not load'));
    (document.head || document.documentElement).appendChild(s);
  })`);
  await page.waitFor("!!window.MueKruAudio && !!window.MueKruCoach", 5000, "coach.js loads coachaudio.js by itself");
  await page.eval(SPY);

  const ev = () => relay.events();
  const notes = () => ev().filter((e) => e.type === "conversation.item.create").map((e) => {
    const c = (e.item && e.item.content) || [];
    const t = c.find((x) => x.type === "input_text") || {};
    const im = c.find((x) => x.type === "input_image") || {};
    return { t: e.t * 1000, text: t.text || "", img: (im.image_url || "").slice(0, 23), imgLen: (im.image_url || "").length };
  });
  const appends = () => ev().filter((e) => e.type === "input_audio_buffer.append");
  const closed = () => ev().filter((e) => e.type === "_closed").length;
  const waitRelay = async (fn, timeout, label) => {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for: ${label}`);
      await sleep(50);
    }
  };
  const waitNote = (from, needle, label, timeout = 5000) =>
    waitRelay(() => notes().slice(from).find((n) => n.text.includes(needle)), timeout, label);
  const states = () => page.eval("__log.states");
  // a coach line after time t, then "live" again once its voice has really ended
  const waitReply = async (t, label, timeout = 6000) => {
    try {
      const l = await page.waitFor(`__log.lines.find((l) => l.who === 'coach' && l.t > ${t})`, timeout, `${label}: a coach line`);
      await page.waitFor(`__log.states.some((x) => x.s === 'live' && x.t > ${l.t})`, timeout, `${label}: live after the voice`);
      return l;
    } catch (e) {
      // say what happened instead, so a failure can be understood
      const st = (await states()).slice(-8).map((x) => `${x.s}@${x.t - t}${x.msg ? `(${x.msg.slice(0, 40)})` : ""}`);
      const ls = (await page.eval("__log.lines")).slice(-3).map((x) => `${x.who}@${x.t - t}:${x.text.slice(0, 30)}`);
      const rel = ev().filter((x) => x.t * 1000 >= t - 200 && x.type !== "input_audio_buffer.append").map((x) => `${x.type}@${Math.round(x.t * 1000 - t)}`);
      throw new Error(`${e.message} [states ${st.join(" ")}] [lines ${ls.join(" | ")}] [relay got ${rel.join(" ")}]`);
    }
  };
  const stoppedAfter = (t, label, timeout = 6000) =>
    page.waitFor(`__log.states.find((x) => x.s === 'stopped' && x.t > ${t})`, timeout, label);
  const isJpeg = (n) => n.img === "data:image/jpeg;base64," && n.imgLen > 1000 && n.imgLen < 200_000;

  async function check(id, name, fn) {
    try {
      const [ok, detail] = await fn();
      record(id, name, !!ok, detail);
    } catch (e) {
      // say what happened instead, so a failure can be understood
      const now = Date.now();
      let st = [], ls = [];
      try { st = (await states()).slice(-8).map((x) => `${x.s}@${x.t - now}${x.msg ? `(${x.msg.slice(0, 60)})` : ""}`); } catch { /* page gone */ }
      try { ls = (await page.eval("__log.lines")).slice(-3).map((x) => `${x.who}@${x.t - now}:${x.text.slice(0, 40)}`); } catch { /* page gone */ }
      const rel = ev().filter((x) => x.t * 1000 >= now - 15000 && x.type !== "input_audio_buffer.append")
        .map((x) => `${x.type}@${Math.round(x.t * 1000 - now)}`).slice(-12);
      const log = srv.log.join("").trim().split("\n").slice(-4).join(" / ");
      record(id, name, false, `error: ${e.message} [states ms-before-now ${st.join(" ")}] [lines ${ls.join(" | ")}] `
        + `[relay got ${rel.join(" ")}] [server log ${log}]`);
    }
  }

  const coachStep = (await api("/api/coach/step")).json;
  const labels = (await api("/api/labels")).json;
  const stageIds = coachStep.steps.map((s) => s.id);
  const outside = (labels.steps || []).filter((s) => !stageIds.includes(s.id)).map((s) => s.en).filter(Boolean);

  await check("W1", "A ws:// address picks the relay bridge; the page is told the link is not encrypted", async () => {
    const c = (await api("/api/state")).json.coach;
    return [c.transport === "ws" && c.ready && c.via === `127.0.0.1:${relay.port}` && c.relay_encrypted === false && c.max_s === MAX_S,
      `coach ${JSON.stringify(c)}`];
  });

  await check("W2", "Start: the server opens the relay with its key and sets the session; the page gets only a one-time local link", async () => {
    const ok = await page.eval("__start(true)");
    const n = await waitNote(0, "The session starts", "start note");
    const upd = ev().filter((x) => x.type === "session.update");
    const sess = (upd[0] && upd[0].session) || {};
    const instr = sess.instructions || "";
    const input = (sess.audio && sess.audio.input) || {};
    const td = input.turn_detection || {};
    const fmt = input.format || {};
    const st = (await states()).map((x) => x.s);
    const sockets = page.sockets;
    const local = sockets.length === 1 && /^ws:\/\/127\.0\.0\.1:\d+\/coach\?token=/.test(sockets[0]) && !sockets[0].includes(`:${relay.port}/`);
    const pageText = await page.eval("JSON.stringify(window.__log) + document.documentElement.outerHTML");
    const stageIn = coachStep.steps.every((s) => instr.includes(s.en));
    const outsideOut = outside.every((x) => !instr.includes(x));
    const mics = await page.eval("__log.mics");
    const good = ok === true && upd.length === 1 && td.create_response === false && td.interrupt_response === false
      && fmt.rate === 24000 && stageIn && outsideOut && instr.includes("Never say a step is passed")
      && st.slice(0, 3).join(",") === "asking,connecting,live" && local && !pageText.includes(FAKE_KEY)
      && n.imgLen === 0 && mics.length === 1 && mics[0].audio === 1 && mics[0].video === 0;
    return [good, `start() ${ok}; the relay accepted the server's key; session settings sent ${upd.length}x by the server `
      + `(auto replies ${td.create_response}, barge-in ${td.interrupt_response}, ${fmt.type} ${fmt.rate} Hz); instructions name the `
      + `${coachStep.steps.length} stage steps (${stageIn}) and none of the other ${outside.length} (${outsideOut}); states ${st.join(" > ")}; `
      + `page sockets ${JSON.stringify(sockets.map((s) => s.replace(/token=.*/, "token=...")))}; mic given ${JSON.stringify(mics)}; `
      + `greeting sent without a picture: ${n.imgLen === 0}; key on the page: ${pageText.includes(FAKE_KEY)}`];
  });

  await check("W3", "The coach's voice (PCM16 from the relay) plays; Speaking lasts until it has really ended", async () => {
    const l = await waitReply(0, "first reply");
    const pushes = await page.eval("__log.pushes");
    const st = await states();
    const sp = st.find((x) => x.s === "speaking");
    const live = st.find((x) => x.s === "live" && x.t > l.t);
    const dur = live.t - pushes[0].t;
    const total = pushes.reduce((a, p) => a + p.len, 0);
    const u = await page.eval("MueKruCoach.usage()");
    const good = pushes.length === 3 && total >= 38000 && !!sp && dur >= REPLY_MS - 30 && dur < REPLY_MS + 1500
      && l.text === "Fake coach reply 1." && u.responses === 1;
    return [good, `${pushes.length} audio pieces played (${total} base64 chars = ${REPLY_MS} ms); line "${l.text}"; `
      + `Speaking from the first piece until Live: ${dur} ms for ${REPLY_MS} ms of audio; usage ${JSON.stringify(u)}`];
  });

  await check("W4", "The mic goes to the relay as 100 ms pieces of 24 kHz PCM16, and never while the coach talks", async () => {
    await sleep(2000);
    const a = appends();
    const st = await states();
    const pushes = await page.eval("__log.pushes");
    const from = pushes[0].t + 150;
    const live = st.find((x) => x.s === "live" && x.t > pushes[pushes.length - 1].t);
    const to = live.t + 700 - 150;
    const during = a.filter((x) => x.t * 1000 > from && x.t * 1000 < to).length;
    const after = a.filter((x) => x.t * 1000 >= live.t + 700).length;
    const sizes = [...new Set(a.map((x) => x.audio))];
    const good = a.length > 0 && sizes.length === 1 && sizes[0] === CHUNK_B64 && during === 0 && after >= 8;
    return [good, `mic pieces at the relay: ${a.length}, each ${sizes.join("/")} base64 chars (100 ms of 24 kHz PCM16); `
      + `while the coach talked, plus 0.7 s: ${during}; afterwards: ${after}`];
  });

  await check("W5", "When the relay hears the learner stop talking, one note with a fresh picture goes in", async () => {
    const n = await waitNote(0, "The learner just spoke", "speech note", 8000);
    const listening = (await states()).some((x) => x.s === "listening");
    const l = await waitReply(n.t, "reply to the learner");
    return [listening && isJpeg(n) && n.text.includes("Answer them briefly"),
      `"Listening" shown: ${listening}; note "${n.text.slice(0, 70)}..." with a ${Math.round(n.imgLen / 1024)} KB picture; coach: "${l.text}"`];
  });

  await check("W6", "The mic switch: off sends nothing, on sends again", async () => {
    await sleep(900); // past the 0.7 s quiet time after the last reply
    const off = await page.eval("MueKruCoach.mic(false)");
    await sleep(200);
    const a0 = appends().length;
    await sleep(1200);
    const a1 = appends().length;
    const on = await page.eval("MueKruCoach.mic(true)");
    await sleep(1200);
    const a2 = appends().length;
    const en = await page.eval("__log.enabled");
    return [off === false && on === true && a1 - a0 === 0 && a2 - a1 >= 8 && en.includes(false) && en[en.length - 1] === true,
      `mic(false) -> ${off}: ${a1 - a0} pieces in 1.2 s; mic(true) -> ${on}: ${a2 - a1} pieces in 1.2 s; capture switch calls ${JSON.stringify(en)}`];
  });

  await check("W7", "Trainer tick: one note with a fresh picture, never a pass", async () => {
    const n0 = notes().length;
    const r = await api("/api/tick", "POST", { action: "next" });
    const n = await waitNote(n0, "The trainer ticked step", "tick note");
    const l = await waitReply(n.t, "reply to the tick");
    const added = notes().slice(n0);
    return [r.status === 200 && added.length === 1 && isJpeg(n) && n.text.includes("Do not say they passed")
      && n.text.includes(`moves on to step 2 of 3: ${coachStep.steps[1].en}`),
      `tick ${r.status}; notes added: ${added.length}: "${n.text.slice(0, 160)}..."; picture ${Math.round(n.imgLen / 1024)} KB; coach: "${l.text}"`];
  });

  await check("W7b", "Stage T key (tick, then the screen moves on at once): one note, naming the next step", async () => {
    const [, s2, s3] = coachStep.steps;
    const n0 = notes().length;
    const m = await api("/api/step", "POST", { step: s2.id }); // the learner is on step 2
    const n1 = await waitNote(n0, "The learner is now on step 2", "step 2 note");
    await waitReply(n1.t, "reply to the step note");
    await sleep(900);
    const k = notes().length;
    const r = await api("/api/tick", "POST", { action: "next" }); // T: tick step 2 ...
    const mv = await api("/api/step", "POST", { step: s3.id }); // ... and the screen moves to step 3
    const n = await waitNote(k, "The trainer ticked step 2", "tick note for step 2");
    await waitReply(n.t, "reply to the tick");
    await sleep(1500);
    const added = notes().slice(k);
    return [m.status === 200 && r.status === 200 && mv.status === 200 && added.length === 1
      && n.text.includes(`moves on to step 3 of 3: ${s3.en}`),
      `notes after T: ${added.length}: "${n.text.slice(0, 140)}..."`];
  });

  await check("W8", "Language change: one note each way, no picture", async () => {
    const n0 = notes().length;
    const r = await api("/api/language", "POST", { language: "my" });
    const n = await waitNote(n0, "From now on, speak only", "language note");
    await waitReply(n.t, "reply to the language note");
    const r2 = await api("/api/language", "POST", { language: "th" });
    const n2 = await waitNote(n0 + 1, "From now on, speak only", "language note back");
    await waitReply(n2.t, "reply after switching back");
    const added = notes().slice(n0);
    return [r.status === 200 && r2.status === 200 && added.length === 2 && added.every((x) => x.imgLen === 0),
      `notes: ${added.map((x) => `"${x.text.replace(NOTE, "").trim()}" (picture: ${x.imgLen > 0})`).join(", ")}`];
  });

  await check("W9", "Session check: the coach answers, its voice plays to the end, then it stops and the relay link closes", async () => {
    const n0 = notes().length;
    const tc = Date.now();
    const ok = await page.eval("MueKruCoach.sessionCheck()");
    const n = await waitNote(n0, "The session is ending", "check note");
    const stopped = await stoppedAfter(tc, "stopped after the check", 8000);
    const pushes = await page.eval("__log.pushes");
    const lastPush = pushes[pushes.length - 1].t;
    await waitRelay(() => closed() >= 1, 3000, "relay link closed");
    const micDuring = appends().filter((x) => x.t * 1000 > tc + 150).length;
    const active = await page.eval("MueKruCoach.active()");
    const st = (await states()).filter((x) => x.t >= tc).map((x) => x.s);
    return [ok === true && isJpeg(n) && stopped.msg === "Session check done. The coach stopped." && stopped.t - lastPush >= REPLY_MS
      && micDuring === 0 && !active && closed() === 1,
      `states ${st.join(" > ")}; stopped ${stopped.t - lastPush} ms after the last audio piece arrived (${REPLY_MS} ms of audio): `
      + `"${stopped.msg}"; mic pieces during the check: ${micDuring}; relay links closed: ${closed()}; active() ${active}`];
  });

  await check("W10", "Reset stops the coach and closes the relay link; with the mic off nothing is sent", async () => {
    await sleep(RATE_GAP);
    const n0 = notes().length;
    const a0 = appends().length;
    const ok = await page.eval("__start(false)");
    const n = await waitNote(n0, "The session starts", "start note 2");
    await waitReply(n.t, "reply 2");
    const t = Date.now();
    const r = await api("/api/reset", "POST", {});
    const s = await stoppedAfter(t, "stopped after reset");
    await waitRelay(() => closed() >= 2, 3000, "relay link 2 closed");
    const sent = appends().length - a0;
    return [ok === true && r.status === 200 && /new run started/.test(s.msg) && closed() === 2 && sent === 0,
      `reset ${r.status}; coach: "${s.msg}"; relay links closed: ${closed()}; mic pieces sent with the mic off: ${sent}`];
  });

  await check("W11", "Teach people off: the coach stops, and the server will not start a new one", async () => {
    await sleep(RATE_GAP);
    const n0 = notes().length;
    const ok = await page.eval("__start(false)");
    await waitNote(n0, "The session starts", "start note 3");
    const t = Date.now();
    const off = await api("/api/consent", "POST", { kind: "lesson", value: false });
    const s = await stoppedAfter(t, "stopped after Teach people off");
    await waitRelay(() => closed() >= 3, 3000, "relay link 3 closed");
    const sess = await api("/api/coach/session", "POST", { learner_ok: true });
    const on = await api("/api/consent", "POST", { kind: "lesson", value: true });
    return [ok === true && off.status === 200 && /lesson is closed/.test(s.msg) && sess.status === 409 && on.status === 200 && closed() === 3,
      `Teach people off ${off.status}; coach: "${s.msg}"; new session: ${sess.status} "${(sess.json || {}).error}"; back on ${on.status}`];
  });

  await check("W12", "The relay drops the link: the page says so and the coach stops", async () => {
    await sleep(RATE_GAP);
    const n0 = notes().length;
    const ok = await page.eval("__start(false)");
    const n = await waitNote(n0, "The session starts", "start note 4");
    await waitReply(n.t, "reply 4");
    const t = Date.now();
    relay.drop();
    const s = await stoppedAfter(t, "stopped after the drop");
    return [ok === true && /dropped/.test(s.msg), `coach: "${s.msg}" (${s.t - t} ms after the relay dropped)`];
  });

  await check("W13", "The page talks only to this laptop (never to the relay itself)", async () => {
    const outsideReq = page.requests.filter((u) => !u.startsWith(`http://127.0.0.1:${PORT}/`) && !u.startsWith("data:") && !u.startsWith("blob:"));
    const badWs = page.sockets.filter((u) => !/^ws:\/\/127\.0\.0\.1:\d+\/coach\?token=/.test(u) || u.includes(`:${relay.port}/`));
    return [outsideReq.length === 0 && badWs.length === 0,
      `${page.requests.length} requests and ${page.sockets.length} sockets from the page; to anywhere else: ${outsideReq.length + badWs.length}`];
  });

  await check("W14", "The key is never written to disk or printed", async () => {
    const hits = filesUnder(srv.data).filter((f) => readFileSync(f).includes(FAKE_KEY));
    const inLog = srv.log.join("").includes(FAKE_KEY);
    return [hits.length === 0 && !inLog, `files with the key: ${hits.length}; server log mentions it: ${inLog}`];
  });

  await check("W15", "No page errors", async () => {
    return [page.exceptions.length === 0 && page.consoleErrors.length === 0,
      `exceptions ${page.exceptions.length}${page.exceptions.length ? ": " + page.exceptions[0] : ""}; console errors ${page.consoleErrors.length}${page.consoleErrors.length ? ": " + page.consoleErrors[0] : ""}`];
  });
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
const rows = results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? "PASS" : "**FAIL**"} | ${r.detail.replace(/\|/g, "/")} |`).join("\n");
writeFileSync(join(ROOT, "proof/coach_ws_flow.md"), `# Live coach over a relay: test with a fake relay (no real key)

Run ${new Date().toISOString()} with \`node tests/coach_ws_flow.mjs\`, ${((Date.now() - t0) / 1000).toFixed(0)} s.
Fake relay (tests/fake_relay.py), Chrome's fake camera and mic, Chrome behind a dead proxy.
This checks MueKru's side only. A run against the hackathon's real relay is a separate test.

**${passed} passed, ${failed} failed.**

| # | Check | Result | What happened |
|:--|:--|:--|:--|
${rows}
`);
console.log(`\n${passed} passed, ${failed} failed. Report: proof/coach_ws_flow.md`);
process.exit(failed ? 1 : 0);
