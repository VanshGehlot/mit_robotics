#!/usr/bin/env node
// End to end test of the "Add a recording" page (/onboard) in headless Chrome.
//
//   MUEKRU_ONBOARD_URL=http://127.0.0.1:8794 node tests/e2e_onboard.mjs
//
// It needs a TEST server already running with temp data and the fake label
// script, never the real app on 8790 or the preview on 8791:
//   MUEKRU_DATA_DIR=<tmp>/data MUEKRU_MEDIA_DIR=<tmp>/media MUEKRU_TTS=off MUEKRU_FREE_MARGIN=0 \
//   MUEKRU_LABEL_SCRIPT=$PWD/tests/fake_label.py .venv/bin/python app/server.py --port 8794 --rehearsal
// and synthetic videos made with ffmpeg in MUEKRU_TEST_VIDEOS (default /tmp/muekru_test):
//   t.mp4 (20 s 1280x720), st.mp4 (20 s 2560x720 side by side), r.mp4 (5 s with a sine tone).
// Chrome runs behind a dead proxy, so nothing can load from the internet, and
// with a fake camera for the thank you clip. Screenshots go to /tmp/muekru_clips/onboard_*.png.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const BASE = process.env.MUEKRU_ONBOARD_URL || "http://127.0.0.1:8794";
const VIDS = process.env.MUEKRU_TEST_VIDEOS || "/tmp/muekru_test";
const SHOTS = "/tmp/muekru_clips";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// Time limits, so a stuck step fails with its name instead of hanging the run.
const EVAL_TIMEOUT = 30000;
const WATCHDOG_MS = Number(process.env.MUEKRU_TEST_WATCHDOG_MS) || 8 * 60 * 1000;
if (/:(8790|8791)\b/.test(BASE)) { console.error("Refusing to test against the real app or the preview."); process.exit(2); }
mkdirSync(SHOTS, { recursive: true });

const cleanups = [];
const results = [];
const ok = (name, pass, detail = "") => { results.push({ name, pass: !!pass, detail }); console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };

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
    this.cdp = cdp; this.sessionId = sessionId;
    this.requests = []; this.exceptions = []; this.consoleErrors = []; this.dialogs = [];
    cdp.handlers.add((msg) => {
      if (msg.sessionId !== sessionId) return;
      const p = msg.params || {};
      if (msg.method === "Network.requestWillBeSent") this.requests.push(p.request.url);
      else if (msg.method === "Runtime.exceptionThrown") {
        const d = p.exceptionDetails || {};
        this.exceptions.push((d.exception && d.exception.description) || d.text || "exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "assert")) {
        this.consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
      } else if (msg.method === "Log.entryAdded" && p.entry && p.entry.level === "error") {
        this.consoleErrors.push(`${p.entry.text}${p.entry.url ? " " + p.entry.url : ""}`);
      } else if (msg.method === "Page.javascriptDialogOpening") {
        // An open dialog (a leave warning, alert or confirm) blocks every later call and the run
        // would hang. Note it, close it, and fail on it at the end.
        this.dialogs.push(`dialog ${p.type}${p.message ? ": " + p.message : ""}`);
        this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      }
    });
  }
  send(method, params) { return this.cdp.send(method, params, this.sessionId); }
  async eval(expression, timeout = EVAL_TIMEOUT) {
    // A promise in the page that never settles would otherwise stop the whole run.
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`page call took over ${timeout / 1000} s: ${expression.replace(/\s+/g, " ").slice(0, 90)}`)), timeout);
    });
    let r;
    try {
      r = await Promise.race([this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }), late]);
    } finally {
      clearTimeout(timer);
    }
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`eval: ${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result.value;
  }
  async waitFor(expression, timeout = 15000, label = expression) {
    const t0 = Date.now();
    let last;
    for (;;) {
      try { last = await this.eval(expression, Math.min(Math.max(timeout, 1000), EVAL_TIMEOUT)); } catch { last = undefined; }
      if (last) return last;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for: ${label}`);
      await sleep(80);
    }
  }
  click(sel) { return this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error("no ${sel.replace(/"/g, "'")}"); e.click(); return true; })()`); }
  type(sel, value) {
    return this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); e.value = ${JSON.stringify(value)};
      e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); e.blur(); return true; })()`);
  }
  async check(sel, on = true) {
    return this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e.checked !== ${on}) e.click(); return e.checked; })()`);
  }
  async setFile(sel, path) {
    const { root } = await this.send("DOM.getDocument", { depth: 1 });
    const { nodeId } = await this.send("DOM.querySelector", { nodeId: root.nodeId, selector: sel });
    await this.send("DOM.setFileInputFiles", { files: [path], nodeId });
  }
  async shot(name) {
    const r = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const file = join(SHOTS, name);
    writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  }
  async size(w, h) { await this.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }); }
}

async function api(path, method = "GET", body) {
  const r = await fetch(`${BASE}${path}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000) });
  return { status: r.status, data: await r.json().catch(() => null) };
}
const rec = async (id) => (await api(`/api/rec/${id}`)).data;
async function waitRec(id, test, timeout = 60000, label = "recording state") {
  const t0 = Date.now();
  for (;;) {
    const r = await rec(id);
    if (r && test(r)) return r;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${label}: job=${JSON.stringify(r && r.job)}`);
    await sleep(250);
  }
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), "muekru-onb-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--window-size=1920,1080", "--proxy-server=127.0.0.1:9", "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--autoplay-policy=no-user-gesture-required",
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "about:blank",
  ], { stdio: "ignore" });
  cleanups.push(() => { try { proc.kill("SIGTERM"); } catch { /* gone */ } });
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(50);
  const [port, path] = readFileSync(portFile, "utf8").split("\n");
  const cdp = await CDP.connect(`ws://127.0.0.1:${port.trim()}${path.trim()}`);
  cleanups.push(() => cdp.close());
  return cdp;
}

const stepIs = (n) => `document.querySelector('#rail button.on')?.dataset.step === '${n}'`;
const hashId = `((location.hash.match(/rec=([^&]+)/) || [])[1] || "")`;

async function main() {
  for (const f of ["t.mp4", "st.mp4"]) if (!existsSync(join(VIDS, f))) throw new Error(`missing test video ${join(VIDS, f)}`);
  const cdp = await launchChrome();
  await cdp.send("Browser.grantPermissions", { origin: BASE, permissions: ["videoCapture", "audioCapture"] });
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  for (const d of ["Page", "Runtime", "Network", "Log", "DOM"]) await page.send(`${d}.enable`);
  await page.size(1920, 1080);
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.send("Page.navigate", { url: `${BASE}/onboard` });
  await page.waitFor(`!!document.querySelector('#rail')`, 15000, "onboard loaded");
  ok("side columns are gone", await page.eval(`!document.querySelector('#rec-list') && !document.querySelector('#passport')`));

  // 0. the demo recording
  const demo = (await api("/api/rec")).data.recordings.find((r) => r.id === "original");
  ok("demo recording is active in the API", demo && demo.active, JSON.stringify(demo));
  await page.send("Page.navigate", { url: `${BASE}/onboard#rec=original&step=1` });
  await page.waitFor(`!!document.querySelector('#step-card video')`, 8000, "original clip player");
  ok("original shows the video, title, and none of the old cut controls", await page.eval(`!!document.querySelector('#step-card video') && !!document.querySelector('#title') && !document.querySelector('#btn-cut') && !document.querySelector('#trim-stereo') && !document.querySelector('#step-card .seg.speed')`));
  await page.shot("onboard_00_original.png");

  // 1. upload a normal video
  await page.send("Page.navigate", { url: `${BASE}/onboard#new` });
  await page.waitFor(`!!document.querySelector('#drop-video')`, 5000, "drop zone");
  await page.shot("onboard_01_upload.png");
  await page.setFile("#file-video", join(VIDS, "t.mp4"));
  const id = await page.waitFor(`${hashId}`, 20000, "upload finished and selected");
  ok("upload by file picker creates a recording and opens it", /^r-\d{8}-\d{6}-[0-9a-f]{4}$/.test(id), id);
  await page.waitFor(`!!document.querySelector('#step-card video') && !!document.querySelector('#title')`, 20000, "video and title");
  ok("video step is title and the recording only", await page.eval(`!document.querySelector('#btn-cut') && !document.querySelector('#trim-start') && !document.querySelector('#trim-stereo') && !document.querySelector('#step-card .seg.speed')`));
  await page.shot("onboard_02_trim.png");
  const cut = await waitRec(id, (r) => r.clip_url && (!r.job || r.job.state !== "running"), 60000, "whole video prepared");
  ok("the whole upload is kept, with no trim", cut.clip_url && Math.abs((cut.clip_duration_s || 0) - (cut.upload.duration_s || 0)) < 0.6 && !(cut.trim && cut.trim.stereo_left), `clip ${cut.clip_duration_s}s of ${cut.upload && cut.upload.duration_s}s`);
  await page.shot("onboard_03_cut.png");

  // title is on the video step
  await page.waitFor(`!!document.querySelector('#title')`, 5000, "title field");
  await page.type("#title", "Test skill: fit a part");
  await waitRec(id, (r) => r.title === "Test skill: fit a part", 5000, "title saved");
  ok("title saves by PUT", true);
  ok("step header shows the title", await page.waitFor(`/Test skill: fit a part/.test(document.querySelector('#step-card .eyebrow')?.innerText || '')`, 6000, "title in header"));

  // 3. consent
  await page.click("#btn-next");
  await page.waitFor(`!!document.querySelector('#c-by')`, 5000, "consent form");
  await page.type("#c-by", "Field team lead");
  await page.type("#c-on", "2026-12-16");
  await page.check("#c-signed");
  for (const [q, v] of [["people", "yes"], ["ai", "yes"], ["robots", "yes"], ["face", "no"]]) {
    await page.click(`.tri[data-q="${q}"] button[data-v="${v}"]`);
    await sleep(150);
  }
  await page.type("#c-share", "15");
  await page.check("#c-owned");
  await page.check("#c-private");
  const cons = await waitRec(id, (r) => r.consent_confirmed && r.checks.owned && r.checks.no_private && r.consent.share_pct === 15, 8000, "consent saved");
  ok("consent answers, checks and share save", cons.consent_confirmed, JSON.stringify(cons.consent));
  ok("face no keeps hands only", cons.worker.display === "hands_only" && !cons.worker.name, JSON.stringify(cons.worker));
  await page.waitFor(`/Consent complete/.test(document.querySelector('#c-status').innerText)`, 6000, "consent complete line");
  ok("consent log lists the changes", (await page.eval(`document.querySelectorAll('#c-log li').length`)) >= 5);
  await page.shot("onboard_04_consent.png");

  // 4. hands
  await page.click("#btn-next");
  await page.waitFor(`!!document.querySelector('#btn-hands')`, 5000, "hands step");
  await page.click("#btn-hands");
  const hd = await waitRec(id, (r) => r.hands && (!r.job || r.job.state !== "running"), 180000, "hands found");
  ok("hand finding runs locally and reports", !!hd.hands, JSON.stringify(hd.hands));
  await page.waitFor(`/Hands found in/.test(document.querySelector('#hands-result').innerText)`, 8000, "hands result line");
  ok("hands result line", true, await page.eval(`document.querySelector('#hands-result').innerText`));
  await page.shot("onboard_05_hands.png");

  // 4. languages, picked before there are any steps
  await page.click("#btn-next");
  await page.waitFor(`document.querySelectorAll('#lang-groups .lang-opt').length >= 15`, 5000, "languages step");
  ok("before transcribing, every language can be picked", await page.eval(`[...document.querySelectorAll('#lang-groups .lang-opt')].filter((b) => b.dataset.code !== 'en').every((b) => !b.disabled)`));
  await page.click(`#lang-groups .lang-opt[data-code="my"]`); // the start pick is Thai, Burmese and English
  await page.click("#btn-save-langs");
  const lg = await waitRec(id, (r) => r.languages && (r.languages.chosen || []).join() === "th,en", 6000, "languages saved");
  ok("the language choice saves before there are steps", !!lg, JSON.stringify(lg.languages.chosen));
  await page.shot("onboard_05c_languages.png");

  // 5. transcribe: fake draft into the picked language, then edit and approve
  await page.click("#btn-next");
  await page.waitFor(`!!document.querySelector('#btn-draft')`, 5000, "transcribe step");
  ok("Send is disabled until the agreement box is ticked", await page.eval(`document.querySelector('#btn-draft').disabled`));
  await page.check("#draft-agree");
  // The page may still hold the finished hands job as running until its next poll.
  // Click only once the button is really enabled, or the click does nothing.
  await page.waitFor(`!document.querySelector('#btn-draft').disabled`, 10000, "Send button enabled");
  await page.click("#btn-draft");
  const dr = await waitRec(id, (r) => r.steps.length === 3 && (!r.job || r.job.state !== "running"), 30000, "fake draft");
  ok("fake draft writes 3 steps", dr.draft_source === "fake", dr.steps.map((s) => s.en).join(", "));
  ok("the draft is written in the picked language, so Thai joins the lesson",
    dr.steps.every((s) => (s.th || "").trim()) && (dr.languages.lesson || []).join() === "th,en", JSON.stringify(dr.languages.lesson));
  await page.waitFor(`document.querySelectorAll('#tx-steps .tx-step').length === 3`, 8000, "3 transcribed steps listed");
  ok("the transcription step lists the 3 drafted steps", true);
  await page.shot("onboard_05b_transcribe.png");
  // 6. check the steps
  await page.click("#btn-next");
  await page.waitFor(`document.querySelectorAll('#srows .srow').length === 3`, 8000, "3 step rows");
  // a new empty step must be refused before saving
  await page.click("#btn-add-step");
  ok("Add step works even when the draft fills the whole clip", (await page.eval(`document.querySelectorAll('#srows .srow').length`)) === 4);
  await page.click("#btn-save-steps");
  ok("empty English is caught before saving", /write the instruction in English/.test(await page.eval(`document.querySelector('#steps-err').innerText`)));
  // delete the blank row
  await page.eval(`[...document.querySelectorAll('#srows .srow')].find((r) => !r.querySelector('.s-en').value).querySelector('button[title="Delete this step"]').click()`);
  ok("deleting the blank row leaves the 3 drafted steps", (await page.eval(`document.querySelectorAll('#srows .srow').length`)) === 3);
  await page.eval(`(() => { const th = document.querySelector('#srows .srow .s-th'); th.value = 'ทดสอบ'; th.dispatchEvent(new Event('input', {bubbles:true})); return true; })()`);
  await page.eval(`document.querySelectorAll('#srows .s-ok').forEach((c) => { if (!c.checked) c.click(); })`);
  await page.click("#btn-save-steps");
  const sv = await waitRec(id, (r) => r.steps.length === 3 && r.steps.every((s) => s.reviewed), 8000, "steps saved");
  ok("edited steps save, all approved, Thai kept, my fields kept", sv.steps[0].th === "ทดสอบ" && sv.steps.every((s) => "my" in s && "check_th" in s), JSON.stringify(sv.steps[0]));
  // slow motion
  await page.click(`#step-card .ctrl .seg.speed button[data-rate="0.5"]`);
  ok("0.5x slows every player on the page", await page.eval(`[...document.querySelectorAll('#step-card video')].every((v) => v.playbackRate === 0.5)`));
  const fs = await page.eval(`(async () => { const s = document.querySelector('#step-card .stage'); try { await s.requestFullscreen(); const on = document.fullscreenElement === s; await document.exitFullscreen(); return on ? "entered" : "not entered"; } catch (e) { return "refused: " + e.message; } })()`);
  ok("full screen works on the player stage", fs === "entered", fs);
  await page.click(`#step-card .ctrl .seg.speed button[data-rate="1"]`);
  await page.shot("onboard_06_steps.png");

  // 7. review: the steps the way the lesson shows them
  await page.click("#btn-next");
  await page.waitFor(`document.querySelectorAll('#review-list .rv').length === 3`, 8000, "review cards");
  ok("Review shows the 3 approved steps with a Thai tag each",
    await page.eval(`document.querySelectorAll('#review-list .rv.approved').length === 3 && document.querySelectorAll('#review-list .rv .lp').length === 3`));
  await page.eval(`document.querySelectorAll('#review-list .rv-main')[1].click()`);
  ok("clicking a step plays it from its start", await page.waitFor(`document.getElementById('ob-review-video').currentTime >= 6`, 5000, "second step plays"));
  // Approve on Review: take step 3 back, then approve it again. The video is not rebuilt.
  await page.eval(`window.__rvVideo = document.getElementById('ob-review-video'); true`);
  await page.eval(`document.querySelectorAll('#review-list button.rv-approve')[2].click()`);
  const un = await waitRec(id, (r) => r.steps.filter((x) => x.reviewed === true).length === 2, 6000, "step 3 taken back");
  ok("Approve on Review takes a step back and saves it", un.steps[2].reviewed === false &&
    await page.waitFor(`document.querySelectorAll('#review-list .rv.approved').length === 2 && /2 of 3/.test(document.getElementById('ob-review-count').innerText)`, 5000, "review shows 2 of 3"));
  ok("the review video is kept, not rebuilt", await page.eval(`document.getElementById('ob-review-video') === window.__rvVideo`));
  await page.eval(`document.querySelectorAll('#review-list button.rv-approve')[2].click()`);
  await waitRec(id, (r) => r.steps.filter((x) => x.reviewed === true).length === 3, 6000, "step 3 approved again");
  ok("Approve on Review approves it again", await page.waitFor(`document.querySelectorAll('#review-list .rv.approved').length === 3 && /3 of 3/.test(document.getElementById('ob-review-count').innerText)`, 5000, "review shows 3 of 3"));
  await page.shot("onboard_06b_review.png");

  // 8. ready: activate, then switch back
  await page.click("#btn-next");
  await page.waitFor(`!!document.querySelector('#ready-list')`, 5000, "ready step");
  ok("Use in the demo is enabled", await page.waitFor(`document.querySelector('#btn-activate') && !document.querySelector('#btn-activate').disabled`, 8000, "activate enabled"));
  await page.shot("onboard_07_ready.png");
  await page.click("#btn-activate");
  await page.waitFor(`/In the demo now/.test(document.querySelector('#step-card').innerText)`, 15000, "in the demo now");
  const st1 = (await api("/api/state")).data;
  ok("activate puts it in the demo", (await api("/api/rec")).data.active === id && st1.active_recording && st1.active_recording.id === id, JSON.stringify(st1.active_recording));
  await page.shot("onboard_08_active.png");
  await page.click("#btn-switch-back");
  await page.waitFor(`!!document.querySelector('#btn-activate')`, 15000, "switched back");
  ok("switch back restores the demo recording", (await api("/api/rec")).data.active === "original");

  ok("the pipeline ends at Ready", await page.eval(`document.querySelectorAll('#rail button').length === 8 && !document.querySelector('#rail button[data-step="9"]') && /Ready/.test(document.querySelector('#rail button[data-step="8"]').innerText)`));
  // face yes still shows his name on the consent step
  await page.click(`#rail button[data-step="2"]`);
  await page.waitFor(`!!document.querySelector('#c-name')`, 5000, "consent again");
  await page.click(`.tri[data-q="face"] button[data-v="yes"]`);
  await page.waitFor(`!document.querySelector('#c-name').closest('label').hidden`, 3000, "name field shows");
  await page.type("#c-name", "Test Worker");
  const fy = await waitRec(id, (r) => r.consent.face === "yes" && r.worker.name === "Test Worker", 6000, "face yes + name");
  ok("face yes shows and saves his name", fy.worker.display === "name", JSON.stringify(fy.worker));

  // the home page lists the recordings and opens one where it left off; /accounts loads
  await page.send("Page.navigate", { url: `${BASE}/` });
  await page.waitFor(`document.querySelectorAll('#rec-list .rec-card').length >= 2`, 8000, "home lists recordings");
  ok("home is the recordings hub", await page.eval(`/Your recordings/.test(document.body.innerText) && !!document.querySelector('a[href="/lesson"]') && !!document.querySelector('a[href="/accounts"]')`));
  await page.eval(`document.querySelector('#rec-list .rec-card[data-id=${JSON.stringify(JSON.stringify(id)).slice(1, -1)}]').click()`);
  await page.waitFor(`location.pathname === "/onboard" && document.querySelectorAll('#rail button').length === 8 && !document.querySelector('#rail button[data-step="8"]').disabled`, 8000, "card opens onboard, recording loaded");
  ok("a recording opens on its first unfinished step, by the page's own rail", await page.eval(`(() => {
    const m = /step=(\\d)/.exec(location.hash);
    const first = [...document.querySelectorAll('#rail button')].find((b) => Number(b.dataset.step) < 8 && !b.classList.contains('done'));
    const want = first ? first.dataset.step : "8";
    return !!m && m[1] === want && document.querySelector('#rail button.on').dataset.step === want;
  })()`), await page.eval(`location.hash + " rail on " + document.querySelector('#rail button.on').dataset.step`));
  await page.send("Page.navigate", { url: `${BASE}/accounts` });
  await page.waitFor(`document.readyState === "complete" && !!document.querySelector('.choice')`, 8000, "accounts page");
  ok("/accounts shows the trainer and trainee choice", await page.eval(`document.querySelectorAll('.choice').length >= 2`));

  // a wide upload still has no stereo control, then delete
  await page.send("Page.navigate", { url: `${BASE}/onboard#new` });
  await page.waitFor(`!!document.querySelector('#drop-video')`, 5000, "drop zone again");
  await page.setFile("#file-video", join(VIDS, "st.mp4"));
  await page.waitFor(`${hashId} && ${hashId} !== ${JSON.stringify(id)}`, 20000, "wide video uploaded");
  const sid = await page.eval(hashId);
  await page.waitFor(`!!document.querySelector('#step-card video')`, 20000, "wide video player");
  ok("wide video has no stereo or cut controls", await page.eval(`!document.querySelector('#trim-stereo') && !document.querySelector('#btn-cut')`));
  await waitRec(sid, (r) => !r.job || r.job.state !== "running", 60000, "wide video settled");
  await page.click(`#rail button[data-step="8"]`);
  await page.waitFor(`!!document.querySelector('#btn-delete')`, 5000, "delete button");
  ok("not ready: why list shown", await page.eval(`document.querySelectorAll('.why-list li').length > 0`), await page.eval(`document.querySelector('.why-list')?.innerText.replace(/\\n/g, '; ')`));
  await page.click("#btn-delete");
  ok("first click only asks", await page.eval(`/Delete for good/.test(document.querySelector('#btn-delete').innerText)`) && !!(await rec(sid)));
  await page.click("#btn-delete");
  await page.waitFor(`!!document.querySelector('#drop-video')`, 8000, "back to upload after delete");
  ok("second click deletes it", (await api(`/api/rec/${sid}`)).status === 404);

  // smaller screen
  await page.send("Page.navigate", { url: `${BASE}/onboard#rec=${encodeURIComponent(id)}&step=1` });
  await page.waitFor(`${hashId} === ${JSON.stringify(id)}`, 5000, "first rec in hash");
  await page.size(1440, 900);
  await sleep(500);
  await page.shot("onboard_11_1440.png");
  await page.size(1920, 1080);

  // Esc goes back to the demo
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.waitFor(`location.pathname === "/lesson"`, 8000, "Esc back to the demo");
  ok("Esc returns to the demo", true);

  const outside = page.requests.filter((u) => !u.startsWith(BASE) && !u.startsWith("blob:") && !u.startsWith("data:") && u !== "about:blank");
  ok("no request left this laptop", outside.length === 0, outside.slice(0, 5).join(" "));
  ok("no page errors", page.exceptions.length === 0 && page.consoleErrors.length === 0 && page.dialogs.length === 0,
    [...page.exceptions, ...page.consoleErrors, ...page.dialogs].slice(0, 5).join(" | "));
}

let watchdog;
let timedOut = false;
try {
  await Promise.race([main(), new Promise((_, reject) => {
    watchdog = setTimeout(() => { timedOut = true; reject(new Error(`the whole run took over ${WATCHDOG_MS / 60000} minutes`)); }, WATCHDOG_MS);
  })]);
} catch (e) {
  ok("run finished", false, e.message);
} finally {
  clearTimeout(watchdog);
  for (const c of cleanups.reverse()) { try { await c(); } catch { /* ignore */ } }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length} of ${results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
  if (timedOut) process.exit(1); // the stuck step may still hold timers
}
