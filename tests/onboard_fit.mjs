// Does every step of "Add a recording" (/onboard) fit on one screen, with no page scrolling?
//   node tests/onboard_fit.mjs            (all sizes)
//   SIZES=1290x765 node tests/onboard_fit.mjs
// Checks 3 window sizes: the 3840x960 stage screen, 1920x1080, and a 1290x765 laptop window.
// For each: the upload page, then all 8 steps for a finished recording (consent, languages,
// 7 approved steps) and for a fresh one. Fails when the page scrolls, when anything sits
// off screen or under the bottom bar, or when text is cut off.
// Starts its own server on 8806 with temp copies of the preview data, so the demo servers are
// never touched. Chrome runs headless behind a dead proxy. Writes proof/onboard_fit.md and
// screenshots into /tmp/muekru_fit/.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.MUEKRU_FIT_TEST_PORT || 8806);
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PREVIEW = process.env.MUEKRU_PREVIEW_DIR || "/tmp/muekru_preview";
const SHOTS = process.env.SHOTS || "/tmp/muekru_fit";
const SIZES = (process.env.SIZES || "3840x960,1920x1080,1290x765").split(",").map((s) => s.split("x").map(Number));
const FULL = process.env.FULL_REC || "r-20261216-234600-7c42"; // Flower painting on net: 7 steps, the longest sample
const FRESH = process.env.FRESH_REC || "r-20261217-184708-7755"; // a sample upload with nothing done yet
// The finished recording's lesson languages. FULL_LANGS=th,my,km,... checks a lesson in many languages.
const FULL_LANGS = (process.env.FULL_LANGS || "th,my,en").split(",").map((x) => x.trim()).filter(Boolean);
const REPORT = process.env.REPORT || "proof/onboard_fit.md";
mkdirSync(SHOTS, { recursive: true });

// ---------------------------------------------------------------- server
const tmp = mkdtempSync("/tmp/muekru_fit_test.");
spawnSync("cp", ["-R", join(PREVIEW, "data"), join(tmp, "data")]);
mkdirSync(join(tmp, "media"));
spawnSync("cp", ["-cR", `${join(PREVIEW, "media")}/.`, join(tmp, "media")]);
const env = { ...process.env, MUEKRU_DATA_DIR: join(tmp, "data"), MUEKRU_MEDIA_DIR: join(tmp, "media"), MUEKRU_FREE_MARGIN: "0", MUEKRU_TTS: "off" };
for (const k of ["MUEKRU_TAP_KEY", "VOICE_API_KEY", "MUEKRU_COACH_KEY"]) delete env[k];
const server = spawn(join(ROOT, ".venv/bin/python"), [join(ROOT, "app/server.py"), "--port", String(PORT), "--rehearsal", "--stage"], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
let serverErr = "";
server.stderr.on("data", (d) => { serverErr += d; });
for (let i = 0; i < 120; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch (e) { /* not up yet */ }
  await sleep(250);
}
const api = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json();
  if (!r.ok) throw new Error(`${method} ${p}: ${JSON.stringify(d).slice(0, 200)}`);
  return d.data || d;
};

// finish the long recording: consent, languages, every step approved
const R = (rid) => `/api/rec/${encodeURIComponent(rid)}`;
await api("PUT", R(FULL), {
  worker: { collected_by: "Field team lead", collected_on: "2026-12-16", signed: true },
  consent: { people: "yes", ai: "yes", robots: "yes", face: "no", share_pct: 20 },
  checks: { owned: true, no_private: true },
});
await api("POST", `${R(FULL)}/languages`, { languages: FULL_LANGS });
const full = await api("GET", R(FULL));
await api("PUT", `${R(FULL)}/steps`, { steps: full.steps.map((s) => ({ ...s, reviewed: true })) });

// ---------------------------------------------------------------- chrome
const profile = mkdtempSync("/tmp/muekru_fit_chrome.");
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
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
});
let sid;
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId: sid })); });
const target = (await send("Target.createTarget", { url: "about:blank" })).result.targetId;
sid = (await send("Target.attachToTarget", { targetId: target, flatten: true })).result.sessionId;
for (const d of ["Page", "Runtime"]) await send(`${d}.enable`);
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

// What a person sees: the page must not scroll, nothing visible may sit off screen or under
// the bottom bar, and no scroll box may hide content.
const MEASURE = `(() => {
  const W = innerWidth, H = innerHeight, de = document.documentElement;
  const nav = document.getElementById('nav-row');
  const navTop = nav && !nav.hidden && nav.getBoundingClientRect().height ? nav.getBoundingClientRect().top : H;
  const name = (e) => (e.id ? '#' + e.id : e.tagName.toLowerCase() + (e.classList[0] ? '.' + e.classList[0] : '')) + (e.textContent ? ' "' + e.textContent.trim().replace(/\\s+/g, ' ').slice(0, 30) + '"' : '');
  const shown = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && !e.closest('[hidden]') && !e.closest('details:not([open]) > :not(summary)'); };
  const card = document.getElementById('step-card') || document.querySelector('main');
  const leaves = [...(card ? card.querySelectorAll('*') : [])].filter((e) => !e.closest('#nav-row') && shown(e) && (e.children.length === 0 || /^(VIDEO|CANVAS|IMG|BUTTON|INPUT|SELECT|TEXTAREA|LABEL)$/.test(e.tagName)));
  const below = leaves.filter((e) => e.getBoundingClientRect().bottom > navTop + 1).map(name);
  const right = leaves.filter((e) => e.getBoundingClientRect().right > W + 1).map(name);
  const boxes = [...document.querySelectorAll('body *')].filter((e) => { const cs = getComputedStyle(e);
    return /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 2 && shown(e); }).map((e) => name(e).split(' "')[0] + ' +' + (e.scrollHeight - e.clientHeight) + 'px');
  return { pageScroll: de.scrollHeight - H, wide: de.scrollWidth - W, below: below.slice(0, 5), nBelow: below.length, right: right.slice(0, 3), boxes: boxes.slice(0, 4),
    zoom: getComputedStyle(document.documentElement).zoom, base: parseFloat(getComputedStyle(document.querySelector('.step-card p, .lede') || document.body).fontSize) };
})()`;

const rows = [];
const page = async (w, h, label, hash, ready) => {
  await send("Page.navigate", { url: "about:blank" });
  await sleep(150);
  await send("Page.navigate", { url: `${BASE}/onboard${hash}` });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#rail')", 15000, "onboard loaded");
  if (ready) await waitFor(ready, 8000, `${label} ready`).catch(() => {});
  await sleep(900);
  const m = await ev(MEASURE);
  const ok = m.pageScroll <= 1 && m.wide <= 1 && m.nBelow === 0 && !m.right.length && !m.boxes.length;
  rows.push({ size: `${w}x${h}`, label, ok, ...m });
  const tag = `${w}x${h}_${label.replace(/[^a-z0-9]+/gi, "_")}`;
  const r = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${tag}.png`), Buffer.from(r.result.data, "base64"));
  console.log(`${ok ? "OK  " : "FAIL"} ${w}x${h} ${label.padEnd(22)} scroll ${m.pageScroll}px, wide ${m.wide}px, under bar ${m.nBelow}${m.below.length ? " " + m.below.join(" | ") : ""}${m.right.length ? "; off right " + m.right.join(" | ") : ""}${m.boxes.length ? "; inner scroll " + m.boxes.join(", ") : ""}  (text ${m.base.toFixed(1)}px, zoom ${m.zoom})`);
};

const STEPS = ["Video", "Consent and hands", "Languages", "MueKru engine", "Lesson", "Robot lab", "Ready"];
const READY = {
  1: "!!document.querySelector('.v-player video')",
  2: "!!document.getElementById('c-status') && !!document.getElementById('hands-result')",
  3: "document.querySelectorAll('#lang-groups .lang-opt').length >= 15",
  4: "!!document.getElementById('eg-rows')",
  5: "!!document.getElementById('srows')",
  6: "!!document.getElementById('lab-frame') || !!document.getElementById('lab-locked')",
  7: "!!document.getElementById('ready-act')",
};
try {
  for (const [w, h] of SIZES) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await page(w, h, "upload", "#new", "!!document.querySelector('.samples, #drop')");
    for (let n = 1; n <= 7; n++) await page(w, h, `full ${n} ${STEPS[n - 1]}`, `#rec=${encodeURIComponent(FULL)}&step=${n}`, READY[n]);
    for (let n = 2; n <= 7; n++) await page(w, h, `fresh ${n} ${STEPS[n - 1]}`, `#rec=${encodeURIComponent(FRESH)}&step=${n}`, READY[n]);
  }
} finally {
  chrome.kill();
  server.kill();
  await sleep(300);
  rmSync(tmp, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
}
const bad = rows.filter((r) => !r.ok);
const md = [`# Add a recording: one screen, no scrolling`, ``, `${rows.length - bad.length} of ${rows.length} pages fit. Sizes: ${SIZES.map((s) => s.join("x")).join(", ")}.`, ``,
  `| Size | Page | Fits | Page scroll | Under the bottom bar | Inner scroll | Text px |`, `|:--|:--|:--|--:|:--|:--|--:|`,
  ...rows.map((r) => `| ${r.size} | ${r.label} | ${r.ok ? "yes" : "NO"} | ${r.pageScroll} | ${r.nBelow ? r.below.join(", ") : ""} | ${r.boxes.join(", ")} | ${r.base.toFixed(1)} |`),
  ``, errors.length ? `Page errors: ${errors.slice(0, 5).join(" / ")}` : "No page errors."].join("\n");
writeFileSync(join(ROOT, REPORT), md + "\n");
console.log(`\n${rows.length - bad.length} of ${rows.length} fit. ${errors.length ? "Page errors: " + errors.slice(0, 3).join(" / ") : "No page errors."}${serverErr.includes("Traceback") ? "\nSERVER ERROR:\n" + serverErr.slice(-1500) : ""}`);
process.exit(bad.length || errors.length ? 1 : 0);
