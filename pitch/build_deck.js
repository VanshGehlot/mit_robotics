// Builds pitch/MueKru_pitch.pptx. Run from this folder:
//   npm install        (once)
//   node build_deck.js
// Text in [square brackets] is a placeholder the team must fill. See README.md.
const fs = require("fs");
const path = require("path");
const pptxgen = require("pptxgenjs");

const SKILL = process.env.PPTX_SKILL_DIR || "";
const OUT = path.join(__dirname, "MueKru_pitch.pptx");
const A = (f) => path.join(__dirname, "assets", f);

// Calm and light: deep green text on white or paper, gold only as a small accent,
// rose only for "no".
const THEME = {
  name: "MueKru",
  headFontFace: "Arial",
  bodyFontFace: "Arial",
  colors: {
    dk1: "0D3B2E", // deep green, all text
    lt1: "FFFFFF", // white
    dk2: "072219",
    lt2: "F4F1EA", // paper
    accent1: "F5A81C", // gold, small accents only
    accent2: "0D3B2E",
    accent3: "B32A44", // rose, only for "no"
    accent4: "4F6B61", // muted green for captions and sources
    accent5: "FCEFD2", // soft gold
    accent6: "E3DED3", // lines
    hlink: "0D3B2E",
    folHlink: "4F6B61",
  },
};
const HL = "FCEFD2"; // placeholder highlight (hex only option)
const BORDER = "E3DED3"; // table borders (hex only option)

const pres = new pptxgen();
pres.layout = "LAYOUT_WIDE"; // 13.333 x 7.5 in
pres.title = "MueKru pitch";
pres.author = "MueKru team";
pres.company = "MueKru";
pres.theme = { headFontFace: THEME.headFontFace, bodyFontFace: THEME.bodyFontFace };
const C = pres.SchemeColor;

// ---------------------------------------------------------------- layouts
const footer = () => ({ text: { text: "MueKru มือครู", options: { x: 0.6, y: 6.95, w: 4, h: 0.35, fontSize: 11, color: C.accent4, margin: 0, lang: "th-TH" } } });
const slideNum = () => ({ x: 12.13, y: 6.95, w: 0.6, h: 0.35, fontSize: 11, color: C.accent4, align: "right" });
const titlePh = (size) => ({ placeholder: { options: { name: "title", type: "title", x: 0.6, y: 0.4, w: 12.13, h: 0.95, fontSize: size, bold: true, color: C.text1, valign: "middle", align: "left", margin: 0 }, text: "" } });

// Hosts: Bangkok Bank and the MIT Media Lab, as in the organisers' handout.
// Say "hosted by", never "partner": they host the hackathon, they do not endorse MueKru.
const BBL_AR = 441 / 109, ML_AR = 1298 / 700; // logo width / height
const hostLogos = (x, y, hBank, hMl, gap) => {
  const wB = hBank * BBL_AR, wM = hMl * ML_AR, mid = y + Math.max(hBank, hMl) / 2;
  return [
    { image: { x, y: mid - hBank / 2, w: wB, h: hBank, path: A("bangkok-bank.png"), altText: "Bangkok Bank" } },
    { line: { x: x + wB + gap, y: mid - hMl * 0.4, w: 0, h: hMl * 0.8, line: { color: "C9C3B6", width: 0.75 } } },
    { image: { x: x + wB + 2 * gap, y: mid - hMl / 2, w: wM, h: hMl, path: A("mit-media-lab.png"), altText: "MIT Media Lab" } },
  ];
};
const FOOT_HOSTS = hostLogos(10.3, 6.975, 0.2, 0.3, 0.14); // ends near 11.95, left of the slide number
pres.defineSlideMaster({
  title: "MK_TITLE",
  background: { color: C.background1 },
  objects: [
    { placeholder: { options: { name: "title", type: "title", x: 0.7, y: 1.25, w: 6.6, h: 1.15, fontSize: 54, bold: true, color: C.text1, valign: "bottom", align: "left", margin: 0 }, text: "" } },
    { placeholder: { options: { name: "body", type: "body", x: 0.7, y: 2.5, w: 6.6, h: 0.7, fontSize: 30, bold: true, color: C.text1, valign: "top", align: "left", margin: 0 }, text: "" } },
    ...hostLogos(0.7, 0.42, 0.34, 0.52, 0.2),
  ],
});
pres.defineSlideMaster({ title: "MK_LIGHT", background: { color: C.background1 }, objects: [titlePh(36), footer(), ...FOOT_HOSTS], slideNumber: slideNum() });
pres.defineSlideMaster({ title: "MK_PAPER", background: { color: C.background2 }, objects: [titlePh(40), footer(), ...FOOT_HOSTS], slideNumber: slideNum() });

// ---------------------------------------------------------------- helpers
let objN = 0;
const nm = (base) => `${base} ${++objN}`;

function text(slide, t, o) {
  slide.addText(t, Object.assign({ isTextBox: true, margin: 0, valign: "top", color: C.text1, objectName: nm("Text") }, o));
}
const run = (t, extra) => ({ text: t, options: extra || {} });
// a placeholder run: bold and highlighted, easy to spot and easy to replace
const ph = (t, extra) => ({ text: t, options: Object.assign({ bold: true, highlight: HL }, extra || {}) });

function card(slide, x, y, w, h, fill, lineColor, dash) {
  const o = {
    x, y, w, h, rectRadius: 0.12,
    fill: { color: fill || C.background2 },
    line: lineColor ? { color: lineColor, width: 1.25 } : { type: "none" },
    objectName: nm("Card"),
  };
  if (dash) o.line.dashType = "dash";
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, o);
}
function num(slide, n, x, y, d) {
  slide.addText(String(n), {
    shape: pres.shapes.OVAL, x, y, w: d, h: d,
    fill: { color: C.accent1 }, line: { type: "none" },
    color: C.text1, fontSize: 16, bold: true, align: "center", valign: "middle", margin: 0,
    objectName: nm("Number"),
  });
}
function line(slide, x1, y1, x2, y2, color, width) {
  const o = {
    x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1),
    line: { color, width: width || 1 }, objectName: nm("Line"),
  };
  if ((x2 - x1) * (y2 - y1) < 0) o.flipV = true;
  slide.addShape(pres.shapes.LINE, o);
}
function arrow(slide, x, y1, y2) {
  slide.addShape(pres.shapes.LINE, {
    x, y: y1, w: 0, h: y2 - y1,
    line: { color: C.accent4, width: 2, endArrowType: "triangle" }, objectName: nm("Arrow"),
  });
}
function dot(slide, cx, cy, d, color) {
  slide.addShape(pres.shapes.OVAL, { x: cx - d / 2, y: cy - d / 2, w: d, h: d, fill: { color }, line: { type: "none" }, objectName: nm("Dot") });
}
function ring(slide, cx, cy, d) {
  slide.addShape(pres.shapes.OVAL, { x: cx - d / 2, y: cy - d / 2, w: d, h: d, fill: { color: C.background1 }, line: { color: C.accent4, width: 1.5 }, objectName: nm("Open step") });
}
// "no": rose circle with a white bar
function noMark(slide, x, y, d) {
  dot(slide, x + d / 2, y + d / 2, d, C.accent3);
  slide.addShape(pres.shapes.RECTANGLE, { x: x + d * 0.27, y: y + d * 0.44, w: d * 0.46, h: d * 0.12, fill: { color: C.background1 }, line: { type: "none" }, objectName: nm("No bar") });
}
// "yes": gold circle with a green tick
function yesMark(slide, x, y, d) {
  dot(slide, x + d / 2, y + d / 2, d, C.accent1);
  line(slide, x + d * 0.26, y + d * 0.52, x + d * 0.43, y + d * 0.68, C.text1, 2);
  line(slide, x + d * 0.43, y + d * 0.68, x + d * 0.74, y + d * 0.33, C.text1, 2);
}
// padlock drawn from shapes; open = shackle lifted
function lockIcon(slide, x, y, s, color, open) {
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, {
    x: x + (open ? 0.44 : 0.22) * s, y: y - (open ? 0.2 : 0) * s, w: 0.56 * s, h: 0.75 * s, rectRadius: 0.28 * s,
    fill: { type: "none" }, line: { color, width: Math.max(1.5, s * 7) }, objectName: nm("Lock shackle"),
  });
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, {
    x, y: y + 0.42 * s, w: s, h: 0.58 * s, rectRadius: 0.08 * s,
    fill: { color }, line: { type: "none" }, objectName: nm("Lock body"),
  });
  dot(slide, x + 0.5 * s, y + 0.69 * s, 0.14 * s, C.background1);
}
function cameraIcon(slide, x, y, s) {
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, { x: x + 0.14 * s, y: y + 0.1 * s, w: 0.3 * s, h: 0.2 * s, rectRadius: 0.04 * s, fill: { color: C.text1 }, line: { type: "none" }, objectName: nm("Camera top") });
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, { x, y: y + 0.24 * s, w: s, h: 0.66 * s, rectRadius: 0.1 * s, fill: { color: C.text1 }, line: { type: "none" }, objectName: nm("Camera body") });
  dot(slide, x + 0.5 * s, y + 0.57 * s, 0.42 * s, C.background1);
  dot(slide, x + 0.5 * s, y + 0.57 * s, 0.2 * s, C.accent1);
}
function listIcon(slide, x, y, s) {
  for (let i = 0; i < 3; i++) {
    const cy = y + 0.17 * s + i * 0.33 * s;
    dot(slide, x + 0.1 * s, cy, 0.2 * s, i < 2 ? C.accent1 : C.accent6);
    slide.addShape(pres.shapes.ROUNDED_RECTANGLE, {
      x: x + 0.3 * s, y: cy - 0.06 * s, w: 0.7 * s, h: 0.12 * s, rectRadius: 0.06 * s,
      fill: { color: i < 2 ? C.text1 : C.accent6 }, line: { type: "none" }, objectName: nm("List line"),
    });
  }
}
function personIcon(slide, x, y, s) {
  dot(slide, x + 0.5 * s, y + 0.22 * s, 0.4 * s, C.text1);
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, { x: x + 0.14 * s, y: y + 0.5 * s, w: 0.72 * s, h: 0.45 * s, rectRadius: 0.2 * s, fill: { color: C.text1 }, line: { type: "none" }, objectName: nm("Person body") });
}
// 21 hand joints in the usual hand tracking order (wrist, thumb, index, middle, ring, little finger)
const HAND = [[0.50, 0.00], [0.30, 0.12], [0.16, 0.30], [0.07, 0.47], [0.00, 0.62], [0.36, 0.62], [0.33, 0.88], [0.31, 1.05], [0.30, 1.20],
  [0.52, 0.66], [0.52, 0.95], [0.52, 1.13], [0.52, 1.30], [0.67, 0.62], [0.70, 0.88], [0.72, 1.04], [0.73, 1.18], [0.80, 0.53], [0.86, 0.73], [0.89, 0.86], [0.92, 0.98]];
const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [0, 17], [17, 18], [18, 19], [19, 20]];
function handSkeleton(slide, x, y, h) {
  const k = h / 1.3;
  const P = ([u, v]) => [x + u * k, y + (1.3 - v) * k];
  BONES.forEach(([a, b]) => { const p = P(HAND[a]), q = P(HAND[b]); line(slide, p[0], p[1], q[0], q[1], C.accent4, 2); });
  HAND.forEach((pt, i) => {
    const [px, py] = P(pt);
    const tip = [4, 8, 12, 16, 20].includes(i);
    dot(slide, px, py, tip ? 0.15 : 0.1, tip ? C.accent1 : C.text1);
  });
}
// one row of the gate: a mark and a label on a card
function chip(slide, x, y, w, h, label, kind, fill) {
  card(slide, x, y, w, h, fill);
  const d = 0.38, mx = x + 0.22, my = y + (h - d) / 2;
  if (kind === "yes") yesMark(slide, mx, my, d);
  else if (kind === "no") noMark(slide, mx, my, d);
  else lockIcon(slide, mx + 0.03, my + 0.02, 0.32, C.text1, kind === "open");
  text(slide, label, { x: x + 0.8, y, w: w - 0.95, h, fontSize: 17, bold: true, valign: "middle" });
}
// the rule as a picture: learner passed AND worker says yes, then the robot side opens
function gate(slide, x, y, w, state, fill) {
  const h = 0.72;
  chip(slide, x, y, w, h, "A learner passed", "yes", fill);
  text(slide, "and", { x, y: y + h + 0.03, w, h: 0.4, fontSize: 15, color: C.accent4, align: "center", valign: "middle" });
  chip(slide, x, y + h + 0.46, w, h, state === "no" ? "The worker says no" : "The worker says yes", state === "no" ? "no" : "yes", fill);
  const ay = y + 2 * h + 0.56;
  arrow(slide, x + w / 2, ay, ay + 0.42);
  chip(slide, x, ay + 0.52, w, h, state === "no" ? "Robot side stays locked" : "Robot side opens", state === "no" ? "lock" : "open", fill);
  return ay + 0.52 + h;
}
function image(slide, file, x, y, w, h, alt) {
  slide.addImage({ path: A(file), x, y, w, h, altText: alt, objectName: nm("Image") });
}
function caption(slide, t, x, y, w) {
  text(slide, t, { x, y, w, h: 0.32, fontSize: 11, color: C.accent4 });
}
const POSTER_ALT = "His hands at the assembly bench, seen from the camera he wore";

// ================================================================ PITCH
const SEC = "Pitch, 10 minutes";
pres.addSection({ title: SEC });

// 1 ---------------------------------------------------------------- title
{
  const s = pres.addSlide({ masterName: "MK_TITLE", sectionTitle: SEC });
  s.addText([run("MueKru "), run("มือครู", { lang: "th-TH" })], { placeholder: "title" });
  s.addText("One recording. Two students.", { placeholder: "body" });
  card(s, 0.7, 3.5, 6.6, 1.6, C.background2);
  text(s, "Our rule", { x: 1.0, y: 3.7, w: 6.0, h: 0.35, fontSize: 14, bold: true, color: C.accent4 });
  text(s, "No recording teaches a robot until it has taught a person.", { x: 1.0, y: 4.08, w: 6.0, h: 0.85, fontSize: 22, bold: true });
  text(s, [run("AI & Robotics Hackathon 2026: Building Better Futures. Future of Work track.", { breakLine: true }), run("Team: "), ph("[team names]")], {
    x: 0.7, y: 5.7, w: 6.6, h: 0.8, fontSize: 14, color: C.accent4, paraSpaceAfter: 4,
  });
  image(s, "poster.jpg", 7.73, 1.45, 5.0, 3.125, POSTER_ALT);
  caption(s, "His hands, seen from the camera he wore.", 7.73, 4.65, 5.0);
  s.addNotes([
    "0:00 to 0:15. Vansh.",
    "Open here, then go straight to the teacher on the next slide.",
    "Say the rule once, slowly: no recording teaches a robot until it has taught a person.",
  ].join("\n"));
}

// 2 ---------------------------------------------------------------- teacher
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("Meet the teacher", { placeholder: "title" });
  image(s, "poster.jpg", 0.6, 1.6, 7.0, 4.375, POSTER_ALT);
  caption(s, "His hands, seen from the camera he wore. A frame from the work session.", 0.6, 6.05, 7.0);
  text(s, "The teacher", { x: 8.0, y: 1.6, w: 4.73, h: 0.35, fontSize: 14, bold: true, color: C.accent4 });
  text(s, "A skilled worker", { x: 8.0, y: 2.0, w: 4.73, h: 0.6, fontSize: 30, bold: true });
  text(s, "A real work session from our earlier captures.", { x: 8.0, y: 2.75, w: 4.73, h: 0.7, fontSize: 18 });
  text(s, "He assembles electrical switch parts by hand. One minute of his work becomes the whole lesson.", { x: 8.0, y: 3.55, w: 4.73, h: 1.05, fontSize: 18 });
  card(s, 8.0, 4.85, 4.73, 1.2, C.background2);
  text(s, "The demo uses sample stereo sessions from Embodied AI Labs, with the organisers' agreement. All MueKru code was written at this hackathon.", {
    x: 8.25, y: 4.85, w: 4.25, h: 1.2, fontSize: 13, valign: "middle",
  });
  s.addNotes([
    "0:15 to 1:00. Vansh. On screen: the worker's hands.",
    "Line: \"This is our teacher. A skilled worker, in a real work session from our earlier captures.\"",
    "Say the disclosure early: the footage comes from earlier Embodied AI Labs sessions, my company, with the organisers' agreement. All MueKru code was written here.",
    "Don't say where or when it was filmed beyond that. Never claim the footage is new or was shot at the hackathon.",
  ].join("\n"));
}

// 3 ---------------------------------------------------------------- problem
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("Three problems", { placeholder: "title" });
  const cw = 3.843, xs = [0.6, 0.6 + cw + 0.3, 0.6 + 2 * (cw + 0.3)], y = 1.6, h = 5.0;
  xs.forEach((x, i) => { card(s, x, y, cw, h); num(s, i + 1, x + 0.3, y + 0.3, 0.5); });
  const iw = cw - 0.6;
  text(s, "Language keeps people out", { x: xs[0] + 0.3, y: y + 1.0, w: iw, h: 0.95, fontSize: 24, bold: true });
  text(s, "4.2 million", { x: xs[0] + 0.3, y: y + 2.0, w: iw, h: 0.55, fontSize: 30, bold: true });
  text(s, "valid foreign work permits in Thailand, September 2026. About 1.2 million work in manufacturing, the largest sector.", { x: xs[0] + 0.3, y: y + 2.5, w: iw, h: 1.0, fontSize: 13 });
  text(s, "Limited Thai can cost these workers training and promotion.", { x: xs[0] + 0.3, y: y + 3.55, w: iw, h: 0.6, fontSize: 13 });
  text(s, "Ministry of Labour, via Thailand Business News. ILO, 2024", { x: xs[0] + 0.3, y: y + 4.2, w: iw, h: 0.6, fontSize: 11, color: C.accent4 });
  text(s, "Factories lack skilled people", { x: xs[1] + 0.3, y: y + 1.0, w: iw, h: 0.95, fontSize: 24, bold: true });
  text(s, "68% of automotive manufacturers surveyed in Thailand say a lack of qualified candidates is a major hiring hurdle.", { x: xs[1] + 0.3, y: y + 2.05, w: iw, h: 1.9, fontSize: 18 });
  text(s, "ILO, 2024. Survey of 126 employers", { x: xs[1] + 0.3, y: y + 4.25, w: iw, h: 0.5, fontSize: 11, color: C.accent4 });
  text(s, "Workers are filmed to train robots", { x: xs[2] + 0.3, y: y + 1.0, w: iw, h: 0.95, fontSize: 24, bold: true });
  text(s, "Factory workers are filmed with head cameras to train robots, often without real consent or direct pay.", { x: xs[2] + 0.3, y: y + 2.05, w: iw, h: 1.9, fontSize: 18 });
  text(s, "eWeek, July 2026", { x: xs[2] + 0.3, y: y + 4.25, w: iw, h: 0.5, fontSize: 11, color: C.accent4 });
  s.addNotes([
    "1:00 to 2:00. Vansh. On screen: three facts.",
    "Line: \"Language keeps people out. Factories lack skilled people. And workers are filmed for robots without a say.\"",
    "Why the language card: the lesson runs in Thai, Burmese, Khmer, Lao, Vietnamese, Chinese and English, so a worker can learn in the language they know best. Say \"can cost\", not \"costs\". Don't rank which nationalities are the biggest groups. Never say Vietnam is one of the biggest.",
    "Sources: Ministry of Labour figures via thailand-business-news.com (September 2026); ILO 2024, language training for migrant workers in Thailand (ilo.org/resource/news/language-training-better-access-and-inclusion-migrant-workers-thailand); ILO 2024, skills report on Thailand's automotive manufacturing sector, employer survey of 126 firms (printed page 26); eWeek, July 2026, on factory workers filmed for robot training.",
    "The eWeek story covers factories in one country, so don't present it as worldwide. The ILO number covers automotive manufacturers only: say \"automotive manufacturers surveyed in Thailand\", not \"Thai manufacturers\". The same report says complex hands-on skills are still best taught in person, so MueKru prepares and refreshes, it does not replace the trainer.",
    "If asked about aging: the World Bank's Thailand Country Aging Report (2026) expects the average age of the labour force to rise from 43.8 in 2024 to 49.1 in 2060.",
  ].join("\n"));
}

// 4 ---------------------------------------------------------------- how it works
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("How it works", { placeholder: "title" });
  const gap = 0.25, cw = (12.13 - 3 * gap) / 4, y = 1.6, h = 3.35;
  const steps = [
    ["Record", "A skilled worker films one job from his own point of view.", cameraIcon],
    ["Label", "AI drafts the steps. A person approves each one.", listIcon],
    ["Teach a person", "A step by step lesson in their own language. Seven to choose from.", personIcon],
    ["Teach a robot", "Only after a learner passes and the worker says yes.", (sl, x0, y0, sz) => lockIcon(sl, x0 + 0.08 * sz, y0, sz * 0.84, C.text1)],
  ];
  steps.forEach(([t, b, icon], i) => {
    const x = 0.6 + i * (cw + gap);
    card(s, x, y, cw, h);
    num(s, i + 1, x + 0.25, y + 0.3, 0.5);
    icon(s, x + cw - 0.25 - 0.62, y + 0.27, 0.62);
    text(s, t, { x: x + 0.25, y: y + 1.15, w: cw - 0.5, h: 0.5, fontSize: 20, bold: true });
    text(s, b, { x: x + 0.25, y: y + 1.75, w: cw - 0.5, h: 1.45, fontSize: 18, bold: i === 3 });
  });
  text(s, "Step 2 is done before the demo: AI drafts the steps from frames of the clip, then a person checks every one.", {
    x: 0.6, y: 5.3, w: 12.13, h: 0.4, fontSize: 14, color: C.accent4,
  });
  s.addNotes([
    "2:00 to 2:20. Vansh, then hand over to the teammate on the laptop.",
    "Line: \"AI drafts it. A person approves it.\"",
    "The seven languages: Thai, Burmese, Khmer, Lao, Vietnamese, Chinese and English. Every one except English is an AI draft until a native speaker checks it. Say so.",
    "Voices: the laptop reads Thai, Vietnamese, Chinese and English aloud with its computer voices. Burmese, Khmer and Lao have no voice yet unless a person records the lines.",
  ].join("\n"));
}

// 5 ---------------------------------------------------------------- live demo
{
  const s = pres.addSlide({ masterName: "MK_PAPER", sectionTitle: SEC });
  s.addText("Live demo", { placeholder: "title" });
  const rows = [
    "One video goes in. AI drafts the steps, a person approves each one.",
    "A person learns in their own language, one step at a time.",
    "The last step is ticked. Only now does the Robot lab open.",
    "The worker says no. The robot side and its data lock at once.",
    "His page: who may learn from his recording.",
  ];
  rows.forEach((t, i) => {
    const y = 1.65 + i * 0.82;
    num(s, i + 1, 0.6, y + 0.1, 0.5);
    text(s, t, { x: 1.35, y, w: 5.4, h: 0.72, fontSize: 18, valign: "middle" });
  });
  text(s, [run("If anything fails:", { bold: true, breakLine: true }), run("press S for the saved run, or play the backup video.")], { x: 0.6, y: 5.85, w: 6.2, h: 0.65, fontSize: 15 });
  // the main screen, drawn simply
  const X = 7.1, Y = 1.6, Wd = 5.63, Hd = 4.45, mid = X + Wd / 2;
  card(s, X, Y, Wd, Hd, C.background1);
  text(s, "A person learns", { x: X + 0.25, y: Y + 0.22, w: 2.4, h: 0.4, fontSize: 16, bold: true });
  text(s, "A robot learns", { x: mid + 0.25, y: Y + 0.22, w: 2.4, h: 0.4, fontSize: 16, bold: true });
  line(s, mid, Y + 0.25, mid, Y + Hd - 0.25, C.accent6, 1.25);
  for (let i = 0; i < 4; i++) {
    const ry = Y + 0.9 + i * 0.62;
    if (i < 3) yesMark(s, X + 0.25, ry, 0.32); else ring(s, X + 0.41, ry + 0.16, 0.32);
    s.addShape(pres.shapes.ROUNDED_RECTANGLE, {
      x: X + 0.72, y: ry + 0.09, w: 1.85, h: 0.14, rectRadius: 0.07,
      fill: { color: i < 3 ? C.text1 : C.accent6 }, line: { type: "none" }, objectName: nm("Step line"),
    });
  }
  text(s, "3 of 4 steps ticked", { x: X + 0.25, y: Y + 3.45, w: 2.4, h: 0.35, fontSize: 13, color: C.accent4 });
  lockIcon(s, mid + (Wd / 2 - 0.8) / 2, Y + 0.95, 0.8, C.text1);
  text(s, "Locked until a learner passes every step and the worker's signed yes is on file.", { x: mid + 0.25, y: Y + 2.05, w: Wd / 2 - 0.5, h: 1.4, fontSize: 15 });
  caption(s, "The rule, drawn simply. The real app runs live.", X, Y + Hd + 0.08, Wd);
  s.addNotes([
    "2:20 to 6:30. Teammates on the laptop, learner and trainer on stage. In the app, F is full screen and H shows every key.",
    "2:20 One video goes in (key 2). Show the AI's steps and make one human fix. Line: \"AI drafts it. A person approves it.\"",
    "3:30 A person learns (key 3). L switches language (seven to choose from), P reads the step aloud in Thai, Vietnamese, Chinese and English (Burmese, Khmer and Lao are text only unless a native speaker recorded them), T ticks a step. Say almost nothing. Let people watch.",
    "5:30 The last tick opens the robot side. Key 4 opens the Robot lab: his hand motion in 3D, then R shows one training episode per step for a generic robot hand. Line: \"It taught a person first. Now a robot may learn.\"",
    "6:00 The worker says no: press C. Line: \"If he says no, the answer is no.\" If his real answer is yes, the screen shows SIMULATED. Say it.",
    "The robot side opens only after a pass on the current steps, his yes to robots and his signed answers on file. If his signed answers are not in, it stays locked. Only Simulated mode can show it opening: every screen then says Simulated and nothing downloads. Say so out loud.",
    "Then key 5 for his page and key 6 to close. Keys 1 to 6 work the same on every page. Shift R resets in under 3 seconds.",
    "If the learner gets stuck: the trainer helps and does not tick that step. If the learner does not pass: the robot side stays locked. Say \"That's our rule working,\" then press S for the saved run.",
  ].join("\n"));
}

// 6 ---------------------------------------------------------------- the rule
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("One rule, checked in one place", { placeholder: "title" });
  card(s, 0.6, 1.6, 7.6, 1.45);
  text(s, [
    run("robot_open", { bold: true }), run(" = learner_passed", { breakLine: true }),
    run("  "), run("AND", { bold: true }), run(" worker_said_yes", { breakLine: true }),
    run("  "), run("AND", { bold: true }), run(" answers_signed"),
  ], { x: 0.9, y: 1.6, w: 7.1, h: 1.45, fontSize: 20, fontFace: "Courier New", valign: "middle" });
  const rows = [
    ["Learner passed", "Counted from real passes on the current steps. If the steps change, old passes stop counting."],
    ["Worker consent", "His signed answers are on file and he said yes to robots. He can switch it off at any time."],
    ["One check", "It guards the Robot lab, his 3D hand points, the robot data and the download. Locked means refused."],
  ];
  rows.forEach(([hd, b], i) => {
    const y = 3.3 + i * 1.05;
    num(s, i + 1, 0.6, y + 0.05, 0.5);
    text(s, hd, { x: 1.35, y, w: 6.85, h: 0.4, fontSize: 18, bold: true });
    text(s, b, { x: 1.35, y: y + 0.4, w: 6.85, h: 0.6, fontSize: 16 });
  });
  gate(s, 8.75, 1.6, 3.98, "yes");
  text(s, [
    run("If he switches it off, the robot side locks at once and the server refuses the data.", { breakLine: true }),
    run("A learner sees only a video of his hands. Rehearsals run in a Simulated mode, tagged on screen, that never downloads."),
  ], { x: 8.75, y: 5.0, w: 3.98, h: 1.75, fontSize: 13, paraSpaceAfter: 6 });
  s.addNotes([
    "6:30 to 6:45. Optional if short on time.",
    "Line: \"If he says no, the answer is no.\"",
    "Honest limit if asked: data a lab has already used is harder to pull back, so the licence has to cover that.",
    "If asked about the table view: the learner sees only a video of his real hands. His 3D hand points count as robot data, so they stay behind the robot gate with the download. Anyone can film a lesson, so this is a permission system, not copy protection.",
    "If asked what changes the rule: a pass counts only for the steps it was earned on. Edit the steps and a learner has to pass again. Simulated mode is for rehearsals only: it is tagged on every screen, never downloads, and can never override a real no.",
  ].join("\n"));
}

// 7 ---------------------------------------------------------------- what a lab gets
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("What a robot lab gets, after a pass and a yes", { placeholder: "title" });
  card(s, 0.6, 1.6, 4.65, 4.95);
  text(s, "In the pack", { x: 0.9, y: 1.85, w: 4.0, h: 0.5, fontSize: 22, bold: true });
  [
    [run("Steps with start and end times, approved by a person")],
    [run("2D hand points, 21 per hand")],
    [run("3D hand joints in metres, from the calibrated stereo pair")],
    [run("Robot hand commands from his joints, one episode per step")],
    [run("His consent record and a data card")],
  ].forEach((r, i) => {
    const y = 2.55 + i * 0.78;
    yesMark(s, 0.9, y + 0.04, 0.36);
    text(s, r, { x: 1.42, y, w: 3.6, h: 0.75, fontSize: 15 });
  });
  card(s, 5.5, 1.6, 3.6, 4.95);
  text(s, "Not in the pack", { x: 5.8, y: 1.85, w: 3.0, h: 0.5, fontSize: 22, bold: true });
  [
    "Data recorded on a real robot",
    "A trained robot",
    "Force or touch",
    "Many hours or many workers. It is one clip from one worker.",
  ].forEach((t, i) => {
    const y = 2.55 + i * 0.78;
    noMark(s, 5.8, y + 0.04, 0.36);
    text(s, t, { x: 6.32, y, w: 2.6, h: 0.78, fontSize: 15 });
  });
  card(s, 9.35, 1.6, 3.38, 2.75);
  const hh = 2.2, hw = hh * 0.92 / 1.3;
  handSkeleton(s, 9.35 + (3.38 - hw) / 2, 1.88, hh);
  caption(s, "21 joints per hand, measured in 3D", 9.35, 4.43, 3.38);
  text(s, "97%", { x: 9.35, y: 4.85, w: 1.6, h: 0.6, fontSize: 32, bold: true });
  text(s, "of frames have 3D hands", { x: 9.35, y: 5.45, w: 1.6, h: 0.55, fontSize: 13 });
  text(s, "2.4 px", { x: 11.1, y: 4.85, w: 1.63, h: 0.6, fontSize: 32, bold: true });
  text(s, "median reprojection error", { x: 11.1, y: 5.45, w: 1.63, h: 0.55, fontSize: 13 });
  text(s, "Measured on the current clip. Rerun if the clip changes.", { x: 9.35, y: 6.1, w: 3.38, h: 0.45, fontSize: 11, color: C.accent4 });
  s.addNotes([
    "6:45 to 7:00. Optional if short on time.",
    "Say: \"A generic robot hand model follows his measured hand motion. No robot is trained here, and none of this was recorded on a real robot. It is one clip from one worker.\"",
    "The 3D numbers come from the stereo pair of the current clip: 3D hands in 1,741 of 1,800 frames, median reprojection error 2.4 px. Rerun the measurement if the clip changes.",
    "The pack opens only after a pass on the current steps, his yes to robots and his signed answers on file. Simulated mode never downloads it.",
    "The download holds the steps, 2D and 3D hand points, the calibration, gripper poses (robot.json), his consent record and a data card. The robot hand episodes download from the Robot lab page.",
  ].join("\n"));
}

// 8 ---------------------------------------------------------------- proof
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("Proof: every result", { placeholder: "title" });
  const hdr = (t) => ({ text: t, options: { bold: true, color: C.text1, fill: { color: C.background2 }, fontSize: 15 } });
  const cell = (t, isPh) => ({ text: t, options: Object.assign({ fontSize: 16, color: C.text1, fill: { color: C.background1 } }, isPh ? { bold: true, highlight: HL } : {}) });
  const rows = [[hdr("Learner"), hdr("Language"), hdr("Steps right before"), hdr("Steps right after"), hdr("Minutes")]];
  for (let i = 1; i <= 5; i++) rows.push([cell(`Learner ${i}`), cell("[ ]", true), cell("[ ]", true), cell("[ ]", true), cell("[ ]", true)]);
  s.addTable(rows, {
    x: 0.6, y: 1.6, w: 7.9, colW: [1.5, 1.6, 1.6, 1.6, 1.6], rowH: 0.5,
    border: { type: "solid", pt: 0.75, color: BORDER }, valign: "middle", margin: 0.08, objectName: nm("Results table"),
  });
  card(s, 0.6, 5.15, 7.9, 0.85);
  text(s, "It's a small test, and some improvement comes from simply trying twice.", { x: 0.85, y: 5.15, w: 7.4, h: 0.85, fontSize: 18, bold: true, valign: "middle" });
  text(s, "Every result is shown, including anyone who did worse.", { x: 0.6, y: 6.15, w: 7.9, h: 0.4, fontSize: 15, color: C.accent4 });
  card(s, 8.8, 1.6, 3.93, 4.95);
  text(s, "How we test", { x: 9.1, y: 1.85, w: 3.4, h: 0.5, fontSize: 20, bold: true });
  [
    [run("People who never did the task")],
    [run("Before: one try, no help")],
    [run("Then the lesson once")],
    [run("After: one try, no lesson")],
    [run("The same trainer counts the steps")],
    [run("Pass rule: "), ph("[written before testing]")],
    [run("Scorer: "), ph("[ideally from another team]")],
  ].forEach((r, i) => text(s, r, { x: 9.1, y: 2.45 + i * 0.57, w: 3.45, h: 0.55, fontSize: 14 }));
  s.addNotes([
    "7:00 to 8:00. The teammate who ran the test.",
    "Line: \"Here is every result.\" Show anyone who did worse.",
    "Say \"5 people tested\" only if it really was 5. Say the limit out loud: it's a small test, and some improvement comes from simply trying twice.",
    "Fill the table on Thursday after 13:00. No names, only Learner 1, 2, 3.",
    "If asked whether the app itself is tested: run the test suite on Friday morning and quote the real number of checks that pass, including the gate and the download block.",
  ].join("\n"));
}

// 9 ---------------------------------------------------------------- don't claim
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("What we don't claim", { placeholder: "title" });
  const left = [
    [run("We did not train a robot.")],
    [run("The robot hand is a model, not a robot. Its joints follow his measured hand motion.")],
    [run("No claim to be first. We haven't found anyone doing both halves, and our search was quick.")],
    [run("The footage is not new. It comes from earlier Embodied AI Labs sessions.")],
  ];
  const right = [
    [run("Every translation is a draft until a native speaker checks it. "), ph("[update after the checks]")],
    [run("Burmese, Khmer and Lao have no computer voice yet, so they are text only. "), ph("[update if recorded]")],
    [run("No impact numbers we did not measure. Pilot numbers are goals.")],
  ];
  const col = (items, x) => items.forEach((r, i) => {
    const y = 1.65 + i * 0.95;
    noMark(s, x, y + 0.04, 0.42);
    text(s, r, { x: x + 0.62, y, w: 5.25, h: 0.9, fontSize: 17 });
  });
  col(left, 0.6);
  col(right, 6.85);
  card(s, 0.6, 5.55, 12.13, 1.15);
  text(s, [
    run("The demo uses sample stereo sessions from Embodied AI Labs, with the organisers' agreement. All MueKru code was written at this hackathon.", { breakLine: true }),
    ph("[team to confirm]"), run(" MueKru gives Embodied AI Labs no exclusive rights."),
  ], { x: 0.9, y: 5.55, w: 11.6, h: 1.15, fontSize: 15, valign: "middle", paraSpaceAfter: 4 });
  s.addNotes([
    "8:00 to 8:30. Vansh.",
    "Line: \"Here is what we don't claim.\" Read the disclosure out loud.",
    "Update the two highlighted lines after the native speaker checks (Thai, Burmese, Khmer, Lao, Vietnamese, Chinese) and if any voice lines get recorded. Name only the languages someone really checked.",
  ].join("\n"));
}

// 10 ---------------------------------------------------------------- pilot and ask
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: SEC });
  s.addText("The pilot and our ask", { placeholder: "title" });
  const stats = [["2", "weeks"], ["1", "training partner"], ["3", "skills"], ["10", "learners"]];
  const gap = 0.3, cw = (12.13 - 3 * gap) / 4;
  stats.forEach(([n, l], i) => {
    const x = 0.6 + i * (cw + gap);
    card(s, x, 1.6, cw, 1.35);
    text(s, n, { x: x + 0.3, y: 1.7, w: 1.1, h: 1.15, fontSize: 44, bold: true, valign: "middle" });
    const lx = n.length > 1 ? 1.45 : 1.0;
    text(s, l, { x: x + lx, y: 1.7, w: cw - lx - 0.2, h: 1.15, fontSize: 17, valign: "middle" });
  });
  text(s, [run("Goals, not results "), ph("[team to agree]")], { x: 0.6, y: 3.2, w: 7.3, h: 0.45, fontSize: 18, bold: true });
  const g = (a, b) => [
    { text: a, options: { bold: true, fontSize: 16, color: C.text1, fill: { color: C.background1 } } },
    { text: b, options: { fontSize: 16, color: C.text1, fill: { color: C.background1 } } },
  ];
  s.addTable([
    g("Learner", "8 of 10 finish without help"),
    g("Worker", "Every worker is paid"),
    g("Employer", "An approved lesson in under one working day"),
    g("Robot lab", "9 in 10 labels pass on first review"),
    g("Community", "3 skills, all taught"),
  ], { x: 0.6, y: 3.7, w: 7.3, colW: [1.9, 5.4], rowH: 0.5, border: { type: "solid", pt: 0.75, color: BORDER }, valign: "middle", margin: 0.08, objectName: nm("Goals table") });
  card(s, 8.2, 3.2, 4.53, 3.4);
  text(s, "Our ask", { x: 8.5, y: 3.4, w: 3.9, h: 0.35, fontSize: 14, bold: true, color: C.accent4 });
  text(s, "We need one training partner for two weeks.", { x: 8.5, y: 3.78, w: 3.95, h: 1.05, fontSize: 22, bold: true });
  text(s, [run("Pilot cost: "), ph("[proposed: about THB 40,000, plus our time]")], { x: 8.5, y: 4.9, w: 3.95, h: 0.62, fontSize: 14 });
  text(s, [run("Worker share: "), ph("[proposed: half of every robot licence, a fifth of every lesson fee]")], { x: 8.5, y: 5.55, w: 3.95, h: 0.95, fontSize: 14 });
  s.addNotes([
    "8:30 to 9:00. Vansh.",
    "Line: \"We need one training partner for two weeks.\"",
    "The goals were suggestions from the one-pager. The team must agree them before Friday.",
    "The cost and the share are proposals from docs/pilot_and_share.md, not decisions. Pilot: about THB 38,700 in cash, rounded to 40,000, plus our own time. Share: on top of pay for his recording time, he gets half of every robot data licence and a fifth of every lesson fee. Once the team agrees, delete the word \"proposed\". Say them as a plan: \"In the pilot, he gets...\"",
  ].join("\n"));
}

// 11 ---------------------------------------------------------------- teacher answers
{
  const s = pres.addSlide({ masterName: "MK_PAPER", sectionTitle: SEC });
  s.addText("The teacher answers", { placeholder: "title" });
  card(s, 0.6, 1.6, 6.6, 3.71, C.background1, C.accent4, true);
  text(s, [ph("[His reaction video, only if he agreed to it]", { breakLine: true }), run(" ", { breakLine: true }), run("If there is no video, play the original clip.", { color: C.accent4 })], {
    x: 0.9, y: 1.6, w: 6.0, h: 3.71, fontSize: 18, align: "center", valign: "middle",
  });
  text(s, [run("Today he has "), ph("[n]"), run(" student(s).")], { x: 7.6, y: 1.7, w: 5.13, h: 1.2, fontSize: 30, bold: true });
  text(s, "[n] is the real count on the worker page in the app. Rehearsals are not counted.", { x: 7.6, y: 3.0, w: 5.13, h: 0.75, fontSize: 14, color: C.accent4 });
  text(s, "One recording. Two students.", { x: 7.6, y: 5.55, w: 5.13, h: 0.7, fontSize: 24, bold: true });
  text(s, "Thank you", { x: 0.6, y: 5.55, w: 6.6, h: 0.7, fontSize: 32, bold: true });
  text(s, [ph("[team names]")], { x: 0.6, y: 6.25, w: 6.6, h: 0.4, fontSize: 16 });
  s.addNotes([
    "9:00 to 10:00. The learner offers a garland to honour the teacher (wai kru).",
    "Thai teammates must confirm this feels respectful during the royal cremation week. Wear muted colours. Don't hang the garland on his photo or on the screen: in some cultures a garlanded photo marks a person who has died.",
    "Play his reaction only if he agreed to it. If not, show the original clip and the real count.",
    "Line: \"Today he has a student.\" Use the real number of passes from the worker page.",
  ].join("\n"));
}

// ================================================================ APPENDIX
pres.addSection({ title: "Appendix" });
// A1 ---------------------------------------------------------------- questions
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: "Appendix" });
  s.addText("Hard questions, honest answers", { placeholder: "title" });
  const qa = [
    ["Isn't this just your company?", [run("The footage is from Embodied AI Labs sessions "), ph("[consent: confirm first]"), run(". The lesson, the person first rule and the permission switch were built here this week.")]],
    ["Aren't you training robots to replace these workers?", [run("Some tasks will change. Today workers get nothing when that happens. Here the worker decides how his recording is used, and earns from it "), ph("[proposed: 50% of robot licences]"), run(".")]],
    ["How is this different from a training video tool?", [run("Those stop at the lesson. We also let the worker decide if a robot can learn, and only after a person has.")]],
    ["What if he says no later?", [run("We stop sharing it. Data a lab has already used is harder to pull back, so the licence has to cover that.")]],
    ["Who pays?", [run("Employers pay for lessons. Robot labs pay for approved data. The worker gets a share "), ph("[proposed: 20% of lesson fees, 50% of robot licences]"), run(".")]],
    ["Does it work?", [run("Show the test results, all of them, including anyone who did worse.")]],
  ];
  const cw = 3.843, ch = 2.45;
  qa.forEach(([q, a], i) => {
    const x = 0.6 + (i % 3) * (cw + 0.3), y = 1.55 + Math.floor(i / 3) * (ch + 0.25);
    card(s, x, y, cw, ch);
    text(s, q, { x: x + 0.25, y: y + 0.2, w: cw - 0.5, h: 0.7, fontSize: 16, bold: true });
    text(s, a, { x: x + 0.25, y: y + 0.95, w: cw - 0.5, h: 1.4, fontSize: 14 });
  });
  s.addNotes("Backup for questions. Give the first answer only once the worker's consent is confirmed and true.");
}
// A2 ---------------------------------------------------------------- HumanScale
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: "Appendix" });
  s.addText("If asked: can human video help robots learn?", { placeholder: "title" });
  card(s, 0.6, 1.6, 7.5, 4.95);
  text(s, "HumanScale, a 2026 preprint, not peer reviewed", { x: 0.9, y: 1.85, w: 6.9, h: 0.4, fontSize: 15, bold: true, color: C.accent4 });
  text(s, [
    run("Robot models pretrained on first person human video matched or beat models pretrained on the same hours of robot data, in offline tests.", { bullet: true, breakLine: true }),
    run("The big real robot gains were measured against no pretraining, not against robot data.", { bullet: true, breakLine: true }),
    run("The authors call the results preliminary.", { bullet: true }),
  ], { x: 0.9, y: 2.4, w: 6.9, h: 3.2, fontSize: 18, paraSpaceAfter: 10 });
  text(s, "arxiv.org/abs/2606.20521 (PKU, NUS, MIT, UCSB, NVIDIA)", { x: 0.9, y: 5.85, w: 6.9, h: 0.4, fontSize: 12, color: C.accent4 });
  card(s, 8.4, 1.6, 4.33, 2.35);
  yesMark(s, 8.7, 1.88, 0.42);
  text(s, "What we say", { x: 9.25, y: 1.85, w: 3.3, h: 0.5, fontSize: 18, bold: true, valign: "middle" });
  text(s, "Human video may help robots learn, and it can come with consent.", { x: 8.7, y: 2.5, w: 3.8, h: 1.3, fontSize: 16 });
  card(s, 8.4, 4.2, 4.33, 2.35);
  noMark(s, 8.7, 4.48, 0.42);
  text(s, "What we don't say", { x: 9.25, y: 4.45, w: 3.3, h: 0.5, fontSize: 18, bold: true, valign: "middle" });
  text(s, "That human video beats robot data.", { x: 8.7, y: 5.1, w: 3.8, h: 1.3, fontSize: 16 });
  s.addNotes("Only if asked. Judges from Multisensory Intelligence may know this paper. Keep to this wording.");
}

// A3 ---------------------------------------------------------------- credits
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: "Appendix" });
  s.addText("Credits: what we used, what we built", { placeholder: "title" });
  card(s, 0.6, 1.6, 6.0, 4.95);
  text(s, "Outside tools and material", { x: 0.9, y: 1.85, w: 5.4, h: 0.5, fontSize: 20, bold: true });
  text(s, [
    run("An AI model: drafts the steps and translations from video frames. A person approves them.", { bullet: true, breakLine: true }),
    run("MediaPipe Hand Landmarker (Google, open source): 21 hand points per frame, run offline on this laptop.", { bullet: true, breakLine: true }),
    run("OpenCV: 3D points from the two camera views, with the rig's own calibration.", { bullet: true, breakLine: true }),
    run("ffmpeg, the laptop's computer voices, Bai Jamjuree and Noto Sans fonts.", { bullet: true, breakLine: true }),
    run("Footage and calibration: Embodied AI Labs sample sessions, with the organisers' agreement.", { bullet: true }),
  ], { x: 0.9, y: 2.45, w: 5.4, h: 3.9, fontSize: 15, paraSpaceAfter: 8 });
  card(s, 6.85, 1.6, 5.88, 4.95);
  text(s, "Built at this hackathon", { x: 7.15, y: 1.85, w: 5.3, h: 0.5, fontSize: 20, bold: true });
  text(s, [
    run("The lesson app, the review screen and the trainer checklist", { bullet: true, breakLine: true }),
    run("The person first lock and the worker's permission switch", { bullet: true, breakLine: true }),
    run("3D hands from both eyes, the robot hand mapping and the robot lab", { bullet: true, breakLine: true }),
    run("The consent record, the data pack and every test", { bullet: true }),
  ], { x: 7.15, y: 2.45, w: 5.3, h: 3.9, fontSize: 15, paraSpaceAfter: 8 });
  s.addNotes([
    "If asked which tool found the hands: \"Google's MediaPipe Hand Landmarker, open source, run offline on this laptop on both eyes of the head camera. We did not train a hand model. We wrote the step that turns the two views into 3D with the rig's calibration, and the robot hand mapping.\"",
    "Numbers for the current clip: hands in 1,786 of 1,800 frames (one eye), 3D hands in 1,741 of 1,800, median reprojection error 2.4 px.",
    "If asked how this differs from webcam hand tracking: the learner sees the worker's real hands, never a skeleton. Points exist only in the robot lab, and only after a person passed and he said yes.",
  ].join("\n"));
}

// ================================================================ ALUMNI DINNER
const DIN = "Alumni dinner, 1 to 2 minutes";
pres.addSection({ title: DIN });
{
  const s = pres.addSlide({ masterName: "MK_TITLE", sectionTitle: DIN });
  s.addText([run("MueKru "), run("มือครู", { lang: "th-TH" })], { placeholder: "title" });
  s.addText("One recording. Two students.", { placeholder: "body" });
  text(s, "A worker's video becomes a lesson in the learner's own language. A robot may learn from it only after a person has, and only if the worker says yes.", {
    x: 0.7, y: 3.55, w: 6.6, h: 1.6, fontSize: 22,
  });
  image(s, "poster.jpg", 7.73, 1.45, 5.0, 3.125, POSTER_ALT);
  caption(s, "His hands, seen from the camera he wore.", 7.73, 4.65, 5.0);
  s.addNotes("Dinner version, 0:00 to 0:30. One sentence on what it is.");
}
{
  const s = pres.addSlide({ masterName: "MK_LIGHT", sectionTitle: DIN });
  s.addText("If he says no, the answer is no", { placeholder: "title" });
  text(s, "One switch, held by the worker.", { x: 0.6, y: 2.0, w: 7.2, h: 0.8, fontSize: 30, bold: true });
  text(s, "The lesson keeps teaching people. Robots stay locked until a learner passes every step and he says yes.", { x: 0.6, y: 3.0, w: 7.0, h: 1.5, fontSize: 22 });
  gate(s, 8.4, 1.9, 4.33, "no");
  text(s, [run("Our rule: ", { bold: true }), run("no recording teaches a robot until it has taught a person.")], { x: 0.6, y: 5.75, w: 12.13, h: 0.45, fontSize: 16, color: C.accent4 });
  s.addNotes("Dinner version, 0:30 to 1:15. If the app is open, switch his permission off and show the robot side lock. The full rule also needs his signed answers on file; if they are missing, the robot side stays locked.");
}
{
  const s = pres.addSlide({ masterName: "MK_PAPER", sectionTitle: DIN });
  s.addText("Thank you", { placeholder: "title" });
  text(s, "Our ask: one training partner for two weeks.", { x: 0.6, y: 1.65, w: 6.6, h: 1.6, fontSize: 36, bold: true });
  text(s, [ph("[team names and how to reach us]")], { x: 0.6, y: 3.45, w: 6.6, h: 0.5, fontSize: 18 });
  card(s, 0.6, 4.4, 6.6, 1.6, C.background1);
  text(s, "Our rule", { x: 0.9, y: 4.6, w: 6.0, h: 0.35, fontSize: 14, bold: true, color: C.accent4 });
  text(s, "No recording teaches a robot until it has taught a person.", { x: 0.9, y: 4.98, w: 6.0, h: 0.85, fontSize: 20, bold: true });
  text(s, "Thank you to Bangkok Bank and the MIT Media Lab for hosting us.", { x: 0.6, y: 6.15, w: 6.6, h: 0.4, fontSize: 14, color: C.accent4 });
  image(s, "poster.jpg", 7.73, 1.6, 5.0, 3.125, POSTER_ALT);
  caption(s, "His hands, seen from the camera he wore.", 7.73, 4.8, 5.0);
  s.addNotes("Dinner version, 1:15 to 1:45. End on the ask.");
}

// ---------------------------------------------------------------- theme
// Writes THEME's colours into the deck's theme part. Used when the pptx skill
// is not on this machine; it does the same job as the skill's applyTheme.
async function setThemeColors(file, theme) {
  const JSZip = require("jszip");
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const parts = Object.keys(zip.files).filter((n) => /^ppt\/theme\/theme\d+\.xml$/.test(n));
  for (const name of parts) {
    let xml = await zip.file(name).async("string");
    for (const [k, v] of Object.entries(theme.colors)) {
      xml = xml.replace(new RegExp(`<a:${k}>[\\s\\S]*?</a:${k}>`), `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`);
    }
    xml = xml.replace(/<a:clrScheme name="[^"]*">/, `<a:clrScheme name="${theme.name}">`);
    zip.file(name, xml);
  }
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

(async () => {
  await pres.writeFile({ fileName: OUT });
  if (SKILL) {
    const { applyTheme } = require(path.join(SKILL, "scripts", "apply_theme.js"));
    await applyTheme(OUT, THEME);
  } else {
    await setThemeColors(OUT, THEME);
  }
  console.log("wrote", OUT);
})().catch((e) => { console.error(e); process.exit(1); });
