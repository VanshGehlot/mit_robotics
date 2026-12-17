"use strict";
/* Table view side of the teacher's tap. Does nothing unless the server runs with --tap.
   When the trainer takes the part photo, his hands fade out and one square on the table
   is lit plain white for a moment, so the projector does not paint his hands on the part. */
(async () => {
  let st = null;
  try {
    const r = await fetch("/api/tap/status", { cache: "no-store" });
    st = r.ok ? await r.json() : null;
  } catch (e) { /* no tap */ }
  if (!st || !st.enabled || !("BroadcastChannel" in window)) return;

  const css = document.createElement("style");
  css.textContent =
    "body.tap-flash .layer{opacity:0 !important;transition:opacity 110ms linear !important}" +
    "#tap-square{position:fixed;background:#fff;opacity:0;transition:opacity 110ms linear;pointer-events:none;z-index:5}" +
    "body.tap-flash #tap-square, body.tap-show #tap-square{opacity:1}" +
    "body.tap-show .layer{opacity:0.15 !important}";
  document.head.appendChild(css);
  const sq = document.createElement("div");
  sq.id = "tap-square";
  document.body.appendChild(sq);

  let square = (st.config && st.config.square) || { x: 0.5, y: 0.5, size: 0.34 };
  function place() {
    const side = square.size * innerHeight;
    sq.style.width = sq.style.height = `${side}px`;
    sq.style.left = `${square.x * innerWidth - side / 2}px`;
    sq.style.top = `${square.y * innerHeight - side / 2}px`;
  }
  place();
  addEventListener("resize", place);

  const ch = new BroadcastChannel("muekru.tap");
  let timer = 0;
  ch.addEventListener("message", (e) => {
    const m = e.data || {};
    if (m.type === "flash") {
      document.body.classList.add("tap-flash");
      clearTimeout(timer);
      timer = setTimeout(() => document.body.classList.remove("tap-flash"), 2000);  // never stay white
      setTimeout(() => ch.postMessage({ type: "lit" }), 130);
    } else if (m.type === "done") {
      clearTimeout(timer);
      document.body.classList.remove("tap-flash");
    } else if (m.type === "show") {
      document.body.classList.toggle("tap-show", !!m.on);
    } else if (m.type === "square" && m.square) {
      square = m.square; place();
    } else if (m.type === "hello") {
      ch.postMessage({ type: "table-here" });
    }
  });
  ch.postMessage({ type: "table-here" });
})();
