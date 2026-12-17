#!/usr/bin/env node
// Browser check for the lesson video tools and for switching the demo to an
// uploaded recording and back.
//
//   node tests/e2e_recordings.mjs
//
// Uses its own server on port 8796 with temp copies of the preview data (fake
// consent, for testing only) and APFS clones of media/, so the demo servers and
// the real data are never touched. The uploaded video is an ffmpeg test
// pattern, never real footage, and "Draft with AI" is never pressed.
// Chrome runs with a dead proxy, so nothing can leave 127.0.0.1.
// Screenshots go to /tmp/muekru_clips/. Everything it starts is stopped and
// every temp folder is deleted at the end.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PY = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
const PORT = Number(process.env.MUEKRU_REC_TEST_PORT || 8796);
const PREVIEW_DATA = process.env.MUEKRU_PREVIEW_DATA || "/tmp/muekru_preview/data";
const SHOTS = "/tmp/muekru_clips";
const cleanups = [];
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? "  " + detail : ""}`); };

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
      ws.addEventListener("error", () => rej(new Error("CDP connect failed")), { once: true });
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }
}

const KEYS = {
  3: ["3", "Digit3", 51], t: ["t", "KeyT", 84], z: ["z", "KeyZ", 90],
  ",": [",", "Comma", 188], ".": [".", "Period", 190], esc: ["Escape", "Escape", 27, true],
};

async function main() {
  mkdirSync(SHOTS, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "muekru-e2e-rec-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const data = join(work, "data"), media = join(work, "media");
  mkdirSync(media);
  if (spawnSync("cp", ["-cR", PREVIEW_DATA, data]).status !== 0) throw new Error("could not copy the preview data");
  for (const name of ["clip.mp4", "poster.jpg", "source", "tts"]) {
    const src = join(ROOT, "media", name);
    if (existsSync(src)) spawnSync("cp", ["-cR", src, join(media, name)]);
  }
  for (const f of ["learners.json", "state.json"]) rmSync(join(data, f), { force: true });
  const video = join(work, "pattern.mp4");
  spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=10:size=640x360:rate=30",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", video], { stdio: "inherit" });

  const log = [];
  const server = spawn(PY, [join(ROOT, "app/server.py"), "--port", String(PORT), "--rehearsal"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MUEKRU_DATA_DIR: data, MUEKRU_MEDIA_DIR: media, MUEKRU_TTS: "off",
      MUEKRU_LABEL_SCRIPT: join(ROOT, "tests/fake_label.py"), MUEKRU_FREE_MARGIN: "0" },
  });
  server.stdout.on("data", (b) => log.push(b.toString()));
  server.stderr.on("data", (b) => log.push(b.toString()));
  cleanups.push(() => { try { server.kill("SIGTERM"); } catch { /* gone */ } });
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (i > 150 || server.exitCode !== null) throw new Error(`server did not start:\n${log.join("")}`);
    await sleep(100);
  }
  const api = async (path, method = "GET", body) => {
    const r = await fetch(base + path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const waitJob = async (rid) => {
    for (let i = 0; i < 600; i++) {
      const r = (await api(`/api/rec/${rid}`)).body;
      if (!r.job || r.job.state !== "running") return r;
      await sleep(200);
    }
    throw new Error("job did not finish");
  };

  const profile = mkdtempSync(join(tmpdir(), "muekru-e2e-rec-chrome-"));
  const chrome = spawn(CHROME, ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--window-size=1920,1080", "--proxy-server=127.0.0.1:9", "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore" });
  cleanups.push(() => { try { chrome.kill("SIGTERM"); } catch { /* gone */ } });
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(50);
  const [dport, dpath] = readFileSync(portFile, "utf8").split("\n");
  const cdp = await CDP.connect(`ws://127.0.0.1:${dport.trim()}${dpath.trim()}`);
  cleanups.push(() => { try { cdp.ws.close(); } catch { /* closed */ } });

  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const errors = [];
  cdp.handlers.add((msg) => {
    if (msg.sessionId !== sessionId) return;
    const p = msg.params || {};
    if (msg.method === "Runtime.exceptionThrown") errors.push((p.exceptionDetails?.exception?.description) || p.exceptionDetails?.text);
    if (msg.method === "Runtime.consoleAPICalled" && p.type === "error") errors.push((p.args || []).map((a) => a.value ?? a.description).join(" "));
  });
  const send = (m, p) => cdp.send(m, p, sessionId);
  for (const d of ["Page", "Runtime", "Log"]) await send(`${d}.enable`);
  await send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, timeout = 10000) => {
    const t0 = Date.now();
    for (;;) {
      let v; try { v = await ev(expression); } catch { v = undefined; }
      if (v) return v;
      if (Date.now() - t0 > timeout) return v;
      await sleep(50);
    }
  };
  const key = async (name) => {
    const [k, code, vk, noText] = KEYS[name];
    const down = { type: noText ? "rawKeyDown" : "keyDown", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    if (!noText) Object.assign(down, { text: k, unmodifiedText: k });
    await send("Input.dispatchKeyEvent", down);
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(SHOTS, name), Buffer.from(r.data, "base64"));
  };

  await send("Page.navigate", { url: `${base}/lesson` });
  check("app loads", await waitFor(`document.readyState === 'complete' && !!document.querySelector('#rail button.on')`, 15000));
  await key("3");
  await waitFor(`document.querySelector('#rail button.on')?.dataset.screen === '3'`);
  await waitFor(`document.getElementById('v3').readyState >= 2`);
  check("speed buttons show", await ev(`document.querySelectorAll('#speed button').length === 4 && getComputedStyle(document.getElementById('speed')).display !== 'none'`));
  await ev(`document.querySelector('#speed [data-speed="0.5"]').click()`);
  check("0.5x button slows the video", await ev(`document.getElementById('v3').playbackRate`) === 0.5);
  await key(",");
  check("comma goes slower", await ev(`document.getElementById('v3').playbackRate`) === 0.25);
  await key(".");
  check("period goes faster", await ev(`document.getElementById('v3').playbackRate`) === 0.5);
  check("the 0.5x button is marked", await ev(`document.querySelector('#speed button.on')?.dataset.speed`) === "0.5");
  await sleep(1300);
  await shot("rec_speed_tools.png");

  await key("z");
  const full = await waitFor(`(document.fullscreenElement?.id === 'lesson-wrap' || document.getElementById('lesson-wrap').classList.contains('full')) ? (document.fullscreenElement ? 'fullscreen' : 'fallback') : ''`, 4000);
  check("Z opens the full size view", !!full, full || "");
  await sleep(600);
  check("the instruction shows in full size", await ev(`(() => { const c = document.getElementById('full-caption'); return getComputedStyle(c).display !== 'none' && c.textContent.trim() !== '' && c.textContent === document.getElementById('instruction').textContent; })()`));
  await shot("rec_full_size.png");
  if (full === "fullscreen") await ev(`document.exitFullscreen()`); else await key("z");
  check("Z again closes it", await waitFor(`!document.fullscreenElement && !document.getElementById('lesson-wrap').classList.contains('full')`, 4000));

  // switch the demo to an uploaded test pattern, then back
  const up = await fetch(`${base}/api/rec/upload?name=pattern.mp4`, { method: "POST", body: readFileSync(video) });
  const rec = await up.json();
  check("upload accepted", up.status === 200, rec.error || rec.id);
  const rid = rec.id;
  await api(`/api/rec/${rid}/clip`, "POST", { start: 1, end: 8, stereo_left: false });
  let r = await waitJob(rid);
  check("clip cut", r.job?.state === "done", r.job?.message);
  await api(`/api/rec/${rid}`, "PUT", {
    title: "Test pattern", worker: { collected_by: "Test", collected_on: "2026-12-17", signed: true },
    consent: { people: "yes", ai: "no", robots: "yes", face: "no" }, checks: { owned: true, no_private: true },
  });
  await api(`/api/rec/${rid}/steps`, "PUT", { steps: [
    { id: 1, start: 0, end: 3.5, en: "Watch the pattern", th: "", check: "" },
    { id: 2, start: 3.5, end: 7, en: "Watch it again", th: "", check: "" }] });
  r = (await api(`/api/rec/${rid}/activate`, "POST", {}));
  check("uploaded recording goes into the demo", r.status === 200 && r.body.active, r.body.error || "");
  const switched = await waitFor(`(() => { const v = document.getElementById('v3'); return v.currentSrc.includes('?v=') && v.duration > 6 && v.duration < 8 ? v.duration : 0; })()`, 15000);
  check("the lesson video switches without a reload", !!switched, `duration ${switched}`);
  check("slow motion stays on after the switch", await ev(`document.getElementById('v3').playbackRate`) === 0.5);
  check("the lesson shows the new steps", await waitFor(`document.getElementById('instruction').textContent.includes('Watch')`, 5000));
  await key("t"); await sleep(300); await key("t");
  const open = await waitFor(`fetch('/api/state').then((r) => r.json()).then((s) => s.robot_open)`, 6000);
  check("all steps ticked opens the robot side for the new recording", !!open);
  await sleep(1500);
  await shot("rec_uploaded_in_demo.png");

  r = await api(`/api/rec/original/activate`, "POST", {});
  check("switch back to the demo recording", r.status === 200 && r.body.active);
  const back = await waitFor(`(() => { const v = document.getElementById('v3'); return v.duration > 50 ? v.duration : 0; })()`, 15000);
  check("the original clip comes back", !!back, `duration ${back}`);
  check("the original steps come back", await waitFor(`!document.getElementById('instruction').textContent.includes('Watch')`, 5000));
  await sleep(1200);
  await shot("rec_back_to_original.png");

  check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  const serverErrors = log.join("").split("\n").filter((l) => /Traceback|did not work|stopped with an error/.test(l));
  check("no server errors", serverErrors.length === 0, serverErrors.length ? `see ${SHOTS}/rec_server.log` : "");
  if (serverErrors.length) writeFileSync(join(SHOTS, "rec_server.log"), log.join(""));
}

let code = 0;
try {
  await main();
} catch (e) {
  console.log(`FAIL run stopped: ${e.message}`);
  code = 1;
} finally {
  for (const f of cleanups.reverse()) { try { await f(); } catch { /* best effort */ } }
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed. Screenshots in ${SHOTS}/rec_*.png`);
process.exit(code || (failed ? 1 : 0));
