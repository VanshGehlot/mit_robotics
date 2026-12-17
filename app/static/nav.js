"use strict";
/* One screen order on every page, and keys 1 to 6 do the same thing everywhere:
   1 Recording, 2 Review, 3 Learn, 4 Robot lab, 5 Worker, 6 Thanks.
   The server keeps its own screen ids 1 to 5 (4 = Worker, 5 = Thanks); the
   Robot lab is its own page. Page Down and Page Up step through this order. */
window.MueKruNav = (() => {
  const ORDER = [
    { n: 1, name: "Recording", screen: 1 },
    { n: 2, name: "Review", screen: 2 },
    { n: 3, name: "Learn", screen: 3 },
    { n: 4, name: "Robot lab", page: "/static/lab.html" },
    { n: 5, name: "Worker", screen: 4 },
    { n: 6, name: "Thanks", screen: 5 },
  ];
  const byN = (n) => ORDER.find((o) => o.n === n) || null;
  const ofScreen = (screen) => (ORDER.find((o) => o.screen === screen) || ORDER[0]).n;
  const onApp = () => location.pathname === "/" || location.pathname === "/index.html";
  const api = {
    ORDER, byN, ofScreen,
    // the app sets this so a screen change shows at once instead of on the next poll
    postScreen: null,
    async go(n) {
      const o = byN(n);
      if (!o) return;
      if (o.page) { if (!location.pathname.endsWith(o.page)) location.href = o.page; return; }
      if (onApp() && api.postScreen) { api.postScreen(o.screen); return; }
      try {
        await fetch("/api/screen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screen: o.screen }) });
      } catch (e) { /* the app still opens */ }
      if (!onApp()) location.href = "/";
    },
  };
  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (/^[1-6]$/.test(e.key)) { e.preventDefault(); e.stopImmediatePropagation(); api.go(Number(e.key)); }
  }, true);
  return api;
})();
