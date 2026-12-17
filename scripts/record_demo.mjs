#!/usr/bin/env node
// Records a scripted MueKru demo run as a silent 1920x1080, 30 fps H.264 MP4, for a backup video.
//
//   ./run.sh --rehearsal --no-open                       (in another terminal)
//   node scripts/record_demo.mjs --port 8790 --out proof/backup_demo.mp4
//
// It follows DEMO.md: 1 Recording, 2 Review, 3 Learn (slow motion, every step ticked),
// 4 Robot lab (orbit, robot hand, then C: the worker says no, C again), 5 Worker, 6 Thanks.
// Before his signed answers are in, the robot side cannot open. For a practice video, record
// a throwaway copy started with --simulated (it shows a Simulated tag and never exports).
//
// Options
//   --port N          app server to record (default 8790)
//   --out FILE        output file (default proof/backup_demo.mp4)
//   --pace X          multiply every pause, e.g. 1.3 for a slower video (default 1)
//   --approve         on screen 2, approve every step and save. Practice recordings only:
//                     on real data a person must approve the steps.
//   --watermark TEXT  print a label on every frame
//   --no-tests-page   skip the learner test results page (key E)
//   --allow-live      record a live-mode server. Without it the script refuses, because
//                     a live run would count as a real learner.
//
// Chrome runs headless behind a dead proxy, so nothing loads from the internet, and muted,
// so the Thai voice does not play out loud. The video has no sound.
// Frames come from Chrome's screencast and go straight into ffmpeg, each held until the
// next one by its real timestamp, so no frames are written to disk.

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
  const o = { port: 8790, out: "proof/backup_demo.mp4", pace: 1, approve: false, watermark: "", testsPage: true, allowLive: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--port") o.port = Number(val());
    else if (a === "--out") o.out = val();
    else if (a === "--pace") o.pace = Number(val());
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
  if (health.mode !== "rehearsal" && !o.allowLive) {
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
  const READY = `document.readyState === 'complete' && !!document.querySelector('#rail button.on') && !!document.getElementById('robot-panel')`;
  const SCREEN = `Number(document.querySelector('#rail button.on')?.dataset.screen || 0)`;
  const TICKS = `document.querySelectorAll('#checklist .chip-step.done').length`;
  // Keys 1 to 6 follow nav.js. Key 4 opens the Robot lab page; keys 5 and 6 are the
  // server's screens 4 (Worker) and 5 (Thanks).
  const NAV = { 1: 1, 2: 2, 3: 3, 5: 4, 6: 5 };
  const LAB_READY = `location.pathname.endsWith('/static/lab.html') && document.readyState === 'complete' && !!document.getElementById('gate-state')`;
  const LAB_OPEN = `document.getElementById('locked').hidden && document.getElementById('gate-state').classList.contains('open')`;
  const LAB_LOADED = `document.getElementById('loading').hidden`;
  const LAB_SAID_NO = `!document.getElementById('locked').hidden && document.getElementById('locked').classList.contains('said-no')`;
  const go = async (n) => {
    await key(String(n));
    if (n === 4) { await waitFor(LAB_READY, 15000, "the Robot lab"); return; }
    await waitFor(`location.pathname === '/lesson' && ${READY} && ${SCREEN} === ${NAV[n]}`, 15000, `screen ${n}`);
  };

  await send("Page.navigate", { url: `${base}/lesson` });
  await waitFor(READY, 15000, "the app");
  await key("r", true);
  await waitFor(`${SCREEN} === 1 && ${TICKS} === 0`, 5000, "reset");
  // A missing work video must stop the recording, never slip into a backup.
  const clipStatus = await evalJs(`fetch('/media/clip.mp4', { headers: { Range: 'bytes=0-1023' } }).then((r) => r.status)`);
  if (clipStatus !== 200 && clipStatus !== 206) {
    throw new Error(`the work video does not load on this server (/media/clip.mp4 gave ${clipStatus}). If its media folder holds symlinks, use real copies (cp -c) instead.`);
  }
  await api("/api/language", "POST", { language: "th" });
  await sleep(2500); // fonts, video and first poll settle before recording starts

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

  // ---- the scripted demo, in the order of DEMO.md
  mark("1 Recording");
  await sleep(H(5));

  await go(2);
  mark("2 Review");
  await sleep(H(2.5));
  if (o.approve) {
    const n = await evalJs(`document.querySelectorAll('#review-list .rv').length`);
    for (let i = 0; i < n; i++) {
      const clicked = await evalJs(`(() => { const card = document.querySelectorAll('#review-list .rv')[${i}];
        if (!card || card.querySelector('[data-f="reviewed"]').checked) return false;
        card.scrollIntoView({ block: 'center', behavior: 'smooth' }); card.querySelector('.rv-approve').click(); return true; })()`);
      if (clicked) await sleep(H(0.7));
    }
    const dirty = await evalJs(`!document.getElementById('savebar').hidden`);
    if (dirty) { await evalJs(`document.getElementById('btn-save').click(), true`); await sleep(H(1)); }
    mark(`approved ${n} steps${dirty ? " and saved" : " (already approved)"}`);
    await sleep(H(2.5));
  } else {
    await sleep(H(4));
  }

  await go(3);
  mark("3 Learn, Thai lesson");
  await sleep(H(4));
  await key("comma");
  mark("comma: slow motion");
  await sleep(H(4));
  await key("period");
  await sleep(H(1));
  const total = (await api("/api/state")).steps_total;
  for (let i = 1; i <= total; i++) {
    const before = await evalJs(TICKS);
    await key("t");
    await waitFor(`${TICKS} > ${before}`, 5000, `tick ${i}`);
    await sleep(H(i === total ? 1 : 3));
  }
  let opened = false;
  for (let i = 0; i < 25 && !opened; i++) {
    opened = !!(await api("/api/state")).robot_open;
    if (!opened) await sleep(200);
  }
  mark(opened ? "every step ticked: a person passed, the robot side may open"
              : `every step ticked, robot side stays locked: "${(await api("/api/state")).reason}"`);
  await sleep(H(5));

  await go(4);
  if (opened) {
    await waitFor(`${LAB_OPEN} && ${LAB_LOADED}`, 20000, "the Robot lab open with hand data");
    mark("4 Robot lab, open");
    await key("o");
    await sleep(H(6));
    await key("r");
    mark("R: the robot hand replays his motion");
    await sleep(H(7));
    await key("c");
    await waitFor(LAB_SAID_NO, 5000, "the worker said no");
    mark(`C: "${await evalJs("document.getElementById('lock-title').textContent")}"`);
    await sleep(H(6));
    await key("c");
    await waitFor(`${LAB_READY} && ${LAB_OPEN}`, 20000, "open again");
    mark("C again: open again, the learner already passed");
    await sleep(H(5));
  } else {
    mark(`4 Robot lab, locked: "${await evalJs("document.getElementById('lock-title').textContent")}"`);
    await sleep(H(6));
  }

  await go(5);
  mark("5 Worker");
  await sleep(H(6));
  if (o.testsPage) {
    await key("e");
    await waitFor(`location.pathname === '/tests' && document.readyState === 'complete'`, 10000, "learner test page");
    mark("E: learner test results");
    await sleep(H(6));
    await key("esc");
    await waitFor(`location.pathname === '/lesson' && ${READY}`, 10000, "back to the demo");
    await sleep(H(1));
  }
  await go(6);
  mark("6 Thanks");
  await sleep(H(8));

  // ---- finish
  await send("Page.stopScreencast");
  const endTs = Date.now() / 1000 - (clockOffset ?? 0);
  writer.finish(endTs);
  ff.stdin.end();
  const code = await ffDone;
  mark("stopped");
  await key("r", true); // leave the server reset
  await sleep(300);
  stop();
  if (code !== 0) throw new Error(`ffmpeg failed (${code}): ${ffErr.trim().split("\n").slice(-3).join(" | ")}`);

  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets",
    "-show_entries", "stream=width,height,r_frame_rate,nb_read_packets:format=duration", "-of", "json", out], { encoding: "utf8" });
  const info = JSON.parse(probe.stdout || "{}");
  const st = (info.streams || [])[0] || {};
  const dur = Number((info.format || {}).duration || 0);
  console.log(`\nSaved ${o.out}: ${Math.floor(dur / 60)}:${String(Math.round(dur % 60)).padStart(2, "0")} (${dur.toFixed(1)} s), ${st.width}x${st.height}, ${st.r_frame_rate} fps, ${st.nb_read_packets} frames, ${(statSync(out).size / 1e6).toFixed(1)} MB`);
  console.log(`Screencast frames received: ${writer.received}; page errors: ${errors.length}`);
  if (errors.length) console.log(errors.slice(0, 5).join("\n"));
}

main().catch((e) => { stop(); console.error(`record_demo: ${e.message}`); process.exit(1); });
