#!/usr/bin/env node
// Records the Add a recording page (/onboard) as a silent 1920x1080, 30 fps H.264 MP4.
//
//   node scripts/record_onboard.mjs --port 8833 --out proof/onboard_video.mp4
//
// It picks a sample video, then walks the 8 steps: Video, Consent, Hands, Languages,
// Transcribe, Check, Review, Ready. It never types into the Consent step: those answers
// are the worker's. It adds one recording and approves its steps, so run it only on a
// throwaway rehearsal copy, never on 8790 or 8791.
//
// Options
//   --port N       app server to record (a rehearsal copy)
//   --out FILE     output file (default proof/onboard_video.mp4)
//   --pace X       multiply every pause (default 1)
//   --sample N     which sample card to pick, 0 to 3 (default 1)
//   --langs a,b    languages to pick on step 4 (default th,my,ja,hi,vi)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FPS = 30;
const cleanups = [];
const stop = () => { while (cleanups.length) { try { cleanups.pop()(); } catch { /* best effort */ } } };
process.on("SIGINT", () => { stop(); process.exit(130); });

function parseArgs(argv) {
  const o = { port: 0, out: "proof/onboard_video.mp4", pace: 1, approve: false, watermark: "", testsPage: true, allowLive: false, sample: 1, langs: "th,my,ja,hi,vi" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--port") o.port = Number(val());
    else if (a === "--out") o.out = val();
    else if (a === "--pace") o.pace = Number(val());
    else if (a === "--sample") o.sample = Number(val());
    else if (a === "--langs") o.langs = val();
    else if (a === "--approve") o.approve = true;
    else if (a === "--watermark") o.watermark = val();
    else if (a === "--no-tests-page") o.testsPage = false;
    else if (a === "--allow-live") o.allowLive = true;
    else if (a === "-h" || a === "--help") { console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 22).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
    else throw new Error(`unknown option ${a}`);
  }
  if (!Number.isInteger(o.port) || o.port <= 0) throw new Error("--port must be a number");
  if (!(o.pace > 0)) throw new Error("--pace must be above 0");
  return o;
}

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
      ws.addEventListener("error", () => rej(new Error("could not connect to Chrome")), { once: true });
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
  t: ["t", "KeyT", 84], c: ["c", "KeyC", 67], g: ["g", "KeyG", 71], r: ["r", "KeyR", 82], e: ["e", "KeyE", 69],
  esc: ["Escape", "Escape", 27, true],
  1: ["1", "Digit1", 49], 2: ["2", "Digit2", 50], 3: ["3", "Digit3", 51], 4: ["4", "Digit4", 52], 5: ["5", "Digit5", 53],
  6: ["6", "Digit6", 54], o: ["o", "KeyO", 79], comma: [",", "Comma", 188], period: [".", "Period", 190],
};

// Turns screencast frames (which arrive only when the screen changes) into a steady 30 fps stream.
class CfrWriter {
  constructor(stdin) { this.stdin = stdin; this.t0 = null; this.slot = 0; this.last = null; this.received = 0; this.peak = 0; }
  push(buf, ts) {
    this.received++;
    if (this.t0 === null) { this.t0 = ts; this.last = buf; return; }
    this.fill(ts);
    this.last = buf;
  }
  fill(until) {
    while (this.slot / FPS < until - this.t0) {
      this.stdin.write(this.last);
      this.slot++;
      this.peak = Math.max(this.peak, this.stdin.writableLength);
    }
  }
  finish(endTs) {
    if (!this.last) return;
    this.fill(endTs);
    if (this.slot === 0) { this.stdin.write(this.last); this.slot++; }
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const base = `http://127.0.0.1:${o.port}`;
  const out = resolve(o.out);

  let health;
  try { health = await (await fetch(`${base}/api/health`)).json(); } catch {
    throw new Error(`no MueKru server on port ${o.port}. Start one first, e.g. ./run.sh --rehearsal --no-open`);
  }
  if (o.port === 8790 || o.port === 8791) throw new Error("record a throwaway copy, never 8790 or 8791");
  if (health.mode !== "rehearsal") {
    throw new Error(`the server on port ${o.port} is in ${health.mode} mode, so this run would count as a real learner. Start it with --rehearsal, or pass --allow-live`);
  }
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) throw new Error("ffmpeg not found");
  mkdirSync(dirname(out), { recursive: true });
  const H = (s) => s * o.pace * 1000;
  const api = async (path, method = "GET", body) => (await fetch(`${base}${path}`, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
  })).json();

  // ---- Chrome
  const profile = mkdtempSync(`${tmpdir()}/muekru-rec-chrome-`);
  const chrome = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1920,1080",
    "--proxy-server=127.0.0.1:9", "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--mute-audio",
    "about:blank",
  ], { stdio: "ignore" });
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  cleanups.push(() => chrome.kill("SIGTERM"));
  const portFile = `${profile}/DevToolsActivePort`;
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(50);
  if (!existsSync(portFile)) throw new Error("Chrome did not start");
  const [dport, dpath] = readFileSync(portFile, "utf8").split("\n");
  const cdp = await CDP.connect(`ws://127.0.0.1:${dport.trim()}${dpath.trim()}`);
  cleanups.push(() => cdp.close());
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (m, p) => cdp.send(m, p, sessionId);
  const errors = [];
  cdp.handlers.add((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails.text);
  });
  for (const d of ["Page", "Runtime"]) await send(`${d}.enable`);
  await send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  if (o.watermark) {
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      const add = () => { if (document.getElementById('__rec_wm')) return;
        const d = document.createElement('div'); d.id = '__rec_wm'; d.textContent = ${JSON.stringify(o.watermark)};
        Object.assign(d.style, { position: 'fixed', left: '50%', bottom: '12px', transform: 'translateX(-50%)', zIndex: '2147483647',
          font: '600 20px "Bai Jamjuree", system-ui, sans-serif', color: '#fff', background: 'rgba(179, 42, 68, 0.92)',
          padding: '6px 16px', borderRadius: '6px', pointerEvents: 'none', whiteSpace: 'nowrap' });
        document.body.appendChild(d); };
      if (document.body) add(); else document.addEventListener('DOMContentLoaded', add);
    })();` });
  }
  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, timeout = 8000, label = expression) => {
    const t0 = Date.now();
    for (;;) {
      try { if (await evalJs(expression)) return; } catch { /* page loading */ }
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${label}`);
      await sleep(50);
    }
  };
  const key = async (name, shift = false) => {
    const [k, code, vk, noText] = KEYS[name];
    const kk = shift ? k.toUpperCase() : k;
    const mods = shift ? 8 : 0;
    const down = { type: noText ? "rawKeyDown" : "keyDown", key: kk, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods };
    if (!noText) Object.assign(down, { text: kk, unmodifiedText: kk });
    await send("Input.dispatchKeyEvent", down);
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: kk, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods });
  };
  // ---- helpers for this page
  const ring = async (sel, idx = 0) => {
    // show a ring on the control about to be pressed, then press it
    const ok = await evalJs(`(() => { const el = document.querySelectorAll(${JSON.stringify(sel)})[${idx}]; if (!el) return false;
      el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); const d = document.createElement('div');
      Object.assign(d.style, { position: 'fixed', left: (r.left - 6) + 'px', top: (r.top - 6) + 'px', width: (r.width + 12) + 'px', height: (r.height + 12) + 'px',
        border: '3px solid #b32a44', borderRadius: '10px', zIndex: '2147483647', pointerEvents: 'none', boxSizing: 'border-box' });
      document.body.appendChild(d); setTimeout(() => d.remove(), 650); return true; })()`);
    if (!ok) return false;
    await sleep(H(0.6));
    await evalJs(`document.querySelectorAll(${JSON.stringify(sel)})[${idx}].click(), true`);
    return true;
  };
  const stepNow = `Number((location.hash.match(/step=(\\d)/) || [])[1] || 0)`;
  const goStep = async (n) => {
    const can = await evalJs(`(() => { const b = document.getElementById('btn-next'); return !!b && !b.disabled && b.offsetParent !== null; })()`);
    if (can) { await ring("#btn-next"); try { await waitFor(`${stepNow} === ${n}`, 2500, `step ${n}`); return; } catch { /* fall through */ } }
    await evalJs(`(() => { const h = location.hash.replace(/step=\\d/, 'step=${n}'); location.hash = h; return true; })()`);
    await waitFor(`${stepNow} === ${n}`, 8000, `step ${n}`);
  };
  const playCard = () => evalJs(`(() => { const v = document.querySelector('#step-card video'); if (v) { v.muted = true; v.currentTime = 0; v.play().catch(() => {}); } return !!v; })()`);

  await send("Page.navigate", { url: `${base}/` });
  await waitFor("!!document.querySelector('.tn-tabs a[href=\"/onboard\"]')", 15000, "the trainer page");
  await sleep(2500);

  // ---- ffmpeg and screencast
  const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-",
    "-vf", "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-r", String(FPS), "-movflags", "+faststart", out],
  { stdio: ["pipe", "ignore", "pipe"] });
  let ffErr = "";
  ff.stderr.on("data", (b) => { ffErr += b.toString(); });
  const ffDone = new Promise((res) => ff.on("close", res));
  cleanups.push(() => { if (ff.exitCode === null) ff.kill("SIGTERM"); });
  const writer = new CfrWriter(ff.stdin);
  let clockOffset = null;
  cdp.handlers.add((msg) => {
    if (msg.sessionId !== sessionId || msg.method !== "Page.screencastFrame") return;
    const p = msg.params;
    send("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => {});
    const now = Date.now() / 1000;
    const ts = p.metadata && p.metadata.timestamp ? p.metadata.timestamp : now;
    if (clockOffset === null) clockOffset = now - ts;
    writer.push(Buffer.from(p.data, "base64"), ts);
  });
  await send("Page.startScreencast", { format: "jpeg", quality: 85, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  const t0 = Date.now();
  const mark = (what) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s  ${what}`);

  // ---- the walk: trainer page, then the 7 steps of Add a recording
  mark("Trainer page (Recordings)");
  await sleep(H(4));
  await ring('.tn-tabs a[href="/onboard"]');
  await waitFor("document.querySelectorAll('#sample-grid .sample').length === 4", 15000, "the 4 sample cards");
  await waitFor("[...document.querySelectorAll('#sample-grid img')].every((i) => i.complete && i.naturalWidth > 0)", 8000, "thumbnails").catch(() => {});
  mark("Add a recording: upload on the left, 4 samples on the right");
  await sleep(H(4.5));
  const title = (await evalJs(`document.querySelectorAll('#sample-grid .sample')[${o.sample}].innerText`)).split("\n")[0];
  await ring("#sample-grid .sample", o.sample);
  await waitFor("/^#rec=[^&]+&step=1$/.test(location.hash) && !!document.querySelector('#step-card video')", 40000, "the new recording on step 1");
  const rid = decodeURIComponent(await evalJs(`location.hash.match(/rec=([^&]+)/)[1]`));
  mark(`1 Video: picked "${title}" (${rid})`);
  await sleep(H(1.2));
  await playCard();
  await sleep(H(6));

  await goStep(2);
  await sleep(H(1.2));
  await playCard();
  mark("2 Consent and hands: shown, nothing typed");
  await sleep(H(8));

  await goStep(3);
  await waitFor("document.querySelectorAll('#lang-groups .lang-opt').length >= 10", 8000, "language options");
  await sleep(H(3));
  if (await evalJs(`!!document.getElementById('btn-save-langs') && !document.getElementById('btn-save-langs').disabled && document.getElementById('btn-save-langs').offsetParent !== null`)) await ring("#btn-save-langs");
  mark("3 Languages: " + (await evalJs("document.querySelectorAll('#lang-groups .lang-opt.on').length")) + " chosen");
  await sleep(H(3.5));

  await goStep(4);
  await waitFor("!!document.getElementById('eg')", 8000, "the MueKru engine step");
  mark("4 MueKru engine: running");
  await waitFor("document.getElementById('eg').classList.contains('done')", 20000, "the engine to finish");
  mark("4 MueKru engine: " + (await evalJs(`[...document.querySelectorAll('#eg-rows .eg-row')].map((r) => r.innerText.replace(/\s+/g, ' ')).join(' | ')`)).slice(0, 260));
  await sleep(H(3.5));

  await goStep(5);
  await waitFor("document.querySelectorAll('#srows .srow').length > 0", 8000, "lesson rows");
  await sleep(H(1.2));
  await playCard();
  mark("5 Lesson: " + (await evalJs("document.querySelectorAll('#srows .srow').length")) + " steps");
  await sleep(H(8.5));

  await goStep(6);
  mark("6 Robot lab");
  await sleep(H(9.5));

  await goStep(7);
  await sleep(H(1.5));
  mark("7 Ready: " + (await evalJs(`document.querySelector('#step-card').innerText.replace(/\s+/g, ' ').slice(0, 160)`)));
  await sleep(H(9));

  // ---- finish
  await send("Page.stopScreencast");
  const endTs = Date.now() / 1000 - (clockOffset ?? 0);
  writer.finish(endTs);
  ff.stdin.end();
  const code = await ffDone;
  mark("stopped");
  stop();
  if (code !== 0) throw new Error(`ffmpeg failed (${code}): ${ffErr.trim().split("\n").slice(-3).join(" | ")}`);
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", out], { encoding: "utf8" });
  const info = JSON.parse(probe.stdout || "{}");
  const dur = Number((info.format || {}).duration || 0);
  console.log(`\nSaved ${o.out}: ${Math.floor(dur / 60)}:${String(Math.round(dur % 60)).padStart(2, "0")}, ${(info.streams || [{}])[0].width}x${(info.streams || [{}])[0].height}, ${(statSync(out).size / 1e6).toFixed(1)} MB`);
  console.log(`Screencast frames received: ${writer.received}; page errors: ${errors.length}`);
  if (errors.length) console.log(errors.slice(0, 5).join("\n"));
}

main().catch((e) => { stop(); console.error(`record_onboard: ${e.message}`); process.exit(1); });
