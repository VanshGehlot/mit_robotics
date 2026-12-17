// Live coach test (app/static/coach.js + app/coach.py), with no the voice service and no real key.
//
//   node tests/coach_flow.mjs
//
// Starts its own MueKru server on 8806 (--coach --simulated --stage, on a throwaway copy of
// the preview data) and a fake the voice service on a random port (tests/fake_voice.mjs). Drives
// coach.js in headless Chrome with a fake WebRTC connection (tests/coach_fake.js) and Chrome's
// fake camera and mic, so no real person is filmed. Chrome runs behind a dead proxy, so
// nothing can reach the internet. Writes proof/coach_flow.md, then stops everything it started.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeVoiceService } from "./fake_voice.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const PORT = Number(process.env.MUEKRU_COACH_TEST_PORT || 8806);
const PREVIEW = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";
const PREVIEW_MEDIA = process.env.MUEKRU_PREVIEW_MEDIA || "/tmp/muekru_preview/media";
const FAKE_KEY = "sk-fake-coach-test-key-9999";
const MAX_S = 12;
const RATE_GAP = 3200; // the server allows one coach start every 3 seconds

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
async function startServer(fakeUrl) {
  let busy = false;
  try {
    await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(500) });
    busy = true;
  } catch { /* free */ }
  if (busy) throw new Error(`port ${PORT} is busy; set MUEKRU_COACH_TEST_PORT to a free port`);
  const data = mkdtempSync(join(tmpdir(), "muekru-coach-data-"));
  cpSync(PREVIEW, data, { recursive: true });
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const log = [];
  const proc = spawn(PY, [join(ROOT, "app/server.py"), "--port", String(PORT), "--simulated", "--stage", "--coach"], {
    cwd: ROOT,
    env: { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: PREVIEW_MEDIA, VOICE_API_KEY: FAKE_KEY,
      MUEKRU_COACH_BASE: fakeUrl, MUEKRU_COACH_MAX_S: String(MAX_S) },
    stdio: ["ignore", "pipe", "pipe"],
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
  const profile = mkdtempSync(join(tmpdir(), "muekru-coach-chrome-"));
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

// ---------------------------------------------------------------- the test
async function main() {
  const fake = await startFakeVoiceService();
  cleanups.push(() => fake.close());
  const srv = await startServer(fake.url);
  const cdp = await launchChrome();
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  for (const d of ["Page", "Runtime", "Network", "Log"]) await page.send(`${d}.enable`);
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: readFileSync(join(ROOT, "tests/coach_fake.js"), "utf8") });
  await page.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/api/health` });
  await page.waitFor(`document.readyState === 'complete' && !!window.__coachFake`, 10000, "blank page with the fake");
  await page.eval(`new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = '/static/coach.js';
    s.onload = () => res(true);
    s.onerror = () => rej(new Error('coach.js did not load'));
    (document.head || document.documentElement).appendChild(s);
  })`);
  await page.eval(`(() => {
    window.__log = { lines: [], states: [] };
    const v = document.createElement('video');
    v.id = 'cam';
    document.body.appendChild(v);
    window.__start = (mic) => MueKruCoach.start({ video: v, mic,
      onLine: (t, w) => __log.lines.push({ who: w, text: t }),
      onState: (s, i) => __log.states.push({ s, msg: (i && (i.message || i.partial)) || '', fatal: !!(i && i.fatal),
        mic: i ? i.mic : undefined, max_s: i ? i.max_s : undefined }) });
    window.__notes = () => __coachFake.sent.filter((e) => e.type === 'conversation.item.create').map((e) => {
      const t = e.item.content.find((c) => c.type === 'input_text') || {};
      const im = e.item.content.find((c) => c.type === 'input_image') || {};
      return { role: e.item.role, text: t.text || '', img: (im.image_url || '').slice(0, 23), imgLen: (im.image_url || '').length };
    });
    window.__creates = () => __coachFake.sent.filter((e) => e.type === 'response.create').length;
    window.__last = () => __log.states[__log.states.length - 1] || {};
    window.__lastStream = () => __coachFake.streams[__coachFake.streams.length - 1];
    return true;
  })()`);

  const notes = () => page.eval("__notes()");
  const lastState = () => page.eval("__last()");
  const finishReply = async (text) => {
    await page.eval(`__coachFake.reply(${JSON.stringify(text)})`);
    await page.eval("__coachFake.audioDone()");
    await sleep(60);
  };
  const waitNote = async (from, needle, label, timeout = 4000) => {
    await page.waitFor(`__notes().slice(${from}).some((n) => n.text.includes(${JSON.stringify(needle)}))`, timeout, label);
    return (await notes()).slice(from);
  };
  const startAgain = async (mic) => {
    await sleep(RATE_GAP);
    const n0 = (await notes()).length;
    const ok = await page.eval(`__start(${mic})`);
    if (ok) await waitNote(n0, "The session starts", "start note");
    return ok;
  };
  const isJpeg = (n) => n.img === "data:image/jpeg;base64," && n.imgLen > 1000 && n.imgLen < 200_000;

  async function check(id, name, fn) {
    try {
      const [ok, detail] = await fn();
      record(id, name, !!ok, detail);
    } catch (e) {
      record(id, name, false, `error: ${e.message}`);
    }
  }

  const coachStep = (await api("/api/coach/step")).json;
  const labels = (await api("/api/labels")).json;
  const stageIds = coachStep.steps.map((s) => s.id);
  const outside = (labels.steps || []).filter((s) => !stageIds.includes(s.id)).map((s) => s.en).filter(Boolean);

  await check("C1", "The coach is ready only on a --coach server with a key", async () => {
    const c = (await api("/api/state")).json.coach;
    return [c.enabled && c.ready && c.provider === "the voice service" && c.max_s === MAX_S,
      `coach ${JSON.stringify(c)}`];
  });

  await check("C2", "Start: a 2 minute secret from the server, then WebRTC with that secret only", async () => {
    const ok = await page.eval("__start(true)");
    await waitNote(0, "The session starts", "start note");
    const secrets = fake.calls.filter((c) => c.path === "/v1/realtime/client_secrets");
    const connects = fake.calls.filter((c) => c.path === "/v1/realtime/calls");
    const body = JSON.parse(secrets[0].body);
    const instr = body.session.instructions;
    const states = (await page.eval("__log.states")).map((x) => x.s);
    const live = (await page.eval("__log.states")).find((x) => x.s === "live") || {};
    const pageText = await page.eval("JSON.stringify(window.__coachFake) + JSON.stringify(window.__log) + document.documentElement.outerHTML");
    const stageIn = coachStep.steps.every((s) => instr.includes(s.en));
    const outsideOut = outside.every((t) => !instr.includes(t));
    const good = ok === true && secrets.length === 1 && secrets[0].auth === `Bearer ${FAKE_KEY}`
      && body.expires_after.seconds === 120 && body.session.output_modalities[0] === "audio"
      && body.session.audio.input.turn_detection.create_response === false
      && connects.length === 1 && connects[0].auth === "Bearer ek_fake_client_secret"
      && connects[0].type.startsWith("application/sdp") && connects[0].body.includes("fake-offer")
      && states.slice(0, 3).join(",") === "asking,connecting,live" && live.mic === true && live.max_s === MAX_S
      && !pageText.includes(FAKE_KEY) && stageIn && outsideOut && instr.includes("Never say a step is passed");
    return [good, `start() ${ok}; server asked the voice service for a secret ${secrets.length}x with the server key, `
      + `expires ${body.expires_after.seconds} s, model ${body.session.model}, auto replies off; browser connected `
      + `${connects.length}x with the short secret (${connects[0].type}); states ${states.join(" > ")}; `
      + `instructions name the ${coachStep.steps.length} stage steps (${stageIn}) and none of the other ${outside.length} (${outsideOut}); `
      + `server key on the page: ${pageText.includes(FAKE_KEY)}`];
  });

  await check("C3", "Only the mic streams; pictures are single stills", async () => {
    const tracks = await page.eval("__coachFake.tracks");
    const n = await notes();
    const creates = await page.eval("__creates()");
    return [JSON.stringify(tracks) === '["audio"]' && n.length === 1 && n[0].imgLen === 0 && creates === 1,
      `tracks sent live: ${JSON.stringify(tracks)} (no video track); the greeting has no picture: "${n[0].text.slice(0, 70)}...", `
      + `answers asked: ${creates}`];
  });

  await check("C4", "A reply shows as a line; Speaking lasts until the voice ends", async () => {
    const text = "สวัสดีครับ เริ่มที่ขั้นตอนแรกได้เลย";
    await page.eval(`__coachFake.reply(${JSON.stringify(text)})`);
    await sleep(80);
    const during = await lastState();
    const lines = await page.eval("__log.lines");
    await page.eval("__coachFake.audioDone()");
    await sleep(60);
    const after = await lastState();
    const u = await page.eval("MueKruCoach.usage()");
    const good = during.s === "speaking" && after.s === "live" && lines.some((l) => l.who === "coach" && l.text === text)
      && u.responses === 1 && u.input_tokens === 100 && u.input_image === 20 && u.output_audio === 40;
    return [good, `after the reply: "${during.s}", after the voice ended: "${after.s}"; line: ${JSON.stringify(lines[lines.length - 1])}; `
      + `usage ${JSON.stringify(u)}`];
  });

  await check("C5", "Trainer tick: one note with a fresh picture, never a pass", async () => {
    const n0 = (await notes()).length;
    const c0 = await page.eval("__creates()");
    const r = await api("/api/tick", "POST", { action: "next" });
    const added = await waitNote(n0, "The trainer ticked step", "tick note");
    await sleep(900);
    const all = (await notes()).slice(n0);
    const c1 = await page.eval("__creates()");
    await finishReply("ดีมากครับ ต่อไปขั้นตอนที่สอง");
    return [r.status === 200 && all.length === 1 && isJpeg(added[0]) && added[0].text.includes("Do not say they passed") && c1 === c0 + 1,
      `tick ${r.status}; notes added: ${all.length}: "${added[0].text.slice(0, 90)}..."; picture ${Math.round(added[0].imgLen / 1024)} KB; answers asked +${c1 - c0}`];
  });

  await check("C6", "Step change: one note with a fresh picture", async () => {
    const st = (await api("/api/coach/step")).json;
    const delta = st.index < st.total ? 1 : -1;
    const n0 = (await notes()).length;
    const r = await api("/api/step", "POST", { delta });
    const added = await waitNote(n0, "The learner is now on step", "step note");
    await sleep(900);
    const all = (await notes()).slice(n0);
    await finishReply("ต่อไปขันสกรูให้แน่น");
    return [r.status === 200 && all.length === 1 && isJpeg(added[0]),
      `step ${delta > 0 ? "+1" : "-1"} ${r.status}; note: "${added[0].text.slice(0, 90)}..."; notes added ${all.length}`];
  });

  await check("C7", "Language change: a note with no picture", async () => {
    const n0 = (await notes()).length;
    const r1 = await api("/api/language", "POST", { language: "my" });
    const a = await waitNote(n0, "speak only Burmese", "Burmese note");
    await finishReply("ok");
    const n1 = (await notes()).length;
    const r2 = await api("/api/language", "POST", { language: "th" });
    const b = await waitNote(n1, "speak only Thai", "Thai note");
    await finishReply("ok");
    return [r1.status === 200 && r2.status === 200 && a[0].img === "" && b[0].img === "",
      `"${a[0].text}" (picture: ${a[0].img ? "yes" : "no"}); "${b[0].text}" (picture: ${b[0].img ? "yes" : "no"})`];
  });

  await check("C8", "One answer at a time: a tick during a reply waits for it", async () => {
    await page.eval("__coachFake.emit({ type: 'response.created', response: { id: 'busy' } })");
    const c0 = await page.eval("__creates()");
    const n0 = (await notes()).length;
    await api("/api/tick", "POST", { action: "next" });
    await waitNote(n0, "The trainer ticked step", "tick note while busy");
    await sleep(300);
    const c1 = await page.eval("__creates()");
    await page.eval("__coachFake.emit({ type: 'response.done', response: { id: 'busy' } })");
    await sleep(120);
    const c2 = await page.eval("__creates()");
    await finishReply("ok");
    return [c1 === c0 && c2 === c0 + 1, `answers asked while busy: +${c1 - c0}; after the reply ended: +${c2 - c0}`];
  });

  await check("C9", "Mic switch mutes the real track", async () => {
    const a = await page.eval("MueKruCoach.mic(false)");
    const ea = await page.eval("__lastStream().getAudioTracks()[0].enabled");
    const b = await page.eval("MueKruCoach.mic(true)");
    const eb = await page.eval("__lastStream().getAudioTracks()[0].enabled");
    return [a === false && ea === false && b === true && eb === true, `mic(false) -> ${a}, track enabled ${ea}; mic(true) -> ${b}, track enabled ${eb}`];
  });

  await check("C10", "The learner speaks: Listening, then an answer with a fresh picture", async () => {
    await page.eval("__coachFake.emit({ type: 'input_audio_buffer.speech_started' })");
    await sleep(50);
    const s = await lastState();
    const n0 = (await notes()).length;
    await page.eval("__coachFake.emit({ type: 'input_audio_buffer.committed' })");
    const added = await waitNote(n0, "The learner just spoke", "speech note");
    await finishReply("ครับ ลองหมุนช้าๆ");
    return [s.s === "listening" && isJpeg(added[0]), `state while talking: "${s.s}"; note: "${added[0].text.slice(0, 60)}...", picture ${Math.round(added[0].imgLen / 1024)} KB`];
  });

  await check("C11", "Session check: spoken summary, stops after the last words, camera and mic released", async () => {
    const n0 = (await notes()).length;
    const ok = await page.eval("MueKruCoach.sessionCheck()");
    const added = await waitNote(n0, "Give a short session check", "check note");
    const s0 = await lastState();
    await page.eval(`__coachFake.reply("ขั้นตอนที่สามดีมาก ขั้นตอนที่สี่ลองอีกครั้ง")`);
    await sleep(1600);
    const stillOn = await page.eval("MueKruCoach.active()");
    await page.eval("__coachFake.audioDone()");
    await page.waitFor("!MueKruCoach.active()", 4000, "stop after the check");
    const end = await lastState();
    const lines = await page.eval("__log.lines");
    const released = await page.eval("__lastStream().getTracks().every((t) => t.readyState === 'ended')");
    const closed = await page.eval("__coachFake.closed");
    const camOff = await page.eval("document.getElementById('cam').srcObject === null");
    const good = ok === true && isJpeg(added[0]) && s0.s === "checking" && stillOn === true && end.s === "stopped"
      && end.msg === "Session check done. The coach stopped." && lines[lines.length - 1].who === "note"
      && released && closed >= 1 && camOff;
    return [good, `state "${s0.s}"; still on while the voice played: ${stillOn}; then "${end.s}": "${end.msg}"; `
      + `camera and mic ended: ${released}; connection closed: ${closed}; preview cleared: ${camOff}`];
  });

  await check("C12", "Reset (next learner) stops it; mic off from the start", async () => {
    const ok = await startAgain(false);
    const live = (await page.eval("__log.states")).filter((x) => x.s === "live").pop() || {};
    const micTrack = await page.eval("__lastStream().getAudioTracks()[0].enabled");
    const r = await api("/api/reset", "POST", {});
    await page.waitFor("!MueKruCoach.active()", 4000, "stop on reset");
    const end = await lastState();
    return [ok && live.mic === false && micTrack === false && r.status === 200 && /A new run started/.test(end.msg),
      `start(mic off): live with mic ${live.mic}, track enabled ${micTrack}; reset ${r.status}; "${end.s}": "${end.msg}"`];
  });

  await check("C13", "Teach people off stops it, blocks a new session and hides the step text", async () => {
    const ok = await startAgain(true);
    const off = await api("/api/consent", "POST", { kind: "lesson", value: false });
    await page.waitFor("!MueKruCoach.active()", 4000, "stop on lesson closed");
    const end = await lastState();
    const st = (await api("/api/state")).json.coach;
    const sess = await api("/api/coach/session", "POST", { learner_ok: true });
    const step = (await api("/api/coach/step")).json;
    const on = await api("/api/consent", "POST", { kind: "lesson", value: true });
    const st2 = (await api("/api/state")).json.coach;
    const good = ok && off.status === 200 && /The lesson is closed/.test(end.msg) && st.ready === false
      && sess.status === 409 && step.steps.length === 0 && step.en === "" && on.status === 200 && st2.ready === true;
    return [good, `off ${off.status} -> "${end.msg}"; coach ready ${st.ready}; new session ${sess.status} "${sess.json && sess.json.error}"; `
      + `step text "${step.en}", ${step.steps.length} steps; back on ${on.status}, ready ${st2.ready}`];
  });

  await check("C14", "A short drop is ridden out; a real drop stops it", async () => {
    const ok = await startAgain(true);
    await page.eval("__coachFake.drop('disconnected')");
    await sleep(1000);
    await page.eval("__coachFake.drop('connected')");
    await sleep(5200);
    const survived = await page.eval("MueKruCoach.active()");
    await page.eval("__coachFake.drop('failed')");
    await page.waitFor("!MueKruCoach.active()", 3000, "stop on failed");
    const end = await lastState();
    return [ok && survived && /connection to the voice service dropped/.test(end.msg),
      `1 s drop then back: still on ${survived}; failed: "${end.msg}"`];
  });

  await check("C15", "Time limit, and nothing is sent while nothing happens", async () => {
    const ok = await startAgain(true);
    const t0 = Date.now();
    const sent0 = await page.eval("__coachFake.sent.length");
    await page.waitFor("!MueKruCoach.active()", (MAX_S + 4) * 1000, "time limit");
    const secs = (Date.now() - t0) / 1000;
    const sent1 = await page.eval("__coachFake.sent.length");
    const end = await lastState();
    return [ok && sent1 === sent0 && end.msg === `The coach stopped after ${MAX_S} seconds, as planned.` && secs > MAX_S - 2 && secs < MAX_S + 3,
      `stopped after ${secs.toFixed(1)} s: "${end.msg}"; events sent while idle: ${sent1 - sent0}`];
  });

  await check("C16", "the voice service refuses the key: clear message, key hidden, camera released", async () => {
    fake.state.secretStatus = 401;
    await sleep(RATE_GAP);
    const ok = await page.eval("__start(true)");
    fake.state.secretStatus = 200;
    const states = await page.eval("__log.states");
    const err = states.filter((x) => x.s === "error").pop() || {};
    const end = states[states.length - 1];
    const released = await page.eval("__lastStream().getTracks().every((t) => t.readyState === 'ended')");
    return [ok === false && err.fatal && /the voice service refused/.test(err.msg) && err.msg.includes("[key hidden]") && !/sk-fake/.test(err.msg)
      && end.s === "stopped" && released, `start() ${ok}; error: "${err.msg}"; then "${end.s}"; camera and mic ended: ${released}`];
  });

  await check("C17", "The WebRTC step fails: clear message, camera released", async () => {
    fake.state.connectStatus = 500;
    await sleep(RATE_GAP);
    const ok = await page.eval("__start(true)");
    fake.state.connectStatus = 200;
    const states = await page.eval("__log.states");
    const err = states.filter((x) => x.s === "error").pop() || {};
    const released = await page.eval("__lastStream().getTracks().every((t) => t.readyState === 'ended')");
    const active = await page.eval("MueKruCoach.active()");
    return [ok === false && /did not accept the connection \(500\)/.test(err.msg) && released && !active,
      `start() ${ok}; error: "${err.msg}"; camera and mic ended: ${released}; active ${active}`];
  });

  await check("C18", "Privacy: pictures only on events, the page talks only to this laptop", async () => {
    const all = await notes();
    const withPic = all.filter((n) => n.img);
    const kinds = [...new Set(withPic.map((n) => n.text.replace(/^\[Note from MueKru\] /, "").split(/[.:]/)[0]))];
    const outsideReq = page.requests.filter((u) => !u.startsWith(`http://127.0.0.1:`) && !u.startsWith("data:") && !u.startsWith("blob:"));
    const secretsWithPics = fake.calls.filter((c) => c.body.includes("data:image"));
    const roles = [...new Set(all.map((n) => n.role))];
    return [outsideReq.length === 0 && secretsWithPics.length === 0 && withPic.every(isJpeg),
      `${all.length} notes, ${withPic.length} with a picture, on: ${kinds.join(" / ")}; page requests outside 127.0.0.1: ${outsideReq.length}; `
      + `pictures sent through the server: ${secretsWithPics.length}; roles ${roles.join(",")}`];
  });

  await check("C19", "The key is never written to disk or printed", async () => {
    const hits = filesUnder(srv.data).filter((f) => readFileSync(f).includes(FAKE_KEY));
    const inLog = srv.log.join("").includes(FAKE_KEY);
    return [hits.length === 0 && !inLog, `files with the key: ${hits.length}; server log mentions it: ${inLog}`];
  });

  await check("C20", "No page errors", async () => {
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
writeFileSync(join(ROOT, "proof/coach_flow.md"), `# Live coach test (no the voice service, no real key)

Run ${new Date().toISOString()} with \`node tests/coach_flow.mjs\`, ${((Date.now() - t0) / 1000).toFixed(0)} s.
Fake the voice service, fake WebRTC connection, Chrome's fake camera and mic, Chrome behind a dead proxy.
This checks MueKru's side only. A real session with the voice service is a separate test.

**${passed} passed, ${failed} failed.**

| # | Check | Result | What happened |
|:--|:--|:--|:--|
${rows}
`);
console.log(`\n${passed} passed, ${failed} failed. Report: proof/coach_flow.md`);
process.exit(failed ? 1 : 0);
