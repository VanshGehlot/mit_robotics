// Live coach against the REAL the voice service API. Costs a little money; needs the internet.
//
//   scripts/coach_try.sh test   (with MUEKRU_COACH_BASE=https://voice.invalid; it asks for the key)
//
// No real person is filmed: Chrome's fake camera sends its test pattern, and the mic is
// muted for the whole test. Starts its own MueKru server on 8807 (--coach --simulated
// --stage, a throwaway copy of the preview data). Runs one short session: greeting, one
// trainer tick, then the session check. Records which events the voice service really sent, the
// coach's words, the time to first words and the tokens used, in proof/coach_live.md.
// The key is passed to the server only. It is never printed or written to a file.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lookup } from "node:dns/promises";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const PORT = Number(process.env.MUEKRU_COACH_LIVE_PORT || 8807);
const PREVIEW = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";
const PREVIEW_MEDIA = process.env.MUEKRU_PREVIEW_MEDIA || "/tmp/muekru_preview/media";
// Prices per million tokens for realtime-voice, from the voice service's pricing page (checked 17 Dec 2026).
const PRICE = { audio_in: 32, audio_out: 64, text_in: 4, text_out: 24, image_in: 5, cached_in: 0.4 };

if (!process.env.MUEKRU_COACH_KEY) {
  console.log("Run this through scripts/coach_try.sh test (it asks for the key). Nothing was run.");
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
const KEY = process.env.MUEKRU_COACH_KEY;
const hide = (s) => String(s).split(KEY).join("[key hidden]");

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

// Watches the real data channel: what coach.js sends (types only) and every event the voice service sends back.
const SPY = `(() => {
  const spy = { sent: [], recv: [], t0: 0 };
  const Real = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...a) {
    const pc = new Real(...a);
    window.__pc = pc;
    const make = pc.createDataChannel.bind(pc);
    pc.createDataChannel = (label, o) => {
      const dc = make(label, o);
      const send = dc.send.bind(dc);
      dc.send = (text) => {
        try {
          const e = JSON.parse(text);
          const pics = e.item && e.item.content ? e.item.content.filter((c) => c.type === 'input_image').length : 0;
          spy.sent.push({ t: Date.now(), type: e.type, pics });
        } catch (x) { /* not json */ }
        send(text);
      };
      dc.addEventListener('message', (m) => {
        try {
          const e = JSON.parse(m.data);
          const keep = { t: Date.now(), type: e.type };
          if (e.type === 'error') keep.error = e.error;
          if (e.type === 'response.output_audio_transcript.done') keep.transcript = e.transcript;
          if (e.type === 'response.done' && e.response) { keep.status = e.response.status; keep.usage = e.response.usage; }
          spy.recv.push(keep);
        } catch (x) { /* not json */ }
      });
      return dc;
    };
    return pc;
  };
  window.RTCPeerConnection.prototype = Real.prototype;
  window.__spy = spy;
})();`;

async function main() {
  const data = mkdtempSync(join(tmpdir(), "muekru-coach-live-"));
  cpSync(PREVIEW, data, { recursive: true });
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const log = [];
  const proc = spawn(PY, [join(ROOT, "app/server.py"), "--port", String(PORT), "--simulated", "--stage", "--coach"], {
    cwd: ROOT,
    env: { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: PREVIEW_MEDIA, MUEKRU_COACH_MAX_S: "120",
      MUEKRU_COACH_BASE: process.env.MUEKRU_COACH_BASE || "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (b) => log.push(b.toString()));
  proc.stderr.on("data", (b) => log.push(b.toString()));
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) break; } catch { /* not up */ }
    await sleep(100);
  }

  const profile = mkdtempSync(join(tmpdir(), "muekru-coach-live-chrome-"));
  const chrome = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1280,800",
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--mute-audio",
    "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required", "about:blank",
  ], { stdio: "ignore", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "VOICE_API_KEY" && k !== "MUEKRU_COACH_KEY")) });
  cleanups.push(() => { try { chrome.kill("SIGTERM"); } catch { /* gone */ } });
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(50);
  const [dport, dpath] = readFileSync(portFile, "utf8").split("\n");
  const cdp = await CDP.connect(`ws://127.0.0.1:${dport.trim()}${dpath.trim()}`);
  cleanups.push(() => cdp.close());
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (m, p) => cdp.send(m, p, sessionId);
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, timeout, label) => {
    const t0 = Date.now();
    for (;;) {
      let v;
      try { v = await evaluate(expr); } catch { v = undefined; }
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out (${timeout / 1000} s) waiting for: ${label}`);
      await sleep(100);
    }
  };
  for (const d of ["Page", "Runtime"]) await send(`${d}.enable`);
  await send("Page.addScriptToEvaluateOnNewDocument", { source: SPY });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/api/health` });
  await waitFor("document.readyState === 'complete' && !!window.__spy", 10000, "page");
  await evaluate(`new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/static/coach.js';
    s.onload = () => res(true); s.onerror = () => rej(new Error('coach.js did not load'));
    (document.head || document.documentElement).appendChild(s); })`);

  const out = { steps: [] };
  const t0 = Date.now();
  out.started = await evaluate(`(() => {
    window.__log = { lines: [], states: [] };
    const v = document.createElement('video'); document.body.appendChild(v);
    return MueKruCoach.start({ video: v, mic: false,
      onLine: (t, w) => __log.lines.push({ t: Date.now(), who: w, text: t }),
      onState: (s, i) => __log.states.push({ t: Date.now(), s, msg: (i && i.message) || '' }) });
  })()`);
  if (!out.started) {
    out.states = await evaluate("__log.states");
    return out;
  }
  await waitFor("__log.lines.some((l) => l.who === 'coach')", 30000, "the coach's first words");
  out.firstWordsS = ((await evaluate("__log.lines.find((l) => l.who === 'coach').t")) - t0) / 1000;
  // Where do the sound and the pictures really travel? (the live WebRTC link, not the setup call)
  out.media = await evaluate(`(async () => {
    const pc = window.__pc;
    if (!pc) return null;
    const stats = await pc.getStats();
    let pair = null;
    const remote = {};
    stats.forEach((r) => {
      if (r.type === 'remote-candidate') remote[r.id] = r;
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || !pair)) pair = r;
    });
    if (!pair) return null;
    const rc = remote[pair.remoteCandidateId] || {};
    return { address: rc.address || rc.ip || '', port: rc.port, protocol: rc.protocol, type: rc.candidateType,
      sent: pair.bytesSent, received: pair.bytesReceived };
  })()`);
  try {
    out.relayHost = new URL((process.env.MUEKRU_COACH_BASE || "https://voice.invalid").replace(/^ws/, "http")).hostname;
    out.relayIps = (await lookup(out.relayHost, { all: true })).map((a) => a.address);
  } catch { out.relayIps = []; }
  await waitFor("__log.states.length && __log.states[__log.states.length - 1].s === 'live'", 30000, "the greeting to end");

  const n1 = await evaluate("__log.lines.filter((l) => l.who === 'coach').length");
  const tick = await fetch(`http://127.0.0.1:${PORT}/api/tick`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"action":"next"}' });
  out.tickStatus = tick.status;
  await waitFor(`__log.lines.filter((l) => l.who === 'coach').length > ${n1}`, 30000, "an answer to the tick");
  await waitFor("__log.states[__log.states.length - 1].s === 'live'", 30000, "the tick answer to end");

  await evaluate("MueKruCoach.sessionCheck()");
  await waitFor("!MueKruCoach.active()", 60000, "the session check to finish");
  out.totalS = (Date.now() - t0) / 1000;
  out.lines = await evaluate("__log.lines");
  out.states = await evaluate("__log.states");
  out.usage = await evaluate("MueKruCoach.usage()");
  out.spy = await evaluate("__spy");
  out.serverLog = hide(log.join(""));
  return out;
}

let out = null, error = null;
try {
  out = await main();
} catch (e) {
  error = hide(e.message);
} finally {
  for (const f of cleanups.reverse()) { try { await f(); } catch { /* best effort */ } }
}

const u = (out && out.usage) || {};
const cost = ((u.input_audio || 0) * PRICE.audio_in + (u.output_audio || 0) * PRICE.audio_out
  + Math.max(0, (u.input_text || 0) - (u.input_cached || 0)) * PRICE.text_in + (u.output_text || 0) * PRICE.text_out
  + (u.input_image || 0) * PRICE.image_in + (u.input_cached || 0) * PRICE.cached_in) / 1e6;
const recvTypes = out && out.spy ? [...new Set(out.spy.recv.map((e) => e.type))] : [];
const errors = out && out.spy ? out.spy.recv.filter((e) => e.type === "error").map((e) => hide(JSON.stringify(e.error))) : [];
const pics = out && out.spy ? out.spy.sent.reduce((a, e) => a + e.pics, 0) : 0;
const thai = out && out.lines ? out.lines.filter((l) => l.who === "coach" && /[฀-๿]/.test(l.text)).length : 0;
const coachLines = out && out.lines ? out.lines.filter((l) => l.who === "coach") : [];
const md = `# Live coach with the real the voice service API

Run ${new Date().toISOString()} with \`node tests/coach_live.mjs\`. Fake camera (Chrome test pattern), mic muted.
${error ? `\n**Stopped with an error:** ${error}\n` : ""}
- Started: ${out ? out.started : "no"}; time to the coach's first words: ${out && out.firstWordsS ? out.firstWordsS.toFixed(1) + " s" : "n/a"}; whole run ${out && out.totalS ? out.totalS.toFixed(0) + " s" : "n/a"}
- Trainer tick: ${out ? out.tickStatus : "n/a"}; coach replies: ${coachLines.length}, in Thai: ${thai}
- Pictures sent: ${pics}; errors from the voice service: ${errors.length ? errors.join("; ") : "none"}
- Tokens: ${JSON.stringify(u)}
- Cost of this run at list price: about $${cost.toFixed(3)}
- Event types the voice service sent: ${recvTypes.join(", ")}
- Setup went to: ${(out && out.relayHost) || "voice.invalid"} (${out && out.relayIps ? out.relayIps.join(", ") : ""})
- Sound and pictures travelled over WebRTC (always encrypted) to: ${out && out.media ? `${out.media.address}:${out.media.port} ${out.media.protocol} (${out.media.type}), sent ${out.media.sent} B, received ${out.media.received} B` : "n/a"}${out && out.media && out.relayIps && out.relayIps.length ? (out.relayIps.includes(out.media.address) ? ", which IS the relay" : ", which is NOT the relay's address") : ""}

## What the coach said

${coachLines.map((l, i) => `${i + 1}. ${l.text}`).join("\n") || "(nothing)"}

## States

${out && out.states ? out.states.map((s) => s.s + (s.msg ? ` (${s.msg})` : "")).join(" > ") : "n/a"}
`;
writeFileSync(join(ROOT, "proof/coach_live.md"), hide(md));
console.log(hide(md));
process.exit(error || !out || !out.started ? 1 : 0);
