"use strict";
/* One top bar for every MueKru page.
   Load it right after the page's <header>: it adds the same five section tabs
   (Recordings, Demo, Add a recording, Test a learner, Results), marks the page
   you are on, makes the brand a link home, and hides header buttons that only
   repeat a tab. Page ids and page scripts are left alone.
   The demo pages (/lesson and the robot lab) already carry the six-screen step
   control, so there the brand opens a small menu with the same sections. */
(() => {
  const header = document.currentScript && document.currentScript.previousElementSibling;
  if (!header || header.tagName !== "HEADER") return;

  // ?embed=1: the page sits inside another page (the Watch player on Ready), so no bar at all
  if (new URLSearchParams(location.search).has("embed")) {
    header.hidden = true;
    header.style.display = "none";
    document.documentElement.classList.add("tn-embed");
    return;
  }

  const path = location.pathname.replace(/\/+$/, "") || "/";
  const is = (...xs) => xs.some((x) => path === x || path.endsWith(x));
  const SECTIONS = [
    { href: "/", label: "Recordings", on: () => path === "/" || is("/home.html", "/watch.html", "/accounts", "/accounts.html") },
    { href: "/lesson", label: "Demo", on: () => is("/lesson", "/index.html", "/lab", "/lab.html") },
    { href: "/onboard", label: "Add a recording", on: () => is("/onboard", "/onboard.html") },
    { href: "/static/testrun.html", label: "Test a learner", on: () => is("/testrun.html") },
    { href: "/tests", label: "Results", on: () => is("/tests", "/tests.html") },
    { href: "/devices", label: "Devices", on: () => is("/devices", "/devices.html", "/tapsetup.html") },
  ];
  const TAB_HREFS = new Set(["/", "/lesson", "/onboard", "/tests", "/devices", "/static/testrun.html", "/static/tests.html", "/static/home.html"]);

  header.classList.add("tn");
  const demo = !!header.querySelector(".rail");

  // the brand is always the way home
  let brand = header.querySelector(".brand");
  if (brand && !demo && brand.tagName !== "A") {
    const a = document.createElement("a");
    a.className = brand.className;
    a.innerHTML = brand.innerHTML;
    brand.replaceWith(a);
    brand = a;
  }
  if (brand && brand.tagName === "A") brand.href = "/";
  if (brand) brand.title = "MueKru: your recordings";

  const link = (s) => {
    const a = document.createElement("a");
    a.href = s.href;
    a.textContent = s.label;
    if (s.on()) { a.classList.add("on"); a.setAttribute("aria-current", "page"); }
    return a;
  };

  if (!demo) {
    const nav = document.createElement("nav");
    nav.className = "tn-tabs";
    nav.setAttribute("aria-label", "Sections");
    SECTIONS.forEach((s) => nav.appendChild(link(s)));
    (brand || header.firstElementChild).after(nav);
    // the old per-page screen list on Add a recording is now the Demo tab
    header.querySelectorAll("nav.screens").forEach((n) => { n.hidden = true; });
    // buttons that only repeat a tab (a link with a query string, like Continue setup, stays)
    header.querySelectorAll("a.pill, a.top-link").forEach((a) => {
      const u = new URL(a.getAttribute("href") || "", location.href);
      if (u.origin === location.origin && !u.search && TAB_HREFS.has(u.pathname)) a.hidden = true;
    });
    // a page title that just repeats the active tab
    header.querySelectorAll(".bar-title").forEach((t) => {
      if (/^your recordings$/i.test(t.textContent.trim())) t.hidden = true;
    });
  }

  // no "Runs on this laptop" chip in any bar
  header.querySelectorAll(".local").forEach((el) => {
    if (/runs on this laptop/i.test(el.textContent)) el.hidden = true;
  });

  // the hosts sit at the right end of every bar
  if (!header.querySelector(".hosts")) {
    const h = document.createElement("div");
    h.className = "hosts tn-hosts";
    h.title = "Built at the AI and Robotics Hackathon 2026, hosted by Bangkok Bank and the MIT Media Lab";
    h.innerHTML = '<span class="hosts-k">Hosted by</span>' +
      '<img class="host-bbl" src="/static/brand/bangkok-bank.png" alt="Bangkok Bank">' +
      '<i class="host-sep" aria-hidden="true"></i>' +
      '<img class="host-ml" src="/static/brand/mit-media-lab.svg" alt="MIT Media Lab">';
    header.appendChild(h);
  }

  // a narrow window: drop the "Hosted by" words and tighten, never wrap or cut off
  const crowded = () => {
    if (header.scrollWidth > header.clientWidth + 1) return true;
    const kids = [...header.children].filter((e) => e.offsetParent !== null);
    for (let i = 1; i < kids.length; i++) {
      const a = kids[i - 1], b = kids[i];
      if (b.getBoundingClientRect().left < a.getBoundingClientRect().right - 1) return true;
      if (a.scrollWidth > a.clientWidth + 1 && getComputedStyle(a).overflow === "visible" && a.classList.contains("rail")) return true;
    }
    return false;
  };
  const fit = () => {
    header.classList.remove("tn-tight");
    if (crowded()) header.classList.add("tn-tight");
  };
  fit();
  addEventListener("resize", fit);
  addEventListener("load", fit);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
  // a page fills its status words in later ("Connecting..." -> a longer line): check again
  let fitQueued = false;
  new MutationObserver(() => {
    if (fitQueued) return;
    fitQueued = true;
    requestAnimationFrame(() => { fitQueued = false; fit(); });
  }).observe(header, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });

  if (demo && brand) {
    // demo pages: the brand opens the section menu
    const wrap = document.createElement("div");
    wrap.className = "tn-menu";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = brand.className + " tn-menu-btn";
    btn.innerHTML = brand.innerHTML + '<svg class="tn-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
    btn.setAttribute("aria-haspopup", "true");
    btn.setAttribute("aria-expanded", "false");
    btn.title = "All sections";
    const panel = document.createElement("div");
    panel.className = "tn-panel";
    panel.hidden = true;
    SECTIONS.forEach((s) => panel.appendChild(link(s)));
    const tour = document.createElement("a");
    tour.href = "/static/start.html";
    tour.className = "tn-sub";
    tour.textContent = "Start here: the guided tour";
    panel.appendChild(tour);
    wrap.append(btn, panel);
    brand.replaceWith(wrap);
    const set = (open) => { panel.hidden = !open; btn.setAttribute("aria-expanded", String(open)); };
    btn.addEventListener("click", (e) => { e.stopPropagation(); set(panel.hidden); });
    document.addEventListener("click", (e) => { if (!wrap.contains(e.target)) set(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { e.stopPropagation(); set(false); } }, true);
  }
})();
