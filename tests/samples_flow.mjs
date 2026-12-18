// Browser check of the sample videos on step 1 of "Add a work video" (/onboard).
//   node tests/samples_flow.mjs
// Starts its own server on 8820 (--rehearsal --stage, like the 8791 copy) with temp copies
// of the preview data (APFS clones of the media), so the demo servers are never touched. Chrome runs headless behind a
// dead proxy, so nothing can load from the internet. Writes proof/samples_flow.md and
// screenshots proof/onboard_samples.png and proof/onboard_samples_small.png.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.MUEKRU_SAMPLES_TEST_PORT || 8820);
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PREVIEW = process.env.MUEKRU_PREVIEW_DIR || "/tmp/muekru_preview";
const results = [];
const check = async (id, name, fn) => {
  try {
    const [ok, detail] = await fn();
    results.push({ id, name, ok: !!ok, detail });
  } catch (e) {
    results.push({ id, name, ok: false, detail: `error: ${e.message}` });
  }
  const r = results[results.length - 1];
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${id}  ${name}\n      ${r.detail}`);
};

// ---------------------------------------------------------------- server
const tmp = mkdtempSync("/tmp/muekru_samples_test.");
spawnSync("cp", ["-R", join(PREVIEW, "data"), join(tmp, "data")]);
mkdirSync(join(tmp, "media"));
spawnSync("cp", ["-cR", `${join(PREVIEW, "media")}/.`, join(tmp, "media")]);
const env = { ...process.env, MUEKRU_DATA_DIR: join(tmp, "data"), MUEKRU_MEDIA_DIR: join(tmp, "media"), MUEKRU_FREE_MARGIN: "0" };  // computer voice on, for S14
for (const k of ["MUEKRU_TAP_KEY", "VOICE_API_KEY", "MUEKRU_COACH_KEY"]) delete env[k];
const server = spawn(join(ROOT, ".venv/bin/python"), [join(ROOT, "app/server.py"), "--port", String(PORT), "--rehearsal", "--stage"], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
let serverErr = "";
server.stderr.on("data", (d) => { serverErr += d; });
for (let i = 0; i < 120; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch (e) { /* not up yet */ }
  await sleep(250);
}
const api = async (p, opts) => { const r = await fetch(BASE + p, opts); return r.json(); };
const recList = async () => { const d = await api("/api/rec"); return (d.data || d).recordings; };
const recView = async (rid) => { const d = await api(`/api/rec/${encodeURIComponent(rid)}`); return d.data || d; };
const waitRec = async (rid, pred, ms) => {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < ms) {
    last = await recView(rid).catch(() => null);
    if (last && pred(last)) return last;
    await sleep(120);
  }
  throw new Error(`timed out; job ${JSON.stringify(last && last.job).slice(0, 220)}`);
};
let firstRid = null;

// ---------------------------------------------------------------- chrome
const profile = mkdtempSync("/tmp/muekru_samples_chrome.");
const chrome = spawn(CHROME, ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run",
  "--mute-audio", "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=127.0.0.1", "about:blank"], { stdio: "ignore" });
const pf = join(profile, "DevToolsActivePort");
for (let i = 0; i < 300 && !existsSync(pf); i++) await sleep(50);
const [dport, dpath] = readFileSync(pf, "utf8").split("\n");
const ws = new WebSocket(`ws://127.0.0.1:${dport.trim()}${dpath.trim()}`);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pend = new Map();
const errors = [];
const requests = [];
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === "Network.requestWillBeSent") requests.push(m.params.request.url);
});
let sid;
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId: sid })); });
const target = (await send("Target.createTarget", { url: "about:blank" })).result.targetId;
sid = (await send("Target.attachToTarget", { targetId: target, flatten: true })).result.sessionId;
for (const d of ["Page", "Runtime", "Network"]) await send(`${d}.enable`);
const size = (w, h) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
const ev = async (x) => {
  const r = await send("Runtime.evaluate", { expression: x, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate failed");
  return r.result?.result?.value;
};
const waitFor = async (x, ms, what) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await ev(x).catch(() => false)) return; await sleep(100); }
  throw new Error(`timed out waiting for: ${what}`);
};
const shot = async (file) => {
  const r = await send("Page.captureScreenshot", { format: "png" });
  mkdirSync(dirname(join(ROOT, file)), { recursive: true });  // proof/ is not in a fresh clone
  writeFileSync(join(ROOT, file), Buffer.from(r.result.data, "base64"));
};
const open = async (hash) => {
  await send("Page.navigate", { url: "about:blank" });
  await sleep(200);
  await send("Page.navigate", { url: `${BASE}/onboard${hash}` });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#rail')", 15000, "onboard loaded");
};

try {
  await size(1920, 1080);
  await open("#new");
  const before = (await recList()).length;

  await check("S1", "Upload on the left, the 4 samples on the right, all on one 1920x1080 screen", async () => {
    await waitFor("document.querySelectorAll('#sample-grid .sample').length === 4", 8000, "4 sample cards");
    await waitFor("[...document.querySelectorAll('#sample-grid img')].every((i) => i.complete && i.naturalWidth > 0)", 8000, "thumbnails").catch(() => {});
    const v = await ev(`(() => {
      const cards = [...document.querySelectorAll('#sample-grid .sample')];
      const L = document.querySelector('.up-file').getBoundingClientRect(), R = document.querySelector('.samples').getBoundingClientRect();
      return { titles: cards.map((c) => c.querySelector('.sample-title').textContent),
               loaded: cards.every((c) => { const i = c.querySelector('img'); return i.complete && i.naturalWidth > 0; }),
               side: R.left > L.right && Math.abs(R.top - L.top) < 4, halves: [Math.round(L.width), Math.round(R.width)],
               bottom: Math.round(Math.max(L.bottom, R.bottom)), vh: innerHeight };
    })()`);
    return [v.titles.length === 4 && v.loaded && v.side && v.bottom <= v.vh,
      `${v.titles.join(" | ")}; thumbnails ${v.loaded}; side by side ${v.side} (${v.halves.join(" + ")} px); ends at ${v.bottom} of ${v.vh} px`];
  });
  await sleep(300);
  await shot("proof/onboard_samples.png");

  await check("S2", "Picking a sample uploads it like a chosen file, with its title", async () => {
    await ev("document.querySelector('#sample-grid .sample').click()");
    await waitFor("/^#rec=[^&]+&step=1$/.test(location.hash) && !!document.querySelector('#step-card video')", 30000, "the new recording on step 1");
    const rid = decodeURIComponent(/^#rec=([^&]+)/.exec(await ev("location.hash"))[1]);
    firstRid = rid;
    const rec = (await recList()).find((r) => r.id === rid);
    const title = await ev("document.getElementById('title') && document.getElementById('title').value");
    const ok = rec && rec.title === "Sequin embroidery" && rec.upload && rec.upload.name === "sequin-embroidery.mp4"
      && Math.abs(rec.upload.duration_s - 30) < 1 && title === "Sequin embroidery";
    return [ok, `new ${rid}: title "${rec && rec.title}", file ${rec && rec.upload && rec.upload.name}, ${rec && rec.upload && rec.upload.duration_s} s; title box "${title}"`];
  });

  await check("S3", "No name box before the video: the sample keeps its own name, and step 1 renames it", async () => {
    await open("#new");
    await waitFor("document.querySelectorAll('#sample-grid .sample').length === 4", 8000, "4 sample cards");
    const noBox = await ev("!document.getElementById('title')");
    const want = await ev("document.querySelectorAll('#sample-grid .sample')[3].dataset.title");
    await ev("document.querySelectorAll('#sample-grid .sample')[3].click()");
    await waitFor("/^#rec=[^&]+&step=1$/.test(location.hash) && !!document.querySelector('#step-card video') && !!document.getElementById('title')", 30000, "the second new recording");
    const rid = decodeURIComponent(/^#rec=([^&]+)/.exec(await ev("location.hash"))[1]);
    const rec = (await recList()).find((r) => r.id === rid);
    await ev(`(() => { const t = document.getElementById('title'); t.value = 'Our own name for it'; t.dispatchEvent(new Event('input', { bubbles: true })); t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const after = await waitRec(rid, (x) => x.title === "Our own name for it", 8000).catch(() => null);
    return [noBox && rec && rec.title === want && rec.upload.name === "floor-switch-wiring.mp4" && !!after,
      `no box before the video ${noBox}; title "${rec && rec.title}" (card "${want}"), file ${rec && rec.upload && rec.upload.name}; renamed ${!!after}`];
  });

  await check("S4", "Exactly two new recordings, and the demo recording is still active", async () => {
    const list = await recList();
    const active = list.find((r) => r.active);
    return [list.length === before + 2 && active && active.id === "original", `${before} before, ${list.length} after; active ${active && active.id}`];
  });

  await check("S5", "On a 1288x837 laptop window it stays side by side, all 4 samples visible", async () => {
    await size(1288, 837);
    await open("#new");
    await waitFor("document.querySelectorAll('#sample-grid .sample').length === 4", 8000, "4 sample cards");
    await sleep(300);
    await shot("proof/onboard_samples_small.png");
    const v = await ev(`(() => {
      const L = document.querySelector('.up-file').getBoundingClientRect(), R = document.querySelector('.samples').getBoundingClientRect();
      const rows = [...document.querySelectorAll('#sample-grid .sample')], last = rows[rows.length - 1].getBoundingClientRect();
      const d = document.getElementById('drop-video').getBoundingClientRect(), nav = document.querySelector('.nav-row');
      const navTop = nav && !nav.hidden ? nav.getBoundingClientRect().top : innerHeight;  // no bar before a video is chosen
      return { side: R.left > L.right && Math.abs(R.top - L.top) < 4, all: last.bottom <= navTop, drop: d.top < navTop - 120,
               last: Math.round(last.bottom), navTop: Math.round(navTop) };
    })()`);
    return [v.side && v.all && v.drop, `side by side ${v.side}; all 4 samples on screen ${v.all} (last ends ${v.last} px, screen or bar at ${v.navTop} px); drop zone on screen ${v.drop}`];
  });

  // ---- the whole sample path, as on stage: consent, hands, transcription, languages, check, ready
  await size(1920, 1080);
  const at = (n) => `#rec=${encodeURIComponent(firstRid)}&step=${n}`;
  await check("S7", "The sample is recognised, and its video is ready with no new encode", async () => {
    const r = await waitRec(firstRid, (x) => x.ready.clip && (!x.job || x.job.state !== "running"), 20000);
    return [r.sample && r.sample.id === "sequin-embroidery" && Math.abs((r.clip_duration_s || 0) - 30) < 0.6,
      `sample ${r.sample && r.sample.id}; clip ${r.clip_duration_s} s; job "${r.job && r.job.message}"`];
  });
  await check("S8", "Consent filled in by hand, as on stage", async () => {
    await open(at(2));
    await waitFor("!!document.querySelector('#c-by')", 8000, "consent form");
    await ev(`(() => { const set = (id, v) => { const e = document.getElementById(id); e.value = v;
      e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
      set('c-by', 'Field team lead'); set('c-on', '2026-12-16'); })()`);
    await ev("document.getElementById('c-signed').click()");
    for (const [q, v] of [["people", "yes"], ["ai", "yes"], ["robots", "yes"], ["face", "no"]]) {
      await ev(`document.querySelector('.tri[data-q="${q}"] button[data-v="${v}"]').click()`);
      await sleep(150);
    }
    await ev("document.getElementById('c-owned').click()");
    await sleep(150);
    await ev("document.getElementById('c-private').click()");
    const r = await waitRec(firstRid, (x) => x.consent_confirmed && x.checks.owned && x.checks.no_private, 10000);
    await waitFor("/Consent complete/.test(document.getElementById('c-status').innerText)", 6000, "consent complete line");
    await sleep(400);
    await shot("proof/onboard_consent.png");
    return [!!r, `consent ${r.consent_confirmed}, owned ${r.checks.owned}, nothing private ${r.checks.no_private}`];
  });
  await check("S9", "A sample's hands and robot poses are in on arrival, on the consent page, with no button to press", async () => {
    const t0 = Date.now();
    await open(at(2));
    await waitFor("/Hands found in/.test(document.getElementById('hands-result').innerText)", 6000, "hands result line");
    const ms = Date.now() - t0;
    const r = await waitRec(firstRid, (x) => x.hands && x.hands.frames_total > 0, 4000);
    const noButton = await ev("document.getElementById('btn-hands').hidden");
    await waitFor("!!document.getElementById('btn-next') && !document.getElementById('btn-next').classList.contains('ghost')", 4000, "Next is the green button");
    await sleep(400);
    await shot("proof/onboard_hands_sample.png");
    // The saved hands load with the clip, so consent plus hands is done on arrival: Next is the green button.
    return [ms < 3000 && r.has_3d && noButton,
      `${ms} ms to the result; 3D ${r.has_3d}; no Find hands button ${noButton}; Next is green`];
  });
  await check("S11", "Languages first: all 15 can be picked before any steps; Thai, Burmese, Hindi and Japanese saved", async () => {
    await open(at(3));
    await waitFor("document.querySelectorAll('#lang-groups .lang-opt').length >= 15", 8000, "language options");
    const n = await ev("document.querySelectorAll('#lang-groups .lang-opt').length");
    const allOpen = await ev("[...document.querySelectorAll('#lang-groups .lang-opt')].filter((b) => b.dataset.code !== 'en').every((b) => !b.disabled)");
    for (const code of ["hi", "ja"]) {
      await ev(`document.querySelector('#lang-groups .lang-opt[data-code="${code}"]').click()`);
      await sleep(120);
    }
    await ev("document.getElementById('btn-save-langs').click()");
    const r = await waitRec(firstRid, (x) => x.languages && (x.languages.chosen || []).join() === "th,my,hi,ja,en", 8000);
    await sleep(400);
    const prev = await ev("document.querySelectorAll('#lang-prev .lp-row').length");
    await shot("proof/onboard_languages.png");
    // A sample's saved steps now arrive with its clip, so steps may already be there.
    return [n === 15 && allOpen && prev === 5 && !!r,
      `${n} languages offered, all open: ${allOpen}; saved ${r.languages.chosen.join(", ")} (${r.steps.length} saved steps came with the clip); plan shows ${prev} rows`];
  });
  await check("S10", "A sample's steps are written when the Lesson opens, offline, in the languages picked first", async () => {
    const t0 = Date.now();
    await open(at(5));
    await waitFor("document.querySelectorAll('#srows .srow').length > 0 || (!!document.getElementById('btn-draft') && !document.getElementById('btn-draft').disabled)", 8000, "steps or the step writer");
    const hadWriter = await ev("!!document.getElementById('btn-draft')");
    const agreeHidden = hadWriter ? await ev("document.getElementById('draft-agree').closest('label').hidden") : true;
    if (hadWriter) await ev("document.getElementById('btn-draft').click()");
    const r = await waitRec(firstRid, (x) => x.steps.length === 4 && (!x.job || x.job.state !== "running"), 10000);
    await waitFor("document.querySelectorAll('#srows .srow').length === 4 && !document.getElementById('draft-box')", 6000, "4 steps listed");
    const ms = Date.now() - t0;
    await sleep(1200);
    await shot("proof/onboard_transcribe.png");
    const lesson = (r.languages.lesson || []).join();
    return [ms < 4000 && agreeHidden && r.draft_source === "saved_sample" && lesson === "th,my,hi,ja,en",
      `${ms} ms; ${r.steps.length} steps, source ${r.draft_source}; lesson languages ${lesson}; ${hadWriter ? "loaded with one click" : "already there on arrival"}`];
  });
  await check("S12", "Lesson: the translation column is the first chosen language; every step approved", async () => {
    await open(at(5));
    await waitFor("document.querySelectorAll('#srows .srow').length === 4", 8000, "4 step rows");
    const lang = await ev("document.querySelector('#srows .s-th').dataset.lang");
    await ev("document.querySelectorAll('#srows .s-ok').forEach((c) => { if (!c.checked) c.click(); })");
    await ev("document.getElementById('btn-save-steps').click()");
    const r = await waitRec(firstRid, (x) => x.ready.approved === 4, 8000);
    await waitFor("/All 4 steps approved/.test(document.getElementById('approved-line').innerText)", 6000, "approved line");
    const switches = await ev("document.querySelectorAll('#srows .approve.on').length");
    await sleep(400);
    await shot("proof/onboard_check.png");
    return [lang === "th" && !!r && switches === 4, `translation column ${lang}; approved ${r.ready.approved} of ${r.ready.steps_total}; ${switches} green Approve switches`];
  });
  await check("S18", "Lesson shows each step the way the learner gets it: Thai caption on his video, English under it", async () => {
    await open(at(5));
    await waitFor("document.querySelectorAll('#srows .srow').length === 4", 8000, "4 step rows");
    const steps = (await waitRec(firstRid, () => true, 2000)).steps;
    await ev("document.querySelectorAll('#srows .srow')[2].querySelector('button[title=\"Play this step\"]').click()");
    await waitFor(`Math.abs(document.querySelector('#step-card video').currentTime - ${steps[2].start}) < 1.5`, 5000, "third step plays");
    const want = JSON.stringify((steps[2].th || "").trim());
    await waitFor(`!document.getElementById('lesson-cap').hidden && document.querySelector('#lesson-cap .rv-cap-main').innerText.trim() === ${want}`, 5000, "Thai caption of step 3");
    const en = await ev("document.querySelector('#lesson-cap .rv-cap-en').innerText.trim()");
    const segs = await ev("document.querySelectorAll('.ck-left .timeline .seg-step').length");
    await sleep(500);
    await shot("proof/onboard_review.png");
    return [en === (steps[2].en || "").trim() && segs === 4, `caption "${steps[2].th}" / "${en}"; ${segs} timeline blocks`];
  });
  await check("S13", "In the demo, the lesson has every step and exactly the chosen languages, even in stage mode", async () => {
    await open(at(7));
    await waitFor("!!document.getElementById('btn-activate') && !document.getElementById('btn-activate').disabled", 10000, "Use in the demo enabled");
    await sleep(400);
    await shot("proof/onboard_ready.png");
    await ev("document.getElementById('btn-activate').click()");
    await waitFor("/In the demo now/.test(document.getElementById('step-card').innerText)", 15000, "in the demo now");
    await sleep(400);
    await shot("proof/onboard_ready_active.png");
    const st = await api("/api/state");
    const snap = st.data || st;
    const codes = (snap.languages || []).map((x) => x.code).join(",");
    const full = snap.steps_total === 4 && !snap.stage;
    await fetch(`${BASE}/api/screen`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screen: 3 }) });
    await send("Page.navigate", { url: `${BASE}/lesson` });
    await waitFor("document.querySelectorAll('#lang-picker button').length > 0", 15000, "lesson language picker");
    await sleep(1000);
    const count = await ev("document.querySelectorAll('#lang-picker button').length");
    const names = await ev("[...document.querySelectorAll('#lang-picker button')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()).join(' / ')");
    await shot("proof/lesson_chosen_languages.png");
    return [codes === "th,my,hi,ja,en" && count === 5 && full,
      `server in stage mode; lesson has ${snap.steps_total} steps (stage lesson ${snap.stage ? "on" : "off"}); state languages ${codes}; lesson picker ${count}: ${names}`];
  });

  await check("S14", "Listen plays at once: the sample's spoken steps were saved and loaded with its draft", async () => {
    const pre = join(ROOT, "app/static/samples/prebaked/sequin-embroidery/tts");
    const saved = readdirSync(pre).filter((f) => f.endsWith(".m4a"));
    const ttsDir = join(tmp, "media/tts");
    const have = new Set(existsSync(ttsDir) ? readdirSync(ttsDir) : []);
    const missing = saved.filter((f) => !have.has(f));
    const times = [];
    const kinds = [];
    for (const [lang, step] of [["th", 1], ["hi", 2], ["ja", 3], ["en", 4]]) {
      const t0 = Date.now();
      const r = await fetch(`${BASE}/api/voice?lang=${lang}&step=${step}`);
      const body = await r.arrayBuffer();
      times.push(Date.now() - t0);
      kinds.push(`${lang} step ${step}: ${r.status} ${r.headers.get("x-voice-kind")} ${body.byteLength} B`);
    }
    const slowest = Math.max(...times);
    return [saved.length > 0 && missing.length === 0 && kinds.every((k) => / 200 computer /.test(k)) && slowest < 500,
      `${saved.length} saved clips, ${missing.length} missing before anyone pressed Listen; ${kinds.join("; ")}; slowest ${slowest} ms`];
  });

  // Where an element ends, against the top of the bottom bar (or the window when the bar is hidden).
  const place = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return "missing";
    const b = e.getBoundingClientRect().bottom; const n = document.getElementById("nav-row");
    const top = n && !n.hidden && n.getBoundingClientRect().height ? n.getBoundingClientRect().top : innerHeight;
    return b <= top + 0.5 ? "ok" : "under the bar by " + Math.round(b - top) + " px"; })()`);
  const FIT = [
    [1, [".v-player"]],
    [2, ["#c-status", ".tri[data-q='face']", "#c-share", "#c-private", "#hands-result"]],
    [3, ["#btn-save-langs", "#lang-groups .lang-opt[data-code='en']"]],
    [4, ["#eg-rows", "#eg-pct", ".eg-stage video"]],
    [5, [".ck-left .stage", "#approved-line", "#srows .srow:first-child .approve"]],
    [6, ["#lab-frame"]],
    [7, ["#ready-watch", "#btn-open-demo"]],
  ];
  for (const [w, hgt, need] of [[1920, 1080, "all"], [1440, 900, "first"]]) {
    await check(w === 1920 ? "S15" : "S16", w === 1920
      ? "At 1920x1080 every step fits on one screen, above the bottom bar"
      : "At 1440x900 every step's main button is on screen without scrolling", async () => {
      await size(w, hgt);
      const bad = [];
      const seen = [];
      for (const [step, sels] of FIT) {
        await open(at(step));
        await waitFor(`!!document.querySelector(${JSON.stringify(sels[0])})`, 8000, `step ${step}`);
        await sleep(700);
        for (const sel of need === "all" ? sels : sels.slice(0, 1)) {
          const where = await place(sel);
          seen.push(`${step} ${sel}: ${where}`);
          if (where !== "ok") bad.push(`step ${step} ${sel}: ${where}`);
        }
        if (w === 1440) await shot(`proof/onboard_1440_step${step}.png`);
      }
      await size(1920, 1080);
      return [bad.length === 0, bad.length ? bad.join("; ") : `${seen.length} parts checked, all on screen`];
    });
  }

  await check("S17", "Arrow keys move between steps, never while typing, and leaving Languages keeps the choice", async () => {
    const key = async (k, code) => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code });
    };
    const stepNow = () => ev("Number(new URLSearchParams(location.hash.slice(1)).get('step'))");
    await open(at(3));
    await waitFor("!!document.querySelector('#lang-groups .lang-opt[data-code=\"ko\"]')", 8000, "languages");
    await ev("document.querySelector('#lang-groups .lang-opt[data-code=\"ko\"]').click()");
    await sleep(150);
    await key("ArrowRight", 39);
    await waitFor("!!document.getElementById('eg-rows')", 8000, "engine step after the arrow key");
    const after = await stepNow();
    const r = await waitRec(firstRid, (x) => (x.languages.chosen || []).includes("ko"), 8000);
    await open(at(5));
    await waitFor("document.querySelectorAll('#srows .srow').length > 0", 8000, "lesson step");
    await ev("document.querySelector('#srows .s-en').focus()");
    await key("ArrowRight", 39);
    await sleep(400);
    const typing = await stepNow();
    await ev("document.activeElement.blur()");
    await key("ArrowLeft", 37);
    await waitFor("!!document.getElementById('eg-rows')", 8000, "back to the engine step");
    const back = await stepNow();
    return [after === 4 && typing === 5 && back === 4 && !!r,
      `right arrow went from Languages to step ${after}; Korean saved on the way: ${!!r} (${r && r.languages.chosen.join(", ")}); arrow while typing stayed on ${typing}; left arrow went to ${back}`];
  });

  await check("S20", "Robot lab: a sample's lab loads inside the step, read only, with its 3D count in the caption", async () => {
    await open(at(6));
    await waitFor("!!document.getElementById('lab-frame')", 8000, "lab frame");
    await waitFor("(() => { const t = document.getElementById('lab-cap').innerText; return /3D in \\d+ of \\d+ frames/.test(t) ? t : ''; })()", 20000, "3D count in the caption");
    const cap = await ev("document.getElementById('lab-cap').innerText");
    const inner = await ev(`(() => { const d = document.getElementById('lab-frame').contentDocument; const se = d.scrollingElement;
      return { embed: d.documentElement.classList.contains('tn-embed'), loaded: !!d.getElementById('loading') && d.getElementById('loading').hidden,
        meta: d.getElementById('meta').textContent, scroll: se.scrollHeight - se.clientHeight }; })()`);
    await shot("proof/onboard_robot_lab_sample.png");
    return [!!cap && inner.embed && inner.loaded && /3D in/.test(inner.meta), `${cap} | lab: ${inner.meta.trim().replace(/\s+/g, " ")} | inner scroll ${inner.scroll}px`];
  });

  await check("S21", "MueKru engine: says it is a replay, Skip ends it at once, and its numbers are the recording's own", async () => {
    await open(at(4));
    await waitFor("!!document.getElementById('eg-rows')", 8000, "engine step");
    const note = await ev("document.querySelector('.eg-note').innerText");
    await ev("(() => { const b = document.getElementById('eg-skip'); if (b && !b.hidden) b.click(); })()");
    await waitFor("document.getElementById('eg').classList.contains('done') && !document.getElementById('eg-again').hidden && document.getElementById('eg-pct').innerText === '100%'", 4000, "engine done");
    const nums = await ev("[...document.querySelectorAll('#eg-rows .eg-num')].map((e) => Number(e.innerText.replace(/[^0-9]/g, '') || 0))");
    const r = await waitRec(firstRid, () => true, 3000);
    const steps = (r.ready || {}).steps_total || 0, hands = (r.hands || {}).frames_with_hands || 0;
    await shot("proof/onboard_engine_sample.png");
    return [/replay of the results/.test(note) && /Sample video/.test(note) && nums[0] === steps && nums[1] === hands && steps > 0 && hands > 0,
      `note "${note}" | numbers ${nums.join(", ")} | recording: ${steps} steps, hands in ${hands} frames`];
  });

  await check("S19", "No AI names on any of the 7 steps or the upload page (proper names aside)", async () => {
    const hits = [];
    for (const [hash, sel] of [[at(1), "#step-card h2"], [at(2), "#hands-result"], [at(3), "#lang-groups"], [at(4), "#eg-rows"], [at(5), "#srows"], [at(6), "#lab-cap"], [at(7), "#ready-act"], ["#new", "#drop-video"]]) {
      await open(hash);
      await waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, 8000, hash);
      await sleep(400);
      const t = (await ev("document.getElementById('canvas').innerText")).replace(/Embodied AI Labs/g, "");
      const m = t.match(/\bAI\b|the AI model|the AI provider/g);
      if (m) hits.push(`${hash}: ${[...new Set(m)].join(", ")}`);
    }
    return [hits.length === 0, hits.length ? hits.join("; ") : "none on steps 1 to 7 or the upload page"];
  });

  await check("S6", "Nothing left this laptop, and the page threw nothing", async () => {
    const outside = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith("data:") && !u.startsWith("blob:") && u !== "about:blank");
    return [outside.length === 0 && errors.length === 0, `${requests.length} requests, ${outside.length} outside; page errors ${errors.length}${errors.length ? `: ${errors.join(" | ").slice(0, 200)}` : ""}`];
  });
} finally {
  try { ws.close(); } catch (e) { /* closed */ }
  chrome.kill();
  server.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
const rows = results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? "PASS" : "**FAIL**"} | ${String(r.detail).replace(/\|/g, "/")} |`).join("\n");
writeFileSync(join(ROOT, "proof/samples_flow.md"), [
  "# Sample videos on \"Add a work video\"", "",
  `Run ${new Date().toISOString()} on a throwaway copy of the preview data (port ${PORT}).`, "",
  "| Check | What | Result | Detail |", "|:--|:--|:--|:--|", rows, "",
  "Screenshots: proof/onboard_samples.png (1920x1080), proof/onboard_samples_small.png (1288x837).", "",
].join("\n"));
if (serverErr.trim()) console.log(`server said:\n${serverErr.trim().split("\n").slice(-5).join("\n")}`);
console.log(`${passed} passed, ${results.length - passed} failed. Report: proof/samples_flow.md`);
process.exit(passed === results.length ? 0 : 1);
